// Usage: node scripts/capture_comparison.cjs previous-dist dist [output-directory]
// Optional STILLS_ONLY=1 skips ffmpeg. ONLY_ID=39 regenerates a single still.
// OVERVIEW=1 renders all correct/mistake pairs in four sheets instead.
// CONTOURS=1 compares joint crops at the original desktop presets.
// ATLAS_CONTOURS=1 uses the same crops in muscle mode, with both atlas layers loaded.
// BOOK_CHECK=1 records all 40 current exercises in four states at their original presets.
// PAIR_REVIEW=1 saves four aligned before/after pairs per exercise for the inspection page.
// LAYERS=1 compares the interlaced fingers and shoulder girdle in all three views.
// CONTACTS=1 compares the contact corrections to the second-stage build.
// EXTRA_CLIPS=1 also produces the standing, grip, wrist and knee close-ups.
// Requires Playwright, Chrome (optional CHROME_BIN) and ffmpeg (optional FFMPEG_BIN).
// Both frames are live production WebGL renders. The compositor adds only captions and a timeline.
const { chromium } = require('playwright');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const path = require('node:path');

const previous = process.argv[2];
if (!previous) throw Error('Provide the previous production build directory');
const builds = { previous: path.resolve(previous), current: path.resolve(process.argv[3] || 'dist') };
const output = path.resolve(process.argv[4] || '../docs/images');
const only = Number(process.env.ONLY_ID || 0);
const bookCheck = !!process.env.BOOK_CHECK;
const pairs = !!process.env.PAIR_REVIEW;
const atlasContours = !!process.env.ATLAS_CONTOURS;
const contours = !!process.env.CONTOURS || bookCheck || pairs || atlasContours;
const exercises = JSON.parse(readFileSync(path.join(builds.current, 'data/book_index.json'))).stretches;
const layers = !!process.env.LAYERS;
const contacts = layers || !!process.env.CONTACTS;
const hand = {id:4, target:[0,1.15,-.022], direction:[-.04,.04,-.43]};
const views = layers ? [
  {...hand, title:'枕下肌群', area:'后脑支撑与手指交扣'},
  {...hand, title:'指骨', area:'指骨与掌骨', mode:'skeleton'},
  {...hand, title:'手部肌腱', area:'手部肌腱与指骨', mode:'muscle'},
  {id:13, title:'站姿背阔肌', area:'抬臂与肩带', mode:'muscle', anchor:'thoracic', offset:[-.09,.05,.12], direction:[-.67,1.18,-.52]},
  {id:14, title:'坐姿背阔肌', area:'腋后壁与肩胛', mode:'muscle', target:[.052,.929,-.035], direction:[-.55,.18,-.79]},
  {id:14, title:'腋下', area:'腋窝与肩带', mode:'muscle', target:[.052,.929,-.035], direction:[-.57,.08,.57]},
] : contacts ? [
  { id: 4, title: '枕下肌群', area: '后脑支撑与双手', target: [0, 1.15, -.022], direction: [-.14, .10, -.55] },
  { id: 12, title: '坐姿菱形肌', area: '左腿与躯干相接处', target: [.14, .67, .052], direction: [.55, .19, 1.04] },
  { id: 14, title: '坐姿背阔肌', area: '腋后壁与肩胛', mode: 'muscle', target: [.052, .929, -.035], direction: [-.55, .18, -.79] },
  { id: 23, title: '坐姿梨状肌', area: '交叉腿与手部支撑', target: [-.03, .57, .29], direction: [.20, .49, 1.04] },
  { id: 26, title: '腰大肌与髂肌', area: '屈髋与双手扶膝', target: [.13, .99, -.244], direction: [1.12, .36, -.11] },
  { id: 29, title: '阔筋膜张肌', area: '膝上支撑', target: [.118, .52, .208], direction: [-.19, .165, .545] },
] : [
  { id: 13, title: '站姿背阔肌', area: '右侧背部与腋下', anchor: 'thoracic', offset: [-.09, .05, .12], direction: [-.67, 1.18, -.52] },
  { id: 14, title: '坐姿背阔肌', area: '右肩与侧腰', anchor: 'thoracic', offset: [.05, .13, -.045], direction: [-.27, .36, -1.2] },
  { id: 1, title: '斜方肌上部', area: '右手抓握椅沿', anchor: 'handR', offset: [0, 0, 0], direction: [-.23, .13, .2] },
  { id: 39, title: '前臂伸肌群', area: '握拳与屈腕', anchor: 'handR', offset: [.03, .05, 0], direction: [.42, .06, .34] },
  { id: 28, title: '跪姿股直肌', area: '右侧髋关节与膝关节', anchor: 'hipR', offset: [0, -.19, -.14], direction: [-1.41, .24, .14] },
];
const motion = { id: 14, title: '坐姿背阔肌', area: '初次拉伸至放松加深', target: [.2, 1.07, -.02], direction: [-.45, .42, -2.06] };

