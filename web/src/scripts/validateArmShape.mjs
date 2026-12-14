// Shape regression on the actual skin sent to the viewer and atlas solver.
// The GLB is the reference, never the already-smoothed neutral pose.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Box3, Ray, Triangle, Vector3 } from 'three';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { loadHumanSurface } from '../engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index.ts';
import { posePaths } from './posePaths.mjs';

const { values } = parseArgs({ options: {
  ids: { type: 'string' }, steps: { type: 'string', default: '10' },
  output: { type: 'string' }, frames: { type: 'string' },
} });
const ids = values.ids === undefined ? exercises.map((_, i) => i + 1) : values.ids.split(',').map(Number);
const steps = Number(values.steps);
assert.equal(exercises.length, 40);
assert(ids.length && ids.every(id => Number.isInteger(id) && exercises[id - 1]) && new Set(ids).size === ids.length);
assert(Number.isSafeInteger(steps) && steps > 0, 'Expected a positive --steps value');
const sides = ['R', 'L'];
const otherJoints = ['elbow', 'wrist', 'hip', 'knee', 'ankle'];
const bytes = await readFile(process.env.JOINT_MODEL || 'src/assets/human.glb');
const skin = await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
const rig = new HumanRig();
assert(skin && rig.attachSurface(skin), 'Cannot attach human mesh');
const mesh = rig.root.getObjectByName('HumanSurface');
const faces = mesh.geometry.index.array;
const bind = mesh.geometry.attributes.position.array.slice();
const positions = new Float64Array(bind.length);
const count = bind.length / 3;
const points = Array.from({ length: count }, (_, i) => new Vector3().fromArray(bind, 3 * i));
const pt = new Vector3();
const joint = (name, side) => new Vector3().setFromMatrixPosition(rig.joints[name + side].matrixWorld);

// Query the entire closed surface, including nearby fingers and torso. Refit
// small batches of triangles once per pose for both distance and parity tests.
const batches = [];
for (let a = 0; a < faces.length; a += 3 * 24) {
  batches.push({ box: new Box3(), start: a, end: Math.min(faces.length, a + 3 * 24) });
}
function refit() {
  for (const { box, start, end } of batches) {
    box.makeEmpty();
    for (let k = start; k < end; k++) box.expandByPoint(points[faces[k]]);
  }
}
const tri = new Triangle(), hit = new Vector3(), nearest = new Vector3();
const trace = new Ray(new Vector3(), new Vector3(.7457, .12834, .64233).normalize());
const retry = [new Vector3(-.11, .61, .73), new Vector3(.73, -.65, -.23)].map(v => v.normalize());
function inside(center, direction) {
  const ray = new Ray(center, direction);
  let crossings = 0;
  for (const { box, start, end } of batches) {
    if (!ray.intersectsBox(box)) continue;
    for (let i = start; i < end; i += 3) {
      if (ray.intersectTriangle(points[faces[i]], points[faces[i+1]], points[faces[i+2]], false, hit)) crossings++;
    }
  }
  return crossings % 2;
}
function depthMM(center) {
  trace.origin.copy(center);
  let best = Infinity, hits = 0, facesOut = false;
  for (const { box, start, end } of batches) {
    const along = trace.intersectsBox(box);
    if (!along && box.clampPoint(center, pt).distanceToSquared(center) >= best) continue;
    for (let k = start; k < end; k += 3) {
      const a = points[faces[k]], b = points[faces[k + 1]], c = points[faces[k + 2]];
      if (along && trace.intersectTriangle(a, b, c, false, hit)) hits++;
      tri.set(a, b, c).closestPointToPoint(center, nearest);
      const distance = nearest.distanceToSquared(center);
      if (distance < best) {
        best = distance;
        facesOut = nearest.sub(center).dot(tri.getNormal(pt)) > 0;
      }
    }
  }
  // A ray through a shared edge may count two hits. Check the nearest
  // face orientation independently and break any ties by majority vote.
  let enclosed = hits % 2;
  if (Boolean(enclosed) !== facesOut) {
    enclosed = enclosed + inside(center, retry[0]) + inside(center, retry[1]) >= 2;
  }
  return (enclosed ? 1 : -1) * Math.sqrt(best) * 1000;
}

