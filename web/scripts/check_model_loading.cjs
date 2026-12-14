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
  page.on('pageerror', error => errors.push(error.message));
  const state = status => page.waitForSelector('[data-stage-state="' + status + '"]');
  try {
    await page.route('**/Stage3D-*.js', async route => {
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
    if (mode === 'no-webgl') await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type.startsWith('webgl') ? null : get.call(this, type, ...args);
      };
    });
    if (mode === 'missing-chapter') await page.route('**/thigh-*.js', route => route.abort());
    await page.goto(landing, { waitUntil: 'domcontentloaded' });
    if (mode === 'no-webgl') {
      await state('unavailable');
      await page.click('#btn-fallback-steps');
      assert.equal(await page.locator('.v-step-card').count(), 4);
      assert.ok((await page.locator('.v-step-cue').first().textContent()).length > 6);
    } else {
      await state('ready');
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
  } finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const mode of ['normal', 'slow', 'blocked', 'corrupt', 'polyfill', 'no-webgl', 'missing-chapter', 'context']) {
      await check(browser, mode);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
