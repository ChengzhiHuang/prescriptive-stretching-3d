// Regression for the ridge where the pectoral tendon meets the upper arm.
// Read exactly the final posed skin, including the shoulder and contact passes.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Vector3 } from 'three';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { loadHumanSurface } from '../engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index.ts';
import { posePaths } from './posePaths.mjs';

const { values } = parseArgs({ options: {
  steps: { type: 'string', default: '100' }, output: { type: 'string' },
} });
const steps = Number(values.steps);
assert(Number.isSafeInteger(steps) && steps >= 100, 'Use at least 100 intervals per path');
// Extra sampling can add probes but cannot remove original 1% checkpoints.
const grid = n => Array.from({ length: n + 1 }, (_, i) => i / n);
const times = [...new Set([...grid(100), ...grid(steps)])].sort((a, b) => a - b);
const tests = [
  { id: 7, slug: 'pectoralis-major-1', sides: ['R'] },
  { id: 8, slug: 'pectoralis-major-2', sides: ['R', 'L'] },
];
const spacing = 10, end = 170 / spacing, stations = 19, shaft = 100 / spacing;
const distancesMM = Array.from({length: stations}, (_, i) => i * spacing);
// Engineering tolerances in millimetres. The neighbouring cross-sectional
// area and the curvature of individual triangles are checked independently.
const minimum = { height: 25, minDiameter: 78 };
const maximum = { bulge: 12, hollow: 9, maxDiameter: 116, jump: 2 };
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
  for (let i = 0; i < stations; i++) {
    assert(Number.isFinite(y[i]), 'Incomplete arm contour at ' + distancesMM[i] + ' mm');
    track('height', y[i], i);
    if (i <= end) {
      const d = y[i] - (y[0] + (y[end] - y[0]) * i / end);
      track('bulge', d, i);
      track('hollow', -d, i);
    }
    track('jump', Math.max(Math.abs(y[i] - previous[i]), Math.abs(y[i] - previousPercent[i])), i);
  }
  return out;
}

// An isolated bump, hollow, translated surface, thin/thick arm and one-frame
// change must each trip their own guard even when unrelated metrics pass.
const flat = new Float64Array(stations).fill(45);
for (const [key, value] of Object.entries({ height: 5, bulge: 20, hollow: -18, minDiameter: 55, maxDiameter: 145, jump: 5 })) {
  const y = flat.slice();
  if (key === 'height') y.fill(value);
  else if (!key.endsWith('Diameter')) y[6] += value;
  const bad = measure(y, key.endsWith('Diameter') ? value : 95, flat);
  assert(failed(key, bad[key].mm) && failed(key, NaN) && !failed(key, measure(flat, 95, flat)[key].mm), key);
}
assert.throws(() => measure([], 95), /Incomplete arm contour/);

const bytes = await readFile('src/assets/human.glb');
const rig = new HumanRig();
const skin = await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
assert(skin && rig.attachSurface(skin));
const mesh = rig.root.getObjectByName('HumanSurface');
const faces = mesh.geometry.index.array;
const bind = mesh.geometry.attributes.position.array;
const xyz = new Float64Array(bind.length);
const count = xyz.length / 3;
const point = new Vector3();
const along = new Float64Array(count), up = new Float64Array(count);
const edgeID = (i, j) => Math.min(i, j) * count + Math.max(i, j);

// At 100 mm the plane also cuts the torso and sometimes a forearm. Follow
// only the complete loop through the detected upper-arm crest. A shared
// mesh edge gives an exact contour key even for near-touching skin.
function diameter(crest) {
  const next = new Map();
  const plane = distancesMM[shaft];
  for (let i = 0; i < faces.length; i += 3) {
    let a = faces[i], b = faces[i+1], c = faces[i+2];
    const x = along[a] <= plane, y = along[b] <= plane, z = along[c] <= plane;
    if (x === y && x === z) continue;
    if (x === y) [a, b, c] = [c, a, b];
    else if (x === z) [a, b, c] = [b, c, a];
    const p = edgeID(a, b), q = edgeID(a, c);
    if (along[a] <= plane) next.set(p, q);
    else next.set(q, p);
  }
  let edge = crest, high = -Infinity, low = Infinity;
  do {
    assert(next.has(edge), 'Unclosed or missing upper-arm section');
    const a = edge % count, b = (edge - a) / count;
    const y = up[a] + (up[b] - up[a]) * (plane - along[a]) / (along[b] - along[a]);
    high = Math.max(high, y);
    low = Math.min(low, y);
    const last = edge;
    edge = next.get(last);
    next.delete(last);
  } while (edge !== crest);
  return high - low;
}

