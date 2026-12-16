// Standalone review. No import or request from the 3D viewer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const base = path.resolve(__dirname, '../../docs/九期');
const dir = path.join(base, '对照');
const { stretches } = require('../public/data/book_index.json');
const { before, after } = require(path.join(base, '形态对照.json'));
const fine = require(path.join(base, '加密复测.json'));
const replay = require(path.join(base, '整轮播放.json'));
const atlas = require(path.join(base, '图谱与体表.json'));
const projections = require(path.join(base, '肩带投影.json'));
const projection = require(path.join(base, '腋后投影.json'));
const windows = projection.results;
const reference = require(path.join(base, '旧版关节轮廓.json'));
const current = require(path.join(base, '关节轮廓.json'));
const referenceArms = require(path.join(base, '旧版双臂截面.json'));
const currentArms = require(path.join(base, '双臂截面.json'));
const returnArms = require(path.join(base, '回程双臂.json'));
const returnContours = require(path.join(base, '回程轮廓.json'));
const oldReturnArms = require(path.join(base, '旧版回程双臂.json'));
const oldReturnContours = require(path.join(base, '旧版回程轮廓.json'));
assert.deepEqual(returnContours.failures, []);
assert.equal(returnArms.failedArmSamples, 0);
assert.equal(returnArms.poses, returnContours.frames);
assert.equal(returnArms.armSamples, returnArms.poses * 2);
assert.deepEqual(returnArms.limitsMM, currentArms.limitsMM);
assert.deepEqual(returnArms.limitsMM, oldReturnArms.limitsMM);
for (const key of ['limits', 'faceLimits', 'creaseLimits', 'coverage', 'creaseCoverage']) {
  assert.deepEqual(returnContours[key], current[key]);
  assert.deepEqual(oldReturnContours[key], current[key]);
}
for (const report of [returnArms, returnContours, oldReturnArms, oldReturnContours]) {
  assert.equal(report.fps, replay.fps);
  assert.equal(report.paths, stretches.length);
  assert.equal(report.results.length, stretches.length);
}
const rootPlanes = [0, 10, 20, 30, 40, 50, 60];
assert.deepEqual(referenceArms.limitsMM, currentArms.limitsMM);
assert.equal(currentArms.limitsMM.minimum.minRoot, 60);
assert.equal(currentArms.failedArmSamples, 0);
for (const report of [referenceArms, currentArms, fine, returnArms]) {
  assert.deepEqual(report.rootSections.distancesMM, rootPlanes);
  if (report !== returnArms)
    assert.equal(report.armSamples, 2 * report.paths * (1 + report.steps) * report.breaths.length);
  assert.equal(report.rootSections.count, report.armSamples * rootPlanes.length);
}

for (const field of ['steps', 'breaths', 'metrics', 'limits', 'creaseLimits', 'coverage', 'creaseCoverage']) {
  assert.deepEqual(current[field], reference[field], field);
}
assert.equal(current.steps, 100);
assert.deepEqual(current.breaths, [0, 1]);
assert.deepEqual(current.failures, []);
assert.deepEqual(current.metrics, ['peak', 'pit', 'ridge', 'hollow', 'localStep', 'wideStep']);

function profile(r, geometry, arms) {
  const sections = arms.results.filter(({ id }) => r.id === id);
  assert.equal(sections.length, r.pathCount);
  const minimum = (metric) =>
    Math.min(...sections.flatMap(({ stats }) => ['L', 'R'].map((side) => stats[side][metric].mm)));
  assert.equal(minimum('minDiameter'), r.minArmMM);
  assert.equal(minimum('minRoot'), r.minRootMM);
  assert.equal(
    sections.reduce((sum, row) => sum + row.failedArmSamples, 0),
    r.badArmSamples
  );
  const angle = (...regions) =>
    Math.max(
      ...regions.flatMap((region) =>
        ['L', 'R'].flatMap((side) => Object.values(geometry.dihedrals[region + side]).map((m) => m.degrees))
      )
    );
  return {
    root: r.minRootMM,
    arm: r.minArmMM,
    shoulderTurn: angle('shoulderCap', 'posteriorShoulder', 'outerArm'),
    hipTurn: angle('seat'),
    kneeTurn: angle('patella'),
    knee: r.minKneeMM,
    area: r.minSweptBound * 100,
    axis: r.minBundleRatio * 100,
    regions: r.patchFailures.length,
    armSamples: r.badArmSamples,
    shapes: r.shapeFailures.length,
    intersects: r.selfIntersectingStates,
    bounds: r.boundaryFailures.length,
    windows: r.windowFailures,
  };
}

