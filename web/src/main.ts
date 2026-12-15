import './styles.css';
import { upperTrapeziusSpec } from './data/stretches/upperTrapezius';
import { fetchModelBytes } from './engine/modelBytes';
import SurfaceParser from './engine/surface.worker?worker&inline';
import type { AnatomyMode, AnatomyState, Stage3D, StageTelemetry } from './engine/Stage3D';
import type { BookIndexData, BookStretchEntry, PnfPhaseId, Stretch3DSpec } from './engine/types';

declare const __BOOK_INDEX__: BookIndexData;

type SidebarTab = 'stretches' | 'pains';
type MobilePanel = 'directory' | 'steps' | 'view';
type StageState = 'loading' | 'ready' | 'unavailable';

const MOBILE_LAYOUT =
  '(max-width: 900px), (orientation: landscape) and (max-height: 500px) and (min-width: 520px) and (pointer: coarse)';
const PHASES: PnfPhaseId[] = ['setup', 'stretch', 'resist', 'deepen'];
const SHORT_PHASES = ['定姿', '拉伸', '抗阻', '加深'];
const SPEEDS = [1.0, 0.5, 1.5];
const LAST_STRETCH_PAGE = 117;

const regions = import.meta.glob<{ default: Stretch3DSpec[] }>('./data/stretches/regions/*.ts');

// On a warm module download the import can resolve inside the document's
// load task. Let navigation and input finish before creating WebGL. A slow
// unrelated resource must not make the renderer wait for the whole page.
function yieldDuringLoad(): Promise<void> {
  return new Promise(resolve => {
    const fallback = window.setTimeout(ready, 16);
    window.addEventListener('load', ready);
    function ready() {
      window.clearTimeout(fallback);
      window.removeEventListener('load', ready);
      window.setTimeout(resolve, 0);
    }
  });
}

// Keep icon metrics stable across platforms without requesting an emoji font.
const icons = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  previous: 'm15 5-7 7 7 7',
  next: 'm9 5 7 7-7 7',
  steps: 'M8 5H5v16h14V5h-3M9 3h6v4H9zM9 12h6M9 16h5',
  link: 'M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3M10 7l3-3a4 4 0 0 1 6 6l-3 3',
  stretch: 'M10 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 7l9 4 9-4M12 11v3l-5 7m5-7 5 7',
  aid: 'M3 7h18v14H3zM9 7V3h6v4m-3 4v6m-3-3h6',
  close: 'M5 5l14 14M19 5 5 19',
  center: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M8 12h8m-4-4v8',
  tag: 'M3 3h9l10 10-9 9L3 12zM8 8h.5',
  pause: 'M8 5v14M16 5v14',
  play: 'M6 4l13 8-13 8z',
  check: 'm4 12 5 5L20 6',
  camera: 'M3 6h12v12H3zM15 10l6-3v10l-6-3',
  tip: 'M9 17c0-3-4-4-4-8a7 7 0 1 1 14 0c0 4-4 5-4 8zM10 21h4',
};

function icon(name: keyof typeof icons): string {
  return `<svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[name]}"/></svg>`;
}

class Pure3DCompanionApp {
  private selection = 0;
  private pendingSlug?: string;
  private retrySelection?: () => Promise<boolean>;
  private stageRequest = 0;
  private bookIndex?: BookIndexData;
  private stage3D?: Stage3D;
  private rendererState: StageState = 'loading';
  private stageState: StageState = 'loading';
  private mobileMedia = window.matchMedia(MOBILE_LAYOUT);
  private mobilePanel?: MobilePanel;
  private panelTrigger?: HTMLElement;
  private panelHome?: { content: HTMLElement; anchor: Comment };
  private phase: PnfPhaseId = 'stretch';
  private expandedPhase: PnfPhaseId = 'stretch';
  private playing = true;
  private mistakeMode = false;
  private speedIndex = 0;
  private anatomyMode: AnatomyMode = 'skin';
  private labelPreference?: boolean;
  private selectedCamera?: number;
  private lastTelemetry = -Infinity;
  private telemetry?: StageTelemetry;

  private activeSlug = 'upper-trapezius';
  private active3DSpec?: Stretch3DSpec;
  private sidebarTab: SidebarTab = 'stretches';
  private searchQueries: Record<SidebarTab, string> = { stretches: '', pains: '' };
  private sidebarGroups: { section: HTMLElement; rows: HTMLElement[] }[] = [];
  private renderedPainIndex = -1;
  private activePainIndex = -1;
  private leftCollapsed = false;
  private rightCollapsed = false;

  // DOM elements
  private shellEl!: HTMLElement;
  private workspaceEl!: HTMLElement;
  private stageEl!: HTMLElement;
  private sheetEl!: HTMLDialogElement;
  private stageStatusEl!: HTMLElement;
  private sidebarListEl!: HTMLElement;
  private tabStretchesBtn!: HTMLButtonElement;
  private tabPainsBtn!: HTMLButtonElement;
  private searchInputEl!: HTMLInputElement;
  private coachEyebrowEl!: HTMLElement;
  private coachTitleEl!: HTMLElement;
  private painHudEl!: HTMLElement;
  private camPresetsEl!: HTMLElement;
  private strainFillEl!: HTMLElement;
  private strainTextEl!: HTMLElement;
  private hudPlayBtnEl!: HTMLButtonElement;
  private speedBtnEl!: HTMLButtonElement;
  private hudStepPills: HTMLButtonElement[] = [];
  private hudStepMobileLabels: HTMLElement[] = [];
  private hudStepBars: HTMLElement[] = [];
  private vStepCards: HTMLDivElement[] = [];
  private vStepHeaders: HTMLButtonElement[] = [];
  private vStepTitles: HTMLElement[] = [];
  private vStepTimers: HTMLElement[] = [];
  private vStepCues: HTMLElement[] = [];
  private vStepTips: HTMLElement[] = [];
  private vStepBars: HTMLElement[] = [];
  private mistakeAlertEl!: HTMLElement;
  private mistakeTitleEl!: HTMLElement;
  private mistakeDescEl!: HTMLElement;
  private btnCorrectEl!: HTMLButtonElement;
  private btnMistakeEl!: HTMLButtonElement;
  private anatomyCardEl!: HTMLElement;
  private safetyCardEl!: HTMLElement;

  public init(): void {
    // Start parsing the renderer alongside the model and the first DOM pass.
    const model = fetchModelBytes(SurfaceParser);
    const engine = import('./engine/Stage3D');
    this.buildShell();
    this.applyLayout();
    this.mobileMedia.addEventListener('change', () => this.applyLayout());
    window.visualViewport?.addEventListener('resize', this.updateSheetViewport);
    window.visualViewport?.addEventListener('scroll', this.updateSheetViewport);
    window.addEventListener('resize', this.updateSheetViewport);
    window.addEventListener('hashchange', () => this.handleHashChange());
    this.bookIndex = __BOOK_INDEX__;
    if (!this.handleHashChange()) void this.selectStretch(this.activeSlug);
    void this.prepareStage(model, engine);
    if (!this.mobileMedia.matches || this.mobilePanel === 'directory') this.buildSidebarList();
  }

  private async prepareStage(model = fetchModelBytes(SurfaceParser), engine = import('./engine/Stage3D')): Promise<void> {
    const request = ++this.stageRequest;
    this.stage3D?.dispose();
    this.stage3D = undefined;
    this.setStageState('loading');
    try {
      const { Stage3D } = await engine;
      if (document.readyState === 'interactive' && !document.hidden) await yieldDuringLoad();
      if (request !== this.stageRequest) return;
      const stage = new Stage3D(
        document.getElementById('stage3d-canvas')!,
        document.getElementById('stage3d-overlays')!,
        {
          model,
          mobile: this.mobileMedia.matches,
          onFirstFrame: () => this.setStageState('ready'),
          onContextLost: () => this.setStageState('unavailable'),
          onContextRestored: () => this.setStageState('loading'),
          onRenderError: (error) => this.reportStageError(error),
          onAnatomyChange: (mode, state) => this.renderAnatomyState(mode, state),
        }
      );
      this.stage3D = stage;
      stage.onTelemetry = (t) => this.handleTelemetry(t);
      stage.setPlaying(this.playing);
      if (this.active3DSpec) stage.loadStretch(this.active3DSpec, this.phase, this.mistakeMode);
      if (this.selectedCamera === -1) {
        stage.fitFullBody(true);
      } else if (this.selectedCamera !== undefined) {
        const camera = this.active3DSpec?.cameras[this.selectedCamera];
        if (camera) stage.setCameraPreset(camera, true);
      }
      this.syncCameraSelectionFromStage();
      stage.setSpeed(SPEEDS[this.speedIndex]);
      if (this.anatomyMode !== 'skin') stage.setAnatomyMode(this.anatomyMode);
      stage.setShowLabels(this.labelsVisible);
      this.syncPlaybackSuspension();
    } catch (error) {
      this.reportStageError(error);
    }
  }

