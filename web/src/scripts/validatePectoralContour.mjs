// The original pectoral test and a separate posture-independent arm test.
// Read exactly the final posed skin, including the shoulder and contact passes.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Vector3 } from 'three';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { loadHumanSurface } from '../engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index.ts';
import { posePaths } from './posePaths.mjs';
import { armSections, minimumWidth } from './armRoot.mjs';
import { returnSamples } from './returnSamples.mjs';
import { contourGrid } from './contourGrid.mjs';

const { values } = parseArgs({
  options: {
    steps: { type: 'string', default: String(contourGrid.steps) },
    output: { type: 'string' },
    bilateral: { type: 'boolean' },
    returns: { type: 'boolean' },
  },
});
const steps = Number(values.steps);
assert(Number.isSafeInteger(steps) && steps >= 100, 'Use at least 100 intervals per path');
// Extra sampling can add probes but cannot remove original 1% checkpoints.
const grid = (n) => Array.from({ length: n + 1 }, (_, i) => i / n);
const times = [...new Set([...grid(100), ...grid(steps)])].sort((a, b) => a - b);
const bilateral = values.bilateral;
assert(!values.returns || bilateral, 'Use --bilateral for return playback');
assert.equal(exercises.length, 40);
const tests = bilateral
  ? exercises.map(({ slug }, i) => ({ id: i + 1, slug, sides: ['R', 'L'] }))
  : [
      { id: 7, slug: 'pectoralis-major-1', sides: ['R'] },
      { id: 8, slug: 'pectoralis-major-2', sides: ['R', 'L'] },
    ];
const spacing = 10,
  end = 170 / spacing,
  stations = 19,
  shaft = 100 / spacing;
// The 0–40 mm cap can merge with the back or neck while reaching
// overhead or behind the ribs. validateContours checks every vertex of
// that cap, including its medial side. Measure the narrowest width of
// the complete shoulder loops independently of the shaft relief. A
// loop joined to the torso may widen, so this test is a lower bound.
const startStation = bilateral ? 40 / spacing : 0;
const distancesMM = Array.from({ length: stations }, (_, i) => i * spacing);
// Engineering tolerances in millimetres. The neighbouring cross-sectional
// area and the curvature of individual triangles are checked independently.
const minimum = { height: 25, minDiameter: 78 };
const rootStations = 60 / spacing + 1;
if (bilateral) minimum.minRoot = 60;
const maximum = bilateral
  ? { bulge: 19, hollow: 9, maxDiameter: 116, jump: 6, localBulge: 6, localHollow: 6 }
  : { bulge: 12, hollow: 9, maxDiameter: 116, jump: 2 };
const failed = (key, n) => !Number.isFinite(n) || (key in minimum ? n < minimum[key] : n > maximum[key]);

function measure(y, diameter, previous = y, previousPercent = previous) {
  const out = {};
  function track(key, mm, k) {
    if (!out[key] || (key in minimum ? mm < out[key].mm : mm > out[key].mm)) {
      out[key] = { mm, atMM: distancesMM[k] };
    }
  }
  track('minDiameter', diameter, shaft);
  track('maxDiameter', diameter, shaft);
  for (let i = startStation; i < stations; i++) {
    assert(Number.isFinite(y[i]), 'Incomplete arm contour at ' + distancesMM[i] + ' mm');
    track('height', y[i], i);
    if (i <= end) {
      const d = y[i] - (y[startStation] + ((y[end] - y[startStation]) * (i - startStation)) / (end - startStation));
      track('bulge', d, i);
      track('hollow', -d, i);
    }
    if (bilateral && i >= startStation + 2 && i + 2 < stations) {
      const relief = y[i] - (y[i - 2] + y[i + 2]) / 2;
      track('localBulge', relief, i);
      track('localHollow', -relief, i);
    }
    track('jump', Math.max(Math.abs(y[i] - previous[i]), Math.abs(y[i] - previousPercent[i])), i);
  }
  return out;
}