// Keep both sides and the time of the extremum. No vertex IDs or single
// frame screen measurements enter the figures on the comparison page.
function measurements(report, arms, id, slug, paths) {
  const row = report.results[id - 1];
  assert.deepEqual([row.id, row.slug, row.paths, row.frames], [id, slug, paths, 202 * paths]);
  function record(s) {
    const value = s.mm ?? s.degrees;
    assert.ok(Number.isFinite(value) && value >= 0);
    if (!s.path) {
      assert.equal(value, 0);
      return [0, null, null, null];
    }
    assert.ok(Number.isInteger(s.step) && s.step >= 0 && s.step <= report.steps);
    assert.ok(report.breaths.includes(s.breath));
    return [value, s.path, s.step, s.breath];
  }
  const data = {};
  for (const [region, limits] of Object.entries(report.limits)) {
    for (const side of ['R', 'L']) {
      const key = region + side;
      assert.equal(row.regions[key].length, limits.length);
      data[key] = row.regions[key].map(record);
    }
  }
  for (const region of Object.keys(report.creaseLimits)) {
    for (const side of ['R', 'L']) {
      const key = region + side;
      const { convex, concave } = row.dihedrals[key];
      data[key + 'Turn'] = [record(convex), record(concave)];
    }
  }
  const slices = arms.results.filter((r) => r.id === id);
  assert.equal(slices.length, paths);
  const { minimum, maximum } = arms.limitsMM;
  for (const side of ['R', 'L']) {
    const cut = {};
    data['cuts' + side] = cut;
    for (const key of Object.keys({ ...minimum, ...maximum })) {
      for (const { from, to, stats } of slices) {
        const { mm, atMM, at } = stats[side][key];
        const step = Math.round(at.t * report.steps);
        assert.equal(step / report.steps, at.t);
        const planes = key === 'minRoot' ? rootPlanes : arms.distancesMM;
        assert.ok(planes.includes(atMM));
        const winner = cut[key];
        if (!winner || (key in minimum ? mm < winner[0] : mm > winner[0])) {
          cut[key] = [...record({ mm, path: from + '-' + to, step, breath: at.breath }), atMM];
        }
      }
    }
    data['cover' + side] = [record(row.kneeCover[side].min), record(row.kneeCover[side].max)];
  }
  return data;
}