  private reportStageError(error: unknown): void {
    console.error('无法显示 3D 模型', error);
    this.stage3D?.dispose();
    this.stage3D = undefined;
    this.setStageState('unavailable');
  }

  private setStageState(state: StageState, message?: string): void {
    this.rendererState = state;
    this.renderStageState(message);
  }

  // Region data and WebGL recover independently. Loading a chapter cannot
  // restore a lost context, and a late first frame cannot fix missing cues.
  private renderStageState(message?: string): void {
    const state = this.retrySelection ? 'unavailable' : this.rendererState;
    if (this.retrySelection) message = '动作加载失败，请重试。';
    const hasSteps = !!this.active3DSpec && (!this.pendingSlug || this.pendingSlug === this.activeSlug);
    this.stageState = state;
    this.stageEl.dataset.stageState = state;
    this.stageStatusEl.hidden = state === 'ready';
    document.getElementById('stage-status-message')!.textContent =
      message ?? (state === 'loading' ? '正在准备 3D 视图…' : '当前无法显示 3D 模型。');
    document.getElementById('stage-status-actions')!.hidden = state !== 'unavailable';
    document.getElementById('btn-fallback-steps')!.hidden = !hasSteps;
    this.shellEl.querySelector<HTMLElement>('.inspector-scroll')!.hidden = state === 'unavailable' && !hasSteps;
    this.shellEl.querySelectorAll<HTMLButtonElement>('[data-needs-index]').forEach((btn) => {
      btn.disabled = !this.bookIndex;
    });
    this.shellEl.querySelectorAll<HTMLButtonElement>('[data-needs-steps]').forEach((btn) => {
      btn.disabled = !hasSteps;
    });
    this.shellEl.querySelectorAll<HTMLButtonElement>('[data-needs-stage]').forEach((btn) => {
      btn.disabled = state !== 'ready';
    });
  }