// An isolated bump, hollow, translated surface, thin/thick arm and one-frame
// change must each trip their own guard even when unrelated metrics pass.
const flat = new Float64Array(stations).fill(45);
const defects = { height: 5, bulge: 20, hollow: -18, minDiameter: 55, maxDiameter: 145, jump: 8 };
if (bilateral) Object.assign(defects, { localBulge: 7, localHollow: -7 });
for (const [key, value] of Object.entries(defects)) {
  const y = flat.slice();
  if (key === 'height') y.fill(value);
  else if (!key.endsWith('Diameter')) y[6] += value;
  const bad = measure(y, key.endsWith('Diameter') ? value : 95, flat);
  assert(failed(key, bad[key].mm) && failed(key, NaN) && !failed(key, measure(flat, 95, flat)[key].mm), key);
}
assert.throws(() => measure([], 95), /Incomplete arm contour/);
if (bilateral) {
  // Rotated 54 mm constriction with a normal width in the vertical direction.
  for (const mm of [54, 66]) {
    const rectangle = [
      [0, 0],
      [0, 90],
      [mm, 90],
      [mm, 0],
      [0, 45],
      [20, 40],
      [0, 0],
    ];
    const width = minimumWidth(rectangle.map(([a, b]) => ({ x: 0.8 * a - 0.6 * b, y: 0.6 * a + 0.8 * b })));
    assert(Math.abs(width - mm) < 1e-8 && failed('minRoot', width) === (mm === 54));
  }
  assert.throws(
    () =>
      minimumWidth([
        { x: 0, y: 0 },
        { x: 1, y: 1 },
        { x: 2, y: 2 },
      ]),
    /Collapsed/
  );

  // Two nearby but disjoint prisms intersect the plane. Even where their
  // projections nearly touch, a narrow arm must fail on its own. Remove
  // a wall to check that an open loop cannot be reported as healthy.
  const walls = [],
    axial = [],
    vertical = [],
    depth = [];
  for (const offset of [0, 8]) {
    for (const h of [-1, 1]) {
      for (const [x, y] of [
        [0, 0],
        [54, 0],
        [54, 90],
        [0, 90],
      ]) {
        axial.push(h);
        vertical.push(y);
        depth.push(x + (offset ? 54.1 : 0));
      }
    }
    for (let i = 0; i < 4; ++i) {
      const a = offset + i,
        b = offset + ((i + 1) % 4);
      walls.push(a, a + 4, b, b, a + 4, b + 4);
    }
  }
  const cut = armSections(walls, axial, vertical, depth);
  assert.equal(cut(0, 0, 4, true), 54);
  assert.equal(cut(0, 0, 4, false), 90);
  assert.throws(() => armSections(walls.slice(6), axial, vertical, depth)(0, 1, 5, true), /open arm section/);
}

const bytes = await readFile('src/assets/human.glb');
const rig = new HumanRig();
const skin = await loadHumanSurface(
  Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
);
assert(skin && rig.attachSurface(skin));
const mesh = rig.root.getObjectByName('HumanSurface');
const faces = mesh.geometry.index.array;
const bind = mesh.geometry.attributes.position.array;
const xyz = new Float64Array(bind.length);
const count = xyz.length / 3;
const point = new Vector3();
const along = new Float64Array(count),
  up = new Float64Array(count);
const depth = new Float64Array(count);
const section = armSections(faces, along, up, depth);