async function routeBuilds(page) {
  const size = contours ? 'width:1920px;height:837px' : 'width:800px;height:800px';
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.host !== '127.0.0.1') return route.abort();
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<style>body{margin:0;display:flex}iframe{' + size + ';border:0}</style>' +
        Object.keys(builds).map(key => '<iframe src="/' + key + '/#stretch=upper-trapezius&phase=stretch"></iframe>').join('') });
    const [, key, ...relative] = decodeURIComponent(u.pathname).split('/');
    const root = builds[key];
    if (typeof root !== 'string') return route.abort();
    const file = path.resolve(root, relative.join('/') || 'index.html');
    if (!file.startsWith(root + path.sep)) return route.abort();
    if (file.includes('/Stage3D-')) {
      const source = readFileSync(file, 'utf8');
      const body = source.replace(/(loadStretch\(\w+,\w+="setup",\w+=!1\)\{)/, '$1window.observedStage=this;');
      assert.notEqual(source, body);
      return route.fulfill({ body, contentType: 'text/javascript' });
    }
    return route.fulfill({ path: file });
  });
}

async function load(page) {
  await routeBuilds(page);
  await page.goto('http://127.0.0.1/');
  await page.waitForFunction(() => frames.length === 2 && Array.from(frames).every(f => f.observedStage?.hasSurface && !f.observedStage.isPlaying));
  await page.evaluate(presets => {
    window.stages = Array.from(frames, f => f.observedStage);
    // Retain the real evaluator, including prop and IK constraints, when
    // sampling a fractional stage instead of advancing wall time.
    window.seekPose = (s, from, to, t) => {
      const mistake = to === 'mistake';
      const clock = s.playback;
      if (mistake) s.mistakeElapsed = 1.2*t;
      else Object.defineProperty(clock, 'cursor', { configurable: true, value: {from, to, t} });
      try {
        s.lastPath = null;
        s.stageDirty = true;
        s.drawFrame(0);
        if (s.lastPath.to !== to || Math.abs(s.lastPath.t-t) > 1e-9) throw Error('Pose mismatch');
      } finally {
        if (!mistake) delete clock.cursor;
      }
    };
    for (const s of stages) {
      // Advance each production playback clock explicitly. No browser scheduling
      // difference between the two iframes can put one exercise ahead of the other.
      s.stopFrames();
      s.resumeFrames = () => {};
      s.resizeObserver.disconnect();
      s.onTelemetry = undefined;
      if (presets) continue;
      s.renderer.setSize(800, 800, false);
      s.viewportWidth = s.viewportHeight = 800;
      s.camera.aspect = 1;
      s.camera.updateProjectionMatrix();
      s.controls.minDistance = .15;
      s.setSpeed(1);
      s.overlays.group.visible = false;
      s.setShowLabels(false);
    }
    window.sheet = document.createElement('canvas');
    sheet.width = 1600;
    sheet.height = 900;
  }, contours);
}

