// Measure the closed, posed surface in 3D, including the far side and the
// return stroke. Neither the active camera nor the anatomy window is used.
import assert from 'node:assert/strict';
import { creaseLimits, creaseStats, creaseTracker, finishCreases } from './creaseProfiles.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Vector3 } from 'three';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index';
import { loadHumanSurface } from '../engine/HumanSurface';
import { HumanRig, sampleTransition } from '../engine/HumanRig';
import { posePaths } from './posePaths.mjs';
import { contourGrid } from './contourGrid.mjs';
import { returnSamples } from './returnSamples.mjs';

const { values } = parseArgs({
  options: { ids: { type: 'string' }, output: { type: 'string' }, returns: { type: 'boolean' } },
});
const ids = values.ids?.split(',').map(Number) ?? exercises.map((_, i) => i + 1);
assert.equal(exercises.length, 40);
assert(ids.length && ids.every((i) => Number.isInteger(i) && exercises[i - 1]) && new Set(ids).size === ids.length);
const { steps, breaths } = values.returns ? { steps: null, breaths: null } : contourGrid;
const sides = ['R', 'L'];

// All limits are millimetres. The first pair catches small spikes and pits.
// The second catches broad ridges and hollows spanning several rings.
// The last two limit changes of those signed profiles in 1% of a path.
const metrics = ['peak', 'pit', 'ridge', 'hollow', 'localStep', 'wideStep'];
const limits = {
  arm: [10, 10, 20, 17, 4, 6],
  axilla: [10, 7.5, 18.5, 15, 3.5, 4],
  hip: [15, 6, 36, 6, 1.6, 2.5],
  groin: [9.5, 4.5, 19, 4, 1.5, 2],
  hipFront: [7, 4, 14, 6, 1, 1],
  knee: [12, 4, 23, 3, 1.5, 2],
  kneeBack: [6, 3, 14, 3, 1, 1],
};
const minKneeCover = 30;
const maxKneeCover = 70;
const faceLimits = {
  minAreaRatio: 0.05,
  maxAreaRatio: 6,
  maxTurnDeg: 60,
  minSweptRatio: 0.05,
  maxSweptRatio: 6,
};

// Rest coordinates in metres. Select material patches once so a crossing
// limb cannot enter or leave a measurement when the pose changes.
function region(x, y, z, owner) {
  if (x > 0.092 && y > 1.17 && y < 1.46) {
    if (x < 0.186 && y > 1.215 && y < 1.395 && Math.abs(z) < 0.075) return 'axilla';
    return 'arm';
  }
  if (/^shoulder/.test(owner) && y > 1.09) return 'arm';
  if (!/^(lumbar|pelvis|hip|knee)/.test(owner)) return;
  if (y >= 0.63 && y < 1.06) {
    if (x < 0.055 && y < 0.92) return 'groin';
    if (z > 0.02 && y > 0.8 && y < 0.945) return 'hipFront';
    return 'hip';
  }
  if (y > 0.26 && y < 0.63) {
    if (z < 0 && y > 0.385 && y < 0.54) return 'kneeBack';
    return 'knee';
  }
}

