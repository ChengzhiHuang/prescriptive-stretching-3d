// node scripts/check_review.cjs [review/index.html | https://…/review/] [screenshot folder]
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const address = process.argv[2] || '../docs/九期/对照/index.html';
const url = /^https?:/.test(address) ? address : pathToFileURL(path.resolve(address)).href;
const output = process.argv[3];

async function check(browser, width, height) {
  const phone = width <= 940;
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: phone });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('requestfailed', (r) => errors.push(r.url()));
  async function wait(id, phase) {
    await page.waitForFunction(
      ({ id, phase }) => {
        const el = document.getElementById('canvas');
        return (
          document.getElementById('message').hidden &&
          document.getElementById('number').textContent === id &&
          el.style.getPropertyValue('--image').includes(id + '-' + phase + '.webp')
        );
      },
      { id: String(id).padStart(2, '0'), phase },
      { polling: 40 }
    );
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'Overflow at ' + width
    );
  }
  await page.goto(url + '#17-2');
  await wait(17, 2);
  assert.equal(await page.locator('#metrics tr').count(), 14);
  assert.match(await page.locator('#metrics tr').first().textContent(), /肩根.*≥ 60 mm/);
  assert.equal(await page.locator('#split').getAttribute('aria-pressed'), String(phone));
  if (output) await page.screenshot({ path: path.join(output, 'review-' + width + '.png') });
  await page.click('#cycle summary');
  assert.match(await page.locator('#playback').innerText(), /回程.*肩根最窄处从 [\d.]+ mm 变为 [\d.]+ mm/);
  assert.match(await page.locator('#atlas').innerText(), /共检查 [\d,]+ 帧.*共 [1-9]\d* 次投影/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click('#cycle summary');
  await page.click('#byRegion summary');
  await page.waitForSelector('#locations tr');
  await page.selectOption('#side', 'R');
  await page.selectOption('#region', 'axilla');
  assert.equal(await page.locator('#locations tr').count(), 8);
  assert.match(await page.locator('#locations tr:last-child').innerText(), /腋下内凹角.*右/s);
  await page.selectOption('#side', 'both');
  await page.selectOption('#region', 'cuts');
  assert.equal(await page.locator('#locations tr').count(), 9);
  assert.match(await page.locator('#locations tr:first-child').innerText(), /肩根最窄处.*肩下 \d+ mm.*≥ 60 mm/s);
  assert.match(await page.locator('#locations tr:nth-child(3)').innerText(), /最大臂径.*肩下 100 mm.*≤ 116 mm/s);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (output) await page.locator('#byRegion').screenshot({ path: path.join(output, 'cuts-' + width + '.png') });
  await page.selectOption('#region', 'arm');
  assert.equal(await page.locator('#locations tr').count(), 12);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (output) await page.locator('#byRegion').screenshot({ path: path.join(output, 'regions-' + width + '.png') });
  if (phone) {
    await page.selectOption('#mobile', '31');
    await wait(31, 2);
    await page.selectOption('#mobile', '7');
  } else {
    const search = page.locator('#search');
    await search.fill('pectoralis major');
    assert.equal(await page.locator('#list button').count(), 2);
    await search.fill('胸大肌');
    assert.equal(await page.locator('#list button').count(), 2);
    await page.locator('#list button').first().click();
    await page.click('#split');
  }
  await wait(7, 2);
  assert.doesNotMatch(await page.locator('#locations').innerText(), /undefined|NaN/);
  await page.click('#byRegion summary');
  const slider = page.locator('#divider');
  await slider.focus();
  await page.keyboard.press('End');
  assert.equal(await slider.inputValue(), '100');
  await page.keyboard.press('Home');
  assert.equal(await slider.inputValue(), '0');
  await page.click('#expand');
  await page.keyboard.press('ArrowRight');
  await wait(8, 2);
  assert.match(await page.locator('#fine').textContent(), /四束胸大肌.*最低显示权重为 \d\.\d{3}/);
  await page.keyboard.press('3');
  await wait(8, 3);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#expand').getAttribute('aria-pressed'), 'false');
  await page.click('#both');
  await page.click('#prev');
  await wait(7, 3);
  assert.doesNotMatch(await page.locator('#fine').textContent(), /四束胸大肌/);
  await page.click('#stages button:last-child');
  await wait(7, 4);
  assert.match(await page.locator('#live').getAttribute('href'), /mode=mistake/);
  if (!phone) {
    await page.click('#byRegion summary');
    await page.waitForSelector('#locations tr');
    for (let i = 1; i <= 40; i++) {
      for (let s = 1; s <= 4; s++) {
        await page.evaluate((hash) => {
          location.hash = hash;
        }, i + '-' + s);
        await wait(i, s);
        if (s === 1) {
          assert.match(await page.locator('#playback').textContent(), /共 [\d,]+ 帧，其中回程 [1-9]\d* 帧/);
          assert.match(await page.locator('#atlas').textContent(), /共检查 [\d,]+ 帧.*共 [1-9]\d* 次投影/);
          const invalid = await page.evaluate(() => {
            const region = document.getElementById('region');
            const side = document.getElementById('side');
            const table = document.getElementById('locations');
            for (const r of region.options)
              for (const s of side.options) {
                region.value = r.value;
                side.value = s.value;
                region.dispatchEvent(new Event('change'));
                if (
                  table.rows.length !== ({ arm: 12, cuts: 9, knee: 10 }[r.value] ?? 8) ||
                  /undefined|NaN/.test(table.textContent) ||
                  document.querySelector('td.alert:nth-child(3)')
                ) {
                  return [r.value, s.value];
                }
                if (s.value === 'both' && ['cuts', 'knee'].includes(r.value)) {
                  const summary = document.getElementById('metrics');
                  const pairs =
                    r.value === 'cuts'
                      ? [
                          [0, 0],
                          [1, 1],
                        ]
                      : [[0, 5]];
                  for (const [detail, total] of pairs) {
                    for (const col of [1, 2]) {
                      const value = parseFloat(table.rows[detail].cells[col].textContent);
                      const expected = parseFloat(summary.rows[total].cells[col].textContent);
                      if (Math.abs(value - expected) > 0.0051) return [r.value, detail, value, expected];
                    }
                  }
                }
              }
            return null;
          });
          assert.equal(invalid, null, 'Invalid results for exercise ' + i + ': ' + invalid);
        }
      }
      if (i % 10 === 0) console.log('Checked images and regional measurements', i, '/ 40');
    }
    await page.click('#next');
    await wait(1, 4);
  }
  assert.deepEqual(errors, []);
  await page.close();
  console.log('Review OK', width, height);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    await check(browser, 1440, 1000);
    await check(browser, 390, 844);
    await check(browser, 320, 680);
    await check(browser, 844, 390);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
