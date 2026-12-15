// Run against a local preview or the published site at the same revision.
// No stage source rewriting or camera override. Match indexed WebGL draws
// to the files in this checkout, including both resolutions of the atlas.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { gunzipSync } = require('node:zlib');
const { chromium } = require('playwright');

const address = process.argv[2] || 'http://127.0.0.1:4173/';
const catalogue = JSON.parse(readFileSync('public/data/book_index.json')).stretches;
const phases = ['setup', 'stretch', 'resist', 'deepen', 'mistake'];
assert.deepEqual(catalogue.map(e => e.order), Array.from({ length: 40 }, (_, i) => i + 1));

function signatures(mobile) {
  const glb = readFileSync('src/assets/human.glb');
  const model = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  const counts = { skin: model.accessors[model.meshes[0].primitives[0].indices].count };
  for (const layer of ['skeleton', 'muscle']) {
    const data = gunzipSync(readFileSync('public/anatomy/' + layer + (mobile ? '-mobile' : '') + '.bin'));
    const header = JSON.parse(data.toString('utf8', 4, 4 + data.readUInt32LE(0)));
    assert.equal(header.layer, layer);
    counts[layer] = header.indices;
  }
  assert.equal(new Set(Object.values(counts)).size, 3, 'Cannot distinguish the three meshes by index count');
  return counts;
}

function instrument(counts) {
  const gl = WebGL2RenderingContext.prototype;
  const clear = gl.clear;
  const draw = gl.drawElements;
  const probe = { frame: 0, layers: [] };
  window.catalogueDraws = probe;
  gl.clear = function (mask) {
    if (mask & this.COLOR_BUFFER_BIT && this.canvas.closest?.('#stage3d-canvas') &&
        !this.getParameter(this.DRAW_FRAMEBUFFER_BINDING)) {
      probe.frame++;
      probe.layers = [];
      // Record the active controls at frame submission. An older frame
      // followed by a DOM change cannot stand in for drawing the new pose.
      probe.title = document.getElementById('coach-eyebrow').textContent;
      const mistake = document.getElementById('btn-mode-mistake').getAttribute('aria-pressed') === 'true';
      const buttons = [...document.querySelectorAll('#hud-mini-steps button')];
      probe.index = mistake ? buttons.length : buttons.findIndex(b => b.getAttribute('aria-pressed') === 'true');
    }
    return clear.apply(this, arguments);
  };
  gl.drawElements = function (mode, count) {
    const result = draw.apply(this, arguments);
    if (mode === this.TRIANGLES && this.canvas.closest?.('#stage3d-canvas')) {
      for (const layer in counts) {
        if (count === counts[layer] && !this.getParameter(this.DRAW_FRAMEBUFFER_BINDING)) {
          probe.layers.push(layer);
        }
      }
    }
    return result;
  };
}

async function check(browser, width, height) {
  const mobile = width < 900;
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
  let current;
  try {
    await page.addInitScript(instrument, signatures(mobile));
    await page.goto(address + '#stretch=' + catalogue.at(-1).slug + '&phase=stretch');
    await page.waitForFunction(() => performance.getEntriesByName('stretch-skin-drawn').length);
    for (const mode of ['skin', 'muscle', 'skeleton']) {
      if (mode !== 'skin') await page.click('[data-anatomy="' + mode + '"]');
      await page.waitForSelector('[data-anatomy-mode="' + mode + '"][data-anatomy-state="ready"]');
      const expected = mode === 'muscle' ? ['muscle', 'skeleton'] : [mode];
      let checked = 0;
      for (const { slug, order } of catalogue) {
        for (const [index, phase] of phases.entries()) {
          current = { width, mode, order, phase };
          const hash = 'stretch=' + slug + '&phase=' + (phase === 'mistake' ? 'deepen&mode=mistake' : phase);
          const previous = await page.evaluate(hash => {
            location.hash = hash;
            return window.catalogueDraws.frame;
          }, hash);
          await page.waitForFunction(({ previous, order, index, mode }) => {
            const draw = window.catalogueDraws;
            return draw.frame > previous && draw.index === index &&
              draw.title.includes('#' + String(order).padStart(2, '0') + '/') &&
              !!document.querySelector('[data-anatomy-mode="' + mode + '"][data-anatomy-state="ready"]');
          }, { previous, order, index, mode });
          const layers = await page.evaluate(() => window.catalogueDraws.layers.slice().sort());
          assert.deepEqual(layers, expected, JSON.stringify(current) + ' missing or unexpected draw');
          checked++;
        }
      }
      assert.equal(checked, catalogue.length * phases.length);
      assert.equal(await page.evaluate(() => {
        const gl = document.querySelector('#stage3d-canvas canvas').getContext('webgl2');
        return !gl.isContextLost() && gl.getError() === gl.NO_ERROR;
      }), true, 'WebGL error after ' + mode);
      console.log(width, mode, checked, 'draws checked');
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error(current, errors);
    throw error;
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    await check(browser, 1440, 900);
    await check(browser, 390, 844);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