// Each oriented triangle supplies one neighbour per vertex and one
// area-weighted normal. Inverse rest lengths prevent a stretched edge
// from changing the stencil. The four Jacobi passes only touch test buffers.
function profiles(bind, faces, active) {
  const count = bind.length / 3;
  const rings = Array.from({ length: count }, () => []);
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f],
      b = faces[f + 1],
      c = faces[f + 2];
    rings[a].push(b, c);
    rings[b].push(c, a);
    rings[c].push(a, b);
  }
  const patch = new Set(active);
  const halos = [Uint32Array.from(patch)];
  for (let pass = 1; pass < 4; pass++) {
    for (const i of halos[pass - 1]) for (const j of rings[i]) patch.add(j);
    halos.push(Uint32Array.from(patch));
  }
  const weights = [],
    neighbours = [],
    start = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) {
    start[i] = weights.length;
    if (!patch.has(i)) continue;
    let sum = 0;
    for (let n = 0; n < rings[i].length; n += 2) {
      const j = rings[i][n];
      const w =
        1 /
        Math.hypot(bind[3 * i] - bind[3 * j], bind[3 * i + 1] - bind[3 * j + 1], bind[3 * i + 2] - bind[3 * j + 2]);
      neighbours.push(3 * j, 3 * rings[i][n + 1]);
      weights.push(w);
      sum += w;
    }
    assert(sum > 0 && Number.isFinite(sum), 'Invalid rest ring');
    for (let k = start[i]; k < weights.length; k++) weights[k] /= sum;
  }
  start[count] = weights.length;
  const pairs = Uint32Array.from(neighbours),
    w = Float64Array.from(weights);
  const normal = new Float64Array(bind.length),
    a = normal.slice(),
    b = normal.slice();
  const local = new Float64Array(count),
    wide = local.slice();
  function pass(src, out, depth) {
    const list = halos[depth];
    for (let q = 0; q < list.length; q++) {
      const id = list[q],
        i = 3 * id,
        x = src[i],
        y = src[i + 1],
        z = src[i + 2];
      let dx = 0,
        dy = 0,
        dz = 0,
        nx = 0,
        ny = 0,
        nz = 0;
      for (let k = start[id]; k < start[id + 1]; k++) {
        const j = pairs[k * 2],
          u = src[j] - x,
          v = src[j + 1] - y,
          t = src[j + 2] - z;
        dx += w[k] * u;
        dy += w[k] * v;
        dz += w[k] * t;
        if (depth === 3) {
          const l = pairs[k * 2 + 1],
            r = src[l] - x,
            s = src[l + 1] - y,
            h = src[l + 2] - z;
          nx += v * h - t * s;
          ny += t * r - u * h;
          nz += u * s - v * r;
        }
      }
      if (depth === 3) {
        const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (!(length > 1e-14)) throw Error('Degenerate posed ring at ' + id);
        normal[i] = nx / length;
        normal[i + 1] = ny / length;
        normal[i + 2] = nz / length;
        local[id] = (-1000 * (dx * nx + dy * ny + dz * nz)) / length;
      }
      out[i] = x + 0.76 * dx;
      out[i + 1] = y + 0.76 * dy;
      out[i + 2] = z + 0.76 * dz;
    }
  }
  function update(xyz) {
    pass(xyz, a, 3);
    pass(a, b, 2);
    pass(b, a, 1);
    pass(a, b, 0);
    for (const id of active) {
      const i = 3 * id;
      wide[id] =
        1000 *
        ((xyz[i] - b[i]) * normal[i] +
          (xyz[i + 1] - b[i + 1]) * normal[i + 1] +
          (xyz[i + 2] - b[i + 2]) * normal[i + 2]);
      if (!Number.isFinite(local[id] + wide[id])) throw Error('Invalid surface at ' + id);
    }
  }
  return { update, local, wide };
}

// Independent calibration object. A planar fan has zero signed relief,
// and moving the centre along its normal by ±20 mm must fail both signs.
{
  const points = new Float64Array([0, 0, 0, 0.04, 0, 0, 0, 0.04, 0, -0.04, 0, 0, 0, -0.04, 0]);
  const probe = profiles(points, [0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 1], [0]);
  probe.update(points);
  assert.equal(Math.abs(probe.local[0]) + Math.abs(probe.wide[0]), 0);
  for (const sign of [1, -1]) {
    points[2] = sign * 0.02;
    probe.update(points);
    assert(Math.abs(probe.local[0] - 20 * sign) < 1e-8 && sign * probe.wide[0] > 0);
    assert(Object.values(limits).every((row) => sign * probe.local[0] > row[sign > 0 ? 0 : 1]));
  }
  assert.throws(() => probe.update(points.fill(0)), /Degenerate/);
}

