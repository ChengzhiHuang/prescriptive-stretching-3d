// Run against a production build with Playwright available to Node.
const { chromium } = require('playwright');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2] || 'dist');
const captures = process.argv[3];
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream' };
const layouts = [['desktop', 1440, 900], ['portrait', 390, 844], ['landscape', 844, 390]];

// Only the archived baseline predates stretch-skin-drawn. Read its draw
// signature directly from that build's GLB so regenerated meshes also work.
function legacySignature(dir) {
  const name = readdirSync(dir).find(file => /^human[-.].*\.glb$/.test(file));
  if (!name) return 0;
  const glb = readFileSync(path.join(dir, name));
  const json = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  return json.accessors[json.meshes[0].primitives[0].indices].count;
}
const legacyCount = legacySignature(path.join(root, 'assets'));

function instrument(legacyCount) {
  const probe = window.viewerProfile = { frames: 0, buffers: 0, textures: 0, steps: 0, surface: 0, times: [], work: [], uploads: 0 };
  // Time only callbacks which submit a main canvas frame. This measures
  // main-thread work through WebGL submission, not GPU time or vsync.
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = callback => raf(time => {
    const before = probe.frames, start = performance.now();
    callback(time);
    if (probe.frames !== before) probe.work.push(performance.now() - start);
  });
  const gl = WebGL2RenderingContext.prototype;
  const upload = gl.bufferSubData;
  gl.bufferSubData = function (target, offset, data, src, len) {
    probe.uploads += len ? len * data.BYTES_PER_ELEMENT : data.byteLength;
    return upload.apply(this, arguments);
  };
  for (const [method, field, change] of [
    ['createBuffer', 'buffers', 1], ['deleteBuffer', 'buffers', -1],
    ['createTexture', 'textures', 1], ['deleteTexture', 'textures', -1],
  ]) {
    const original = gl[method];
    gl[method] = function (...args) {
      const result = original.apply(this, args);
      if (change > 0 ? result : args[0]) probe[field] += change;
      return result;
    };
  }
  // Count frames presented to the canvas, excluding intermediate anatomy render targets.
  let framebuffer = null;
  const bind = gl.bindFramebuffer;
  gl.bindFramebuffer = function (target, value) {
    if (target !== this.READ_FRAMEBUFFER) framebuffer = value;
    return bind.call(this, target, value);
  };
  const clear = gl.clear;
  gl.clear = function (mask) {
    if (!framebuffer && (mask & this.COLOR_BUFFER_BIT)) {
      probe.frames++;
      probe.times.push(performance.now());
    }
    return clear.call(this, mask);
  };
  // New builds mark the fitted mesh's first onAfterRender.
  Object.defineProperty(probe, 'surface', { get() {
    return performance.getEntriesByName('stretch-skin-drawn', 'mark')[0]?.startTime ??
      (document.getElementById('anatomy-modes') ? 0 : probe.legacySurface);
  } });
  probe.legacySurface = 0;
  if (legacyCount) {
    const draw = gl.drawElements;
    gl.drawElements = function (...args) {
      if (!probe.legacySurface && !framebuffer && args[1] === legacyCount) probe.legacySurface = performance.now();
      return draw.apply(this, args);
    };
  }
  const observer = new MutationObserver(() => {
    if (document.querySelector('.v-step-cue')?.textContent?.trim().length > 6) {
      probe.steps = performance.now();
      observer.disconnect();
    }
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
}

async function profileAnatomy(browser, url, options, mode) {
  // Each layer starts in a fresh context. Skeleton data downloaded by the
  // muscle view must not make a first skeleton click look artificially fast.
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    await page.goto(url + '#stretch=pectoralis-minor-standing&phase=stretch');
    await page.waitForFunction(() => performance.getEntriesByName('stretch-skin-drawn').length);
    const start = await page.evaluate(mode => {
      const begin = performance.now();
      document.querySelector('[data-anatomy="' + mode + '"]').click();
      return begin;
    }, mode);
    await page.waitForFunction(mode => performance.getEntriesByName('stretch-' + mode + '-drawn').length, mode);
    return page.evaluate(({ mode, start }) => ({
      firstDrawMs: Math.round(performance.getEntriesByName('stretch-' + mode + '-drawn')[0].startTime - start),
      assets: performance.getEntriesByType('resource').filter(r => r.name.includes('/anatomy/'))
        .map(r => ({ file: r.name.split('/').pop(), bytes: r.encodedBodySize })),
    }), { mode, start });
  } finally { await context.close(); }
}

async function dragDuringPlayback(page) {
  const box = await page.locator('canvas').boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.evaluate(() => { viewerProfile.times = []; viewerProfile.work = []; viewerProfile.uploads = 0; });
  const start = Date.now();
  while (Date.now() - start < 4000) {
    await page.mouse.move(x + 60 * Math.sin((Date.now() - start) / 750), y);
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  await page.mouse.up();
  return page.evaluate(() => {
    const dt = viewerProfile.times.slice(1).map((t, i) => t - viewerProfile.times[i]).sort((a, b) => a - b);
    const work = viewerProfile.work.sort((a, b) => a - b);
    if (!work.length || !dt.length) throw new Error('No rendered frames during drag');
    const p95 = data => Number(data[Math.ceil(.95 * data.length) - 1].toFixed(2));
    return { frameP95Ms: p95(dt), submitP95Ms: p95(work), frames: work.length,
      submitMeanMs: Number((work.reduce((sum, value) => sum + value, 0) / work.length).toFixed(3)),
      uploadBytesPerFrame: Math.round(viewerProfile.uploads / work.length) };
  });
}

async function select(page, exercise, mode = 'correct') {
  await page.evaluate(({ slug, mode }) => {
    location.hash = 'stretch=' + slug + '&phase=stretch' + (mode === 'mistake' ? '&mode=mistake' : '');
  }, { slug: exercise.slug, mode });
  await page.waitForFunction(n => document.querySelector('#coach-eyebrow')?.textContent.includes('#' + String(n).padStart(2, '0')), exercise.order);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function profile(browser, url, exercises, [name, width, height]) {
  const options = { viewport: { width, height }, deviceScaleFactor: 1, hasTouch: name !== 'desktop' };
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', response => { if (response.status() >= 400) errors.push(response.status() + ' ' + new URL(response.url()).pathname); });
    await page.addInitScript(instrument, legacyCount);
    await page.goto(url);
    await page.waitForFunction(() => viewerProfile.surface > 0 && viewerProfile.steps > 0);
    // An explicit step click from a paused setup measures the approach, not
    // the static hold. Keep this independent of the historical cold profile.
    if (process.env.PROFILE_CONTACTS || process.env.PROFILE_PECTORAL) {
      const motions = [];
      // Include the unchanged door-frame exercise as a control.
      const orders = process.env.PROFILE_PECTORAL ? [7, 8, 9] : [6, 14, 23, 26];
      for (const order of orders) {
        const entry = exercises.find(e => e.order === order);
        await page.evaluate(slug => { location.hash = 'stretch=' + slug + '&phase=setup'; }, entry.slug);
        await page.waitForFunction(n => document.querySelector('#coach-eyebrow')?.textContent.includes(
          '#' + String(n).padStart(2, '0') + '/') && document.querySelectorAll('#hud-mini-steps button')[0]
          ?.getAttribute('aria-pressed') === 'true', order);
        await page.evaluate(() => document.querySelectorAll('#hud-mini-steps button')[1].click());
        await page.waitForFunction(() => document.querySelectorAll('#hud-mini-steps button')[1]
          ?.getAttribute('aria-pressed') === 'true');
        motions.push({ order, ...await dragDuringPlayback(page) });
      }
      if (errors.length) throw Error(errors.join(', '));
      console.log(JSON.stringify({ name, motions }));
      return;
    }
    const readCold = () => ({ stepsMs: Math.round(viewerProfile.steps), surfaceMs: Math.round(viewerProfile.surface) });
    const cold = [await page.evaluate(readCold)];
    if (process.env.PROFILE_CORRECT) {
      await page.goto(url + '#stretch=pectoralis-minor-standing');
      await page.waitForFunction(() => document.querySelector('#coach-eyebrow')?.textContent.includes('#09/') &&
        document.querySelectorAll('#hud-mini-steps button')[1]?.getAttribute('aria-pressed') === 'true');
    } else {
      await page.evaluate(() => document.querySelector('#btn-mode-mistake').click());
    }
    const drag = await dragDuringPlayback(page);
    await select(page, exercises[0]);
    await page.waitForTimeout(1800);
    const resources = () => page.evaluate(() => ({ buffers: viewerProfile.buffers, textures: viewerProfile.textures }));
    const start = await resources();
    const before = await page.evaluate(() => viewerProfile.frames);
    await page.waitForTimeout(1100);
    const idleFrames = (await page.evaluate(() => viewerProfile.frames)) - before;
    for (const exercise of exercises) {
      await select(page, exercise);
      if (captures) {
        const filename = name + '-' + String(exercise.order).padStart(2, '0') + '.jpg';
        await page.locator('.viewport-wrap').screenshot({ path: path.join(captures, filename), quality: 78, type: 'jpeg' });
      }
    }
    await select(page, exercises[0]);
    const end = await resources();
    if (captures) {
      for (const exercise of exercises) {
        await select(page, exercise, 'mistake');
        const filename = name + '-mistake-' + String(exercise.order).padStart(2, '0') + '.jpg';
        await page.locator('.viewport-wrap').screenshot({ path: path.join(captures, filename), quality: 78, type: 'jpeg' });
      }
    }
    for (let i = 1; i < 5; i++) {
      const fresh = await browser.newContext(options);
      try {
        const sample = await fresh.newPage();
        await sample.addInitScript(instrument, legacyCount);
        await sample.goto(url);
        await sample.waitForFunction(() => viewerProfile.surface > 0 && viewerProfile.steps > 0);
        cold.push(await sample.evaluate(readCold));
      } finally {
        await fresh.close();
      }
    }
    const median = key => cold.map(sample => sample[key]).sort((a, b) => a - b)[2];
    let anatomy;
    if (process.env.PROFILE_ANATOMY && await page.locator('#anatomy-modes').count()) {
      anatomy = {};
      for (const mode of ['muscle', 'skeleton']) anatomy[mode] = await profileAnatomy(browser, url, options, mode);
    }
    const result = { name, stepsMs: median('stepsMs'), surfaceMs: median('surfaceMs'), cold,
      ...drag, idleFrames, start, end, errors, anatomy };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    await context.close();
  }
}

async function serve(root) {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : decodeURIComponent(pathname)));
    if (!file.startsWith(root + path.sep) || !existsSync(file)) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
    createReadStream(file).on('error', () => response.destroy()).pipe(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

// Keep the browser's navigation events separate from the timed drag and
// atlas tests. A fresh context prevents reuse of the previous page's cache.
async function navigationSamples(browser, url) {
  const samples = {};
  for (const [name, width, height] of layouts) {
    const rows = samples[name] = [];
    for (let i = 0; i < 9; i++) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: name !== 'desktop' });
      try {
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.addInitScript(instrument, legacyCount);
        await page.goto(url);
        await page.waitForFunction(() => viewerProfile.surface > 0 && viewerProfile.steps > 0 &&
          performance.getEntriesByName('first-contentful-paint').length > 0);
        rows.push(await page.evaluate(() => {
          const nav = performance.getEntriesByType('navigation')[0];
          return {
            fcp: Math.round(performance.getEntriesByName('first-contentful-paint')[0].startTime),
            loadedDom: Math.round(nav.domContentLoadedEventEnd),
            load: Math.round(nav.loadEventEnd),
            modules: performance.getEntriesByType('resource').filter(r => r.name.includes('Stage3D-')).length,
            steps: Math.round(viewerProfile.steps),
            total: Math.round(viewerProfile.surface),
          };
        }));
        if (errors.length) throw Error(errors.join('\n'));
      } finally { await page.close(); }
    }
  }
  console.log(JSON.stringify(samples));
}