// Cut the entire mesh with a plane normal to the solved shoulder–elbow
// axis. A submicrometre offset avoids a cut exactly at a rest-space ring.
// Match by material location in the GLB, not by proximity to the axis:
// the humeral centre itself can fall outside a badly collapsed upper arm.
const sectionM = .1000001;
const height = new Float64Array(count);
const axis = new Vector3(), u = new Vector3(), v = new Vector3();
const key = (a, b) => Math.min(a, b) * count + Math.max(a, b);
function section(origin, elbow, sign) {
  axis.subVectors(elbow, origin).normalize();
  if (Math.abs(axis.z) < .9) u.set(0, 0, 1);
  else u.set(1, 0, 0);
  u.cross(axis).normalize();
  v.crossVectors(axis, u);
  const plane = origin.dot(axis) + sectionM;
  for (let i = 0; i < count; i++) height[i] = points[i].dot(axis) - plane;

  // Mesh edges identify contour vertices exactly, even at close skin contact.
  const next = new Map();
  for (let i = 0; i < faces.length; i += 3) {
    let a = faces[i], b = faces[i + 1], c = faces[i + 2];
    const x = height[a] <= 0, y = height[b] <= 0, z = height[c] <= 0;
    if (x === y && x === z) continue;
    if (x === y) [a, b, c] = [c, a, b];
    else if (x === z) [a, b, c] = [b, c, a];
    const p = key(a, b), q = key(a, c);
    if (height[a] <= 0) next.set(p, q);
    else next.set(q, p);
  }
  let best;
  while (next.size) {
    const first = next.keys().next().value;
    let edge = first, samples = 0, arm = 0;
    let x0, y0, lastX, lastY, area = 0, mx = 0, my = 0;
    // Green's theorem gives the polygon area and area centroid, independent
    // of the number and distribution of vertices on the contour.
    function add(x, y) {
      const cross = lastX * y - lastY * x;
      area += cross;
      mx += (lastX + x) * cross;
      my += (lastY + y) * cross;
    }
    do {
      const i = edge % count, j = (edge - i) / count;
      const t = height[i] / (height[i] - height[j]);
      pt.lerpVectors(points[i], points[j], t).sub(origin);
      const x = pt.dot(u), y = pt.dot(v);
      if (samples) add(x, y);
      else { x0 = x; y0 = y; }
      samples++;
      lastX = x; lastY = y;
      const bx = bind[3*i] + (bind[3*j] - bind[3*i]) * t;
      const by = bind[3*i + 1] + (bind[3*j + 1] - bind[3*i + 1]) * t;
      if (sign * bx > .125 && by > 1.12 && by < 1.45) arm++;
      const link = next.get(edge);
      assert(link !== undefined, 'Open arm section');
      next.delete(edge);
      edge = link;
    } while (edge !== first);
    add(x0, y0);
    if (arm > (best?.arm ?? 0)) {
      best = { arm, samples, areaMM2: Math.abs(area) * 5e5, offsetMM: Math.hypot(mx, my) * 1000 / Math.abs(3 * area) };
    }
  }
  return best;
}

// Restrict dihedrals to the lateral deltoid and upper-arm surface in bind
// space. A folded inner armpit or elbow is not an outside shoulder ridge.
function lateralEdges(sign) {
  const edges = new Map();
  const pairs = [];
  for (let i = 0; i < faces.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = faces[i + k], b = faces[i + (k + 1) % 3], c = faces[i + (k + 2) % 3];
      pt.lerpVectors(points[a], points[b], .5);
      if (pt.x * sign <= .195 || pt.y < 1.215 || pt.y > 1.46) continue;
      const id = key(a, b);
      if (edges.has(id)) {
        pairs.push([a, b, c, edges.get(id)]);
        edges.delete(id);
      } else edges.set(id, c);
    }
  }
  assert(!edges.size && pairs.length, 'Unpaired or missing lateral shoulder edges');
  return pairs;
}
const outer = { R: lateralEdges(-1), L: lateralEdges(1) };
const na = new Vector3(), nb = new Vector3();
function bend(side) {
  let minDot = 1, peak;
  for (const [a, b, c, d] of outer[side]) {
    Triangle.getNormal(points[a], points[b], points[c], na);
    Triangle.getNormal(points[b], points[a], points[d], nb);
    const dot = na.dot(nb);
    if (dot < minDot) {
      minDot = dot;
      peak = [a, b];
    }
  }
  // Record a location in millimetres in the source asset, not vertex IDs.
  const bendAtMM = peak && [0, 1, 2].map(k =>
    Math.round((bind[3 * peak[0] + k] + bind[3 * peak[1] + k]) * 500));
  return { bendDeg: Math.acos(Math.max(-1, minDot)) * 180 / Math.PI, bendAtMM };
}