// A whole patch can keep its volume while a single crease collapses.
// Track every incident face, including the interface to the next patch.
// Compare successive actual normals only within one playback path. A
// normal relative to the bind pose can turn through 180 degrees legally.
function faceTracker(faces, rest, vertices, creases = false) {
  const selected = new Set(vertices),
    active = [];
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i],
      b = faces[i + 1],
      c = faces[i + 2];
    if (selected.has(a) || selected.has(b) || selected.has(c)) active.push(3 * a, 3 * b, 3 * c);
  }
  assert(active.length, 'Empty joint face set');
  const index = Uint32Array.from(active);
  const ridges = creases ? creaseTracker(index, rest) : null;
  const previous = new Float64Array(index.length);
  const lastArea = new Float64Array(index.length / 3);
  const lastA = new Float64Array(index.length),
    lastB = new Float64Array(index.length);
  const areas = new Float64Array(index.length / 3);
  function sample(xyz, row, path, step, breath) {
    const mark = (value, i) => ({
      value,
      path,
      step,
      breath,
      bindMM: [0, 1, 2].map((k) => Math.round(rest[index[i] + k] * 1000)),
    });
    for (let i = 0; i < index.length; i += 3) {
      const a = index[i],
        b = index[i + 1],
        c = index[i + 2];
      const ax = xyz[b] - xyz[a],
        ay = xyz[b + 1] - xyz[a + 1],
        az = xyz[b + 2] - xyz[a + 2];
      const bx = xyz[c] - xyz[a],
        by = xyz[c + 1] - xyz[a + 1],
        bz = xyz[c + 2] - xyz[a + 2];
      const nx = ay * bz - az * by,
        ny = az * bx - ax * bz,
        nz = ax * by - ay * bx;
      const area = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!(area > 1e-14 && Number.isFinite(area))) throw Error('Degenerate joint triangle');
      if (!row) {
        areas[i / 3] = area;
        continue;
      }
      const ratio = area / areas[i / 3];
      if (ratio < row.minAreaRatio.value) row.minAreaRatio = mark(ratio, i);
      if (ratio > row.maxAreaRatio.value) row.maxAreaRatio = mark(ratio, i);
      if (step) {
        const ux = previous[i],
          uy = previous[i + 1],
          uz = previous[i + 2];
        const dot = (nx * ux + ny * uy + nz * uz) / area;
        if (dot < row.minDot.value) row.minDot = mark(dot, i);
        // For the linear vertex sweep tested by IPC the unnormalised normal
        // is quadratic. Bound its norm throughout the interval. Its three
        // Bézier controls are the endpoint normals and this mixed product.
        const mx = 0.5 * (lastA[i + 1] * bz - lastA[i + 2] * by + ay * lastB[i + 2] - az * lastB[i + 1]);
        const my = 0.5 * (lastA[i + 2] * bx - lastA[i] * bz + az * lastB[i] - ax * lastB[i + 2]);
        const mz = 0.5 * (lastA[i] * by - lastA[i + 1] * bx + ax * lastB[i + 1] - ay * lastB[i]);
        const prior = lastArea[i / 3];
        const upper = Math.max(prior, area, Math.sqrt(mx * mx + my * my + mz * mz)) / areas[i / 3];
        // Project the entire curve onto the bisector of the endpoint
        // normals. A strictly positive lower bound precludes a collapse
        // or reversal, even if both sampled endpoints look identical.
        const cosine = Math.sqrt(Math.max(0, Math.min(1, (1 + dot) / 2)));
        const mid =
          cosine > 0 ? (mx * (ux + nx / area) + my * (uy + ny / area) + mz * (uz + nz / area)) / (2 * cosine) : 0;
        const lower = Math.min(prior * cosine, area * cosine, mid) / areas[i / 3];
        if (!Number.isFinite(lower + upper)) throw Error('Invalid swept joint triangle');
        if (lower < row.minSweptRatio.value) row.minSweptRatio = mark(lower, i);
        if (upper > row.maxSweptRatio.value) row.maxSweptRatio = mark(upper, i);
      }
      lastArea[i / 3] = area;
      lastA[i] = ax;
      lastA[i + 1] = ay;
      lastA[i + 2] = az;
      lastB[i] = bx;
      lastB[i + 1] = by;
      lastB[i + 2] = bz;
      previous[i] = nx / area;
      previous[i + 1] = ny / area;
      previous[i + 2] = nz / area;
    }
  }
  sample(rest);
  return { count: areas.length, sample, normals: previous, ridges };
}

