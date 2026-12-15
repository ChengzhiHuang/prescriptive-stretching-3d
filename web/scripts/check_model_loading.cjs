// Run against a local Vite production preview with Playwright and CHROME_BIN.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const url = process.argv[2] || 'http://127.0.0.1:4173/';
const landing = url + '#stretch=upper-trapezius&phase=stretch';

async function check(browser, mode) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8500);
  const errors = [];
  const missing = mode === 'blocked' || mode === 'corrupt';
  let requests = 0, downloads = 0, release;
  const paused = new Promise(resolve => { release = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/\/human\.glb-[\w-]+\.bin$/.test(request.url())) downloads++; });
  const state = status => page.waitForSelector('[data-stage-state="' + status + '"]');
  try {
    // Check the real worker, plus the cases in which the already downloaded
    // bytes must be fed to the identical main-thread decoder.
    await page.addInitScript(mode => {
      if (mode === 'no-worker') {
        window.Worker = undefined;
      } else if (mode === 'worker-blocked') {
        window.Worker = class {
          constructor() { throw new DOMException('Worker blocked by policy', 'SecurityError'); }
        };
      } else if (mode === 'worker-error' || mode === 'worker-stall') {
        window.Worker = class {
          postMessage() {
            if (mode === 'worker-error') queueMicrotask(() => this.onerror(new ErrorEvent('error')));
          }
          terminate() { window.workerStopped = true; }
        };
      } else if (mode === 'normal') {
        window.Worker = class extends Worker {
          constructor(...args) {
            super(...args);
            this.addEventListener('message', ({ data }) => {
              window.workerPositions = data.position;
              window.workerDecoded = data.rings.ids.length > 0 && data.bindings.length === 2;
            });
          }
          terminate() { window.workerStopped = true; super.terminate(); }
        };
      }
    }, mode);
    await page.route('**/Stage3D-*.js', async route => {
      requests++;
      if (mode === 'missing-engine') return route.abort();
      if (mode === 'slow-engine') await paused;
      const response = await route.fetch();
      const source = await response.text();
      const body = source.replace(/(loadStretch\(\w+,\w+="setup",\w+=!1\)\{)/, '$1window.observedStage=this;');
      assert.notEqual(source, body, 'Production stage probe could not be attached');
      await route.fulfill({ response, body });
    });
    if (missing || mode === 'slow') {
      await page.route('**/human.glb-*.bin', async route => {
        if (mode === 'blocked') return route.abort();
        if (mode === 'corrupt') return route.fulfill({ body: gzipSync('invalid GLB'), contentType: 'application/octet-stream' });
        await new Promise(resolve => setTimeout(resolve, 1100));
        await route.continue();
      });
    }
    if (mode === 'polyfill') await page.addInitScript(() => { window.DecompressionStream = undefined; });
    if (mode === 'delayed-load') {
      // An unrelated pending resource holds window.load. The engine and
      // model can still finish, so an unbounded wait for load is a bug.
      await page.route('**/pending-resource.gif', async route => {
        await paused;
        await route.fulfill({ status: 204 });
      });
      await page.addInitScript(() => {
        const image = new Image();
        image.src = './pending-resource.gif';
        window.pendingResource = image;
      });
    }
    if (mode === 'no-webgl') await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type.startsWith('webgl') ? null : get.call(this, type, ...args);
      };
    });
    if (mode === 'missing-chapter') await page.route('**/thigh-*.js', route => route.abort());
    await page.goto(landing, { waitUntil: 'domcontentloaded' });
    if (mode === 'slow-engine') {
      // A slow renderer must not block the steps, navigation or the first text paint.
      await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length);
      assert.equal(await page.locator('.v-step-card').count(), 4);
      assert.ok((await page.locator('.v-step-cue').first().textContent()).length > 6);
      await page.click('[data-slug="pectoralis-major-1"]');
      await page.waitForFunction(() => document.querySelector('#coach-eyebrow').textContent.includes('#07/'));
      release();
    }
    if (mode === 'no-webgl' || mode === 'missing-engine') {
      await state('unavailable');
      await page.click('#btn-fallback-steps');
      assert.equal(await page.locator('.v-step-card').count(), 4);
      assert.ok((await page.locator('.v-step-cue').first().textContent()).length > 6);
    } else {
      await state('ready');
      assert.equal(requests, 1, 'Stage module downloaded twice');
      assert.equal(await page.locator('#stage3d-canvas canvas').count(), 1);
      if (mode === 'slow-engine') {
        assert.equal(await page.evaluate(() => observedStage.currentSpec.slug), 'pectoralis-major-1');
      } else if (mode === 'delayed-load') {
        assert.equal(await page.evaluate(() => document.readyState), 'interactive');
        release();
        await page.waitForLoadState('load');
      }
      if (mode === 'missing-chapter') {
        await page.click('[data-slug="gracilis"]');
        await state('unavailable');
        assert.ok(await page.locator('#btn-fallback-steps').isHidden());
        assert.ok(await page.locator('.inspector-scroll').isHidden());
        await page.click('[data-slug="pectoralis-major-1"]');
        await state('ready');
        assert.ok(await page.locator('.inspector-scroll').isVisible());
      } else if (mode === 'context') {
        await page.evaluate(() => {
          window.loss = observedStage.renderer.getContext().getExtension('WEBGL_lose_context');
          loss.loseContext();
        });
        await state('unavailable');
        await page.click('[data-slug="gracilis"]');
        await page.waitForFunction(() => document.querySelector('#coach-eyebrow').textContent.includes('#32/'));
        assert.ok(await page.locator('#btn-retry-stage').isVisible());
        await page.evaluate(() => loss.restoreContext());
        await state('ready');
        assert.equal(await page.evaluate(() => observedStage.currentSpec.slug), 'gracilis');
      } else {
        const visible = name => page.evaluate(n => !!observedStage.rig.root.getObjectByName(n)?.visible, name);
        if (missing || mode === 'slow') {
          assert.ok(await visible('Cranium'));
          assert.ok(!await visible('HumanSurface'));
          assert.equal(await page.evaluate(() => performance.getEntriesByName('stretch-skin-drawn').length), 0);
        }
        if (!missing) {
          await page.waitForFunction(() => performance.getEntriesByName('stretch-skin-drawn').length);
          assert.ok(await visible('HumanSurface'));
          assert.ok(!await visible('Cranium'));
          assert.equal(downloads, 1, 'Human model download count');
          if (mode === 'normal') {
            assert.equal(await page.evaluate(() => window.workerDecoded &&
              window.workerPositions === observedStage.rig.root.getObjectByName('HumanSurface').geometry.attributes.position.array
            ), true, 'Rendered a different buffer than the one prepared in the worker');
          }
          if (mode === 'normal' || mode === 'worker-error' || mode === 'worker-stall') {
            assert.equal(await page.evaluate(() => window.workerStopped), true);
          }
        }
        // Force the optional skeleton download to fail. The procedural skeleton
        // is only expected in this fallback or while the skin itself is missing.
        // Match the resource independently of the release's cache key.
        await page.route(url => /\/anatomy\/skeleton(?:-mobile)?\.bin$/.test(url.pathname), route => route.abort());
        await page.click('#btn-toggle-xray');
        await page.waitForSelector('[data-anatomy-state="fallback"]');
        assert.ok(await visible('Cranium'));
        assert.ok(!await visible('HumanSurface'));
        await page.click('#btn-view-skin');
        assert.equal(await visible('HumanSurface'), !missing);
        assert.equal(await visible('Cranium'), missing);
      }
    }
    assert.deepEqual(errors, []);
    console.log('✓', mode);
  } finally { release(); await page.close(); }
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const mode of ['normal', 'no-worker', 'worker-blocked', 'worker-error', 'worker-stall', 'slow-engine', 'missing-engine',
      'delayed-load', 'slow', 'blocked', 'corrupt', 'polyfill', 'no-webgl', 'missing-chapter', 'context']) {
      await check(browser, mode);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