// A single first switch per round is sensitive to display refresh timing.
// Pair the same click on both builds, alternating which one runs first.
async function compareMuscle(previous) {
  const before = path.resolve(previous);
  if (before === root || !existsSync(path.join(before, 'anatomy/muscle.bin'))) {
    throw Error('Expected another complete build for PROFILE_COMPARE_MUSCLE');
  }
  const servers = [await serve(before), await serve(root)];
  const order = '01101001'.repeat(10);
  // Bind the separate timing file to the builds it compares. A timing run
  // from an earlier anatomy revision cannot be used for a new release.
  const results = { order, anatomySHA256: [before, root].map(dir => Object.fromEntries(
    ['cage.bin', 'muscle.bin', 'skeleton.bin', 'muscle-mobile.bin', 'skeleton-mobile.bin'].map(file =>
      [file, createHash('sha256').update(readFileSync(path.join(dir, 'anatomy', file))).digest('hex')])
  )) };
  try {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
    try {
      for (const [name, width, height] of layouts) {
        const options = { viewport: { width, height }, deviceScaleFactor: 1, hasTouch: name !== 'desktop' };
        const rows = results[name] = [[], []];
        for (const v of order) {
          const address = 'http://127.0.0.1:' + servers[v].address().port;
          const row = await profileAnatomy(browser, address, options, 'muscle');
          const layer = name === 'desktop' ? 'muscle.bin' : 'muscle-mobile.bin';
          if (!row.assets.some(a => a.file.startsWith(layer) && a.bytes > 0) || !(row.firstDrawMs > 0)) {
            throw Error('Missing muscle atlas or draw in ' + name);
          }
          rows[v].push(row.firstDrawMs);
        }
        console.error(name, rows.map(r => r.length));
      }
    } finally { await browser.close(); }
    console.log(JSON.stringify(results));
  } finally { for (const server of servers) server.close(); }
}