// Read matching, fixed rectangles of the original canvases. The wider
// crop on the hand-supported return includes both elbows and the grip.
const regions = [
  [6, 'setup', 69, 2, 'shoulderR'],
  [7, 'deepen', 100, 0, 'shoulderR'],
  [8, 'stretch', 0, 0, 'shoulderR'],
  [9, 'mistake', 70, 2, 'shoulderR'],
  [9, 'setup', 50, 2, 'shoulderR'],
  [12, 'stretch', 0, 0, 'hipL'],
  [13, 'deepen', 88, 0, 'shoulderR'],
  [14, 'deepen', 100, 0, 'shoulderR'],
  [17, 'deepen', 100, 0, 'shoulderR'],
  // The supporting arm moves at different speeds on this return. The
  // stationary neck keeps both crops fixed. Both builds share the midpoint.
  [18, 'setup', 50, 1, 'neck'],
  [20, 'deepen', 100, 1, 'hipR'],
  [22, 'deepen', 100, 0, 'hipR'],
  [25, 'mistake', 100, 0, 'shoulderL'],
  [27, 'mistake', 27, 1, 'hipL'],
  [27, 'setup', 48, 0, 'hipL'],
  [35, 'mistake', 100, 0, 'kneeR'],
  [38, 'deepen', 100, 0, 'elbowR'],
];

async function compareContours(page) {
  const selected = regions.filter(([id]) => !only || id === only);
  assert(selected.length);
  if (process.env.STILLS_ONLY || atlasContours) return renderContours(page, selected);
  const child = encoder(path.join(output, only ? 'clip-' + only + '.mp4' : 'contours.mp4'), 25, '2M');
  const done = once(child, 'exit');
  try {
    await renderContours(page, selected, child.stdin);
  } finally {
    child.stdin.end();
    assert.equal((await done)[0], 0, 'ffmpeg failed');
  }
}

async function renderContours(page, selected, stream) {
  for (const [id, to, percent, camera, joint] of selected) {
    const slug = exercises[id - 1].slug;
    const phase = to === 'mistake' ? 'setup' : to;
    await page.evaluate(hash => {
      for (const frame of Array.from(frames)) frame.location.hash = hash;
    }, 'stretch=' + slug + '&phase=' + phase);
    await page.waitForFunction(({slug, phase}) =>
      stages.every(s => s.currentSpec.slug === slug && s.playback.phase === phase), {slug, phase});
    if (atlasContours) {
      await page.evaluate(() => stages.forEach(s => s.setAnatomyMode('muscle')));
      await page.waitForFunction(() => stages.every(s => s.renderedMode === 'muscle' && s.atlasVisible &&
        ['muscle', 'skeleton'].every(layer => s.atlas.layers.get(layer)?.mesh.visible)));
    }
    const png = await page.evaluate(({id, to, percent, camera, joint}) => {
      const mistake = to === 'mistake';
      const from = to === 'setup' ? 'deepen' : to === 'deepen' ? 'resist' : 'setup';
      const label = { setup: '加深后回程', stretch: '定姿至初拉', deepen: '抗阻至加深', mistake: '错误示范' }[to];
      const w = 560, h = 430, gap = 16;
      sheet.width = w*2 + 3*gap;
      sheet.height = h + 132;
      const ctx = sheet.getContext('2d');
      const seek = (s, t) => seekPose(s, from, to, t);
      for (const s of stages) {
        s.setPlaying(false);
        s.setMistakeMode(mistake);
        s.setCameraPreset(s.currentSpec.cameras[camera], true);
        seek(s, percent/100);
      }
      const anchor = s => s.rig.joints[joint].getWorldPosition(s.camera.position.clone()).project(s.camera);
      const center = anchor(stages[0]);
      const source = stages[0].renderer.domElement;
      const scale = id === 18 ? Math.min(2.9, source.width/w, source.height/h) : 1;
      const sw = Math.round(w * scale), sh = Math.round(h * scale);
      const x = Math.max(0, Math.min(source.width-sw, Math.round(source.width*(1+center.x)/2-sw*(id === 18 ? .61 : .48))));
      const y = Math.max(0, Math.min(source.height-sh, Math.round(source.height*(1-center.y)/2-sh*.45)));
      window.renderPair = (t, format) => {
        ctx.fillStyle = '#0a1221';
        ctx.fillRect(0,0,sheet.width,sheet.height);
        ctx.textAlign = 'left';
        ctx.fillStyle = '#f1f5f9';
        ctx.font = '600 25px system-ui, sans-serif';
        ctx.fillText('#' + String(id).padStart(2,'0') + '   ' + stages[0].currentSpec.nameZh, gap, 38);
        ctx.textAlign = 'right';
        ctx.font = '500 20px system-ui, sans-serif';
        ctx.fillStyle = '#b9cbe0';
        ctx.fillText(label + '   ' + Math.round(t*100) + '%    ·    预设机位 ' + (camera+1), sheet.width-gap, 38);
        for (const [i, s] of stages.entries()) {
          seek(s, t);
          const c = s.renderer.domElement;
          const ref = stages[0].camera;
          if (c.width !== source.width || c.height !== source.height ||
              !ref.matrixWorld.equals(s.camera.matrixWorld) || !ref.projectionMatrix.equals(s.camera.projectionMatrix) ||
              anchor(stages[0]).distanceTo(anchor(s)) > 1e-9) throw Error('Camera or joint drift');
          const left = gap + (w+gap)*i;
          ctx.textAlign = 'left';
          ctx.font = '600 19px system-ui, sans-serif';
          ctx.fillStyle = i ? '#5eead4' : '#b9cbe0';
          ctx.fillText(i ? '修复后' : '修复前', left, 79);
          ctx.drawImage(c, x, y, sw, sh, left, 94, w, h);
        }
        ctx.fillStyle = '#223247';
        ctx.fillRect(gap, 541, sheet.width-2*gap, 4);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(gap, 541, (sheet.width-2*gap)*t, 4);
        return sheet.toDataURL(format, .96).split(',')[1];
      };
      return renderPair(percent/100, 'image/png');
    }, {id, to, percent, camera, joint});
    const name = (atlasContours ? 'atlas-' : '') + String(id).padStart(2,'0') + '-' + to;
    writeFileSync(path.join(output, name + '.png'), Buffer.from(png, 'base64'));
    console.log('Captured', name);
    if (!stream || (!only && (id === 6 || id === 7 || (id === 27 && to === 'mistake')))) continue;
    for (let i = 0; i <= 100; i++) {
      const jpg = await page.evaluate(t => renderPair(t, 'image/jpeg'), i/100);
      if (!stream.write(Buffer.from(jpg, 'base64'))) await once(stream, 'drain');
    }
  }
}