function sampler(side) {
  const forward = new Vector3();
  const sign = side === 'R' ? -1 : 1;
  const shoulder = rig.joints['shoulder' + side],
    elbow = rig.joints['elbow' + side];
  const origin = new Vector3(),
    axis = new Vector3(),
    vertical = new Vector3();
  // A broad material band excludes unrelated parts of the same human.
  // Use the GLB positions, not the posed projection, to select its edges.
  const arm = (i) =>
    sign * bind[3 * i] > (bilateral ? 0.165 : 0.115) && bind[3 * i + 1] > 1.12 && bind[3 * i + 1] < 1.465;
  const edges = [];
  for (let i = 0; i < faces.length; i += 3)
    for (let j = 0; j < 3; j++) {
      const a = faces[i + j],
        b = faces[i + ((j + 1) % 3)];
      if (a < b && arm(a) && arm(b)) edges.push(a, b);
    }
  assert(edges.length > 0, 'Missing shoulder and upper arm');
  const cap = [];
  if (bilateral) {
    for (let i = 0; i < count; ++i) {
      if (sign * bind[3 * i] > 0.215 && bind[3 * i + 1] > 1.275 && bind[3 * i + 1] < 1.422) cap.push(i);
    }
    assert(cap.length, 'Missing lateral deltoid material');
  }
  return () => {
    origin.setFromMatrixPosition(shoulder.matrixWorld);
    axis.setFromMatrixPosition(elbow.matrixWorld).sub(origin).normalize();
    if (bilateral) {
      // World up is singular for a vertical arm. Carry the lateral
      // deltoid band with the posed surface, then project perpendicular
      // to the actual humerus. Reject a degenerate reference direction.
      vertical.setScalar(0);
      for (const i of cap) vertical.add(point.fromArray(xyz, 3 * i));
      vertical.multiplyScalar(1 / cap.length).sub(origin);
      vertical.addScaledVector(axis, -vertical.dot(axis));
      assert(vertical.length() > 0.005, 'Unstable deltoid direction');
      vertical.normalize();
    } else {
      vertical.set(0, 1, 0).addScaledVector(axis, -axis.y).normalize();
    }
    forward.crossVectors(axis, vertical);
    assert(vertical.lengthSq() > 0.99 && axis.lengthSq() > 0.99);
    for (let i = 0; i < count; i++) {
      point.fromArray(xyz, 3 * i).sub(origin);
      along[i] = 1000 * point.dot(axis);
      up[i] = 1000 * point.dot(vertical);
      depth[i] = 1000 * point.dot(forward);
    }
    const y = new Float64Array(stations).fill(-Infinity);
    const lo = new Int32Array(stations).fill(-1),
      hi = new Int32Array(stations).fill(-1);
    // The maximum of a linear function on a cut triangle is at a cut
    // edge. Interpolate on that edge rather than binning nearby vertices.
    for (let i = 0; i < edges.length; i += 2) {
      let a = edges[i],
        b = edges[i + 1];
      if (along[a] > along[b]) [a, b] = [b, a];
      const start = Math.max(0, Math.ceil(along[a] / spacing));
      const stop = Math.min(stations, Math.ceil(along[b] / spacing));
      for (let k = start; k < stop; k++) {
        const t = (distancesMM[k] - along[a]) / (along[b] - along[a]);
        const height = up[a] + (up[b] - up[a]) * t;
        if (height > y[k]) {
          y[k] = height;
          lo[k] = a;
          hi[k] = b;
        }
      }
    }
    const width = section(distancesMM[shaft], lo[shaft], hi[shaft], false);
    let root;
    if (bilateral) {
      for (let k = 0; k < rootStations; ++k) {
        const mm = section(distancesMM[k], lo[k], hi[k], true);
        if (!root || mm < root.mm) root = { mm, atMM: distancesMM[k] };
      }
    }
    return { y, width, root };
  };
}