  private buildShell(): void {
    const app = document.getElementById('app')!;
    app.innerHTML = `
      <div class="app-shell">
        <header class="top-bar">
          <div class="brand-group">
            <button type="button" class="icon-btn active desktop-only" id="btn-toggle-left" aria-controls="nav-sidebar" aria-expanded="true">${icon('menu')} 动作目录</button>
            <span class="brand-title desktop-only">精准拉伸 · 3D 动态人体解剖伴读系统</span>
            <span class="brand-title mobile-only">精准拉伸</span>
            <span class="brand-badge desktop-only">40 个拉伸动作 · 14 套疼痛处方</span>
          </div>

          <div class="top-controls">
            <button type="button" class="icon-btn desktop-only" id="btn-prev-stretch" data-needs-index>${icon('previous')} 上一动作</button>
            <button type="button" class="icon-btn desktop-only" id="btn-next-stretch" data-needs-index>下一动作 ${icon('next')}</button>
            <button type="button" class="icon-btn active desktop-only" id="btn-toggle-right" aria-controls="inspector-sidebar" aria-expanded="true">${icon('steps')} 步骤面板</button>
            <button type="button" class="icon-btn" id="btn-copy-link" data-needs-index><span class="desktop-only" aria-hidden="true">${icon('link')} </span><span id="share-label">分享</span></button>
            <button type="button" class="icon-btn" id="btn-open-copyright" aria-label="版权说明"><span class="desktop-only">版权说明</span><span class="mobile-only" aria-hidden="true">···</span></button>
          </div>
        </header>

        <main class="workspace" id="workspace">
          <!-- Column 1: Left Directory Sidebar -->
          <aside class="nav-sidebar" id="nav-sidebar">
            <div class="sidebar-top">
              <div class="sidebar-tabs">
                <button type="button" class="sidebar-tab active" id="tab-stretches" aria-pressed="true">${icon('stretch')} 40 个拉伸动作</button>
                <button type="button" class="sidebar-tab" id="tab-pains" aria-pressed="false">${icon('aid')} 14 套疼痛处方</button>
              </div>
              <input
                type="search"
                id="sidebar-search"
                class="search-input"
                aria-label="搜索动作或疼痛处方"
                placeholder="肌肉、英文、#09 或 p.44"
                enterkeyhint="go"
                aria-controls="sidebar-list"
                aria-keyshortcuts="/"
              />
              <button type="button" class="icon-btn mobile-only" id="btn-mobile-clear-pain" hidden>退出当前处方</button>
            </div>
            <div class="sidebar-list" id="sidebar-list"></div>
          </aside>

          <!-- Column 2: Full-Height 3D Anatomical Stage (100% vertical height!) -->
          <section class="stage-column" id="stage-column" aria-label="3D 动作示范" data-anatomy-mode="skin" data-anatomy-state="ready">
            <div class="mobile-action-nav mobile-only">
              <button type="button" class="icon-btn" id="btn-mobile-prev" aria-label="上一个动作" data-needs-index>‹</button>
              <div class="mobile-action-title">
                <strong id="mobile-action-name">拉伸动作</strong>
                <small id="mobile-action-number"></small>
                <button type="button" class="mobile-mode-badge" id="mobile-mode-badge" title="点击切回正确动作示范" hidden>${icon('close')} 代偿 · 切回正确</button>
              </div>
              <button type="button" class="icon-btn" id="btn-mobile-next" aria-label="下一个动作" data-needs-index>›</button>
            </div>
            <div class="mobile-stage-toolbar mobile-only">
              <button type="button" class="icon-btn" id="btn-mobile-directory" aria-label="动作目录" aria-haspopup="dialog" aria-controls="mobile-sheet" data-needs-index><span class="toolbar-long">动作</span>目录</button>
              <div class="mobile-layer-slot"></div>
              <button type="button" class="icon-btn" id="btn-mobile-fit" aria-label="完整显示全身" data-needs-stage>${icon('center')} 全身</button>
              <button type="button" class="icon-btn" id="btn-mobile-view" aria-haspopup="dialog" aria-controls="mobile-sheet" data-needs-stage>视角</button>
            </div>
            <div class="active-pain-hud" id="active-pain-hud" style="display:none;"></div>
            <div class="viewport-wrap">
              <div class="canvas-mount" id="stage3d-canvas"></div>
              <div class="overlay-mount" id="stage3d-overlays"></div>

              <div class="viewport-hud-top" id="view-controls">
                <div class="cam-presets" id="cam-presets"></div>
                <div class="view-toggles">
                  <div id="anatomy-modes" role="group" aria-label="人体视图">
                    <button type="button" data-anatomy="skin" id="btn-view-skin" aria-pressed="true" title="体表与目标肌束" data-needs-stage>体表</button>
                    <button type="button" data-anatomy="muscle" id="btn-view-muscle" aria-pressed="false" title="全身肌肉与目标肌群" data-needs-stage>肌肉</button>
                    <button type="button" data-anatomy="skeleton" id="btn-toggle-xray" aria-pressed="false" title="骨骼、肌束起止点与相关神经" data-needs-stage>骨骼</button>
                  </div>
                  <button type="button" class="hud-chip desktop-only" id="btn-fit-body" title="自动居中完整显示全身模型（或双击画面）" data-needs-stage>${icon('center')} <span class="toolbar-long">完整</span>居中</button>
                  <button type="button" class="hud-chip active" id="btn-toggle-labels" data-needs-stage>${icon('tag')} <span class="toolbar-long">解剖</span>标签</button>
                </div>
                <p class="mobile-view-help mobile-only">单指旋转 · 双指捏合缩放 · 双指同向滑动平移</p>
              </div>
              <div id="anatomy-status" hidden>
                <span role="status"></span>
                <button type="button" class="icon-btn" id="btn-retry-anatomy" hidden>重试</button>
              </div>
              <div class="stage-status" id="stage-status">
                <p id="stage-status-message" role="status">正在加载动作目录…</p>
                <div class="stage-status-actions" id="stage-status-actions" hidden>
                  <button type="button" class="btn-primary" id="btn-retry-stage">重试</button>
                  <button type="button" class="icon-btn" id="btn-fallback-steps" hidden>查看步骤</button>
                </div>
              </div>
            </div>
            <div class="stage-cue" id="stage-cue"></div>
            <div class="viewport-hud-bottom">
              <button type="button" class="hud-play-btn" id="btn-play-pause" title="播放或暂停（K）" aria-keyshortcuts="k" data-needs-stage>${icon('pause')}暂停</button>
              <div class="hud-mini-steps" id="hud-mini-steps" role="group" aria-label="动作阶段">
                ${PHASES.map((_, idx) => `<button type="button" class="hud-step-pill" data-hud-step="${idx}" data-needs-stage><span class="desktop-only">S${idx + 1}</span><span class="mobile-only hud-step-mobile-label">${idx + 1} ${SHORT_PHASES[idx]}</span><span class="hud-step-bar mobile-only" aria-hidden="true"></span></button>`).join('')}
              </div>
              <button type="button" class="hud-chip" id="btn-speed" aria-label="播放倍速 1.0 倍" data-needs-stage>1.0×</button>
              <div class="hud-strain-inline" title="数值为模型中目标肌束平均路径长度相对定姿的变化，进度条以加深姿势为满格。仅供观察，请勿追求数值。">
                <div class="meter-track"><div class="meter-fill" id="strain-fill"></div></div>
                <strong id="strain-text" style="font-size:11px;">—</strong>
              </div>
              <button type="button" class="icon-btn mobile-only" id="btn-mobile-steps" aria-haspopup="dialog" aria-controls="mobile-sheet" data-needs-steps>步骤</button>
            </div>
          </section>

          <!-- Column 3: Right Step-by-Step PNF & Anatomy Inspector Sidebar -->
          <aside class="inspector-sidebar" id="inspector-sidebar">
            <div class="inspector-header">
              <div>
                <div class="coach-eyebrow" id="coach-eyebrow"></div>
                <div class="coach-title" id="coach-title">动作步骤</div>
              </div>

              <div class="mode-compare-toggle">
                <button type="button" class="compare-btn active-correct" id="btn-mode-correct" data-needs-steps>${icon('check')} 正确动作示范</button>
                <button type="button" class="compare-btn" id="btn-mode-mistake" data-needs-steps>${icon('close')} 常见错误代偿</button>
              </div>
            </div>

            <div class="inspector-scroll">
              <div class="mistake-alert-card" id="mistake-alert-card" style="display:none;">
                <div class="mistake-alert-title" id="mistake-alert-title"></div>
                <div class="mistake-alert-desc" id="mistake-alert-desc"></div>
                <button type="button" class="icon-btn mobile-mistake-view mobile-only" id="btn-view-mistake-3d" data-needs-stage>在 3D 中查看此错误代偿</button>
              </div>

              <div class="section-label-row">
                <span class="desktop-only">点击步骤演示动作，暂停时只演示所选一步</span>
                <span class="mobile-only">PNF 四阶段 · 点开查看要领</span>
              </div>

              <div class="pnf-vertical-timeline" id="pnf-vertical-timeline">
                ${PHASES
                  .map(
                    (_, idx) => `
                  <div class="v-step-card" data-step-idx="${idx}">
                    <button type="button" class="v-step-header" aria-controls="step-detail-${idx}" aria-expanded="false">
                      <span class="v-step-badge-group">
                        <span class="v-step-num">STEP ${idx + 1}</span>
                        <span class="v-step-title">--</span>
                      </span>
                      <span class="v-step-timer">--s</span>
                    </button>
                    <div class="v-step-detail" id="step-detail-${idx}">
                      <div class="v-step-cue"></div>
                      <div class="v-step-tip"></div>
                    </div>
                    <button type="button" class="icon-btn mobile-step-view mobile-only" data-needs-stage>演示此步</button>
                    <div class="v-step-progress"></div>
                  </div>`
                  )
                  .join('')}
              </div>

              <div class="info-card" id="safety-card"></div>
              <div class="info-card" id="anatomy-card"></div>
            </div>
          </aside>
        </main>

        <footer class="app-footer">
          <span>拖拽旋转 · 滚轮缩放 · 右键平移 · 双击居中<span class="keyboard-help">　/ 搜索 · ← → 切动作 · 1–4 选步骤 · K 播放或暂停</span></span>
          <span>
            非官方 3D 运动解剖伴读工具（不含原书文本与插图） · 原著 Kristian Berg & Human Kinetics ·
            <button type="button" class="footer-link" id="btn-footer-copyright">版权与免责声明</button>
          </span>
        </footer>

        <dialog id="mobile-sheet" class="mobile-sheet" aria-labelledby="mobile-sheet-title">
          <div class="mobile-sheet-inner">
            <div class="mobile-sheet-header">
              <h2 id="mobile-sheet-title"></h2>
              <button type="button" class="icon-btn" id="btn-close-sheet">关闭</button>
            </div>
            <div class="mobile-sheet-body"></div>
          </div>
        </dialog>

        <dialog class="share-fallback modal-card" id="share-fallback" aria-labelledby="share-title">
          <h2 id="share-title">分享当前动作</h2>
          <p>长按链接即可复制。</p>
          <input type="url" readonly aria-label="当前动作链接" class="search-input" />
          <form method="dialog"><button type="submit" class="icon-btn">关闭</button></form>
        </dialog>

        <dialog class="modal-backdrop" id="copyright-modal" aria-labelledby="copyright-title">
          <div class="modal-card">
            <h2 id="copyright-title">关于本项目 · 版权与医疗免责声明</h2>
            <ul>
              <li>本系统提供三维人体、肌束和动作演示，帮助读者对照《精准拉伸》（<em>Prescriptive Stretching</em>, Kristian Berg / Human Kinetics, 2011）理解解剖位置与 PNF 发力节奏。<strong>应用不包含原书 PDF、插图或原文。</strong></li>
              <li><strong>开源代码许可：</strong>本仓库中的 Three.js 参数化人体运动学与肌束引擎源代码基于 MIT License 开源。</li>
              <li>人体体表网格基于 <strong>MakeHuman 的 CC0 1.0 核心模型</strong>制作。</li>
              <li>肌肉与骨骼模型改编自 Z-Anatomy（CC BY-SA 4.0）及 BodyParts3D © The Database Center for Life Science（CC BY 4.0）。<a href="./anatomy/LICENSE.md" target="_blank" rel="noopener">模型署名与授权详情</a></li>
              <li><strong>非医疗建议声明：</strong>三维动画、角度区间与要点提示仅供运动解剖学习交流，不构成亦不替代临床医疗诊断、物理治疗评估或康复处方。练习中一旦出现关节刺痛、头晕或放射麻木，请立即停止并咨询专业医师或物理治疗师。</li>
            </ul>
            <div style="text-align:right;">
              <button type="button" class="btn-primary" id="btn-close-copyright">我知道了</button>
            </div>
          </div>
        </dialog>
      </div>
    `;

    this.shellEl = app.querySelector('.app-shell')!;
    this.workspaceEl = document.getElementById('workspace')!;
    this.stageEl = document.getElementById('stage-column')!;
    this.sheetEl = document.getElementById('mobile-sheet') as HTMLDialogElement;
    this.stageStatusEl = document.getElementById('stage-status')!;
    this.sidebarListEl = document.getElementById('sidebar-list')!;
    this.tabStretchesBtn = document.getElementById('tab-stretches') as HTMLButtonElement;
    this.tabPainsBtn = document.getElementById('tab-pains') as HTMLButtonElement;
    this.searchInputEl = document.getElementById('sidebar-search') as HTMLInputElement;
    this.coachEyebrowEl = document.getElementById('coach-eyebrow')!;
    this.coachTitleEl = document.getElementById('coach-title')!;
    this.painHudEl = document.getElementById('active-pain-hud')!;
    this.camPresetsEl = document.getElementById('cam-presets')!;
    this.strainFillEl = document.getElementById('strain-fill')!;
    this.strainTextEl = document.getElementById('strain-text')!;
    this.hudPlayBtnEl = document.getElementById('btn-play-pause') as HTMLButtonElement;
    this.speedBtnEl = document.getElementById('btn-speed') as HTMLButtonElement;
    this.mistakeAlertEl = document.getElementById('mistake-alert-card')!;
    this.mistakeTitleEl = document.getElementById('mistake-alert-title')!;
    this.mistakeDescEl = document.getElementById('mistake-alert-desc')!;
    this.btnCorrectEl = document.getElementById('btn-mode-correct') as HTMLButtonElement;
    this.btnMistakeEl = document.getElementById('btn-mode-mistake') as HTMLButtonElement;
    this.anatomyCardEl = document.getElementById('anatomy-card')!;
    this.safetyCardEl = document.getElementById('safety-card')!;

    this.bindEvents();
  }