async function prepare(page, view, moving = false) {
  const slug = exercises[view.id - 1].slug;
  const phase = moving ? 'setup' : 'stretch';
  await page.evaluate(hash => {
    for (const f of Array.from(frames)) f.location.hash = hash;
  }, 'stretch=' + slug + '&phase=' + phase);
  await page.waitForFunction(({ slug, phase }) => stages.every(s => s.currentSpec.slug === slug && s.playback.phase === phase), { slug, phase });
  if (contacts) {
    const mode = view.mode || 'skin';
    await page.evaluate(mode => stages.forEach(s => s.setAnatomyMode(mode)), mode);
    await page.waitForFunction(mode => stages.every(s => s.renderedMode === mode &&
      s.atlasVisible === (mode !== 'skin')), mode);
  }
  return page.evaluate(({ view, moving }) => {
    for (const s of stages) {
      s.setShowLabels(false);
      s.drawFrame(0);
    }
    const target = view.target ?? stages[0].rig.getSocketWorldPos(view.anchor).toArray().map((n, i) => n + view.offset[i]);
    const position = target.map((n, i) => n + view.direction[i]);
    for (const s of stages) {
      s.moveCamera(s.camera.position.clone().fromArray(position), s.controls.target.clone().fromArray(target), true);
      if (moving) {
        s.setPlaying(true);
        s.setPhase('stretch');
      }
    }
    window.view = view;
    window.moving = moving;
    // End before the next setup begins. Travel precedes each hold on exercise 14.
    return stages[0].currentSpec.phases.slice(1).reduce((sum, info) => sum + info.durationSec + (info.relaxSec ?? 0)
      + (info.id !== 'resist' && !info.movementSec ? Math.min(5, info.durationSec * .75) : 0), 0);
  }, { view, moving });
}