function sampler(side) {
  const sign = side === 'R' ? -1 : 1;
  const shoulder = rig.joints['shoulder'+side], elbow = rig.joints['elbow'+side];
  const origin = new Vector3(), axis = new Vector3(), vertical = new Vector3();
  // A broad material band excludes unrelated parts of the same human.
  // Use the GLB positions, not the posed projection, to select its edges.
  const arm = i => sign * bind[3*i] > .115 && bind[3*i+1] > 1.12 && bind[3*i+1] < 1.465;
  const edges = [];
  for (let i = 0; i < faces.length; i += 3) for (let j = 0; j < 3; j++) {
    const a = faces[i+j], b = faces[i+(j+1)%3];
    if (a < b && arm(a) && arm(b)) edges.push(a, b);
  }
  assert(edges.length > 0, 'Missing shoulder and upper arm');
  return () => {
    origin.setFromMatrixPosition(shoulder.matrixWorld);
    axis.setFromMatrixPosition(elbow.matrixWorld).sub(origin).normalize();
    vertical.set(0, 1, 0).addScaledVector(axis, -axis.y).normalize();
    assert(vertical.lengthSq() > .99 && axis.lengthSq() > .99);
    for (let i = 0; i < count; i++) {
      point.fromArray(xyz, 3*i).sub(origin);
      along[i] = 1000 * point.dot(axis);
      up[i] = 1000 * point.dot(vertical);
    }
    const y = new Float64Array(stations).fill(-Infinity);
    let crest;
    // The maximum of a linear function on a cut triangle is at a cut
    // edge. Interpolate on that edge rather than binning nearby vertices.
    for (let i = 0; i < edges.length; i += 2) {
      let a = edges[i], b = edges[i+1];
      if (along[a] > along[b]) [a, b] = [b, a];
      const start = Math.max(0, Math.ceil(along[a] / spacing));
      const stop = Math.min(stations, Math.ceil(along[b] / spacing));
      for (let k = start; k < stop; k++) {
        const t = (distancesMM[k] - along[a]) / (along[b] - along[a]);
        const height = up[a] + (up[b] - up[a]) * t;
        if (height > y[k]) {
          y[k] = height;
          if (k === shaft) crest = edgeID(a, b);
        }
      }
    }
    return { y, width: diameter(crest) };
  };
}

function record(stats, row, at) {
  let pass = true;
  for (const [key, { mm, atMM }] of Object.entries(row)) {
    const metric = stats[key] ??= { failures: 0 };
    if (failed(key, mm)) { metric.failures++; pass = false; }
    if (metric.mm === undefined || (key in minimum ? mm < metric.mm : mm > metric.mm)) {
      Object.assign(metric, { mm, atMM, at });
    }
  }
  return pass;
}
const report = {
  steps, samplesPerPath: times.length, limitsMM: { minimum, maximum },
  method: 'World up projected perpendicular to the solved shoulder-elbow axis. Heights above that axis on the final posed skin. Bulge and hollow relative to the chord from 0 to 170 mm. Diameter is the full vertical span of the 100 mm contour. Jumps compare successive 1% checkpoints and any extra neighbours.',
  distancesMM, paths: 0, poses: 0, armSamples: 0, failedArmSamples: 0, summary: {}, results: [],
};
const sample = { R: sampler('R'), L: sampler('L') };
for (const { id, slug, sides } of tests) {
  const spec = exercises[id-1];
  assert.equal(spec.slug, slug);
  for (const [from, to] of posePaths(spec)) {
    report.paths++;
    const result = { id, from, to, stats: {}, failedArmSamples: 0 };
    const last = {}, percent = {};
    for (const t of times) {
      rig.applyPose(sampleTransition(spec, from, to, t));
      mesh.writeBoundary(xyz, point);
      report.poses++;
      for (const side of sides) {
        const { y, width } = sample[side]();
        const checkpoint = t === Math.round(t * 100) / 100;
        const row = measure(y, width, last[side], checkpoint ? percent[side] : undefined);
        if (checkpoint) percent[side] = y;
        last[side] = y;
        report.armSamples++;
        if (!record(result.stats[side] ??= {}, row, t)) {
          report.failedArmSamples++;
          result.failedArmSamples++;
        }
        const category = to === 'mistake' ? 'mistake' : 'correct';
        record(report.summary[category] ??= {}, row, { id, side, from, to, t });
      }
    }
    report.results.push(result);
  }
}
assert.equal(report.paths, 10);
assert.equal(report.poses, times.length * 10);
assert.equal(report.armSamples, times.length * 15);
report.pass = report.failedArmSamples === 0;
if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + '\n');
console.log('Pectoral contours:', report.armSamples, 'arm samples,', report.failedArmSamples, 'failed');
for (const [category, row] of Object.entries(report.summary)) {
  console.log(category, ...Object.entries(row).map(([k, v]) => k + '=' + v.mm.toFixed(2) + 'mm'));
}
if (!report.pass) process.exitCode = 1;