  private toggleLeftSidebar(forceCollapse?: boolean): void {
    this.leftCollapsed = forceCollapse ?? !this.leftCollapsed;
    this.workspaceEl.classList.toggle('left-collapsed', this.leftCollapsed);
    const button = document.getElementById('btn-toggle-left')!;
    button.classList.toggle('active', !this.leftCollapsed);
    button.setAttribute('aria-expanded', String(!this.leftCollapsed));
  }

  private toggleRightSidebar(forceCollapse?: boolean): void {
    this.rightCollapsed = forceCollapse ?? !this.rightCollapsed;
    this.workspaceEl.classList.toggle('right-collapsed', this.rightCollapsed);
    const button = document.getElementById('btn-toggle-right')!;
    button.classList.toggle('active', !this.rightCollapsed);
    button.setAttribute('aria-expanded', String(!this.rightCollapsed));
  }

  private get labelsVisible(): boolean {
    if (this.labelPreference !== undefined) return this.labelPreference;
    return !this.mobileMedia.matches || this.mistakeMode;
  }

  private applyLayout(): void {
    const mobile = this.mobileMedia.matches;
    this.shellEl.classList.toggle('is-mobile', mobile);
    if (!mobile) {
      this.closeMobilePanel(false);
      if (!this.sidebarGroups.length) this.buildSidebarList();
    }
    const slot = this.shellEl.querySelector(mobile ? '.mobile-layer-slot' : '.view-toggles')!;
    const modes = document.getElementById('anatomy-modes')!;
    if (modes.parentElement !== slot) slot.prepend(modes);
    this.stage3D?.setMobile(mobile);
    this.syncViewToggles();
    this.syncCameraSelectionFromStage();
    this.updateSheetViewport();
    this.renderPlayback();
    if (!mobile && this.telemetry) this.renderStrain(this.telemetry);
  }

  private updateSheetViewport = (): void => {
    // The hidden sheet has no layout. Reading viewport.height here can
    // otherwise force the entire mobile shell to lay out during startup.
    if (!this.mobilePanel) return;
    const viewport = window.visualViewport;
    if (!viewport || !this.mobileMedia.matches) return;
    this.sheetEl.style.setProperty('--sheet-visible-height', `${viewport.height}px`);
    this.sheetEl.style.setProperty(
      '--sheet-keyboard-inset',
      `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`
    );
  };

  private openMobilePanel(panel: MobilePanel, trigger: HTMLElement): void {
    if (!this.mobileMedia.matches || (panel === 'view' ? this.stageState !== 'ready' : !this.bookIndex)) return;
    if (this.mobilePanel === panel) return;
    if (panel === 'directory' && !this.sidebarGroups.length) this.buildSidebarList();
    this.closeMobilePanel(false);
    const panels: Record<MobilePanel, [string, string]> = {
      directory: ['nav-sidebar', '动作目录'],
      steps: ['inspector-sidebar', '动作步骤'],
      view: ['view-controls', '视角与显示'],
    };
    const [id, title] = panels[panel];
    const content = document.getElementById(id)!;
    const anchor = document.createComment('mobile sheet home');
    content.before(anchor);
    this.sheetEl.querySelector('.mobile-sheet-body')!.append(content);
    this.panelHome = { content, anchor };
    this.mobilePanel = panel;
    this.panelTrigger = trigger;
    this.sheetEl.dataset.panel = panel;
    this.sheetEl.querySelector('#mobile-sheet-title')!.textContent = title;
    this.updateSheetViewport();
    if (panel === 'steps') {
      this.expandedPhase = this.phase;
      this.renderPlayback();
      content.querySelector('.inspector-scroll')?.scrollTo(0, 0);
    } else if (panel === 'view') {
      this.syncCameraSelectionFromStage();
    }
    this.sheetEl.showModal();
    this.syncPlaybackSuspension();
    if (panel === 'directory') {
      requestAnimationFrame(() => {
        content
          .querySelector<HTMLElement>('.stretch-item-btn.active, .pain-card.active')
          ?.scrollIntoView({ block: 'center' });
      });
    }
  }

  private restoreMobilePanelDom(): void {
    if (this.panelHome) {
      this.panelHome.anchor.replaceWith(this.panelHome.content);
      this.panelHome = undefined;
    }
    this.mobilePanel = undefined;
    this.syncPlaybackSuspension();
  }

  private syncPlaybackSuspension(): void {
    this.stage3D?.setPlaybackSuspended(!!this.retrySelection ||
      (this.mobilePanel !== 'view' && !!this.shellEl.querySelector('dialog[open]')));
  }