function faceStats() {
  return {
    minAreaRatio: { value: Infinity },
    maxAreaRatio: { value: 0 },
    minDot: { value: 1 },
    minSweptRatio: { value: Infinity },
    maxSweptRatio: { value: 0 },
  };
}

function checkFaces(stats) {
  const { minDot, ...result } = stats;
  result.maxTurnDeg = { ...minDot, value: (Math.acos(Math.max(-1, minDot.value)) * 180) / Math.PI };
  const failures = Object.entries(faceLimits)
    .filter(([key, limit]) => {
      const { value } = result[key];
      return !Number.isFinite(value) || (key.startsWith('min') ? value < limit : value > limit);
    })
    .map(([key]) => key);
  return { result, failures };
}

{
  const plane = [0, 0, 0, 1, 0, 0, 0, 1, 0],
    test = faceTracker([0, 1, 2], plane, [1]);
  for (const [scale, expected] of [
    [1, []],
    [0.01, ['minAreaRatio', 'minSweptRatio']],
    [7, ['maxAreaRatio', 'maxSweptRatio']],
    [-1, ['maxTurnDeg', 'minSweptRatio']],
  ]) {
    const stats = faceStats();
    test.sample(plane, stats, 'test', 0, 0);
    const moved = plane.slice();
    moved[7] = scale;
    test.sample(moved, stats, 'test', 1, 0);
    assert.deepEqual(checkFaces(stats).failures, expected);
  }
  const stats = faceStats();
  test.sample(plane, stats, 'test', 0, 0);
  test.sample(
    plane.map((x) => -x),
    stats,
    'test',
    1,
    0
  );
  assert.deepEqual(checkFaces(stats).failures, ['minSweptRatio']);
  assert.throws(() => test.sample(plane.fill(0)), /Degenerate/);
}

// Fold pairs of triangles in both directions at each material landmark.
// The two faces keep their area and remain stationary, so only the spatial
// angle test can distinguish the acceptable fold from the excessive one.
{
  const landmarks = {
    posteriorShoulder: [0.18, 1.465, 0],
    shoulderCap: [0.18, 1.41, 0.042],
    outerArm: [0.2, 1.31, 0],
    axilla: [0.14, 1.32, 0],
    seat: [0.12, 0.82, -0.06],
    hipFront: [0.09, 0.87, 0.05],
    groin: [0.023, 0.8, 0.01],
    patella: [0.08, 0.46, 0.04],
    kneeFold: [0.08, 0.46, -0.04],
  };
  assert.deepEqual(Object.keys(landmarks).sort(), Object.keys(creaseLimits).sort());
  const plane = [],
    faces = [],
    tips = [];
  const size = 0.004;
  for (const [name, [absX, y, z]] of Object.entries(landmarks)) {
    for (const sign of [-1, 1]) {
      const x = sign * absX;
      for (let i = 0; i < 5; i++) {
        const n = plane.length / 3;
        plane.push(x - size, y, z, x + size, y, z, x, y + size, z, x, y - size, z);
        faces.push(n, n + 1, n + 2, n + 1, n, n + 3);
        if (i === 0) tips.push({ name, key: name + (sign < 0 ? 'R' : 'L'), offset: 3 * (n + 3), y, z });
      }
    }
  }
  const test = faceTracker(faces, plane, faces, true);
  for (const [index, sense] of ['convex', 'concave'].entries()) {
    for (const delta of [-1, 1]) {
      const xyz = plane.slice(),
        stats = faceStats(),
        profile = creaseStats();
      for (const { name, offset, y, z } of tips) {
        const radians = ((creaseLimits[name][index] + delta) * Math.PI) / 180;
        xyz[offset + 1] = y - size * Math.cos(radians);
        xyz[offset + 2] = z + (index === 0 ? -1 : 1) * size * Math.sin(radians);
      }
      for (const step of [0, 1]) {
        test.sample(xyz, stats, 'hold', step, 0.5);
        test.ridges.sample(xyz, test.normals, profile, 'hold', step, 0.5);
      }
      assert.deepEqual(checkFaces(stats).failures, []);
      const expected = delta > 0 ? tips.map(({ key }) => key + '.' + sense) : [];
      assert.deepEqual(finishCreases(profile).sort(), expected.sort());
      for (const { name, key } of tips) {
        assert.ok(Math.abs(profile[key][sense].degrees - (creaseLimits[name][index] + delta)) < 1e-8);
      }
    }
  }
}