const raw = {};
function probe(side) {
  const center = joint('shoulder', side);
  const loop = section(center, joint('elbow', side), side === 'R' ? -1 : 1);
  const result = {
    shoulderMM: depthMM(center),
    sectionMM2: loop?.areaMM2 ?? 0,
    areaRatio: loop ? loop.areaMM2 / (raw[side]?.sectionMM2 ?? loop.areaMM2) : 0,
    offsetMM: loop?.offsetMM ?? 0,
    mixed: !loop || loop.arm !== loop.samples,
    ...bend(side),
  };
  for (const name of otherJoints) result[name + 'MM'] = depthMM(joint(name, side));
  return result;
}
rig.applyPose({});
refit();
for (const side of sides) {
  raw[side] = probe(side);
  assert(!raw[side].mixed && raw[side].sectionMM2 > 0 && Number.isFinite(raw[side].offsetMM));
}
// Engineering guardrails, not anthropometric estimates. The source section
// itself is not centred; allow finite off-axis movement while preserving
// coverage over the pivot and most of the original upper-arm section.
const min = { shoulderMM: 5, areaRatio: .70, ...Object.fromEntries(otherJoints.map(name => [name + 'MM', 0])) };
const max = { offsetMM: 25, bendDeg: 60, mixed: 0 };
const metrics = [...Object.keys(min), ...Object.keys(max)];
const failed = (name, x) => !Number.isFinite(+x) || (name in min ? x < min[name] : x > max[name]);
// The reference image is 0.5 s into a five-second entry. Keep its tighter
// tolerances even when a caller requests a grid that does not hit 10%.
const entryLimits = { shoulderMM: 12, areaRatio: .75, offsetMM: 18, bendDeg: 52 };
function entryOK(side) {
  return side.shoulderMM >= entryLimits.shoulderMM && side.areaRatio >= entryLimits.areaRatio
    && side.offsetMM <= entryLimits.offsetMM && side.bendDeg <= entryLimits.bendDeg && !side.mixed;
}
// Negative controls use isolated perturbations, so no metric can silently
// become a no-op when the contour measurements or thresholds are edited.
for (const [metric, x] of Object.entries({
  shoulderMM: -15, areaRatio: .643, offsetMM: 33.5, bendDeg: 90, mixed: true, wristMM: -1,
})) assert(failed(metric, x) && failed(metric, NaN), 'Guard missing for ' + metric);
const frameLog = [];
const results = [];
let paths = 0, samples = 0;
function record(stats, name, side, label) {
  const value = side[name];
  const entry = stats[name] ??= { failures: 0 };
  if (failed(name, value)) entry.failures++;
  if (entry.value === undefined || (name in min ? value < entry.value : value > entry.value)) {
    entry.value = value;
    entry.frame = label;
    if (name === 'bendDeg') entry.atMM = side.bendAtMM;
  }
}
const summary = {};
function include(group, row, label) {
  const entry = summary[group] ??= { poses: 0, rejectedPoses: 0, outsidePoses: 0, stats: {} };
  entry.poses++;
  if (sides.some(s => row[s].shoulderMM < 0)) entry.outsidePoses++;
  if (sides.some(s => metrics.some(m => failed(m, row[s][m])))) entry.rejectedPoses++;
  for (const side of sides) {
    for (const name of metrics) record(entry.stats, name, row[side], label + '/' + side);
  }
}
function measure(pose) {
  rig.applyPose(pose);
  mesh.writeBoundary(positions, pt);
  for (let i = 0; i < count; i++) points[i].fromArray(positions, i * 3);
  refit();
  return { R: probe('R'), L: probe('L') };
}
const neutral = measure({});
const neutralOK = sides.every(s => metrics.every(m => !failed(m, neutral[s][m])));
for (const id of ids) {
  const spec = exercises[id - 1];
  const stats = { R: {}, L: {} };
  const exercise = { id, slug: spec.slug, name: spec.nameZh, stats };
  for (const [from, to] of posePaths(spec)) {
    paths++;
    for (let step = 0; step <= steps; step++) {
      samples++;
      const row = measure(sampleTransition(spec, from, to, step / steps));
      const label = from + '>' + to + '@' + step;
      if (values.frames) frameLog.push({ id, from, to, step, ...row });
      const full = id + '/' + label;
      include('all', row, full);
      include(to === 'mistake' ? 'mistake' : 'correct', row, full);
      if (step > 0 && step < steps) include('intermediate', row, full);
      if (from === 'setup' && to === 'stretch' && step === steps) {
        exercise.stretch = row;
        include('stretch', row, full);
      }
      for (const side of sides) for (const name of metrics) {
        record(stats[side], name, row[side], label);
      }
    }
  }
  exercise.failures = metrics.filter(name => sides.some(side => stats[side][name].failures));
  if (spec.slug === 'sternocleidomastoid') {
    exercise.entry = measure(sampleTransition(spec, 'setup', 'stretch', .1));
    if (!sides.every(side => entryOK(exercise.entry[side]))) exercise.failures.push('entry');
  }
  if (exercise.failures.length) console.error('#' + id, spec.nameZh, exercise.failures.join(', '));
  results.push(exercise);
}
if (ids.length === 40) {
  assert.equal(paths, 211, 'Incorrect path coverage');
  assert.equal(results.filter(e => e.entry).length, 1, 'Missing sternocleidomastoid entry check');
}
assert.equal(samples, paths * (steps + 1));
const rejected = results.filter(e => e.failures.length).map(e => e.id);
// During elevation the nearest surface triangle can switch abruptly.
// Check the actual displaced shoulder, including both sides and the
// intervening frames that a 1%-step sweep could miss.
const temporal = [];
const sampleStep = 1 / 2000;
const previous = new Float64Array(positions.length);
const patch = [];
for (let i = 0; i < bind.length; i += 3) {
  if (Math.abs(bind[i]) >= .085 && bind[i+1] >= 1.22 && bind[i+1] <= 1.48) patch.push(i);
}
assert(patch.length, 'No shoulder vertices');
for (const [slug, target, start, end] of [
  ['scalenes', 'mistake', .30, .35],
  ['levator-scapulae-1', 'stretch', .23, .30],
]) {
  const spec = exercises.find(e => e.slug === slug);
  assert(spec, 'Missing shoulder transition ' + slug);
  if (!ids.includes(exercises.indexOf(spec) + 1)) continue;
  let peakMM = 0, at = start;
  const first = Math.round(start / sampleStep), last = Math.round(end / sampleStep);
  for (let i = first; i <= last; i++) {
    rig.applyPose(sampleTransition(spec, 'setup', target, i * sampleStep));
    mesh.writeBoundary(positions, pt);
    if (i !== first) for (const j of patch) {
      const mm = 1000 * Math.hypot(positions[j] - previous[j], positions[j+1] - previous[j+1],
        positions[j+2] - previous[j+2]);
      assert.ok(Number.isFinite(mm), slug + ' non-finite shoulder motion');
      if (mm > peakMM) { peakMM = mm; at = i * sampleStep; }
    }
    previous.set(positions);
  }
  temporal.push({ slug, target, start, end, sampleStep, at, peakMM });
}
const maxStepMM = 2;
const jumps = temporal.filter(t => t.peakMM > maxStepMM);
if (jumps.length) console.error('Shoulder motion discontinuity', jumps);
const report = {
  temporal,
  steps, paths, samples, sectionMM: sectionM * 1000,
  limits: { min, max, entry: entryLimits, maxStepMM }, raw, neutral, neutralOK, rejected, summary, exercises: results,
};
if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + '\n');
if (values.frames) await writeFile(values.frames, JSON.stringify(frameLog) + '\n');
console.log('Arm shape:', samples, 'poses on', paths, 'paths,', 2 * samples, 'arm sections,',
  ids.length - rejected.length, '/', ids.length, 'passed, neutral', neutralOK ? 'passed' : 'failed');
if (!neutralOK || rejected.length || jumps.length) process.exitCode = 1;