async function compose(page, dt = 0, progress = 0) {
  const data = await page.evaluate(({ dt, progress }) => {
    const ctx = sheet.getContext('2d');
    const text = (t, x, y, size, color, weight = 600, align = 'left') => {
      ctx.font = weight + ' ' + size + 'px -apple-system, "PingFang SC", sans-serif';
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.fillText(t, x, y);
    };
    ctx.fillStyle = '#0b1222';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    for (const [i, s] of stages.entries()) {
      // Read back immediately after the real draw, before the default framebuffer is discarded.
      s.stageDirty = true;
      s.drawFrame(dt);
      ctx.drawImage(s.renderer.domElement, 800 * i, 90, 800, 800);
      ctx.fillStyle = '#0b1222';
      ctx.beginPath();
      ctx.roundRect(28 + i * 800, 114, 100, 44, 8);
      ctx.fill();
      text(i ? '新版' : '上一版', 78 + i * 800, 145, 23, i ? '#67e8f9' : '#cbd5e1', 600, 'center');
    }
    const [old, next] = stages;
    if (old.camera.position.distanceTo(next.camera.position) > 1e-8 || old.controls.target.distanceTo(next.controls.target) > 1e-8 ||
        !old.camera.projectionMatrix.equals(next.camera.projectionMatrix) ||
        old.playback.phase !== next.playback.phase || Math.abs(old.playback.time - next.playback.time) > 1e-6) {
      throw Error('Comparison cameras or playback clocks diverged');
    }
    const p = next.playback;
    const phase = { stretch: '初次拉伸', resist: '等长抗阻', deepen: '放松加深' }[p.phase];
    if (!phase || moving && progress === 1 && p.phase !== (view.closeup ? 'stretch' : 'deepen')) throw Error('Unexpected phase: ' + p.phase);
    text('#' + String(view.id).padStart(2, '0'), 32, 57, 27, '#67e8f9');
    text(view.title, 118, 58, 33, '#f8fafc');
    text(view.area, 366, 57, 25, '#a5b4c8', 500);
    text(moving ? phase + '  ·  ' + p.part + (view.closeup ? '      1× 原速' : '      3× 速览') : '初次拉伸  /  同机位', 1568, 56, 25, '#dce9f5', 500, 'right');
    ctx.fillStyle = '#334155';
    ctx.fillRect(799, 90, 2, 800);
    if (moving) {
      ctx.fillRect(0, 890, 1600, 10);
      ctx.fillStyle = p.phase === 'resist' ? '#fbbf24' : '#22d3ee';
      ctx.fillRect(0, 890, 1600 * progress, 10);
    }
    return sheet.toDataURL('image/jpeg', .96).split(',')[1];
  }, { dt, progress });
  return Buffer.from(data, 'base64');
}

function encoder(file, fps, bitrate = '8M') {
  const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
  const encoders = execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  const codec = encoders.includes('libx264 ') ? ['-c:v', 'libx264', '-crf', '17']
    : ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-b:v', bitrate];
  return spawn(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg',
    '-i', '-', ...codec, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { stdio: ['pipe', 'ignore', 'inherit'] });
}

async function video(page, closeup) {
  const fps = 30, speed = closeup ? 1 : 3;
  const file = path.join(output, layers ? '五期-手指和肩带.mp4' : contacts ? '三期-接触动态对照.mp4' : closeup ? '二期-局部关节动态对照.mp4' : '二期-14-坐姿背阔肌动态对照.mp4');
  const clips = layers ? ['枕下肌群','坐姿背阔肌','指骨','腋下'].map(title => ({ ...views.find(v => v.title===title), closeup: true }))
    : contacts ? views.filter(v => [4, 14, 23, 26].includes(v.id)).map(v => ({ ...v, closeup: true }))
    : closeup ? views.filter(view => view.id !== 14).map(view => ({ ...view, closeup: true })) : [motion];
  const child = encoder(file, fps);
  const done = once(child, 'exit');
  let count = 0;
  try {
    for (const clip of clips) {
      const duration = await prepare(page, clip, true);
      // The close-ups show the approach to the initial stretch, plus a half-second hold.
      const frames = Math.ceil((closeup ? 5.5 : duration) * fps / speed);
      for (let i = 0; i < frames; i++) {
        const frame = await compose(page, i ? speed / fps : 0, (i + 1) / frames);
        if (!child.stdin.write(frame)) await once(child.stdin, 'drain');
      }
      count += frames;
    }
  } finally { child.stdin.end(); }
  assert.equal((await done)[0], 0, 'ffmpeg failed');
  console.log(file, count, 'frames');
}