function record(stats, row, at) {
  let pass = true;
  for (const [key, { mm, atMM }] of Object.entries(row)) {
    const metric = (stats[key] ??= { failures: 0 });
    if (failed(key, mm)) {
      metric.failures++;
      pass = false;
    }
    if (metric.mm === undefined || (key in minimum ? mm < metric.mm : mm > metric.mm)) {
      Object.assign(metric, { mm, atMM, at });
    }
  }
  return pass;
}
const report = {
  ...(values.returns ? { fps: 60 } : { steps, breaths: contourGrid.breaths, samplesPerPath: times.length }),
  limitsMM: { minimum, maximum },
  method: bilateral
    ? 'Posed lateral deltoid projected perpendicular to each humerus. Relief along a 40 to 170 mm chord and sliding 40 mm chords. Full closed diameter at 100 mm. Minimum support width across all orientations at 0 to 60 mm in 10 mm steps. ' +
      (values.returns
        ? 'Jumps between consecutive 60 Hz playback frames, including both adjacent holds.'
        : 'Jumps at consecutive 1% checkpoints and extra neighbours.')
    : 'World up projected perpendicular to the solved shoulder-elbow axis. Heights above that axis on the final posed skin. Bulge and hollow relative to the chord from 0 to 170 mm. Diameter is the full vertical span of the 100 mm contour. Jumps compare successive 1% checkpoints and any extra neighbours.',
  distancesMM: distancesMM.slice(startStation),
  paths: 0,
  poses: 0,
  armSamples: 0,
  failedArmSamples: 0,
  summary: {},
  results: [],
};
const sample = { R: sampler('R'), L: sampler('L') };
for (const { id, slug, sides } of tests) {
  const spec = exercises[id - 1];
  assert.equal(spec.slug, slug);
  const replay = values.returns ? [...returnSamples(spec)] : null;
  for (const [from, to] of replay ? [['deepen', 'setup']] : posePaths(spec)) {
    report.paths++;
    const result = { id, from, to, stats: {}, failedArmSamples: 0 };
    if (replay) result.frames = replay.length;
    for (const level of report.breaths ?? [null]) {
      if (!replay) rig.setBreathing(level);
      const last = {},
        percent = {};
      for (const frame of replay ?? times) {
        const breath = replay ? frame.breath : level;
        const at = replay ? { tick: frame.tick, breath } : { t: frame, breath };
        if (replay) rig.setBreathing(breath);
        rig.applyPose(replay ? frame.pose : sampleTransition(spec, from, to, frame));
        mesh.writeBoundary(xyz, point);
        report.poses++;
        for (const side of sides) {
          const { y, width, root } = sample[side]();
          const checkpoint = !replay && frame === Math.round(frame * 100) / 100;
          const row = measure(y, width, last[side], checkpoint ? percent[side] : undefined);
          if (bilateral) row.minRoot = root;
          if (checkpoint) percent[side] = y;
          last[side] = y;
          report.armSamples++;
          if (!record((result.stats[side] ??= {}), row, at)) {
            report.failedArmSamples++;
            result.failedArmSamples++;
          }
          const category = to === 'mistake' ? 'mistake' : 'correct';
          record((report.summary[category] ??= {}), row, { id, side, from, to, ...at });
        }
      }
    }
    report.results.push(result);
  }
}
if (values.returns) {
  assert.equal(report.paths, 40);
  assert.equal(report.armSamples, 2 * report.poses);
} else {
  assert.equal(report.paths, bilateral ? 211 : 10);
  assert.equal(report.poses, times.length * report.paths * report.breaths.length);
  assert.equal(report.armSamples, times.length * (bilateral ? 422 : 15) * report.breaths.length);
}
if (bilateral)
  report.rootSections = {
    distancesMM: distancesMM.slice(0, rootStations),
    count: report.armSamples * rootStations,
  };
report.pass = report.failedArmSamples === 0;
const dir = process.env.VALIDATION_REPORT_DIR;
const output =
  values.output ??
  (dir && dir + (values.returns ? '/return-arms.json' : bilateral ? '/arm-profiles.json' : '/pectoral.json'));
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(
  bilateral ? 'Bilateral arm profiles:' : 'Pectoral contours:',
  report.armSamples,
  'arm samples,',
  report.failedArmSamples,
  'failed'
);
for (const [category, row] of Object.entries(report.summary)) {
  console.log(category, ...Object.entries(row).map(([k, v]) => k + '=' + v.mm.toFixed(2) + 'mm'));
}
if (!report.pass) process.exitCode = 1;