const bytes = await readFile(process.env.JOINT_MODEL || 'src/assets/human.glb');
const rig = new HumanRig();
assert(
  rig.attachSurface(
    await loadHumanSurface(
      Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    )
  )
);
const mesh = rig.root.getObjectByName('HumanSurface');
const { position, skinWeight, skinIndex } = mesh.geometry.attributes;
const bind = position.array.slice(),
  xyz = new Float64Array(bind.length);
const groups = [],
  kneeBands = { R: [], L: [] };
const patches = Object.fromEntries(Object.keys(limits).flatMap((name) => sides.map((side) => [name + side, []])));
const kneeY = rig.getSocketWorldPos('kneeR').y;
for (let id = 0; id < position.count; id++) {
  let slot = 0;
  for (let j = 1; j < 4; j++) if (skinWeight.getComponent(id, j) > skinWeight.getComponent(id, slot)) slot = j;
  const owner = mesh.skeleton.bones[skinIndex.getComponent(id, slot)].name;
  const x = bind[3 * id],
    y = bind[3 * id + 1],
    z = bind[3 * id + 2],
    side = x < 0 ? 'R' : 'L';
  const name = region(Math.abs(x), y, z, owner);
  if (name) patches[name + side].push(id);
  if (Math.abs(y - kneeY) < 0.05 && /^(hip|knee)/.test(owner)) kneeBands[side].push(3 * id);
}
for (const [key, list] of Object.entries(patches)) {
  assert(list.length >= 12, 'Missing material patch ' + key + ' (' + list.length + ')');
  groups.push({ key, ids: Uint32Array.from(list), limits: limits[key.slice(0, -1)] });
}
for (const side of sides) assert(kneeBands[side].length >= 20);
const coverage = Object.fromEntries(groups.map((g) => [g.key, g.ids.length]));
const active = Object.values(patches).flat();
const { update, local, wide } = profiles(bind, mesh.geometry.index.array, active);
const tracked = faceTracker(mesh.geometry.index.array, bind, active, true);
const lastLocal = local.slice(),
  lastWide = wide.slice(),
  point = new Vector3(),
  axis = new Vector3();

// In the thigh frame the front of the flexed knee bisects the femur
// and the reversed tibia. The half angle stays defined at full extension.
function patella(side) {
  const joint = rig.joints['knee' + side],
    theta = joint.rotation.x / 2;
  axis.set(0, -Math.sin(theta), Math.cos(theta)).transformDirection(joint.parent.matrixWorld);
  point.setFromMatrixPosition(joint.matrixWorld);
  let outer = -Infinity;
  for (const i of kneeBands[side])
    outer = Math.max(
      outer,
      (xyz[i] - point.x) * axis.x + (xyz[i + 1] - point.y) * axis.y + (xyz[i + 2] - point.z) * axis.z
    );
  assert(Number.isFinite(outer));
  return 1000 * outer;
}

const results = [];
let paths = 0,
  frames = 0;
