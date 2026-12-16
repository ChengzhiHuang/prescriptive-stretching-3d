// Use actual controls at 1×. The read-only probe observes the production stage
// after IK and rendering. An optional directory records the same browser session.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const url = process.argv[2] || 'http://127.0.0.1:4174/';
const videoDir = process.argv[3];

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    const viewport = { width: 1600, height: 900 };
    const context = await browser.newContext({ viewport, recordVideo: videoDir ? { dir: videoDir, size: viewport } : undefined });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route('**/Stage3D-*.js', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const body = source.replace(/(loadStretch\(\w+,\w+="setup",\w+=!1\)\{)/, '$1window.observedStage=this;');
      assert.notEqual(source, body, 'Production stage probe could not be attached');
      await route.fulfill({ response, body });
    });
    const pills = page.locator('#hud-mini-steps button'), cards = page.locator('.v-step-header');
    const play = page.locator('#btn-play-pause');
    // The mesh can arrive before the selected chapter. During camera fitting
    // the rig still holds a calibration pose. Synchronize on actual drawing,
    // never on the joint values that the test is about to assert.
    const waitForPausedSkin = () => page.waitForFunction(() =>
      window.observedStage?.hasSurface && !window.observedStage.isPlaying &&
      performance.getEntriesByName('stretch-skin-drawn', 'mark').length > 0 &&
      document.getElementById('stage-column').dataset.stageState === 'ready'
    );
    const sample = () => page.evaluate(() => {
      const s = window.observedStage, p = s.playback;
      return { phase:p.phase, part:p.part, effort:p.effort, t:p.time, playing:s.isPlaying,
        single:p.single, breath:p.breath, remaining:p.remaining, frame:s.renderer.info.render.frame,
        root:s.rig.joints.root.position.toArray(), knee:s.rig.joints.kneeR.rotation.x,
        arrow:s.overlays.arrowRuntimes.find(a => a.spec.kind === 'effort').group.scale.y,
        label:[...document.querySelectorAll('.tag-force-effort')].some(el => el.getClientRects().length > 0),
        timer:document.querySelector('.v-step-card.active .v-step-timer')?.textContent };
    });
    await page.goto(url + '#stretch=pectoralis-minor-standing&phase=setup');
    await waitForPausedSkin();
    assert.equal((await sample()).phase, 'setup');
    await page.waitForTimeout(900);
    await play.click();
    await page.waitForTimeout(850);
    await pills.nth(1).click();
    await page.waitForFunction(() => observedStage.playback.phase === 'stretch' && observedStage.playback.part === '进入');
    const first = await sample();
    assert(first.playing && !first.single && first.remaining > 5.4);
    await page.waitForTimeout(2200);
    await play.click();
    await page.waitForTimeout(220);
    const frozen = await sample();
    assert(!frozen.playing && frozen.knee > first.knee + .08);
    await page.waitForTimeout(1100);
    assert.deepEqual(await sample(), frozen, 'Pause must freeze all effects and rendering');
    await play.click();
    await page.waitForFunction(() => observedStage.playback.part === '保持');
    const arrived = await sample();
    assert(arrived.root[2] > first.root[2] + .10);
    await page.locator('#cam-presets button').nth(2).click();
    await page.waitForTimeout(850);
    await cards.nth(2).click();
    await page.waitForFunction(() => observedStage.playback.effort > .1 && observedStage.playback.effort < .65);
    const ramp = await sample();
    await page.waitForFunction(() => observedStage.playback.effort === 1);
    const sustain = await sample();
    assert(sustain.label && sustain.arrow > ramp.arrow && sustain.knee === ramp.knee);
    assert(await page.evaluate(() => {
      const stage = observedStage, canvas = stage.renderer.domElement.getBoundingClientRect();
      const label = document.querySelector('.tag-force-effort').getBoundingClientRect();
      return stage.overlays.arrowRuntimes.filter(a => a.group.visible).every(arrow => {
        const p = arrow.group.position.clone();
        for (let i = 0; i <= 10; i++) {
          p.lerpVectors(arrow.group.position, arrow.tipWorld, i / 10).project(stage.camera);
          const x = canvas.left + (p.x + 1) * canvas.width / 2;
          const y = canvas.top + (1 - p.y) * canvas.height / 2;
          if (x >= label.left && x <= label.right && y >= label.top && y <= label.bottom) return false;
        }
        return true;
      });
    }), 'The rear-view force label must leave the elbow and both arrow shafts visible');
    await page.waitForFunction(() => observedStage.playback.effort < .2 && observedStage.playback.remaining < 1.5);
    const release = await sample();
    assert(release.arrow < sustain.arrow && sustain.knee === release.knee);
    await page.waitForTimeout(850);
    await pills.nth(3).click();
    await page.waitForTimeout(1800);
    await play.click();
    await page.waitForTimeout(420);
    const partial = await sample();
    assert(partial.phase === 'deepen' && partial.knee > sustain.knee && !partial.playing);
    await cards.nth(3).click();
    await page.waitForFunction(() => observedStage.playback.single && observedStage.playback.playing);
    await page.waitForFunction(() => !observedStage.isPlaying && observedStage.playback.phase === 'deepen');
    const end = await sample();
    assert(end.remaining === 0 && end.knee > partial.knee && end.root[2] > sustain.root[2]+.05);
    assert(new URL(page.url()).hash.includes('phase=deepen'));
    await page.waitForTimeout(850);
    // Reverse and retarget while the preceding one-shot is still travelling.
    await pills.nth(0).click();
    await page.waitForTimeout(260);
    const before = await sample();
    await pills.nth(1).click();
    const after = await sample();
    assert(Math.abs(before.knee - after.knee) < .12 && !after.single);
    await pills.nth(3).click();
    await cards.nth(1).click();
    await play.click();
    assert(!(await sample()).playing);
    await page.reload();
    await waitForPausedSkin();
    const shared = await sample();
    assert.equal(shared.phase, 'stretch');
    assert(Math.abs(shared.knee-arrived.knee) < 1e-6);
    assert.deepEqual(shared.root, arrived.root);
    assert.deepEqual(errors, []);
    const video = page.video();
    await context.close();
    if (video) await video.saveAs(path.join(videoDir,'standing-pec-minor.webm'));
    console.log(JSON.stringify({first,frozen,arrived,ramp,sustain,release,partial,end,shared,errors}));
  } finally { await browser.close(); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
