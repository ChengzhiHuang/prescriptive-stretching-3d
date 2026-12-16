// Usage: node scripts/check_interactions.cjs dist [previous-dist]
// Playwright and an optional CHROME_BIN use the same setup as profile_viewer.cjs.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

async function openBuild(browser, directory) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const root = path.resolve(directory);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (url.host !== '127.0.0.1' || !file.startsWith(root + path.sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.goto('http://127.0.0.1/#stretch=upper-trapezius&phase=stretch');
  await page.waitForSelector('[data-stage-state="ready"]');
  await page.waitForFunction(() => document.querySelector('#btn-play-pause').textContent.includes('播放'));
  return { page, errors };
}

// Time input through synchronous layout, excluding browser paint and network latency.
// Use one common sequence with identical search results in the old and new builds.
async function measureSearch(page) {
  return page.evaluate(() => {
    const input = document.querySelector('#sidebar-search');
    const list = document.querySelector('#sidebar-list');
    const queries = ['斜', '斜方', '斜方肌', '', '胸', '胸小', '胸小肌', '', 'p', 'pe', 'pec', 'pectoralis',
      'pectoralis minor', '', '肩', '肩胛', '', '腰', '腰方', '腰方肌', '', '梨', '梨状', '梨状肌', '',
      '股', '股直', '股直肌', '', '腘', '腘绳', '腘绳肌', '', '前', '前臂', '前臂屈', '', '腕', '腕长', ''];
    const times = [];
    const matches = [];
    for (let round = 0; round < 8; round++) {
      const start = performance.now();
      for (const query of queries) {
        input.value = query;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        void list.scrollHeight;
        if (!round) matches.push([...list.querySelectorAll('[data-slug]')].filter(e => e.offsetHeight).map(e => e.dataset.slug));
      }
      if (round) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    return { inputs: queries.length, medianMs: Number(times[3].toFixed(2)), matches };
  });
}

async function checkControls(page) {
  const search = page.locator('#sidebar-search');
  const key = k => page.keyboard.press(k);
  const click = selector => page.locator(selector).click();
  const expectSlug = slug => page.waitForFunction(s => new URLSearchParams(location.hash.slice(1)).get('stretch') === s, slug);
  const item = await page.locator('[data-slug="pectoralis-minor-standing"]').elementHandle();
  await key('/');
  assert.ok(await search.evaluate(e => e === document.activeElement));
  for (const query of ['仰卧版', '凳上俯身', 'supine version']) {
    await search.fill(query);
    assert.ok(await page.locator('[data-slug="rectus-femoris-supine"]').isVisible(), query);
  }
  for (const query of ['＃０９', 'P.44', '第45页', '胸小 站姿', 'pectoral minor stand']) {
    await search.fill(query);
    assert.equal(await page.locator('.stretch-item-btn:visible').count(), 1, query);
    assert.ok(await item.isVisible(), query);
  }
  await key('Enter');
  await expectSlug('pectoralis-minor-standing');
  assert.ok(await item.evaluate(e => document.activeElement === e), 'Switching must preserve focus');
  await key('2');
  await page.waitForSelector('[data-hud-step="1"][aria-pressed="true"]');
  await key('k');
  assert.match(await page.locator('#btn-play-pause').innerText(), /播放/);
  await click('#tab-pains');
  assert.equal(await page.locator('.pain-card:visible').count(), 14);
  await search.fill('p.126');
  await key('Enter');
  await expectSlug('pectoralis-major-1');
  await key('ArrowRight');
  await expectSlug('pectoralis-major-2');
  await key('ArrowRight');
  await expectSlug('middle-trapezius-rhomboids-standing');
  assert.equal(await page.locator('.pain-count').innerText(), '处方 3/16');

  for (const [width, height] of [[1440, 900], [1280, 770], [901, 750], [844, 390], [320, 640], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(mobile => document.querySelector('.app-shell').classList.contains('is-mobile') === mobile, width <= 900);
    const overflow = await page.evaluate(() => {
      const panels = ['.top-bar', '.stage-column', '.viewport-hud-bottom', '.hud-step-pill.active', '.active-pain-hud'];
      return panels.filter(selector => {
        const el = document.querySelector(selector);
        return !el || el.scrollWidth > el.clientWidth + 1;
      });
    });
    assert.deepEqual(overflow, [], 'Control overflow at ' + width);
  }
  await click('#btn-mobile-next');
  await expectSlug('middle-trapezius-rhomboids-seated');
  await click('#btn-hud-pain-close');
  await click('#btn-mobile-directory');
  await click('#tab-stretches');
  assert.equal(await search.inputValue(), 'pectoral minor stand');
  await search.fill('p.31');
  await key('Enter');
  await expectSlug('sternocleidomastoid');
  await click('[data-hud-step="2"]');
  assert.match(await page.locator('.hud-step-pill.active').innerText(), /主动抗阻/);
  await click('#btn-mobile-steps');
  await page.locator('.v-step-header').nth(1).click();
  await page.locator('.mobile-step-view').nth(1).click();
  await page.waitForSelector('dialog[open]', { state: 'detached' });
  await click('#btn-mobile-directory');
  await key('Escape');
  await page.waitForSelector('dialog[open]', { state: 'detached' });
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    if (process.env.PROFILE_SEARCH) {
      const builds = { previous: process.argv[3], current: process.argv[2] };
      assert.ok(builds.previous && builds.current, 'Expected current and previous builds');
      const times = { previous: [], current: [] };
      let reference;
      for (const key of '01101001'.repeat(2)) {
        const name = key === '0' ? 'previous' : 'current';
        const { page, errors } = await openBuild(browser, builds[name]);
        const { inputs, matches, medianMs } = await measureSearch(page);
        assert.equal(inputs, 40);
        reference ??= matches;
        assert.deepEqual(matches, reference, 'Different results for common search terms');
        assert.deepEqual(errors, []);
        times[name].push(medianMs);
        await page.close();
      }
      console.log(JSON.stringify(times));
      return;
    }
    const result = {};
    let baseline;
    if (process.argv[3]) {
      const old = await openBuild(browser, process.argv[3]);
      baseline = await measureSearch(old.page);
      assert.deepEqual(old.errors, []);
      await old.page.close();
      result.beforeMs = baseline.medianMs;
    }
    const current = await openBuild(browser, process.argv[2] || 'dist');
    const search = await measureSearch(current.page);
    result.inputs = search.inputs;
    result.afterMs = search.medianMs;
    if (baseline) {
      assert.deepEqual(search.matches, baseline.matches, 'Different results for common search terms');
      result.timeReductionPct = Number(((1 - search.medianMs / baseline.medianMs) * 100).toFixed(1));
    }
    await checkControls(current.page);
    assert.deepEqual(current.errors, []);
    console.log(JSON.stringify({ search: result, controls: 'passed' }));
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