for (const id of ids) {
  const spec = exercises[id - 1];
  const replay = values.returns ? [...returnSamples(spec)] : null;
  const routes = replay ? [['deepen', 'setup']] : posePaths(spec);
  const row = { id, slug: spec.slug, paths: routes.length, frames: 0, regions: {}, kneeCover: {}, failures: [] };
  if (replay) row.firstTick = replay[0].tick;
  const faces = faceStats();
  row.dihedrals = creaseStats();
  const stats = groups.map(({ key }) => (row.regions[key] = metrics.map(() => ({ mm: 0 }))));
  for (const side of sides) row.kneeCover[side] = { min: { mm: Infinity }, max: { mm: -Infinity } };
  for (const level of breaths ?? [null]) {
    if (!replay) rig.setBreathing(level);
    for (const [from, to] of routes) {
      const path = from + '-' + to;
      const count = replay ? replay.length : steps + 1;
      for (let step = 0; step < count; step++) {
        const breath = replay ? replay[step].breath : level;
        if (replay) rig.setBreathing(breath);
        rig.applyPose(replay ? replay[step].pose : sampleTransition(spec, from, to, step / steps));
        mesh.writeBoundary(xyz, point);
        update(xyz);
        tracked.sample(xyz, faces, path, step, breath);
        tracked.ridges.sample(xyz, tracked.normals, row.dihedrals, path, step, breath);
        for (let index = 0; index < groups.length; index++) {
          const samples = groups[index].ids,
            worst = stats[index];
          function record(m, mm, v) {
            if (mm > worst[m].mm)
              worst[m] = {
                mm,
                path,
                step,
                breath,
                bindMM: [0, 1, 2].map((k) => Math.round(1000 * bind[v * 3 + k])),
              };
          }
          for (let k = 0; k < samples.length; k++) {
            const v = samples[k],
              a = local[v],
              b = wide[v];
            record(0, a, v);
            record(1, -a, v);
            record(2, b, v);
            record(3, -b, v);
            if (step > 0) {
              record(4, Math.abs(a - lastLocal[v]), v);
              record(5, Math.abs(b - lastWide[v]), v);
            }
          }
        }
        for (const side of sides) {
          const mm = patella(side),
            cover = row.kneeCover[side];
          if (mm < cover.min.mm) cover.min = { mm, path, step, breath };
          if (mm > cover.max.mm) cover.max = { mm, path, step, breath };
        }
        lastLocal.set(local);
        lastWide.set(wide);
        row.frames++;
      }
    }
  }
  assert.equal(row.frames, replay ? replay.length : breaths.length * routes.length * (steps + 1));
  const checked = checkFaces(faces);
  row.faces = checked.result;
  row.failures.push(...checked.failures);
  row.failures.push(...finishCreases(row.dihedrals));
  paths += routes.length;
  frames += row.frames;
  for (const { key, limits } of groups) {
    row.regions[key].forEach(({ mm }, i) => {
      if (mm > limits[i]) row.failures.push(key + '.' + metrics[i]);
    });
  }
  for (const side of sides) {
    const { min, max } = row.kneeCover[side];
    if (min.mm < minKneeCover || max.mm > maxKneeCover) row.failures.push('kneeCover' + side);
  }
  results.push(row);
  console.log('#' + id, spec.slug, row.frames, 'poses', row.failures.join(', ') || 'OK');
}
const failures = results.filter((row) => row.failures.length).map((row) => row.id);
if (!values.ids) assert.equal(paths, values.returns ? 40 : 211);
const report = {
  fps: values.returns ? 60 : undefined,
  steps,
  breaths,
  paths,
  frames,
  metrics,
  limits,
  minKneeCover,
  maxKneeCover,
  faceLimits,
  creaseLimits,
  creaseCoverage: tracked.ridges.coverage,
  facesPerFrame: tracked.count,
  coverage,
  failures,
  results,
};
const output =
  values.output ??
  (process.env.VALIDATION_REPORT_DIR &&
    process.env.VALIDATION_REPORT_DIR + (values.returns ? '/return-contours.json' : '/contours.json'));
if (output) await writeFile(output, JSON.stringify(report) + '\n');
console.log(
  'Bilateral contours',
  ids.length - failures.length + '/' + ids.length,
  paths,
  'paths',
  frames,
  'poses',
  coverage
);
assert.deepEqual(failures, [], 'Unexpected contour or temporal jump in #' + failures.join(', #'));