// Render both versions of each pose from the production model's first camera.
const checkpoints = [
  ['setup','stretch',0], ['resist','deepen',1], ['deepen','setup',.5], ['setup','mistake',1],
];

// Store a matched pair in one request. Both halves are whole renderer
// canvases. Never reframe a joint or crop either version to its silhouette.
async function reviewPairs(page) {
  assert.equal(exercises.length, 40);
  for (const [index, spec] of exercises.entries()) {
    if (only && index + 1 !== only) continue;
    await page.evaluate(slug => {
      for (const frame of Array.from(frames)) frame.location.hash = 'stretch=' + slug + '&phase=setup';
    }, spec.slug);
    await page.waitForFunction(slug =>
      stages.every(s => s.currentSpec.slug === slug && s.playback.phase === 'setup'), spec.slug);
    const images = await page.evaluate(paths => {
      const w = 1280;
      for (const s of stages) {
        s.setPlaying(false);
        s.setMistakeMode(false);
        s.setCameraPreset(s.currentSpec.cameras[0], true);
        s.stageDirty = true;
        s.drawFrame(0);
      }
      const ref = stages[1], canvas = ref.renderer.domElement;
      const view = ref.camera.matrixWorld.clone(), projection = ref.camera.projectionMatrix.clone();
      sheet.width = 2 * w;
      sheet.height = Math.round(w * canvas.height / canvas.width);
      const ctx = sheet.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      return paths.map(([from,to,t]) => {
        for (const [i,s] of stages.entries()) {
          s.setMistakeMode(to === 'mistake');
          seekPose(s, from, to, t);
          const c = s.renderer.domElement;
          if (c.width !== canvas.width || c.height !== canvas.height ||
              !view.equals(s.camera.matrixWorld) || !projection.equals(s.camera.projectionMatrix)) {
            throw Error('Paired view drift ' + s.currentSpec.slug + ' ' + to);
          }
          ctx.drawImage(c, i*w, 0, w, sheet.height);
        }
        return sheet.toDataURL('image/webp', .95);
      });
    }, checkpoints);
    for (const [i, data] of images.entries()) {
      assert.ok(data.startsWith('data:image/webp;base64,'));
      const name = String(index + 1).padStart(2, '0') + '-' + (i + 1) + '.webp';
      writeFileSync(path.join(output, name), Buffer.from(data.split(',')[1], 'base64'));
    }
    console.log('Matched pairs', index+1, spec.slug);
  }
}

// Keep the camera fixed across correct/compensated poses.
async function reviewBook(page) {
  assert.equal(exercises.length, 40);
  for (const [index, spec] of exercises.entries()) {
    await page.evaluate(slug => { frames[1].location.hash = 'stretch=' + slug + '&phase=setup'; }, spec.slug);
    await page.waitForFunction(slug => stages[1].currentSpec.slug === slug && stages[1].playback.phase === 'setup', spec.slug);
    const data = await page.evaluate(({ i, paths }) => {
      const s = stages[1], row = i % 5, w = 500, gap = 10;
      s.setPlaying(false);
      s.setMistakeMode(false);
      s.setCameraPreset(s.currentSpec.cameras[0], true);
      const c = s.renderer.domElement;
      const h = Math.round(w*c.height/c.width), step = h + 57;
      const ctx = sheet.getContext('2d');
      if (!row) {
        sheet.width = 4*w + 5*gap;
        sheet.height = 5*step + 70;
        ctx.fillStyle = '#0a1221';
        ctx.fillRect(0, 0, sheet.width, sheet.height);
        ctx.font = '600 25px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ['起始定位', '加深终点', '回程 50%', '错误示范'].forEach((name, k) => {
          ctx.fillStyle = k === 3 ? '#fda4af' : '#5eead4';
          ctx.fillText(name, gap + k*(w+gap) + w/2, 44);
        });
      }
      const y = 60 + step*row;
      ctx.fillStyle = '#1a283e';
      ctx.fillRect(gap,y,sheet.width-2*gap,step-gap);
      ctx.fillStyle = '#f1f5f9';
      ctx.font = '600 23px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('#' + String(i+1).padStart(2,'0') + '   ' + s.currentSpec.nameZh, gap+14,y+31);
      // The renderer commits the preset's world matrix on the first draw.
      s.stageDirty = true;
      s.drawFrame(0);
      const matrix = s.camera.matrixWorld.clone(), projection = s.camera.projectionMatrix.clone();
      for (const [k,[from,to,t]] of paths.entries()) {
        s.setMistakeMode(to === 'mistake');
        seekPose(s, from, to, t);
        if (!matrix.equals(s.camera.matrixWorld) || !projection.equals(s.camera.projectionMatrix)) {
          const error = Math.max(...matrix.elements.map((v,j) => Math.abs(v - s.camera.matrixWorld.elements[j])));
          throw Error('Camera drift #' + (i+1) + ' ' + to + ' delta ' + error);
        }
        ctx.drawImage(c,gap+k*(w+gap),y+47,w,h);
      }
      return row === 4 ? sheet.toDataURL('image/jpeg', .94).split(',')[1] : null;
    }, { i:index, paths:checkpoints });
    if (data) {
      const name = 'book-' + (index-3) + '-' + (index+1) + '.jpg';
      writeFileSync(path.join(output,name),Buffer.from(data,'base64'));
      console.log(name);
    }
  }
}

