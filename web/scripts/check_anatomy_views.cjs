// Production preview, Playwright and optional CHROME_BIN. Pass a second argument for screenshots.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const url = process.argv[2] || 'http://127.0.0.1:4173/';
const captures = process.argv[3];

async function check(browser, name, width, height) {
  const mobile = width <= 900;
  const detailedMobile = name === 'high-density';
  const compact = !detailedMobile && (mobile || name === 'low-memory');
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile, deviceScaleFactor: detailedMobile ? 2 : 1 });
  await page.addInitScript(low => {
    Object.defineProperty(navigator, 'deviceMemory', { value: low ? 2 : 8 });
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 8 });
  }, name === 'low-memory');
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && /WebGLProgram|Shader Error/.test(msg.text())) errors.push(msg.text());
  });
  page.on('request', req => {
    if (/\/anatomy\/|\/AnatomyAtlas-/.test(req.url())) requests.push(new URL(req.url()).pathname);
  });
  await page.route('**/Stage3D-*.js', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace(/(loadStretch\(\w+,\w+="setup",\w+=!1\)\{)/, '$1window.observedStage=this;');
    assert.notEqual(source, body, 'Unable to observe the stage');
    await route.fulfill({ response, body });
  });
  const choose = mode => page.click('[data-anatomy="' + mode + '"]');
  const wait = async (mode, status = 'ready') => {
    await page.waitForSelector('[data-anatomy-mode="' + mode + '"][data-anatomy-state="' + status + '"]');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('#anatomy-modes [aria-pressed="true"]').getAttribute('data-anatomy'), mode);
  };
  const state = () => page.evaluate(() => {
    const s = observedStage, p = s.playback;
    // OrbitControls reconstructs camera coordinates from spherical angles.
    const coordinates = vector => vector.toArray().map(n => Number(n.toFixed(10)));
    return {
      slug: s.currentSpec.slug, time: p.time, phase: p.phase, playing: s.isPlaying, labels: s.showLabels,
      position: coordinates(s.camera.position), target: coordinates(s.controls.target),
      joints: Object.values(s.rig.joints).map(b => b.matrixWorld.toArray()),
    };
  });
  const layers = () => page.evaluate(() => {
    const s = observedStage, rig = s.rig.root;
    const visible = name => !!rig.getObjectByName(name)?.visible;
    return { skin: visible('HumanSurface'), simple: visible('Cranium'), atlas: visible('AnatomyAtlas'),
      nerve: s.muscles.items.some(i => i.spec.role === 'nerve' && i.mesh.visible),
      pins: s.muscles.items.some(i => i.originPin.visible && i.insertionPin.visible),
      active: s.muscles.items.some(i => !i.spec.role && i.mesh.visible) };
  });
  const verifyAtlas = async mode => {
    const details = await page.evaluate(() => {
      const s = observedStage;
      const bones = s.atlas.layers.get('skeleton'), muscle = s.atlas.layers.get('muscle');
      const color = muscle.mesh.geometry.getAttribute('color').array;
      const ranges = muscle.targets[s.currentSpec.slug] ?? [];
      // A visible group alone cannot prove that the real meshes drew, or
      // that switching exercise updated the per-vertex highlight.
      const colored = ranges.some(([first, count]) => {
        for (let i = first * 3; i < (first + count) * 3; i += 3) {
          if (color[i] !== muscle.colors[i]) return true;
        }
        return false;
      });
      return {
        skeletal: bones.mesh.visible && bones.mesh.isMesh && bones.mesh.geometry.attributes.frame.count === bones.link.length && bones.mesh.geometry.index.count > 0,
        muscle: muscle.mesh.visible && muscle.mesh.isMesh && muscle.mesh.geometry.attributes.frame.count === muscle.link.length && muscle.mesh.geometry.index.count > 0,
        highlight: muscle.active === s.currentSpec.slug && colored,
      };
    });
    assert.ok(details.skeletal);
    assert.equal(details.muscle, mode === 'muscle');
    if (mode === 'muscle') assert.ok(details.highlight, 'No per-exercise muscle highlight');
  };
  const capture = async mode => {
    if (captures) await page.screenshot({ path: path.join(captures, name + '-' + mode + '.png') });
  };

  try {
    if (name === 'landscape') await page.addInitScript(() => { window.DecompressionStream = undefined; });
    await page.goto(url + '#stretch=piriformis-seated&phase=stretch');
    await page.waitForFunction(() => performance.getEntriesByName('stretch-skin-drawn').length);
    await wait('skin');
    assert.deepEqual(requests, [], 'Loaded atlas on the initial skin view');
    assert.deepEqual(await layers(), { skin: true, simple: false, atlas: false, nerve: false, pins: false, active: true });
    if (name === 'desktop') {
      const box = await page.locator('#stage3d-canvas canvas').boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const preset = await state();
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 28, y - 18, { steps: 5 });
      await page.mouse.up();
      await page.waitForFunction(() => !observedStage.rafId);
      assert.notDeepEqual((await state()).position, preset.position);
    }
    const start = await state();
    await capture('skin');

    if (name === 'desktop') {
      // A response arriving after the user has returned to skin must stay hidden.
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route('**/anatomy/skeleton*.bin*', async route => { await gate; await route.continue(); }, { times: 1 });
      await choose('skeleton');
      await page.waitForFunction(() => observedStage.rig.root.getObjectByName('Cranium')?.visible);
      assert.ok(!requests.some(file => file.includes('/anatomy/muscle')), 'Skeleton downloaded the muscle layer');
      await choose('skin');
      await wait('skin');
      release();
      await page.waitForLoadState('networkidle');
      assert.equal((await layers()).skin, true);
      assert.equal((await layers()).atlas, false);
      await page.route('**/anatomy/muscle*.bin*', route => route.abort(), { times: 1 });
      await choose('muscle');
      await wait('skin', 'fallback');
      assert.equal((await layers()).skin, true);
      await page.click('#btn-retry-anatomy');
    } else await choose('muscle');
    await wait('muscle');
    await verifyAtlas('muscle');
    assert.deepEqual(await state(), start, 'Switching views changed the paused pose or camera');
    assert.deepEqual(await layers(), { skin: false, simple: false, atlas: true, nerve: false, pins: false, active: true });
    await capture('muscle');
    await choose('skeleton');
    await wait('skeleton');
    await verifyAtlas('skeleton');
    assert.deepEqual(await state(), start);
    assert.deepEqual(await layers(), { skin: false, simple: false, atlas: true, nerve: true, pins: true, active: true });
    await capture('skeleton');
    assert.equal(requests.filter(req => req.endsWith('/anatomy/cage.bin')).length, 1);
    for (const layer of ['skeleton', 'muscle']) {
      const file = '/anatomy/' + layer + (compact ? '-mobile' : '') + '.bin';
      assert.ok(requests.some(req => req.endsWith(file)), 'Missing ' + file);
      assert.ok(requests.filter(req => req.includes('/anatomy/' + layer)).every(req => req.endsWith(file)),
        'Unexpected atlas resolution for ' + name);
    }
    const loaded = requests.length;
    const resources = () => page.evaluate(() => ({ ...observedStage.renderer.info.memory }));
    const warm = await resources();
    for (const mode of ['skin', 'muscle', 'skeleton']) {
      await choose(mode);
      await wait(mode);
      assert.deepEqual(await state(), start, 'Revisiting ' + mode + ' moved the paused view');
    }
    assert.deepEqual(await resources(), warm, 'Revisiting layers allocated more geometry or textures');
    const frames = () => page.evaluate(() => observedStage.renderer.info.render.frame);
    const before = await frames();
    await page.waitForTimeout(1100);
    assert.equal(await frames(), before, 'Paused anatomy view rendered additional frames');
    if (name === 'desktop') {
      await page.evaluate(() => {
        window.loss = observedStage.renderer.getContext().getExtension('WEBGL_lose_context');
        loss.loseContext();
      });
      await page.waitForSelector('[data-stage-state="unavailable"]');
      await page.evaluate(() => loss.restoreContext());
      await page.waitForSelector('[data-stage-state="ready"]');
      assert.deepEqual(await state(), start);
    }
    await page.click('#btn-play-pause');
    await page.waitForFunction(() => observedStage.playback.time > .15);
    const playing = await state();
    await choose('muscle');
    await wait('muscle');
    const switched = await state();
    assert.ok(switched.playing && switched.time > playing.time, 'Playback restarted or stopped');
    assert.deepEqual(switched.position, playing.position);
    await page.click('#btn-play-pause');
    await page.click(mobile ? '#btn-mobile-next' : '#btn-next-stretch');
    await page.waitForFunction(() => observedStage.currentSpec.slug === 'quadratus-lumborum-lying');
    await wait('muscle');
    await verifyAtlas('muscle');
    assert.equal((await layers()).atlas, true);
    await choose('skin');
    await wait('skin');
    assert.equal((await layers()).atlas, false);
    assert.equal((await layers()).skin, true);
    assert.equal(requests.length, loaded, 'Repeated view switches reloaded the atlas');
    assert.deepEqual(errors, []);
    console.log('✓', name, 'lazy layers, pose, camera, nerve and attachments, idle, moving and cached switches');
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const [name, width, height] of [['desktop', 1440, 900], ['portrait', 390, 844], ['landscape', 844, 390], ['high-density', 390, 844], ['low-memory', 1440, 900]]) {
      await check(browser, name, width, height);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
