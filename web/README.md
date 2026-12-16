# Web 3D 动态人体解剖伴读前端（`web/`）

本目录为《精准拉伸》纯 3D 动态人体解剖伴读系统的前端工程（Vite + TypeScript + Three.js，零后端依赖，不含任何 PDF 阅读组件或原书文本），内置全书 **40 个拉伸动作**三维骨骼肌束模型与 **14 套疼痛缓解处方**导览。

已发布版本见 [GitHub Pages](https://chengzhihuang.github.io/prescriptive-stretching-3d/)。在本目录运行 `npm run dev` 可查看工作区的最新版本。

支持桌面端宽屏三栏工作台与手机端竖屏 / 横屏自适应跟练视图（触控旋转缩放、四阶段实时读秒、疼痛处方快捷切换及正误代偿对比）。完整功能与使用说明请见仓库根目录 [`../README.md`](../README.md)。

人体网格和渲染代码并行加载。渲染模块下载期间可先阅读步骤和切换动作。模块就绪时采用最新选择。若体表网格尚未到达或加载失败，程序化人体可先行演示，完整网格到达后自动接替。资产版本、许可和重新导出步骤见[人体模型来源](src/assets/README.md)。

[全身接触修复与验收](../docs/全身接触修复与验收.md)包含 40 个动作的正误演示、连续碰撞数据、手部支撑距离和同机位视频。肌肉层和骨骼层按需获取，见[解剖资产](../docs/解剖资产.md)和[模型授权](public/anatomy/LICENSE.md)。[中英文动作复核](../docs/中英文动作复核.md)列出各动作的页码、技术细节和图文分歧。

[组织相交与肩带投影验收](../docs/图谱接触面与全书复测.md)记录两档图谱的检查方法和适用范围。使用 `npm run validate:exposure` 检查肩带，使用 `npm run survey:atlas -- --steps 10 --strict --output /tmp/atlas.json` 对 40 项做分区相交检查，后者需要 C++17 编译器。加 `--detail` 可列出全部相交部件对，加 `--strict` 会在检出任意相交时返回失败。默认生成清单，若双手之间有组织穿插也会失败。

[肩臂形态与自动验收](../docs/肩臂形态修复与验收.md)记录上臂截面、偏轴、肩心覆盖、骨段刚性、关节距离和组织体积的门槛。`npm run validate` 包含肩臂、刚性及双档投影检查。`npm run validate:anatomy -- --output /tmp/atlas.json` 复测两档全部组织相交。体表连续碰撞和浏览器性能复测所需环境见报告。

## 骨骼和肌肉验收

[全动作轮廓与肌束复测](../docs/全动作轮廓与肌束复测.md)记录 40 项的正误示范、阶段衔接与回程。可观看[同机位动态对照](../docs/images/全动作/contours.mp4)。需要保存分区、双臂、肌束和透视报告时，先创建目录并设置 `VALIDATION_REPORT_DIR`。

[逐项对照页](https://chengzhihuang.github.io/prescriptive-stretching-3d/review/)可以独立打开。页面按需加载当前动作和时刻的单张双图。跟练主页无需加载复测脚本、图片或数据。复测页固定记录八期到九期的变化，发布后如有新一轮对照，请同时更新基准版本、截图和测量数据。

使用 Playwright 和 Chrome 可在 `web/` 下从两份生产构建重新生成图片。先用 `npm run build` 生成 `dist/`，将 `PREVIOUS_DIST` 指向基准版本的构建目录。为避免覆盖已有记录，先输出到临时目录，核对后再替换相应版本的图片。设置 `CHROME_BIN` 可指定浏览器。

```sh
target=$(mktemp -d)
PAIR_REVIEW=1 node scripts/capture_comparison.cjs "$PREVIOUS_DIST" dist "$target"
CONTOURS=1 STILLS_ONLY=1 node scripts/capture_comparison.cjs "$PREVIOUS_DIST" dist "$target"
ATLAS_CONTOURS=1 node scripts/capture_comparison.cjs "$PREVIOUS_DIST" dist "$target"
BOOK_CHECK=1 node scripts/capture_comparison.cjs "$PREVIOUS_DIST" dist "$target"
CONTOURS=1 node scripts/capture_comparison.cjs "$PREVIOUS_DIST" dist "$target"
# 从形态对照、加密复测、回程、整轮播放和投影报告生成本地数据
node scripts/build_review.cjs
# 复测生产体表包，校验图谱报告、对照数据及 160 张双图，复制到 dist/review
npm run build:review
node scripts/check_review.cjs dist/review/index.html
```

### 生产包与性能复测

先运行 `npm run build`。发布检查 `npm run build:review` 包含 `npm run validate:packed -- --dist dist`。这一步直接读取浏览器使用的二进制包，核对 GLB 原始字节、绑定表和体表下载量。随后比对两条加载路径在 211 段动作首、中、末及三档呼吸下的 1,899 个姿态，另含 3,185 个回程和两端保持帧。遇到异常包、过期绑定或几何输出不一致会中止发布。

GitHub Actions 先核对体表包和图谱的摘要、对照页和性能报告。通过后才启动并行扫描，避免构建失败时继续占用计算资源。加密复测直接下载同一构建的体表包，所有任务通过后才部署 Pages。

加密复测按每段进度 0.5% 取样，并复测整轮播放。每帧直接比对体表边界、法线修正、位移修正和肌肉显示权重。同时按 Three.js 收到的更新区间重放五个顶点属性的增量写入，检查支撑解除和手指松开后是否仍有上一帧的数据。用以下命令可在本机复测。`--hashes` 可选，用于同一环境中核对[逐动作摘要](../docs/九期/体表打包.json)。动态姿态的摘要受浮点实现影响，逐帧判断在同一运行时内进行。生产体表包本身在 ARM64 与 x64 上须逐字节一致。

```sh
npm run validate:packed -- --dist dist --dense --hashes /tmp/stretch-packed.json
npm run validate:performance
```

第二条命令需要 Playwright 和 Chrome。脚本按桌面、手机竖屏、横屏各取五个独立浏览器上下文，取完整体表首绘中位数。三视口均值上限为 109.6 ms，肌肉和骨骼首次加载另计。暂停后须停止绘制，切换全部动作前后缓冲和纹理数量须一致。与硬件相关的计时在同一参考机上复测，详见[本次性能数据](../docs/九期-网页性能.json)。

用 `npm run preview` 启动生产预览，在另一终端运行 `node scripts/check_model_loading.cjs http://127.0.0.1:4173/`，端口按预览地址填写。此检查需要 Playwright，可用 `CHROME_BIN` 指定 Chrome。检查覆盖真实 Web Worker 的数据返回和终止、禁用或拒绝创建 Worker、运行出错和超时。以上场景均须在一次体表下载后绘出完整人体。另测资源损坏、延迟、缺失和 WebGL 上下文恢复。

运行 `node scripts/check_phase_playback.cjs http://127.0.0.1:4173/` 检查播放、暂停、连续切步和刷新分享链接。模型可能早于动作章节下载完成。脚本等到 `stretch-skin-drawn` 首帧标记出现且舞台就绪，再比对恢复的阶段、膝关节角度和身体位置，避免读到取景过程中临时使用的姿态。

运行 `node scripts/check_catalogue_draws.cjs http://127.0.0.1:4173/` 复测桌面和手机竖屏的 1,200 个显示状态。也可传入同一版本的发布地址。脚本从本地 GLB 和两档解剖包读取索引数量，在实际页面上逐动作进入四个阶段及错误示范。每次必须有对应动作和阶段的新帧提交到主画布。体表模式应绘制体表，肌肉模式应绘制肌肉和骨骼，骨骼模式应绘制骨骼。该检查能发现图层缺失或错误回退，像素遮挡、关节形状与穿插另由投影和三维几何检查判定。

运行 `npm run validate:windows` 检查肌束显示区域的部位、左右侧和遮挡。再用 `node scripts/check_muscle_views.cjs http://127.0.0.1:4173/` 在真实画布上逐束比对像素。桌面、竖屏和横屏各测 40 项的初拉和错误示范，第 8 项另测其余三个阶段。加上坐姿腰方肌的特殊窗口，共 254 个画面。第 8 项的两侧胸肋束、锁骨束都必须有独立的像素贡献，胸大肌不能透过背部中央。

比较两个版本时，在同一台空闲机器上交替运行生产构建。下面的脚本使用旧、新、新、旧和新、旧、旧、新的顺序。每个版本每个视口共 20 个冷启动上下文，合并原始样本后取中位数。三视口首绘中位数的等权平均值须同时满足 109.6 ms 上限和不慢于对照版。另测第 9 项拖动时的逐帧上传量和第 14 项肌肉视图更新耗时。第 9 项的上传量中位数不得增加。持续集成用 `--verify` 复算已保存的样本。新版的实测需要在同一台参考机上执行。

肌肉首显另做 40 对冷切换，三种视口共 240 次。每次新建浏览器上下文，等第 9 项初拉的完整人体绘出后点击肌肉按钮。每个视口的中位数均不得慢于对照版。第一条命令仅测冷切换，第二条加入整页性能测量并汇总。第三条可单独复算仓库中的记录。

```sh
PROFILE_COMPARE_MUSCLE="$PREVIOUS_DIST" node scripts/profile_viewer.cjs dist > /tmp/stretch-muscle.json
python3 scripts/compare_performance.py --previous "$PREVIOUS_DIST" --current dist --muscle /tmp/stretch-muscle.json --supplemental --output /tmp/stretch-performance.json
python3 scripts/compare_performance.py --verify ../docs/九期-网页性能.json --assets dist
```

`--supplemental` 在八轮主测试结束后另测每档 9 次导航事件，以及每版 8 组目录查询，每组 40 次输入。发布复核使用 `--assets dist`，要求配对冷切换记录齐全，并将体表包、两档图谱及组织绑定数据的 SHA-256 与生产构建逐一核对。任一模型文件更新后都需重新采样。

### 轮廓、接触和形态

`npm run validate:arm-profiles` 检查双侧肩根、上臂和肩下 100 mm 处的截面。沿肱骨的前 60 mm 每隔 10 mm 跟踪闭合截面，任一方向不足 60 mm 即失败。`npm run validate:returns` 按播放时钟以 60 Hz 复测 40 项回程与两端的保持帧，记录肩臂、腋下、髋膝的几何极值。两项均纳入 `validate:profiles` 和持续集成，全部计算在离线验收脚本中进行。

[胸大肌肩臂复测](../docs/胸大肌肩臂复测.md)包含两版同机位对照。运行 `npm run validate:pectoral -- --output /tmp/pectoral.json` 可按每段进度 1% 核对肩头与上臂轮廓。`npm run validate` 已包含这项检查。

[七期完整报告](../docs/骨间接触与肌肉分部验收.md)与[按动作和肌头查看结果](../docs/骨骼与肌头复测.html)保留两档独立数据。浏览器在肌肉视图求解共享组织接触面，骨骼视图另行拟合关节。两种视图必须分开检查。

完成 `npm ci` 后，以下命令在本目录执行。图谱和骨间接触检查使用 C++17 编译器。Python 3.12 需安装 NumPy、SciPy、libigl 2.6.3 和 ipctk 1.6.1，可用 `PYTHON` 指定解释器。

在 Linux x64 上单独运行体表 IPC 时，优先使用 Python 3.11。[ipctk 1.6.1](https://pypi.org/project/ipctk/1.6.1/) 的 Linux x64 预编译包随 Python 版本而异。实测 3.12 的包包含 AVX-512 指令，3.11 的包未见这组指令。GitHub 体表检查固定使用 3.11，独立骨间检查仍使用 3.12。首次在新环境运行时，先执行 `"${PYTHON:-python3}" -B scripts/ipc_runtime.py`，确认静态相交、两个端点分离但中途穿过、全程分离都能正确判定。原生库异常退出不能当作零相交。

### 控制本地扫描负载

先运行 `npm run test:scan`。这组小测试检查扫描锁、断点恢复、重复姿态和包围盒树更新，不加载全身模型。CI 也会核对本期两阶段计时记录，拒绝超时、缺组、少帧或引用其他版本报告的记录。图谱命令加 `--plan` 只统计去重前的姿态、精度档和工作进程数，不编译扫描器、不加载模型、不写验收报告。动作定位可从一个编号、一个精度档的端点开始。

```sh
npm run validate:joint-atlas -- --plan
work="$(mktemp -d)"
npm run survey:atlas -- --strict --ids 39 --lod mobile --steps 1 \
  --checkpoint "$work/resume" --output "$work/mobile-39.json"
```

本机图谱、骨间、IPC 体表和拟合扫描共享一把按用户区分的系统文件锁。前一项仍在运行时，新任务会直接报错退出。默认限一个计算工作进程或线程，系统允许时会调低优先级。命令关闭后锁自动释放，保留锁文件即可。不要并行启动不同档位、呼吸组和离线拟合。GitHub Actions 的隔离运行器按工作流预算执行，图谱每组最多使用三个 CPU 扫描进程。

多动作图谱复查可以按需指定本次预算，例如 `STRETCH_SCAN_WORKERS=4 npm run validate:anatomy -- --jobs 4 --plan`。实际扫描进程数取环境变量（1 至 5）、`--jobs` 及动作数中的最小值。另留一个线程处理姿态解码。Python 的拟合和体表检查也读取同一个上限，分别用 `--jobs` 和 `--threads` 指定用量。骨骼检查可用 `--serial` 限定为逐档执行。提高上限时仍保持跨命令互斥。

本地严格图谱检查可用 `--checkpoint DIR`。暂停后指定同一目录重新执行原命令。它会重新生成姿态并核对扫描器、资产、拓扑、首帧和每帧坐标的 SHA-256，只复用完整且无相交的结果。每项首帧仍重新建树。报告中 `frames` 为全部标签数，`scannedFrames` 含此前已完成的扫描，`resumedFrames` 为其中本次恢复的帧数。CI 不读取本机断点。

### 限时图谱检查

Apple Silicon 本机需要能访问 Metal 的进程、Xcode 命令行工具和带开发头文件的原生 Node。以下命令从 `web/` 执行，示例给四个工作线程和一个调度线程留出预算。省略工作线程环境变量时仍限一个。离线检查器不会打入网站。

```sh
# 40 个动作的七类图谱相交与独立骨间接触，共用 30 分钟
STRETCH_SCAN_WORKERS=4 npm run validate:scan -- --plan
"${PYTHON:-python3}" -c 'import numpy, scipy, igl; from igl.copyleft.cgal import remesh_self_intersections'
work="$(mktemp -d)"
STRETCH_SCAN_WORKERS=4 npm run validate:scan -- --full --output "$work/all"

# 仅检查图谱时用下列命令，不必在两层检查之后重复运行
STRETCH_SCAN_WORKERS=4 npm run validate:atlas-fast -- --plan
STRETCH_SCAN_WORKERS=4 npm run validate:atlas-fast -- --pilot
work="$(mktemp -d)"
STRETCH_SCAN_WORKERS=4 npm run validate:atlas-fast -- --full --output "$work/atlas"
```

两种入口默认只打印计划。两层检查需要配置好下文独立骨骼检查的 Python 环境。它先用图谱检查器执行六组错位预检、标准组、加密组和历史用例，再按两档模型并行执行 `--metal --steps 100` 独立骨骼复测。两层共用一个单调时钟。只在根目录 `complete.json` 出现且校验通过后才算整轮完成。子目录 `atlas/complete.json` 只证明图谱部分完成。

仅检查图谱时，单独预检适合估时，正式运行已含预检，可以直接执行最后两行。输出目录须为新目录。程序先用 CPU 与 Metal 对照已知相交、共享顶点、重复绑定、近共面及极短交线，再检查 10 个动作的两档模型与三档呼吸。21 等分的路径保留第 13 项错误示范的 10/21、第 40 项回程的 12/21 和错误示范的 13/21。也可用 CPU 入口 `npm run validate:atlas-between -- --lod desktop --breath 0` 独立复现一组。

预估包含预检、按实际吞吐量折算的全书与第 39 项加密扫描、另留的一分钟调度余量。预估达到 30 分钟就不启动全量，运行中也按 30 分钟总预算停止。换机器、改变并发数或当前负载都会影响耗时。没有 Metal 时请用下节的 CPU 入口。限时命令不会自动回退到长时间运行的 CPU 扫描。

每项动作按自身姿态建立空间索引，每帧更新包围盒。只有节点、权重完全相同的绑定才可合并空间查询，并且每帧都复核输出坐标。GPU 用保守方向判定排除确定分离的面。其余候选恢复原始标签和绕序，交给原双精度相交算法判定。共用一个顶点的折叠仍须检查。坐标不符、队列溢出、着色器失败、报告缺片都会中止验收。

图谱阶段的 `atlas/complete.json` 中，`elapsedMS` 包括本机编译、预检、真实姿态解码、扫描和报告检查。用 `atlas/merged.json` 核对 40 个动作的标准组。第 39 项另见六份 `*-dense-*.json`，错位取样在 `between-*.json`。预检、分片中立位和历史回归单独计数。本次不读本地断点。体表 IPC、逐分部体积、浏览器性能和远端 GitHub Actions 另行验证。

本次[计时记录](../docs/九期/图谱扫描性能.json)中，图谱检查器内部用时 18 分 24.734 秒，包含独立骨间接触验证的两阶段整轮用时 **24 分 17.546 秒**。用下面的命令检查分组数、逐项姿态数、扫描量、时间上限和结果文件的摘要。重新生成时先更新模型验收报告，再在命令末尾附上这次全量运行的根目录 `"$work/all"`。

```sh
node scripts/anatomy/metal/timing.mjs --require-combined ../docs/九期/图谱扫描性能.json
```

### 无 Metal 时的 CPU 检查

`npm run survey:atlas -- --strict --indexed --ids 13,40 --steps 21 --lod desktop` 使用四叉包围盒树，把每个节点的四个子包围盒同时比较。逐帧核验共用绑定的坐标，保留同一位置上的每个组织和原始面片绕序。只在新的严格检查中开启。默认的逐分部 CPU 算法仍可作独立对照和断点续扫。两者均使用相同的双精度交线判定。CPU 版耗时与 Metal 有差异，长任务前先测本机吞吐量。

### 完整验收

在 Apple Silicon 上，先运行上面的 `validate:scan -- --full` 一次。图谱及骨间接触以同一次运行的根目录记录为准。下面是另外计时的发布检查，涵盖动作、体表连续碰撞、负例及轮廓。各命令串行执行。可先设置 `export STRETCH_SCAN_WORKERS=4` 给轮廓和刚性复测分配最多四个工作线程。

```sh
npm run validate
bash scripts/compare_motion.sh 8f7f38a85106d00ec0ef2dcef9a67b11822b5215 /tmp/stretch-motion.json
CONTOUR_STRESS=1 npm run validate:profiles
npm run validate:exposure -- --catalogue /tmp/shoulder-views.json
node scripts/anatomy/cage/verify.mjs --report /tmp/stretch-cage.json
npm run validate:arm-volume -- --output /tmp/arm37.json
npm run validate:rigidity -- --strict --steps 100 --jobs 4 --output /tmp/stretch-rigidity.json
"${PYTHON:-python3}" scripts/anatomy/refine/test_envelope.py
for breath in 0 1; do
  STRETCH_BREATH=$breath npm run validate:collisions -- --steps 100 --output "/tmp/skin-$breath.json"
done
STRETCH_BREATH=0.5 npm run validate:collisions -- --steps 200 --output /tmp/skin-mid.json
npm run validate:collisions -- --replay --output /tmp/replay.json
npm run validate:collisions -- --mistake-rates --ids 39 --output /tmp/mistake-rates.json
```

只有需要独立 CPU 复算或缺少 Metal 时才执行下面的替代流程。运行时间可能达到数小时，建议先预估并按动作分组。全书、错位取样、加密区间、历史帧、骨间接触都要检查。用 `--checkpoint` 续扫时需要去掉 `--indexed`。

```sh
npm run validate:atlas-cases -- --output /tmp/atlas-cases.json
node scripts/anatomy/checkAtlasCases.mjs /tmp/atlas-cases.json
for breath in 0 1 0.5; do
  extra=()
  if [ "$breath" = 0.5 ]; then extra+=(--returns); fi
  npm run validate:atlas-between -- --indexed --breath "$breath" "${extra[@]}" --output "/tmp/between-$breath.json"
  npm run validate:atlas-precision -- --fine --indexed --breath "$breath" --output "/tmp/dense-$breath.json"
done
for breath in 0 1; do
  npm run validate:anatomy -- --indexed --jobs 4 --breath "$breath" --output "/tmp/atlas-$breath.json"
done
npm run validate:joint-atlas -- --indexed --jobs 4 --output /tmp/atlas-mid.json
node scripts/anatomy/atlasReport.mjs /tmp/atlas.json /tmp/atlas-0.json /tmp/atlas-mid.json /tmp/atlas-1.json
npm run validate:bones -- --serial --steps 100 --output /tmp/bones.json
```

`npm run validate` 包含 40 项逐分部体积、长骨刚性、关节间距、三种模式切换和双档肩带投影。`compare_motion.sh` 需要本地 Git 历史包含八期发布提交，按同一版 Three.js 比较原路径、手脚支点、道具和相机。第 18 项回程还按每 0.1% 播放时间复核它在原路径上的对应姿态。

`validate:profiles` 核对 40 个动作的双臂、14 个体表分区、18 个折角分区、77 束示意及透视。默认每段取 101 个姿态，分别检查呼吸参数 0、1。`CONTOUR_STRESS=1` 改为每段 201 个姿态并加入呼吸参数 0.5。两组都需通过。肌束边界检测同时考虑抗阻和相邻姿态之间的线性运动。运行 `validate:collisions` 时可以用 `--threads N` 限制 IPC 并行度。

`validate:exposure -- --catalogue` 用两档图谱计算双肩的背面、后斜、腋下、侧面和前斜投影。检查各动作五个姿态和每条过渡的中点，回到定姿时加测 25% 和 75%。肌肉与骨骼使用同一个深度缓冲，排除教学标记的遮挡，检出肩胛骨、近端肱骨或外侧锁骨露出就报错。

`--replay` 使用与跟练相同的 `PhasePlayback`，每秒取 60 帧。每个动作从开始定姿走完一轮，直至回到下一轮的定姿保持。呼吸、发力和姿态同时更新，切换阶段仍保留前帧检查连续碰撞。此项补充检查正确动作在时间轴上的衔接，正误示范和所有手动切换路径仍由分段检查覆盖。

体积求解检查会对两侧肩臂、腋下、髋、膝的内部单元分区求和，测量相邻姿态的变化。图谱检查把运动中的封闭体表作为独立边界，分别记录肌肉之间、肌肉与骨骼、骨骼之间、肌肉与体表、骨骼与体表的相交。两档图谱均在呼吸参数 0、0.5 和 1 下复测 40 项。第 13、18、19、27、29、40 项另加密至每 0.5% 一次。独立骨骼视图另用 `validate:bones` 测穿入深度。CPU 版百步骨骼复测需要数十 GB 临时空间，发布工作流运行 20 步版。

### 独立骨骼和轮廓复测

Apple Silicon 上可按以下方式运行。逐档的骨骼检查会让每个姿态通过 Metal 候选筛选和 CPU 双精度判定，仅把中立位与每项的五个端点写入临时文件。每档 201 个端点再用独立 CPU 搜索核对相交结果，并用 libigl 双向测量关节穿入深度。发现两种搜索结果不一致即中止。骨间相交沿用零交线长度容差。

```sh
work="$(mktemp -d)"
npm run validate:bones -- --serial --metal --steps 100 --output "$work/bones.json"
STRETCH_SCAN_WORKERS=4 npm run validate:rigidity -- --strict --steps 100 --jobs 4 --output "$work/rigidity.json"
STRETCH_SCAN_WORKERS=4 npm run validate:profiles
CONTOUR_STRESS=1 STRETCH_SCAN_WORKERS=4 npm run validate:profiles
```

刚性和体积检查按精度与视图拆成四组。轮廓检查把独立项目分配给同一批工作线程，保留两版胸大肌、双臂截面、分区轮廓、回程、肌束、越界及腋下检查。共享本机扫描锁。没有显式设置工作线程预算时按单线程执行。

肌肉视图还逐一检查各肌肉及骨骼分部自身的面片翻折和穿插。`validate:atlas-cases` 可快速复现 21 个高风险时刻，`validate:joint-atlas` 在中间呼吸参数的全书网格之外，逐帧重放所有正确示范的回程和前后各一帧，使用跟练当时的呼吸量。两项均使用网页实际加载的解剖资产，发布时会核对文件摘要与[验收记录](../docs/九期/图谱与体表.json)。

`npm run validate` 会在两档完整图谱中各检查第 39 项的 54 个实时姿态，另用 9 份 ARM64 和 x64 原始体表重新求解。运行 `npm run validate:atlas-precision -- --fine --lod mobile --breath 0.5` 可复测其中一组密集采样。发布前会覆盖两档精度、三档呼吸、全部五条路径，回程及错误示范的三个区间加密至每 0.01% 一帧。每组要求七类相交为零。40 项严格检查同时按解剖名称选择右手食指末节指骨，要求每片三角面的最短高至少达到一个坐标网格间距。详见[复测结果](../docs/全动作轮廓与肌束复测.md#第-39-项的跨平台复测)和[复现方法](../docs/解剖资产.md#第-39-项的跨平台复测)。

## 历史验收记录

[第二阶段运动解剖与碰撞验收](../docs/全身运动解剖与碰撞验收.md)保留重构前后的模型图及本轮修复前的穿插记录。

[第一阶段体表与性能复测](../docs/人体重构与性能复测.md)保留此前的基线。早期动作、接触误差和性能记录见 [3D 动作与性能验收](../docs/3D动作与性能验收.md)。

局部透视的串色修正、坐姿腰方肌同机位对照图和全书逐项结果见 [肌束显示验收](../docs/全书肌束显示验收.md)。

抬臂同机位对照、肘髋膝近景和 40 项动作的关节检查见 [全书关节蒙皮验收](../docs/全书关节蒙皮验收.md)。

右后肩截图角度的修形对照、四步按钮录屏及当时的性能数据见 [后肩与阶段播放验收](../docs/后肩与阶段播放验收.md)。

## 常用脚本

```sh
npm install       # 安装依赖
npm run dev       # 启动本地开发服务器 (http://127.0.0.1:5173/)
npm run validate  # 校验 40 个动作的模型路径长度、透视、接触、关节、肌束与播放
npm run validate:playback # 全书阶段推进、发力、暂停及切步连续性
npm run validate:muscles  # 肌束表面、纤维朝向、抗阻形变与关节连续性
npm run validate:joints   # 双侧肩、肘、髋、膝的网格变形与过渡采样
npm run validate:contacts # 单独运行蒙皮体表接触与防穿模采样校验
npm run validate:supports # 叠手、托头、后颈、锁骨和扶膝的 5 毫米支点检查
npm run validate:atlas    # 两档骨骼与肌肉、缓存和异常处理
npm run validate:profiles # 1% 间隔，双侧轮廓、肌束形态、越界与肩、腋、髋部透视
CONTOUR_STRESS=1 npm run validate:profiles # 额外复测，0.5% 间隔，含半吸气
npm run validate:arm-profiles # 40 项双臂截面和局部起伏，保留胸大肌专项
npm run validate:pace # 1% 和 0.1% 网格的肩肘腕移动与转角，含第 18 项握持距离
npm run validate:contours # 双侧肩臂、腋下、髋膝的凸凹、相邻面夹角、姿态间的面积界
npm run validate:axilla # 背阔肌、大圆肌、冈上肌和臀大肌在原预设视角下的透视连续性
npm run validate:containment # 全部 77 束与封闭体表，含抗阻着色器位移和双层连续扫掠
# 以下 IPC 测试需要安装 ipctk 和 numpy，详见验收报告
npm run validate:shoulders # 第 9、13、14 项全身体表静态自交与连续碰撞
npm run validate:collisions -- --steps 10 --output /tmp/stretch-contacts.json # 静态或连续碰撞均令检查失败
for breath in 0 1; do
  STRETCH_BREATH=$breath npm run validate:collisions -- --steps 100 --output "/tmp/stretch-$breath.json"
done
STRETCH_BREATH=0.5 npm run validate:collisions -- --steps 200 --output /tmp/stretch-mid.json
npm run survey:contacts -- --ids 13 14 --output /tmp/stretch-survey.json # 指定动作，仅输出报告
npm run build     # TypeScript 类型检查并构建静态站点至 dist/
npm run preview   # 本地预览生产构建产物 (http://127.0.0.1:4173/)
```

如需在修改支撑姿态后重算第 18 项的回程时间表，运行 `npm run validate:pace -- --calibrate`，再单独运行 `npm run validate:pace` 和完整验收。生成器沿原轨迹测量双臂运动量，固定首尾和中点，仅分配回程内的时间。日常构建使用随仓库提供的时间表。