assert.deepEqual(
  [stretches, before.exercises, after.exercises, fine.exercises].map((v) => v.length),
  [40, 40, 40, 40]
);
assert.equal(fine.steps, 200);
assert.deepEqual(fine.breaths, [0, 0.5, 1]);
assert.deepEqual(fine.creaseLimits, current.creaseLimits);
assert.deepEqual(fine.creaseCoverage, current.creaseCoverage);
assert.equal(fine.containment.intervals, fine.paths * fine.steps * fine.breaths.length);
assert.deepEqual(fine.containment.failures, []);
assert.equal(replay.fps, 60);
assert.equal(Object.keys(replay.cycles).length, stretches.length);
assert.equal(Object.keys(replay.exercises).length, stretches.length);
assert.equal(atlas.runs.length, 6);
function atlasCoverage(id, slug, paths) {
  let views = 0;
  let frames = 0;
  for (const lod of ['desktop', 'mobile']) {
    const sweep = projections[lod].catalogue;
    const row = sweep.exercises[id - 1];
    assert.deepEqual([row.id, row.slug], [id, slug]);
    assert.deepEqual(sweep.exposed, []);
    assert.equal(sweep.frames * 10, sweep.views);
    views += row.samples.length * 10;
    const runs = atlas.runs.filter((run) => run.lod === lod);
    assert.deepEqual(runs.map((run) => run.breath).sort(), [0, 0.5, 1]);
    for (const run of runs) {
      const item = run.exercises[id];
      assert.equal(item.paths, paths);
      const perPath = atlas.finerIds.includes(id) ? atlas.finerStepCount + 1 : atlas.steps + 1;
      const returning = run.breath === 0.5 ? replay.cycles[id].returnFrames + 2 : 0;
      assert.equal(item.returnSamplesWithHolds ?? 0, returning);
      assert.equal(item.frames, paths * perPath + (id === 27 ? 7 : 0) + returning);
      assert.ok(item.scannedFrames > 0 && item.scannedFrames <= item.frames);
      for (const pair of [
        'muscleMuscle',
        'muscleBone',
        'boneBone',
        'muscleSkin',
        'boneSkin',
        'muscleSelf',
        'boneSelf',
      ]) {
        assert.equal(item[pair].peakTriangles, 0, slug + ' ' + lod + ' ' + pair);
      }
      frames += item.frames;
    }
  }
  return { frames, views };
}
const rows = stretches.map(({ order: id, slug, chinese, english, regionName }, index) => {
  assert.equal(id, index + 1);
  const a = before.exercises[index],
    b = after.exercises[index],
    c = fine.exercises[index];
  for (const r of [a, b, c]) {
    assert.deepEqual([r.id, r.slug], [id, slug]);
    assert.equal(r.pathCount ?? r.paths, b.pathCount);
  }
  assert.equal(b.bundles, a.bundles);
  assert.equal(c.bundles.length, b.bundles);
  assert.equal(a.poses, b.poses);
  assert.equal(b.poses, 202 * b.pathCount);
  assert.equal(c.frames, 603 * b.pathCount);
  let anteriorFold;
  if (slug === 'pectoralis-major-2') {
    for (const [grid, poses] of [[projection, b.poses], [fine.projection, c.frames]]) {
      assert.equal(grid.anteriorFold.length, 1);
      const [test] = grid.anteriorFold;
      assert.deepEqual([test.slug, test.poses, test.failed, test.maxLeak], [slug, poses, 0, 0]);
      assert.equal(test.poses, b.pathCount * (grid.steps + 1) * grid.breaths.length);
      assert.ok(test.occluded >= poses * b.bundles && test.samples - test.occluded >= poses * b.bundles);
      assert.ok(test.min >= test.minSection && test.minSection >= 0.5);
      assert.ok(test.minPeak >= grid.minimum && grid.minimum >= 0.7);
      if (grid === fine.projection) anteriorFold = { samples: test.samples, min: test.min };
    }
  }
  const cycle = replay.cycles[id];
  const armReturn = returnArms.results[index],
    contourReturn = returnContours.results[index];
  for (const entry of [armReturn, contourReturn, oldReturnArms.results[index], oldReturnContours.results[index]]) {
    assert.equal(entry.id, id);
    assert.equal(entry.frames, cycle.returnFrames + 2);
  }
  assert.deepEqual([armReturn.from, armReturn.to], ['deepen', 'setup']);
  assert.equal(armReturn.failedArmSamples, 0);
  assert.deepEqual(contourReturn.failures, []);
  assert.equal(contourReturn.slug, slug);
  assert.equal(oldReturnContours.results[index].firstTick, contourReturn.firstTick);
  const oldArm = oldReturnArms.results[index];
  const previousReturnWidth = Math.min(oldArm.stats.L.minRoot.mm, oldArm.stats.R.minRoot.mm);
  const returnWidth = Math.min(armReturn.stats.L.minRoot.mm, armReturn.stats.R.minRoot.mm);
  assert.ok(Number.isFinite(previousReturnWidth) && previousReturnWidth > 0);
  assert.ok(returnWidth >= 60);
  assert.deepEqual([cycle.slug, cycle.bundles], [slug, b.bundles]);
  assert.deepEqual(replay.exercises[id], { playback: { static: [], swept: [] } });
  const phases = ['setup', 'stretch', 'resist', 'deepen'].map((key) => cycle.phaseFrames[key]);
  assert.ok(phases.every((frames) => frames > 0));
  assert.equal(
    phases.reduce((sum, frames) => sum + frames, 0),
    cycle.frames
  );
  assert.ok(cycle.returnFrames > 0 && cycle.returnFrames < cycle.phaseFrames.setup);
  assert.ok(cycle.peakBreath > 0.99 && cycle.peakEffort > 0.99);
  assert.ok(cycle.triangles > 0);
  assert.equal(cycle.sweptTriangles * cycle.frames, cycle.triangles * (cycle.frames - 1));
  const old = profile(a, reference.results[index], referenceArms),
    now = profile(b, current.results[index], currentArms);
  for (const p of [old, now]) assert.ok(Object.values(p).every(Number.isFinite));
  assert.ok(c.minRootMM >= 60 && c.minRootMM <= b.minRootMM + 1e-6);
  assert.ok(now.shoulderTurn < 60 && now.hipTurn < 65 && now.kneeTurn < 60);
  assert.ok(b.minArmMM >= 78 && b.minKneeMM >= 30 && b.minSweptBound >= 0.05 && b.minBundleRatio >= 0.7);
  assert.ok(c.minArmMM >= 78 && c.minKneeMM >= 30 && c.minSweptRatio >= 0.05 && c.minBundleAxis >= 0.7);
  assert.equal(
    b.patchFailures.length +
      b.badArmSamples +
      b.boundaryFailures.length +
      b.shapeFailures.length +
      b.selfIntersectingStates +
      b.windowFailures +
      c.contourFailures.length,
    0
  );
  assert.ok(
    c.bundles.every(
      (s) =>
        s.outside === 0 &&
        s.intersections === 0 &&
        s.failedFrames === 0 &&
        s.movingIntersections === 0 &&
        s.failedIntervals === 0
    )
  );
  for (const [name, [outward, inward]] of Object.entries(fine.creaseLimits)) {
    for (const side of ['L', 'R']) {
      const { convex, concave } = c.dihedrals[name + side];
      assert.ok(convex.degrees < outward && concave.degrees < inward, slug + ' ' + name + side);
    }
  }
  for (let n = 1; n <= 4; n++) {
    const name = String(id).padStart(2, '0') + '-' + n + '.webp';
    const img = fs.readFileSync(path.join(dir, 'images', name));
    assert.equal(img.toString('ascii', 8, 16), 'WEBPVP8X', name);
    assert.equal(img.readUInt32LE(4) + 8, img.length, name);
    assert.deepEqual([img.readUIntLE(24, 3) + 1, img.readUIntLE(27, 3) + 1], [2560, 732], name);
  }
  return {
    id,
    slug,
    chinese,
    english,
    region: regionName,
    poses: b.poses,
    paths: b.pathCount,
    bundles: b.bundles,
    atlas: atlasCoverage(id, slug, b.pathCount),
    windowTest: windows.some((w) => w.slug === slug),
    before: old,
    after: now,
    measurements: [
      measurements(reference, referenceArms, id, slug, b.pathCount),
      measurements(current, currentArms, id, slug, b.pathCount),
    ],
    fine: {
      anteriorFold,
      playback: cycle.frames,
      returning: cycle.returnFrames,
      previousReturnWidth,
      returnWidth,
      frames: c.frames,
      intervals: c.paths * fine.steps * fine.breaths.length,
      probes: c.probes,
      root: c.minRootMM,
      arm: c.minArmMM,
      knee: c.minKneeMM,
      area: c.minSweptRatio * 100,
      axis: c.minBundleAxis * 100,
    },
  };
});

const output = path.join(dir, 'data.js');
const text =
  '// Generated by web/scripts/build_review.cjs\n' +
  'window.reviewLimits = ' +
  JSON.stringify({
    regions: current.limits,
    angles: current.creaseLimits,
    cuts: currentArms.limitsMM,
    kneeCover: [current.minKneeCover, current.maxKneeCover],
  }) +
  ';\n' +
  'window.reviewData = [\n' +
  rows.map((r) => JSON.stringify(r)).join(',\n') +
  '\n];\n';
if (process.argv.includes('--dist')) {
  assert.ok(fs.readFileSync(output, 'utf8') === text, 'Outdated review. Run node scripts/build_review.cjs.');
  fs.cpSync(dir, path.resolve(__dirname, '../dist/review'), { recursive: true });
} else {
  fs.writeFileSync(output, text);
}
console.log('Checked 40 motion profiles and 160 paired images.');