  private closeMobilePanel(restoreFocus = true): void {
    if (!this.mobilePanel && !this.sheetEl.open) return;
    const trigger = this.panelTrigger;
    this.panelTrigger = undefined;
    if (this.sheetEl.open) this.sheetEl.close();
    this.restoreMobilePanelDom();
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  private syncViewToggles(): void {
    const button = document.getElementById('btn-toggle-labels')!;
    button.classList.toggle('active', this.labelsVisible);
    button.setAttribute('aria-pressed', String(this.labelsVisible));
    this.stage3D?.setShowLabels(this.labelsVisible);
  }

  private renderAnatomyState(mode: AnatomyMode, state: AnatomyState): void {
    this.anatomyMode = mode;
    const visible = state === 'fallback' && mode === 'muscle' ? 'skin' : mode;
    this.stageEl.dataset.anatomyMode = visible;
    this.stageEl.dataset.anatomyState = state;
    const modes = document.getElementById('anatomy-modes')!;
    modes.setAttribute('aria-busy', String(state === 'loading'));
    for (const button of modes.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.anatomy === visible));
    }
    const notice = document.getElementById('anatomy-status')!;
    notice.hidden = state === 'ready';
    notice.querySelector('span')!.textContent = state === 'ready' ? ''
      : state === 'loading' ? `正在加载${mode === 'muscle' ? '肌肉' : '骨骼'}…`
      : mode === 'muscle' ? '肌肉加载失败，已显示体表' : '骨骼加载失败，已显示简化骨架';
    document.getElementById('btn-retry-anatomy')!.hidden = state !== 'fallback';
  }

  private syncUrlHash(): void {
    const params = new URLSearchParams();
    params.set('stretch', this.activeSlug);
    if (!this.playing) params.set('phase', this.phase);
    if (this.mistakeMode) params.set('mode', 'mistake');
    const nextHash = `#${params.toString()}`;
    if (window.location.hash !== nextHash) {
      history.replaceState(null, '', nextHash);
    }
  }

  private jumpToPhase(phase: PnfPhaseId): void {
    this.phase = phase;
    this.telemetry = undefined;
    this.expandedPhase = phase;
    this.setMistakeMode(false, false);
    this.stage3D?.setPhase(phase);
    if (this.stage3D) this.playing = true;
    this.renderPlayback();
    this.syncUrlHash();
  }

  private handleShortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
      event.shiftKey || !this.bookIndex || this.shellEl.querySelector('dialog[open]')) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
    const key = event.key;
    if (key === '/') {
      if (this.mobileMedia.matches) this.openMobilePanel('directory', document.getElementById('btn-mobile-directory')!);
      else this.toggleLeftSidebar(false);
      this.searchInputEl.select();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (!event.repeat) this.stepStretch(key === 'ArrowLeft' ? -1 : 1);
    } else if (this.stageState === 'ready' && /^[1-4]$/.test(key)) {
      if (!event.repeat) this.hudStepPills[Number(key) - 1].click();
    } else if (this.stageState === 'ready' && (key.toLowerCase() === 'k' ||
      (key === ' ' && !(target instanceof HTMLElement && target.closest('button, a'))))) {
      if (!event.repeat) this.hudPlayBtnEl.click();
    } else return;
    event.preventDefault();
  }

  private bindEvents(): void {
    const onClick = (id: string, listener: (event: MouseEvent) => void) => {
      document.getElementById(id)!.addEventListener('click', listener);
    };
    document.addEventListener('keydown', e => this.handleShortcut(e));
    onClick('btn-toggle-left', () => this.toggleLeftSidebar());
    onClick('btn-toggle-right', () => this.toggleRightSidebar());
    const fit = () => {
      this.selectedCamera = -1;
      this.syncCameraSelection(-1);
      this.stage3D?.fitFullBody(false);
    };
    onClick('btn-fit-body', fit);
    onClick('btn-mobile-fit', fit);
    onClick('btn-mobile-directory', (e) => this.openMobilePanel('directory', e.currentTarget as HTMLElement));
    onClick('btn-mobile-steps', (e) => this.openMobilePanel('steps', e.currentTarget as HTMLElement));
    onClick('btn-mobile-view', (e) => this.openMobilePanel('view', e.currentTarget as HTMLElement));
    onClick('btn-close-sheet', () => this.closeMobilePanel());
    onClick('btn-mobile-clear-pain', () => this.clearPainProgram());
    this.sheetEl.addEventListener('close', () => {
      // A previous dialog's close event may arrive after a different panel opened.
      if (!this.sheetEl.open && this.mobilePanel) this.restoreMobilePanelDom();
    });
    this.sheetEl.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.closeMobilePanel();
    });
    this.sheetEl.addEventListener('click', (event) => {
      if (event.target === this.sheetEl) this.closeMobilePanel();
    });
    onClick('btn-retry-stage', () => {
      if (this.retrySelection) void this.retrySelection();
      else void this.prepareStage();
    });
    onClick('btn-fallback-steps', (e) => {
      if (this.mobileMedia.matches) this.openMobilePanel('steps', e.currentTarget as HTMLElement);
      else {
        this.toggleRightSidebar(false);
        this.btnCorrectEl.focus();
      }
    });

    this.tabStretchesBtn.addEventListener('click', () => this.switchTab('stretches'));
    this.tabPainsBtn.addEventListener('click', () => this.switchTab('pains'));
    this.searchInputEl.addEventListener('input', () => this.filterSidebarList());
    this.searchInputEl.addEventListener('keydown', event => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'ArrowDown')) return;
      const result = this.sidebarListEl.querySelector<HTMLElement>('div:not([hidden]) > [data-search]:not([hidden])');
      if (!result) return;
      event.preventDefault();
      const button = result.querySelector('button') ?? result;
      button.focus();
      if (event.key === 'Enter') button.click();
    });

    onClick('btn-prev-stretch', () => this.stepStretch(-1));
    onClick('btn-next-stretch', () => this.stepStretch(1));
    onClick('btn-mobile-prev', () => this.stepStretch(-1));
    onClick('btn-mobile-next', () => this.stepStretch(1));

    const copyBtn = document.getElementById('btn-copy-link')!;
    const shareLabel = document.getElementById('share-label')!;
    copyBtn.addEventListener('click', async () => {
      const url = window.location.href;
      try {
        await navigator.clipboard.writeText(url);
        shareLabel.textContent = '已复制';
        setTimeout(() => {
          shareLabel.textContent = '分享';
        }, 1800);
      } catch {
        const dialog = document.getElementById('share-fallback') as HTMLDialogElement;
        const input = dialog.querySelector('input')!;
        input.value = url;
        if (!dialog.open) dialog.showModal();
        this.syncPlaybackSuspension();
        input.focus();
        input.select();
      }
    });

    this.btnCorrectEl.addEventListener('click', () => {
      this.setMistakeMode(false);
    });
    this.btnMistakeEl.addEventListener('click', () => {
      this.setMistakeMode(true);
      if (this.mobilePanel === 'steps') {
        this.sheetEl.querySelector('.inspector-scroll')?.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
    onClick('btn-view-mistake-3d', () => this.closeMobilePanel());
    onClick('mobile-mode-badge', () => this.setMistakeMode(false));

    for (const mode of ['skin', 'muscle', 'skeleton'] as const) {
      this.shellEl.querySelector(`[data-anatomy="${mode}"]`)!.addEventListener('click', () => {
        if (mode !== this.anatomyMode || this.stageEl.dataset.anatomyState === 'fallback') this.stage3D?.setAnatomyMode(mode);
      });
    }
    onClick('btn-retry-anatomy', () => this.stage3D?.setAnatomyMode(this.anatomyMode));
    onClick('btn-toggle-labels', () => {
      this.labelPreference = !this.labelsVisible;
      this.syncViewToggles();
    });

    // Vertical Step Cards in Right Dock
    document.querySelectorAll('.v-step-card').forEach((el, idx) => {
      const card = el as HTMLDivElement;
      this.vStepCards.push(card);
      const header = card.querySelector('button.v-step-header') as HTMLButtonElement;
      this.vStepHeaders.push(header);
      this.vStepTitles.push(card.querySelector('.v-step-title') as HTMLElement);
      this.vStepTimers.push(card.querySelector('.v-step-timer') as HTMLElement);
      this.vStepCues.push(card.querySelector('.v-step-cue') as HTMLElement);
      this.vStepTips.push(card.querySelector('.v-step-tip') as HTMLElement);
      this.vStepBars.push(card.querySelector('.v-step-progress') as HTMLElement);
      card.addEventListener('click', () => {
        if (!this.mobileMedia.matches && this.bookIndex) this.jumpToPhase(PHASES[idx]);
      });
      header.addEventListener('click', () => {
        if (!this.mobileMedia.matches) return;
        this.expandedPhase = PHASES[idx];
        this.renderPlayback();
      });
      card.querySelector('.mobile-step-view')!.addEventListener('click', () => {
        this.jumpToPhase(PHASES[idx]);
        this.closeMobilePanel();
      });
    });

    // Mini HUD Step Pills in Bottom Floating Bar
    document.querySelectorAll('.hud-step-pill').forEach((el, idx) => {
      const pill = el as HTMLButtonElement;
      this.hudStepPills.push(pill);
      this.hudStepMobileLabels.push(pill.querySelector('.hud-step-mobile-label') as HTMLElement);
      this.hudStepBars.push(pill.querySelector('.hud-step-bar') as HTMLElement);
      pill.addEventListener('click', () => this.jumpToPhase(PHASES[idx]));
    });

    this.hudPlayBtnEl.addEventListener('click', () => {
      this.playing = !this.playing;
      this.stage3D?.setPlaying(this.playing);
      this.renderPlayback();
      this.syncUrlHash();
    });

    this.speedBtnEl.addEventListener('click', () => {
      this.speedIndex = (this.speedIndex + 1) % SPEEDS.length;
      const speed = SPEEDS[this.speedIndex];
      this.stage3D?.setSpeed(speed);
      this.speedBtnEl.textContent = `${speed.toFixed(1)}×`;
      this.speedBtnEl.setAttribute('aria-label', `播放倍速 ${speed.toFixed(1)} 倍`);
    });

    const modal = document.getElementById('copyright-modal') as HTMLDialogElement;
    const openCopyright = () => {
      modal.showModal();
      this.syncPlaybackSuspension();
    };
    onClick('btn-open-copyright', openCopyright);
    onClick('btn-footer-copyright', openCopyright);
    onClick('btn-close-copyright', () => modal.close());
    modal.addEventListener('close', () => this.syncPlaybackSuspension());
    document.getElementById('share-fallback')!.addEventListener('close', () => this.syncPlaybackSuspension());
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.close();
    });
  }

  private switchTab(tab: SidebarTab): void {
    if (this.sidebarTab === tab) return;
    this.sidebarTab = tab;
    const stretches = tab === 'stretches';
    this.tabStretchesBtn.classList.toggle('active', stretches);
    this.tabPainsBtn.classList.toggle('active', !stretches);
    this.tabStretchesBtn.setAttribute('aria-pressed', String(stretches));
    this.tabPainsBtn.setAttribute('aria-pressed', String(!stretches));
    this.searchInputEl.placeholder = stretches ? '肌肉、英文、#09 或 p.44' : '症状、英文或页码…';
    this.searchInputEl.value = this.searchQueries[tab];
    this.buildSidebarList();
    this.revealSelection();
  }

  private buildSidebarList(): void {
    const bookIndex = this.bookIndex;
    if (!bookIndex) return;
    const list = document.createDocumentFragment();
    if (this.sidebarTab === 'stretches') {
      for (const reg of bookIndex.regions) {
        const items = bookIndex.stretches.filter(s => s.regionId === reg.id);
        if (items.length === 0) continue;

        const sec = document.createElement('div');
        const h = document.createElement('div');
        h.className = 'region-group-title';
        h.textContent = reg.name;
        sec.appendChild(h);

        for (const s of items) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `stretch-item-btn ${s.slug === this.activeSlug ? 'active' : ''}`;
          if (s.slug === this.activeSlug) btn.setAttribute('aria-current', 'true');
          btn.dataset.slug = s.slug;
          btn.dataset.order = String(s.order);
          btn.dataset.page = s.printedPage;
          // The index points at anatomy. Technique instructions often start one or two pages later.
          const next = bookIndex.stretches[s.order];
          const lastPage = next ? Number(next.printedPage) - 1 : LAST_STRETCH_PAGE;
          const pages = Array.from({ length: lastPage - Number(s.printedPage) + 1 }, (_, i) => Number(s.printedPage) + i);
          btn.dataset.lastPage = String(lastPage);
          btn.dataset.search = [s.chinese, s.english, ...(s.aliases ?? []), s.slug, ...pages, String(s.order).padStart(2, '0')]
            .join(' ').normalize('NFKC').toLowerCase();
          btn.title = `${s.chinese} · ${s.english} · p.${s.printedPage}–${lastPage}`;
          btn.innerHTML = `
            <span class="stretch-item-main">
              <span class="stretch-num">#${String(s.order).padStart(2, '0')}</span>
              <span class="stretch-zh">${s.chinese}</span>
            </span>
            <span class="page-pill">p.${s.printedPage}</span>
          `;
          btn.addEventListener('click', () => {
            this.selectStretch(s.slug);
            this.closeMobilePanel();
          });
          sec.appendChild(btn);
        }
        list.appendChild(sec);
      }
    } else {
      this.buildPainCards(bookIndex, list);
    }
    const message = document.createElement('p');
    message.className = 'sidebar-empty';
    message.setAttribute('role', 'status');
    message.textContent = '没有找到匹配项，试试其他关键词。';
    list.appendChild(message);
    const replacing = this.sidebarGroups.length !== 0;
    this.sidebarListEl.replaceChildren(list);
    this.sidebarGroups = Array.from(this.sidebarListEl.querySelectorAll<HTMLElement>(':scope > div'), section => ({
      section, rows: Array.from(section.querySelectorAll<HTMLElement>('[data-search]')),
    }));
    this.filterSidebarList(replacing);
  }

  private buildPainCards(bookIndex: BookIndexData, list: DocumentFragment): void {
    const groups: { key: 'waking' | 'program'; title: string }[] = [
      { key: 'waking', title: '一、晨起常见疼痛（原书 p.119–120）' },
      { key: 'program', title: '二、专项部位疼痛方案（原书 p.121–131）' },
    ];

    for (const grp of groups) {
      const entries = bookIndex.painPrograms
        .map((p, idx) => ({ p, idx }))
        .filter(({ p }) => p.category === grp.key);
      if (entries.length === 0) continue;

      const sec = document.createElement('div');
      const h = document.createElement('div');
      h.className = 'region-group-title';
      h.textContent = grp.title;
      sec.appendChild(h);

      for (const { p, idx } of entries) {
        const card = document.createElement('div');
        card.className = `pain-card ${idx === this.activePainIndex ? 'active' : ''}`;
        card.dataset.program = String(idx);
        card.dataset.page = p.printedPage;
        card.dataset.search = [p.chinese, p.english, p.tip, p.printedPage].join(' ').normalize('NFKC').toLowerCase();
        const chips = p.recommendedStretches
          .map((sl) => {
            const st = bookIndex.stretches.find((x) => x.slug === sl);
            if (!st) return '';
            return `<button type="button" class="pain-chip ${sl === this.activeSlug ? 'active' : ''}" aria-current="${sl === this.activeSlug}" data-pain-slug="${sl}" data-pain-idx="${idx}">${st.chinese}</button>`;
          })
          .join('');

        card.innerHTML = `
          <button type="button" class="pain-card-head" aria-pressed="${idx === this.activePainIndex}">
            <span class="pain-card-title">${p.chinese}</span>
            <span class="page-pill">p.${p.printedPage}</span>
          </button>
          <div class="pain-card-tip">${p.tip}</div>
          <div class="pain-card-chips">${chips}</div>
        `;

        card.addEventListener('click', (ev) => {
          const target = ev.target as HTMLElement;
          this.activePainIndex = idx;
          const slug = target.dataset.painSlug ?? p.recommendedStretches[0];
          if (slug) {
            void this.selectStretch(slug);
            this.closeMobilePanel();
          } else {
            this.renderPainHud();
            this.syncSidebarSelection();
          }
        });
        sec.appendChild(card);
      }
      list.appendChild(sec);
    }
  }

  private filterSidebarList(resetScroll = true): void {
    const input = this.searchInputEl.value;
    this.searchQueries[this.sidebarTab] = input;
    const query = input.normalize('NFKC').trim().toLowerCase();
    const order = Number(/^#\s*(\d+)$/.exec(query)?.[1]);
    const page = Number(/^(?:p\.?\s*|第\s*)(\d+)\s*页?$/.exec(query)?.[1] ?? /^(\d+)\s*页$/.exec(query)?.[1]);
    const words = query.split(/\s+/);
    const matches = (item: HTMLElement) => !Number.isNaN(order) ? order === Number(item.dataset.order)
      : !Number.isNaN(page) ? page >= Number(item.dataset.page) && page <= Number(item.dataset.lastPage ?? item.dataset.page)
      : words.every(word => item.dataset.search!.includes(word));
    const list = this.sidebarListEl;
    let found = false;
    for (const { section, rows } of this.sidebarGroups) {
      // A hidden section needs only one mutation, regardless of its number of buttons.
      const visible = query ? rows.filter(matches) : rows;
      const show = visible.length > 0;
      if (section.hidden === show) section.hidden = !show;
      if (!show) continue;
      found = true;
      for (const item of rows) {
        const match = visible === rows || visible.includes(item);
        if (item.hidden === match) item.hidden = !match;
      }
    }
    const empty = list.querySelector<HTMLElement>('.sidebar-empty');
    if (empty && empty.hidden !== found) empty.hidden = found;
    if (resetScroll) list.scrollTop = 0;
  }

  private syncSidebarSelection(): void {
    // Keep the focused button and scroll position. Neither list depends on the pose.
    const list = this.sidebarListEl;
    for (const button of list.querySelectorAll<HTMLElement>('[data-slug], [data-pain-slug]')) {
      const active = (button.dataset.slug ?? button.dataset.painSlug) === this.activeSlug;
      if (button.classList.contains('active') === active) continue;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    for (const card of list.querySelectorAll<HTMLElement>('[data-program]')) {
      const active = Number(card.dataset.program) === this.activePainIndex;
      if (card.classList.contains('active') === active) continue;
      card.classList.toggle('active', active);
      card.querySelector('button')!.setAttribute('aria-pressed', String(active));
    }
  }

  private revealSelection(): void {
    if (this.mobileMedia.matches && this.mobilePanel !== 'directory') return;
    requestAnimationFrame(() => {
      this.sidebarListEl.querySelector<HTMLElement>('[data-search].active:not([hidden])')
        ?.scrollIntoView({ block: 'nearest' });
    });
  }

  private renderPainHud(): void {
    const bookIndex = this.bookIndex;
    const prog = bookIndex?.painPrograms[this.activePainIndex];
    document.getElementById('btn-mobile-clear-pain')!.hidden = !prog;
    if (!bookIndex || !prog) {
      if (this.renderedPainIndex !== -1) this.painHudEl.style.display = 'none';
      this.renderedPainIndex = -1;
      return;
    }
    if (this.renderedPainIndex !== this.activePainIndex) {
      this.renderedPainIndex = this.activePainIndex;
      this.painHudEl.style.display = 'flex';
      const chips = prog.recommendedStretches.map((sl) => {
        const entry = bookIndex.stretches.find(x => x.slug === sl);
        return entry ? `<button type="button" class="pain-chip" data-hud-slug="${sl}" title="${entry.chinese}">${entry.chinese}</button>` : '';
      }).join('');
      this.painHudEl.innerHTML = `
        <div class="pain-sequence">
          <strong class="pain-hud-label">${icon('aid')} ${prog.chinese}<span class="desktop-only">（p.${prog.printedPage}）</span></strong>
          ${chips}
        </div>
        <span class="pain-count"></span>
        <button type="button" class="pain-chip pain-chip-close" id="btn-hud-pain-close" title="退出当前处方">${icon('close')} 退出</button>
      `;
      this.painHudEl.querySelectorAll<HTMLElement>('[data-hud-slug]').forEach(btn => {
        btn.addEventListener('click', () => this.selectStretch(btn.dataset.hudSlug!));
      });
      this.painHudEl.querySelector('#btn-hud-pain-close')!.addEventListener('click', () => this.clearPainProgram());
    }
    const sequence = prog.recommendedStretches;
    this.painHudEl.querySelector('.pain-count')!.textContent = `处方 ${sequence.indexOf(this.activeSlug) + 1}/${sequence.length}`;
    for (const button of this.painHudEl.querySelectorAll<HTMLElement>('[data-hud-slug]')) {
      const active = button.dataset.hudSlug === this.activeSlug;
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', String(active));
    }
    requestAnimationFrame(() => {
      this.painHudEl
        .querySelector<HTMLElement>('.pain-chip.active')
        ?.scrollIntoView({ inline: 'center', block: 'nearest' });
    });
  }

  private clearPainProgram(): void {
    this.activePainIndex = -1;
    this.renderPainHud();
    this.syncSidebarSelection();
  }

  private stepStretch(delta: -1 | 1): void {
    const book = this.bookIndex;
    if (!book) return;
    const sequence = book.painPrograms[this.activePainIndex]?.recommendedStretches ?? book.stretches.map(s => s.slug);
    if (!sequence.length) return;
    const curIdx = sequence.indexOf(this.pendingSlug ?? this.activeSlug);
    void this.selectStretch(sequence[(curIdx + delta + sequence.length) % sequence.length]);
  }

  private setMistakeMode(mistake: boolean, syncHash = true): void {
    this.mistakeMode = mistake;
    this.stage3D?.setMistakeMode(mistake);
    this.btnCorrectEl.classList.toggle('active-correct', !mistake);
    this.btnMistakeEl.classList.toggle('active-mistake', mistake);
    this.btnCorrectEl.setAttribute('aria-pressed', String(!mistake));
    this.btnMistakeEl.setAttribute('aria-pressed', String(mistake));
    this.mistakeAlertEl.style.display = mistake ? 'flex' : 'none';
    document.getElementById('mobile-mode-badge')!.hidden = !mistake;
    this.syncViewToggles();
    this.renderPlayback();
    if (syncHash) this.syncUrlHash();
  }

  public async selectStretch(
    slug: string,
    opts: { initialPhase?: PnfPhaseId; mistake?: boolean; keepHash?: boolean } = {}
  ): Promise<boolean> {
    const entry = this.bookIndex?.stretches.find((s) => s.slug === slug);
    if (!entry) return false;
    const request = ++this.selection;
    this.pendingSlug = slug;
    if (this.stageState === 'unavailable') this.renderStageState();
    let spec: Stretch3DSpec | undefined;
    try {
      // The landing exercise ships in the shell. Its text and controls can
      // participate in the initial layout even if WebGL is unavailable.
      if (slug === upperTrapeziusSpec.slug) spec = upperTrapeziusSpec;
      else {
        const region = await regions[`./data/stretches/regions/${entry.regionId}.ts`]();
        if (request !== this.selection) return false;
        spec = region.default.find((item) => item.slug === slug);
      }
      if (!spec) throw new Error('动作数据缺失');
    } catch (error) {
      if (request === this.selection) {
        this.retrySelection = () => this.selectStretch(slug, opts);
        this.renderStageState();
        this.syncPlaybackSuspension();
      }
      return false;
    }
    this.pendingSlug = undefined;
    const recovering = !!this.retrySelection;
    this.retrySelection = undefined;

    const program = this.bookIndex?.painPrograms[this.activePainIndex];
    if (program && !program.recommendedStretches.includes(slug)) this.activePainIndex = -1;
    this.activeSlug = slug;
    this.active3DSpec = spec;
    this.selectedCamera = undefined;
    this.phase = opts.initialPhase ?? 'setup';
    this.expandedPhase = this.phase;
    this.telemetry = undefined;
    this.renderCoachStaticMetadata(spec, entry);
    try {
      this.stage3D?.loadStretch(spec, this.phase, opts.mistake ?? false);
      if (this.stageState !== 'ready') this.renderStageState();
      if (recovering) this.syncPlaybackSuspension();
    } catch (error) {
      this.reportStageError(error);
    }
    this.syncCameraSelectionFromStage();
    this.setMistakeMode(opts.mistake ?? false, false);
    this.renderPainHud();
    this.syncSidebarSelection();
    this.revealSelection();

    if (!opts.keepHash) this.syncUrlHash();
    return true;
  }

  private renderCoachStaticMetadata(spec: Stretch3DSpec, entry: BookStretchEntry): void {
    this.coachEyebrowEl.textContent = `${entry.regionName} · 动作 #${String(entry.order).padStart(2, '0')}/40 · 原书示范第 ${spec.technique.pages} 页`;
    this.coachTitleEl.innerHTML = `${spec.nameZh} <small>${spec.nameEn}</small>`;
    const title = document.getElementById('mobile-action-name')!;
    title.textContent = spec.nameZh;
    title.title = spec.nameZh;
    document.getElementById('mobile-action-number')!.textContent = `${String(entry.order).padStart(2, '0')}/${this.bookIndex?.stretches.length ?? 40}`;

    this.camPresetsEl.innerHTML = '';
    spec.cameras.forEach((cam, i) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `hud-chip ${i === 0 ? 'active' : ''}`;
      chip.dataset.needsStage = '';
      chip.disabled = this.stageState !== 'ready';
      chip.setAttribute('aria-pressed', String(i === 0));
      chip.innerHTML = icon('camera');
      chip.append(' ', cam.label);
      chip.title = cam.label;
      chip.addEventListener('click', () => {
        this.selectedCamera = i;
        this.syncCameraSelection(i);
        this.stage3D?.setCameraPreset(cam, false);
        if (this.mobilePanel === 'view') this.closeMobilePanel();
      });
      this.camPresetsEl.appendChild(chip);
    });

    this.mistakeTitleEl.textContent = spec.mistakeInfo.title;
    this.mistakeDescEl.textContent = spec.mistakeInfo.description;

    // Populate all 4 vertical step cards & mini HUD pills
    spec.phases.forEach((ph, idx) => {
      this.vStepTitles[idx].textContent = ph.title;
      this.vStepCues[idx].textContent = ph.cue;
      this.vStepTips[idx].innerHTML = icon('tip');
      this.vStepTips[idx].append(` 提示　${ph.breathingTip}`);
      const shortName = ph.title.split('：')[0];
      this.hudStepPills[idx].querySelector('.desktop-only')!.textContent = `${idx + 1}.${shortName}`;
      this.hudStepPills[idx].setAttribute('aria-label', `第 ${idx + 1} 阶段：${shortName}`);
      this.hudStepPills[idx].setAttribute('aria-keyshortcuts', String(idx + 1));
      this.hudStepPills[idx].dataset.shortLabel = SHORT_PHASES[idx];
      this.hudStepPills[idx].title = ph.title;
    });

    this.safetyCardEl.innerHTML = `
      <div class="info-card-title">幅度标尺与安全叫停红线</div>
      <div style="color:#bfdbfe;margin-bottom:4px;"><strong>参考幅度：</strong>${spec.degreeGuide.angleTarget}</div>
      <div style="color:#a7f3d0;margin-bottom:4px;"><strong>目标体感：</strong>${spec.degreeGuide.sensationTarget}</div>
      <ul class="red-flag-list">
        ${spec.degreeGuide.stopRedFlags.map((r) => `<li>${r}</li>`).join('')}
      </ul>
    `;

    this.anatomyCardEl.innerHTML = `
      <div class="info-card-title">解剖起止点与功能（${spec.nameZh}）</div>
      <div><strong>起点：</strong>${spec.anatomySummary.originZh}</div>
      <div><strong>止点：</strong>${spec.anatomySummary.insertionZh}</div>
      <div><strong>功能：</strong>${spec.anatomySummary.actionZh}</div>
    `;
  }

  private syncCameraSelectionFromStage(): void {
    if (!this.stage3D) return;
    const activePreset = this.stage3D.getActivePreset();
    const idx = activePreset ? (this.active3DSpec?.cameras.indexOf(activePreset) ?? -1) : -1;
    this.syncCameraSelection(idx);
  }

  private syncCameraSelection(index: number): void {
    Array.from(this.camPresetsEl.children).forEach((button, i) => {
      button.classList.toggle('active', i === index);
      button.setAttribute('aria-pressed', String(i === index));
    });
  }

  private renderPlayback(): void {
    const spec = this.active3DSpec;
    if (!spec) return;
    const t = this.telemetry?.phase === this.phase && this.telemetry.isMistake === this.mistakeMode
      ? this.telemetry
      : undefined;
    const guide = spec.technique;
    const phaseIndex = PHASES.indexOf(this.phase);
    const phase = spec.phases[phaseIndex];
    const cue = this.mistakeMode ? spec.mistakeInfo.title
      : t?.part === '就位' ? '沿动作路径回到本步起点'
      : t?.part === '完成' ? '本步已完成，选择下一步或再看一次'
      : t?.relaxing ? phase.relaxCue ?? '保持支点，放松肌肉，自然呼吸'
      : t?.part === '卸力' ? '姿势保持不动，慢慢减小用力'
      : this.phase === 'setup' ? guide.support
      : this.phase === 'resist' ? guide.effort : guide.movement;
    const cueEl = document.getElementById('stage-cue')!;
    if (cueEl.textContent !== cue) cueEl.textContent = cue;
    const playLabel = this.playing ? '暂停' : '播放';
    if (this.hudPlayBtnEl.textContent !== playLabel) {
      this.hudPlayBtnEl.innerHTML = icon(this.playing ? 'pause' : 'play') + playLabel;
    }
    this.vStepCards.forEach((card, idx) => {
      const active = !this.mistakeMode && idx === phaseIndex;
      const expanded = this.mobileMedia.matches ? PHASES[idx] === this.expandedPhase : active;
      card.classList.toggle('active', active);
      card.classList.toggle('expanded', expanded);
      const expandedValue = String(expanded);
      if (this.vStepHeaders[idx].getAttribute('aria-expanded') !== expandedValue) {
        this.vStepHeaders[idx].setAttribute('aria-expanded', expandedValue);
      }
      this.hudStepPills[idx].classList.toggle('active', active);
      const pressedValue = String(active);
      if (this.hudStepPills[idx].getAttribute('aria-pressed') !== pressedValue) {
        this.hudStepPills[idx].setAttribute('aria-pressed', pressedValue);
      }
      const progress = active && t ? t.phaseProgress : Number(idx < phaseIndex && !this.mistakeMode);
      this.renderProgress(idx, progress);

      const remSec = active && t ? Math.ceil(t.phaseRemainingSec) : spec.phases[idx].durationSec;
      const timer = t?.part === '完成' && active ? '已完成' : active && t ? `${t.part} ${remSec}s` : `${remSec}s`;
      if (this.vStepTimers[idx].textContent !== timer) this.vStepTimers[idx].textContent = timer;

      const label = idx === 2 ? (guide.resistance === 'move' ? '主动抗阻' : '等长抗阻') : SHORT_PHASES[idx];
      const mobileLabel = `${idx + 1} ${label}${active ? '\n' + timer : ''}`;
      if (this.hudStepMobileLabels[idx].textContent !== mobileLabel) {
        this.hudStepMobileLabels[idx].textContent = mobileLabel;
      }
    });
  }

  private renderProgress(idx: number, progress: number): void {
    const transform = `scaleX(${Math.round(progress * 1000) / 1000})`;
    const bar = this.mobileMedia.matches ? this.hudStepBars[idx] : this.vStepBars[idx];
    if (bar.style.transform !== transform) bar.style.transform = transform;
    if (this.mobilePanel === 'steps' && this.vStepBars[idx].style.transform !== transform) {
      this.vStepBars[idx].style.transform = transform;
    }
  }

  private handleTelemetry(t: StageTelemetry): void {
    const previous = this.telemetry;
    this.telemetry = t;
    const secondsChanged = Math.ceil(t.phaseRemainingSec) !== Math.ceil(previous?.phaseRemainingSec ?? -1);
    const playbackChanged = this.playing !== t.isPlaying;
    this.playing = t.isPlaying;
    this.phase = t.phase;
    if (playbackChanged) this.syncUrlHash();
    const clockChanged = playbackChanged || t.isPlaying !== previous?.isPlaying || t.part !== previous?.part || secondsChanged ||
      t.phase !== previous?.phase || t.relaxing !== previous?.relaxing || t.isMistake !== previous?.isMistake;
    const now = performance.now();
    if (!clockChanged && (!t.isPlaying || now - this.lastTelemetry < 95)) return;
    this.lastTelemetry = now;
    if (clockChanged) this.renderPlayback();
    else if (!t.isMistake) this.renderProgress(t.phaseIndex, t.phaseProgress);
    if (!this.mobileMedia.matches) this.renderStrain(t);
  }

  private renderStrain(t: StageTelemetry): void {
    const pctWidth = Math.round(t.strainRatio * 100);
    const transform = `scaleX(${pctWidth / 100})`;
    if (this.strainFillEl.style.transform !== transform) this.strainFillEl.style.transform = transform;
    const change = Number(t.elongationPct.toFixed(1));
    const reading = `模型肌长 ${change > 0 ? '+' : ''}${change.toFixed(1)}%`;
    const text = t.isMistake ? reading
      : t.relaxing ? '放松'
      : t.phase === 'resist' ? (this.active3DSpec?.technique.resistance === 'move' ? '主动抗阻' : '等长抗阻')
      : reading;
    if (this.strainTextEl.textContent !== text) {
      this.strainTextEl.textContent = text;
      this.strainTextEl.style.color = t.isMistake ? '#fda4af' : t.relaxing ? '#a7f3d0' : t.phase === 'resist' ? '#fde68a' : '#6ee7b7';
    }
  }

  private handleHashChange(): boolean {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const slug = params.get('stretch');
    if (!this.bookIndex?.stretches.some(entry => entry.slug === slug) || !slug) return false;
    const initialPhase = PHASES.find((phase) => phase === params.get('phase'));
    if (initialPhase) {
      this.playing = false;
      this.stage3D?.setPlaying(false);
    }
    void this.selectStretch(slug, {
      initialPhase,
      mistake: params.get('mode') === 'mistake',
      keepHash: true,
    });
    return true;
  }
}

new Pure3DCompanionApp().init();
