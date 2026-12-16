'use strict';

const rows = window.reviewData;
const $ = (id) => document.getElementById(id);
const viewer = document.querySelector('.viewer');
const list = $('list');
const stages = Array.from($('stages').children);
const format = new Intl.NumberFormat('zh-CN');
const num = (id) => String(id).padStart(2, '0');
let action, phase, request;
const site = 'https://chengzhihuang.github.io/prescriptive-stretching-3d/';

function node(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

function change(id, step = phase) {
  location.hash = num(id) + '-' + step;
}

for (const r of rows) {
  const option = node('option', num(r.id) + '　' + r.chinese);
  option.value = r.id;
  $('mobile').append(option);
}

function directory() {
  const query = $('search').value.trim().toLowerCase();
  list.replaceChildren();
  let section,
    count = 0;
  for (const r of rows) {
    if (![num(r.id), r.chinese, r.english, r.region].some((x) => x.toLowerCase().includes(query))) continue;
    if (r.region !== section) {
      section = r.region;
      list.append(node('h2', section));
    }
    const button = node('button', r.chinese);
    button.prepend(node('span', num(r.id)));
    button.dataset.id = r.id;
    button.onclick = () => change(r.id);
    list.append(button);
    count++;
  }
  $('count').textContent = count + ' 项';
  if (!count) list.append(node('p', '没有匹配的动作'));
  highlight(false);
}

function highlight(reveal) {
  for (const button of list.querySelectorAll('button')) {
    if (+button.dataset.id !== action) button.removeAttribute('aria-current');
    else {
      button.setAttribute('aria-current', 'true');
      if (reveal && list.clientHeight) {
        const top = button.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (top < 0 || top + button.offsetHeight > list.clientHeight) {
          list.scrollTop += top - list.clientHeight * 0.45;
        }
      }
    }
  }
}

const angleRegions = {
  arm: [
    ['shoulderCap', '肩峰'],
    ['posteriorShoulder', '后肩'],
    ['outerArm', '大臂外侧'],
  ],
  axilla: [['axilla', '腋下']],
  hip: [['seat', '臀外侧']],
  hipFront: [['hipFront', '髋前']],
  groin: [['groin', '腹股沟']],
  knee: [['patella', '膝前']],
  kneeBack: [['kneeFold', '膝窝']],
};
const segmentNames = {
  'setup-stretch': '初拉',
  'stretch-resist': '抗阻',
  'resist-deepen': '加深',
  'stretch-deepen': '加深',
  'resist-stretch': '恢复初拉',
  'setup-mistake': '错误示范',
  'deepen-setup': '加深后回程',
  'stretch-setup': '初拉后回程',
};

function regionTable() {
  const area = $('region').value;
  const sides = $('side').value === 'both' ? ['R', 'L'] : [$('side').value];
  const body = $('locations');
  const { regions, angles, cuts, kneeCover } = window.reviewLimits;
  body.replaceChildren();
  $('regionCaption').textContent =
    area === 'cuts'
      ? '沿上臂轴从肩关节向下，在 0–60 mm 内每隔 10 mm 取一个截面，逐个寻找最窄方向。臂径在肩下 100 mm 处测量。长弦跨 130 mm，短弦跨 40 mm。'
      : '每格列出全程极值和出现位置。隆起和凹陷以周围网格为参照，折角是相邻两片三角面的法线夹角。进度按所在动作段计算。';
  function metric(key, label, index, limit, comparison = '≤') {
    const angle = comparison === '<';
    const minimum = comparison === '≥';
    const unit = angle ? '°' : ' mm';
    const line = document.createElement('tr');
    const title = node('th', label);
    title.scope = 'row';
    line.append(title);
    for (const data of rows[action - 1].measurements) {
      const values = sides.map((side) => [side, ...data[key + side + (angle ? 'Turn' : '')][index]]);
      const best = values.sort((a, b) => (minimum ? a[1] - b[1] : b[1] - a[1]))[0];
      const [side, value, path, step, breath, station] = best;
      const decimals = Math.abs(value - limit) < 0.005 ? 4 : 2;
      const cell = node('td', value.toFixed(decimals) + unit);
      if (minimum ? value < limit : angle ? value >= limit : value > limit) cell.className = 'alert';
      if (path) {
        const at = (side === 'R' ? '右' : '左') + ' · ' + segmentNames[path] + ' ' + step + '%';
        const note = node('small', at);
        note.title = '呼吸参数 ' + breath;
        cell.append(note);
        if (station !== undefined) cell.append(node('small', '肩下 ' + station + ' mm'));
      }
      line.append(cell);
    }
    line.append(node('td', comparison + ' ' + limit + unit));
    body.append(line);
  }
  if (area === 'cuts') {
    const labels = {
      minRoot: '肩根最窄处',
      minDiameter: '最小臂径',
      maxDiameter: '最大臂径',
      height: '最小外侧高度',
      bulge: '长弦隆起',
      hollow: '长弦凹陷',
      localBulge: '短弦隆起',
      localHollow: '短弦凹陷',
      jump: '每步高度变化',
    };
    for (const [name, label] of Object.entries(labels)) {
      if (name in cuts.minimum) metric(area, label, name, cuts.minimum[name], '≥');
      else metric(area, label, name, cuts.maximum[name]);
    }
    return;
  }
  if (area === 'knee') {
    metric('cover', '膝前最小投影', 0, kneeCover[0], '≥');
    metric('cover', '膝前最大投影', 1, kneeCover[1]);
  }
  ['局部隆起', '局部凹陷', '宽区隆起', '宽区凹陷', '局部每步变化', '宽区每步变化'].forEach((label, i) =>
    metric(area, label, i, regions[area][i])
  );
  for (const [key, label] of angleRegions[area]) {
    metric(key, label + '外凸角', 0, angles[key][0], '<');
    metric(key, label + '内凹角', 1, angles[key][1], '<');
  }
}

function measure(r) {
  const body = $('metrics');
  body.replaceChildren();
  const tests = [
    ['肩根 0–60 mm 最窄处', 'root', 60, ' mm'],
    ['肩下 100 mm 处最小臂径', 'arm', 78, ' mm'],
    ['肩臂外侧最大折角', 'shoulderTurn', 60, '°', true],
    ['臀外侧最大折角', 'hipTurn', 65, '°', true],
    ['膝前最大折角', 'kneeTurn', 60, '°', true],
    ['膝前最小投影', 'knee', 30, ' mm'],
    ['过渡时关节面面积比例下界', 'area', 5, '%'],
    ['肌束最窄轴相对参考值', 'axis', 70, '%'],
    ['局部轮廓与面形超限项', 'regions'],
    ['双臂截面超限样本', 'armSamples'],
    ['形态超限的肌束', 'shapes'],
    ['肌束自交的状态数', 'intersects'],
    ['未通过体表边界检查的肌束', 'bounds'],
  ];
  if (r.windowTest) tests.push(['腋后覆盖不足的样本', 'windows']);
  for (const [label, key, limit, unit, upper] of tests) {
    const line = document.createElement('tr');
    const title = node('th', label);
    title.scope = 'row';
    line.append(title);
    for (const data of [r.before, r.after]) {
      const val = data[key];
      const cell = node('td', limit ? val.toFixed(2) + unit : format.format(val));
      if (upper ? val >= limit : limit ? val < limit : val > 0) cell.className = 'alert';
      line.append(cell);
    }
    line.append(node('td', limit ? (upper ? '< ' : '≥ ') + limit + unit : '0'));
    body.append(line);
  }
  $('scope').textContent = r.paths + ' 段 · ' + format.format(r.poses) + ' 个姿态 · ' + r.bundles + ' 束示意结构';
  if ($('byRegion').open) regionTable();
  const f = r.fine;
  $('fine').textContent =
    '新版以 3 档呼吸参数复测了 ' +
    format.format(f.frames) +
    ' 个姿态。肩根最窄处 ' +
    f.root.toFixed(2) +
    ' mm，肩下 100 mm 处最小臂径 ' +
    f.arm.toFixed(2) +
    ' mm，膝前最小投影 ' +
    f.knee.toFixed(2) +
    ' mm，过渡面积比例下界 ' +
    f.area.toFixed(2) +
    '%，最窄肌束轴为参考值的 ' +
    f.axis.toFixed(2) +
    '%。' +
    format.format(f.probes) +
    ' 个采样点均在体表内。另检查三角面相交、抗阻形变及 ' +
    format.format(f.intervals) +
    ' 段肌束与体表同步移动的线性过渡。';
  if (f.anteriorFold) {
    $('fine').textContent +=
      ' 后斜机位共检查 ' + format.format(f.anteriorFold.samples) +
      ' 次投影。四束胸大肌的上臂端连续可见，最低显示权重为 ' +
      f.anteriorFold.min.toFixed(3) + '，胸前起点均被身体遮挡。';
  }
  $('playback').textContent =
    '按每秒 60 帧复测整轮正确示范，共 ' +
    format.format(f.playback) +
    ' 帧，其中回程 ' +
    format.format(f.returning) +
    ' 帧，未检出体表自交或示意肌束越界。回程连同前后各一帧，肩根最窄处从 ' +
    f.previousReturnWidth.toFixed(2) +
    ' mm 变为 ' +
    f.returnWidth.toFixed(2) +
    ' mm。';
  $('atlas').textContent =
    '桌面与手机两档图谱共检查 ' +
    format.format(r.atlas.frames) +
    ' 帧，含三档呼吸、各段端点和跟练回程。各肌肉与骨骼分部内部、各分部之间和它们与体表之间，均未检出穿模。另从五个方向检查双肩，共 ' +
    format.format(r.atlas.views) +
    ' 次投影，未见肩胛骨、近端肱骨或外侧锁骨异常外露。';
}

function loadPair(r) {
  const path = 'images/' + num(r.id) + '-' + phase + '.webp';
  const message = $('message');
  message.hidden = false;
  message.textContent = '正在读取对照图…';
  const img = new Image();
  request = img;
  img.onload = () => {
    if (request !== img) return;
    $('canvas').style.setProperty('--image', 'url("' + path + '")');
    message.hidden = true;
  };
  img.onerror = () => {
    if (request === img) message.textContent = '对照图读取失败，请刷新后重试';
  };
  img.src = path;
}

function render() {
  const match = /^#(\d{1,2})-([1-4])$/.exec(location.hash);
  const r = (match && rows[+match[1] - 1]) || rows[16];
  phase = match && rows[+match[1] - 1] ? +match[2] : 2;
  if (action !== r.id) {
    action = r.id;
    $('mobile').value = String(action);
    $('number').textContent = num(action);
    $('name').textContent = r.chinese;
    $('english').textContent = r.english;
    measure(r);
    highlight(true);
  }
  const caption = r.chinese + ' · ' + stages[phase - 1].textContent;
  document.title = caption + ' · 精准拉伸复测';
  $('canvas').setAttribute('aria-label', caption + '，左侧修复前，右侧修复后');
  $('hint').textContent = num(r.id) + ' / 40　' + caption;
  const links = ['&phase=setup', '&phase=deepen', '&phase=deepen', '&phase=setup&mode=mistake'];
  $('live').href = site + '#stretch=' + encodeURIComponent(r.slug) + links[phase - 1];
  $('live').textContent = phase === 3 ? '从加深开始播放 ↗' : '打开 3D 示范 ↗';
  stages.forEach((button, i) => button.setAttribute('aria-pressed', String(phase === i + 1)));
  loadPair(r);
}

function compare(split) {
  viewer.classList.toggle('split', split);
  $('both').setAttribute('aria-pressed', String(!split));
  $('split').setAttribute('aria-pressed', String(split));
  $('divider').hidden = !split;
}

function expand(zoom) {
  document.body.classList.toggle('zoom', zoom);
  for (const other of document.querySelectorAll('nav, .choose, header, .results, footer')) other.inert = zoom;
  const btn = $('expand');
  btn.title = zoom ? '退出放大（Esc）' : '放大对照图';
  btn.setAttribute('aria-label', btn.title);
  btn.setAttribute('aria-pressed', String(zoom));
  btn.focus({ preventScroll: true });
}

$('search').oninput = directory;
$('region').onchange = $('side').onchange = regionTable;
$('byRegion').ontoggle = () => {
  if ($('byRegion').open) regionTable();
};
$('mobile').onchange = (e) => change(+e.target.value);
$('prev').onclick = () => change(action === 1 ? rows.length : action - 1);
$('next').onclick = () => change((action % rows.length) + 1);
$('both').onclick = () => compare(false);
$('split').onclick = () => compare(true);
$('divider').oninput = (e) => $('canvas').style.setProperty('--divider', e.target.value + '%');
$('expand').onclick = () => expand(!document.body.classList.contains('zoom'));
stages.forEach((button, i) => (button.onclick = () => change(action, i + 1)));
window.addEventListener('hashchange', render);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('zoom')) return expand(false);
  if (e.ctrlKey || e.altKey || e.metaKey || e.target.matches('input, select')) return;
  if (e.key === 'ArrowLeft') $('prev').click();
  else if (e.key === 'ArrowRight') $('next').click();
  else if (/^[1-4]$/.test(e.key)) change(action, +e.key);
});
directory();
compare(matchMedia('(max-width: 940px)').matches);
render();
