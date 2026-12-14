// Inspect the actual Stage3D loop in a production Vite preview. This measures
// CPU work and intervals between atlas updates, not GPU completion times.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

async function profile(browser, url, viewport) {
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.route('**/Stage3D-*.js', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const body = source.replace(/(loadStretch\(\w+,\w+="setup",\w+=!1\)\{)/, '$1window.observedStage=this;');
      assert.notEqual(body, source, 'Unable to observe the stage');
      await route.fulfill({ response, body });
    });
    await page.goto(url + '#stretch=latissimus-dorsi-seated&phase=setup');
    await page.waitForFunction(() => performance.getEntriesByName('stretch-skin-drawn').length);
    await page.click('[data-anatomy="muscle"]');
    await page.waitForFunction(() => performance.getEntriesByName('stretch-muscle-drawn').length);
    const metrics = await page.evaluate(async () => {
      const atlas = observedStage.atlas;
      const durations = [], intervals = [];
      const update = atlas.update.bind(atlas);
      let previous;
      atlas.update = () => {
        const start = performance.now();
        if (previous) intervals.push(start - previous);
        previous = start;
        update();
        durations.push(performance.now() - start);
      };
      for (const index of [1, 3, 0]) {
        document.querySelectorAll('#hud-mini-steps button')[index].click();
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      function stats(samples) {
        if (!samples.length) throw Error('No atlas updates recorded');
        const round = ms => Number(ms.toFixed(2));
        samples.sort((a,b) => a-b);
        return {
          count: samples.length,
          mean: round(samples.reduce((a,b) => a+b, 0) / samples.length),
          median: round(samples[Math.floor(samples.length * .5)]),
          p95: round(samples[Math.floor(samples.length * .95)]),
        };
      }
      return { updateIntervalMs: stats(intervals), updateCpuMs: stats(durations) };
    });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ viewport, ...metrics }));
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
      await profile(browser, process.argv[2] || 'http://127.0.0.1:4173/', viewport);
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