async function main() {
  if (process.env.PROFILE_COMPARE_MUSCLE) return compareMuscle(process.env.PROFILE_COMPARE_MUSCLE);
  const exercises = JSON.parse(readFileSync(path.join(root, 'data/book_index.json'))).stretches;
  if (captures) mkdirSync(captures, { recursive: true });
  const server = await serve(root);
  try {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
    try {
      if (process.env.PROFILE_NAVIGATION) {
        await navigationSamples(browser, 'http://127.0.0.1:' + server.address().port + '/');
        return;
      }
      const results = [];
      for (const layout of layouts) {
        results.push(await profile(browser, 'http://127.0.0.1:' + server.address().port, exercises, layout));
      }
      // Keep the machine-dependent cold budget on the reference rig. Do not
      // compare the hardware baseline with a shared CI runner's software GL.
      if (process.env.PROFILE_STRICT) {
        const assert = require('node:assert/strict');
        assert.equal(results.length, 3);
        for (const row of results) {
          assert.ok(row.cold.length === 5 && row.surfaceMs > 0, row.name + ' incomplete cold runs');
          assert.equal(row.idleFrames, 0, row.name + ' continued to draw while paused');
          assert.deepEqual(row.errors, [], row.name + ' browser errors');
          assert.deepEqual(row.end, row.start, row.name + ' leaked buffers or textures');
          for (const mode of ['muscle', 'skeleton']) {
            assert.ok(row.anatomy?.[mode]?.firstDrawMs > 0, mode + ' did not load');
          }
        }
        const mean = results.reduce((sum, r) => sum + r.surfaceMs, 0) / results.length;
        assert.ok(mean <= 137 * .8, 'Full surface median average ' + mean + ' ms exceeds budget');
      }
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
