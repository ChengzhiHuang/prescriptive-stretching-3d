// Collect complete survey runs, or verify a stored report against the assets
// about to ship. A passing partial survey cannot stand in for a full grid.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { jointGrid } from '../../src/scripts/contourGrid.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const [destination, ...inputs] = process.argv.slice(2);
const playback = read('../docs/九期/整轮播放.json');
assert.equal(playback.fps, 60);
assert.ok(destination, 'Provide the report path, followed by survey outputs to regenerate it');
const lods = ['desktop', 'mobile'];
const breaths = [0, 0.5, 1];
const pairs = ['muscleMuscle', 'muscleBone', 'boneBone', 'muscleSkin', 'boneSkin', 'muscleSelf', 'boneSelf'];
const expected = {
  steps: 100,
  paths: 211,
  finerStepCount: 200,
  finerIds: jointGrid,
  referenceFoldVersion: '8f7f38a',
};
const method = [
  '肌肉模式检查各分部内部、分部之间以及各分部与封闭体表的横向相交。骨骼模式单独复测。',
  '使用实际解码坐标和渲染精度的体表边界。排除相切和共享的共面接触。横向交线长度大于 10⁻⁹ m 就计入相交。',
  'frames 保留公共端点。scannedFrames 为按位置缓冲逐字节比对、复用相邻相同帧结果后的实际扫描量。中立位单列。',
  '呼吸参数 0、0.5 和 1 各按每段 101 帧复测。六项重点动作每段另加 100 帧。第 27 项增加七个历史姿态。',
  '在 0.5 组另附 returnSamplesWithHolds。按每秒 60 帧重放网页时钟，逐帧核对自然呼吸下的回程及前后各一帧。',
  '逐姿态测量右手食指末节指骨全部三角面的最短高，记录各动作最低值和进度。最低值须达到一个 2⁻²³ m 坐标网格单位。',
];
const scans = inputs.map(read);
const stored = inputs.length ? null : read(destination);
const runs = [];
if (stored) {
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(stored[k], v, k);
  runs.push(...stored.runs);
}
for (const survey of scans) {
  assert.equal(survey.steps, expected.steps);
  assert.deepEqual(survey.jointGrid, { ids: jointGrid, steps: expected.finerStepCount });
  assert.deepEqual(survey.pectoral, { ids: [7, 8], steps: 100 });
  assert.deepEqual(survey.extraFold, {
    id: 27,
    path: 'setup-mistake',
    percent: [52, 53, 54, 55, 56, 57, 58],
    historicalAdaptiveFrames: 7,
  });
  assert.ok(lods.some((lod) => survey[lod]));
  for (const lod of lods) if (survey[lod]) runs.push({ lod, breath: survey.breath, ...survey[lod] });
}

assert.equal(runs.length, lods.length * breaths.length);
let totalFrames = 0,
  scannedFrames = 0;
const sorted = [];
for (const lod of lods) {
  const suffix = lod === 'mobile' ? '-mobile.bin' : '.bin';
  const hashes = {};
  for (const file of ['human.glb', 'cage.bin', 'muscle' + suffix, 'skeleton' + suffix]) {
    const path = file === 'human.glb' ? 'src/assets/human.glb' : 'public/anatomy/' + file;
    hashes[file] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  for (const breath of breaths) {
    const run = runs.find((r) => r.lod === lod && r.breath === breath);
    const label = lod + ' breath ' + breath;
    assert.ok(run, 'Missing ' + label);
    assert.deepEqual(run.hashes, hashes, 'Unverified asset change for ' + label);
    assert.ok(run.muscles === 378 && run.bones === 222 && run.skinTriangles > 0, label);
    assert.equal(Object.keys(run.exercises).length, 40);
    assert.deepEqual(run.exercises[4].crossHandBones, []);
    assert.deepEqual(run.exercises[4].crossHandTissues, []);
    let paths = 0;
    for (let id = 0; id <= 40; id++) {
      const row = id === 0 ? run.neutral : run.exercises[id];
      const context = label + ' #' + id;
      assert.ok(Number.isInteger(row.paths) && (id ? row.paths > 0 : row.paths === 0), context);
      paths += row.paths;
      const steps = jointGrid.includes(id) ? expected.finerStepCount : expected.steps;
      const returning = id && breath === 0.5 ? playback.cycles[id].returnFrames + 2 : 0;
      assert.equal(row.returnSamplesWithHolds ?? 0, returning, context);
      assert.equal(row.frames, id ? row.paths * (steps + 1) + (id === 27 ? 7 : 0) + returning : 1, context);
      const finger = row.fingerMinimum;
      assert.ok(finger?.at && Number.isInteger(finger.triangles) && finger.triangles > 0, context);
      assert.ok(Number.isFinite(finger.minGridUnits) && finger.minGridUnits >= 1, context + ' finger altitude');
      assert.ok(
        Number.isInteger(row.scannedFrames) && row.scannedFrames > 0 && row.scannedFrames <= row.frames,
        context
      );
      // Even a fully resumed exercise must seed the tree with a fresh pose.
      const reused = row.resumedFrames ?? 0;
      assert.ok(Number.isInteger(reused) && reused >= 0 && reused < row.scannedFrames,
        context + ' invalid checkpoint count');
      for (const pair of pairs) {
        assert.deepEqual(
          row[pair],
          {
            meanTriangles: 0,
            peakTriangles: 0,
            peakPairs: 0,
            peakContourMM: 0,
            distinctPairs: 0,
            newPairs: 0,
            largestIncreases: [],
          },
          context + ' ' + pair
        );
      }
      totalFrames += row.frames;
      scannedFrames += row.scannedFrames;
    }
    assert.equal(paths, expected.paths);
    sorted.push(run);
  }
}
if (stored) {
  assert.equal(stored.totalFrames, totalFrames);
  assert.equal(stored.scannedFrames, scannedFrames);
} else {
  const report = { ...expected, method, totalFrames, scannedFrames, runs: sorted };
  writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
}
console.log('Verified both detail levels and three breaths,', totalFrames, 'frames,', scannedFrames, 'scanned');