async function overview(page) {
  for (const [index, exercise] of exercises.entries()) {
    await page.evaluate(slug => { frames[1].location.hash = 'stretch=' + slug + '&phase=deepen'; }, exercise.slug);
    await page.waitForFunction(slug => stages[1].currentSpec.slug === slug && stages[1].playback.phase === 'deepen', exercise.slug);
    const image = await page.evaluate(index => {
      const n = index % 10;
      const s = stages[1];
      if (!n) {
        sheet.width = 1776;
        sheet.height = 2020;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#0a1221';
        ctx.fillRect(0, 0, sheet.width, sheet.height);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '600 32px system-ui, sans-serif';
        ctx.fillText('精准拉伸   /   动作 ' + (index + 1) + '–' + (index + 10), 26, 56);
        ctx.fillStyle = '#c3d7ef';
        ctx.textAlign = 'right';
        ctx.font = '500 23px system-ui, sans-serif';
        ctx.fillText('体表模式    ·    默认视角    ·    同机位对照', sheet.width - 26, 54);
      }
      const ctx = sheet.getContext('2d');
      const x = (n % 2) * 880 + 16, y = Math.floor(n / 2) * 384 + 86;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#1a283e';
      ctx.fillRect(x, y, 864, 368);
      ctx.fillStyle = '#7dd3fc';
      ctx.font = '600 21px system-ui, sans-serif';
      ctx.fillText('#' + String(index+1).padStart(2,'0'), x+14, y+33);
      ctx.fillStyle = '#f1f5f9';
      ctx.fillText(s.currentSpec.nameZh, x+76, y+33, 584);
      s.setShowLabels(false);
      s.overlays.group.visible = false;
      s.setCameraPreset(s.currentSpec.cameras[0], true);
      for (const error of [false,true]) {
        s.setMistakeMode(error);
        s.stageDirty = true;
        s.drawFrame(0);
        const dx = x + (error ? 433 : 1);
        ctx.fillStyle = '#101827';
        ctx.fillRect(dx, y+48, 430, 319);
        ctx.drawImage(s.renderer.domElement, dx+56, y+48, 319, 319);
        ctx.font = '600 17px system-ui, sans-serif';
        ctx.fillStyle = error ? '#fda4af' : '#5eead4';
        ctx.fillText(error ? '代偿' : '加深', dx+12, y+77);
      }
      return n === 9 ? sheet.toDataURL('image/jpeg', .94).split(',')[1] : null;
    }, index);
    if (image) {
      const file = path.join(output, '二期-正误对照-' + (index - 8) + '-' + (index + 1) + '.jpg');
      writeFileSync(file, Buffer.from(image, 'base64'));
      console.log(file);
    }
  }
}

async function productScreens(browser) {
  const url = 'http://127.0.0.1/current/#stretch=' + exercises[13].slug + '&phase=stretch';
  for (const [title, width, height] of [['桌面', 1500, 940], ['竖屏', 390, 844], ['横屏', 844, 390]]) {
    const mobile = width < 900;
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, hasTouch: mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
      await routeBuilds(page);
      await page.goto(url);
      await page.waitForFunction(() => window.observedStage?.hasSurface && !observedStage.isPlaying &&
        !observedStage.rafId && performance.getEntriesByName('stretch-skin-drawn').length);
      await page.waitForSelector('[data-stage-state="ready"]');
      const file = path.join(output, '二期-14-' + title + '.jpg');
      await page.screenshot({ path: file, type: 'jpeg', quality: 95, animations: 'disabled' });
      console.log(file);
      if (!mobile) await threeViews(page);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
}

async function threeViews(page) {
  await page.evaluate(({ target, direction }) => {
    const s = observedStage;
    s.resizeObserver.disconnect();
    s.renderer.setSize(560, 780, false);
    s.viewportWidth = 560;
    s.viewportHeight = 780;
    s.camera.aspect = 560 / 780;
    s.camera.updateProjectionMatrix();
    s.setShowLabels(false);
    s.overlays.group.visible = false;
    s.moveCamera(s.camera.position.clone().fromArray(target.map((n, i) => n + direction[i])), s.controls.target.clone().fromArray(target), true);
    window.sheet = document.createElement('canvas');
    sheet.width = 1680;
    sheet.height = 864;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#0b1222';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.fillStyle = '#67e8f9';
    ctx.font = '600 24px system-ui, sans-serif';
    ctx.fillText('#14', 28, 52);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 30px system-ui, sans-serif';
    ctx.fillText('坐姿背阔肌', 100, 53);
    ctx.font = '500 24px system-ui, sans-serif';
    ctx.fillStyle = '#b7c6d8';
    ctx.textAlign = 'right';
    ctx.fillText('初次拉伸  /  同机位', sheet.width - 28, 52);
  }, motion);
  for (const [i, mode] of ['skin', 'muscle', 'skeleton'].entries()) {
    await page.click('[data-anatomy="' + mode + '"]');
    await page.waitForSelector('[data-anatomy-state="ready"][data-anatomy-mode="' + mode + '"]');
    await page.evaluate(({ i, mode }) => {
      const s = observedStage;
      if (mode !== 'skin' && !s.atlasVisible) throw Error('Anatomy did not load');
      const ctx = sheet.getContext('2d');
      s.stageDirty = true;
      s.drawFrame(0);
      ctx.drawImage(s.renderer.domElement, i * 560, 84, 560, 780);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#e2ecf7';
      ctx.font = '600 25px system-ui, sans-serif';
      ctx.fillText(['体表', '肌肉', '骨骼'][i], 28 + 560 * i, 135);
      if (i > 0) {
        ctx.fillStyle = '#334155';
        ctx.fillRect(i * 560 - 1, 84, 2, 780);
      }
    }, { i, mode });
  }
  const data = await page.evaluate(() => sheet.toDataURL('image/jpeg', .96).split(',')[1]);
  const file = path.join(output, '二期-14-三视图.jpg');
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(file);
}

(async () => {
  mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    const page = await browser.newPage(contours
      ? { viewport: { width: 3840, height: 837 }, deviceScaleFactor: 2 }
      : { viewport: { width: 1600, height: 900 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await load(page);
    if (contours) {
      if (pairs) await reviewPairs(page);
      else if (bookCheck) await reviewBook(page);
      else await compareContours(page);
      assert.deepEqual(errors, []);
      return;
    }
    if (process.env.OVERVIEW) {
      await overview(page);
      assert.deepEqual(errors, []);
      return;
    }
    for (const view of views) {
      if (only && view.id !== only) continue;
      await prepare(page, view);
      const file = path.join(output, (layers ? '五期-' : contacts ? '三期-' : '二期-') + String(view.id).padStart(2, '0') + '-' + view.title + '.jpg');
      writeFileSync(file, await compose(page));
      console.log(file);
    }
    if (contacts) {
      if (!process.env.STILLS_ONLY && !only) await video(page, true);
      assert.deepEqual(errors, []);
      return;
    }
    if (!process.env.STILLS_ONLY && (!only || only === 14)) await video(page);
    if (process.env.EXTRA_CLIPS && !process.env.STILLS_ONLY && !only) await video(page, true);
    assert.deepEqual(errors, []);
    await page.close();
    if (!only || only === 14) await productScreens(browser);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
