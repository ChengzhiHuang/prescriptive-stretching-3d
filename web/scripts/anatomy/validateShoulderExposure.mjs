// Run from web/ with node_modules/.bin/esbuild scripts/anatomy/validateShoulderExposure.mjs
// --bundle --platform=node --format=esm --define:import.meta.env.BASE_URL='"/"'
// --outfile=/tmp/shoulder.mjs && node /tmp/shoulder.mjs
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { loadHumanSurface } from '../../src/engine/HumanSurface';
import { Matrix4, Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index';
import { posePaths } from '../../src/scripts/posePaths.mjs';

// In the thoracic frame, the same orthographic 300 x 290 mm field is
// centred on the right shoulder. One sample per mm². Draw both atlas
// meshes with backface culling and a shared depth buffer. Exclude the
// teaching overlays so they can never mask missing tissue.
const views = {
  back: [0, 0, -1], rear: [-.62, -.08, -.8], axilla: [-.65, -.62, -.63],
  side: [-1, 0, 0], front: [-.78, -.05, .7],
};
const width = 300, height = 290;
// Global ceilings measured with this same sweep on 8f7f38a. See
// docs/九期/旧版肩带投影.json. The smaller overhead set below retains its
// own, stricter limits. The two sets cover different poses and sides.
const referencePeaks = {
  desktop: { maxDeltoidRatio: 6.8948266588756235, largestRecessMM2: 792 },
  mobile: { maxDeltoidRatio: 7.059613528103673, largestRecessMM2: 793 },
};
const point = new Vector3();
function positions(mesh, inverse) {
  const xyz = new Float32Array(mesh.geometry.attributes.position.count * 3);
  const mat = new Matrix4().multiplyMatrices(inverse, mesh.matrixWorld);
  for (let i = 0; i < xyz.length; i += 3) {
    mesh.getVertexPosition(i / 3, point).applyMatrix4(mat).multiplyScalar(1000).toArray(xyz, i);
  }
  return xyz;
}

function project(mesh, xyz, x, y, z, depth, visible, labels) {
  const p = new Float32Array(xyz.length);
  for (let i = 0; i < p.length; i += 3) {
    point.fromArray(xyz, i);
    p[i] = point.dot(x) + width / 2;
    p[i + 1] = point.dot(y) + height / 2;
    p[i + 2] = point.dot(z);
  }
  const t = mesh.geometry.index.array;
  for (let k = 0; k < t.length; k += 3) {
    const i = t[k] * 3, j = t[k+1] * 3, l = t[k+2] * 3;
    const x0 = Math.max(0, Math.ceil(Math.min(p[i], p[j], p[l])));
    const x1 = Math.min(width - 1, Math.floor(Math.max(p[i], p[j], p[l])));
    if (x0 > x1) continue;
    const y0 = Math.max(0, Math.ceil(Math.min(p[i+1], p[j+1], p[l+1])));
    const y1 = Math.min(height - 1, Math.floor(Math.max(p[i+1], p[j+1], p[l+1])));
    if (y0 > y1) continue;
    const u = p[j]-p[i], v = p[j+1]-p[i+1], w = p[l]-p[i], h = p[l+1]-p[i+1];
    const det = u*h - v*w;
    if (det < 1e-8) continue;
    const id = labels?.[t[k]] ?? 0;
    for (let row = y0; row <= y1; row++) for (let col = x0; col <= x1; col++) {
      const a = ((col-p[i])*h - (row-p[i+1])*w) / det;
      const b = ((row-p[i+1])*u - (col-p[i])*v) / det;
      if (a < 0 || b < 0 || a + b > 1) continue;
      const d = p[i+2] + a*(p[j+2]-p[i+2]) + b*(p[l+2]-p[i+2]), n = row*width+col;
      if (d > depth[n]) { depth[n] = d; visible[n] = id; }
    }
  }
}

// Projected recess area, independent of bone labels. In a fixed 120 x 125 mm
// window below the shoulder, test for a trough at least 18 mm behind BOTH
// flanks at ~12 mm radius. Reject ordinary silhouettes and large depth
// steps between unrelated surfaces. A through-gap between two comparable
// flanks counts too. This estimates visible grooves, not mesh intersections.
function recessArea(depth) {
  let area = 0;
  const offsets = [12, width * 12, (width + 1) * 8, (width - 1) * 8];
  for (let y = height / 2 - 100; y < height / 2 + 25; y++) {
    for (let x = width / 2 - 60; x < width / 2 + 60; x++) {
      const i = y * width + x;
      for (const d of offsets) {
        const left = depth[i - d], right = depth[i + d];
        if (Math.abs(left - right) < 35 && Math.min(left, right) - depth[i] > 18) {
          area++;
          break;
        }
      }
    }
  }
  return area;
}

function measure(mesh, skin, labels, bones, muscles, side = 1) {
  assert.ok(mesh.visible && skin.visible, 'Both atlas layers must be visible');
  const results = [];
  for (const direction of Object.values(views)) {
    const z = new Vector3(...direction).normalize();
    z.x *= side;
    const x = new Vector3(0,1,0).cross(z).normalize(), y = new Vector3().crossVectors(z,x);
    const depth = new Float32Array(width*height).fill(-Infinity);
    const visible = new Uint8Array(width*height);
    project(mesh, bones, x, y, z, depth, visible, labels);
    // An empty field (or an unbound label set) cannot pass as coverage.
    assert.ok(visible.some(Boolean), 'No shoulder bone projected before drawing muscles');
    project(skin, muscles, x, y, z, depth, visible);
    const counts = [0,0,0,0];
    for (const id of visible) counts[id]++;
    results.push([...counts.slice(1), recessArea(depth)]);
  }
  return results;
}

function maxEdgeRatio(skin, rest, xyz, deltoids) {
  const { index } = skin.geometry;
  let max = 0;
  const a = new Vector3(), b = new Vector3();
  for (let k = 0; k < index.count; k += 3) {
    const first = index.array[k];
    if (!deltoids.some(([start, n]) => first >= start && first < start + n)) continue;
    for (let edge = 0; edge < 3; edge++) {
      const i = index.array[k + edge], j = index.array[k + (edge + 1) % 3];
      const length = a.fromArray(rest, 3 * i).distanceTo(b.fromArray(rest, 3 * j)) * 1000;
      if (length < 1) continue;
      max = Math.max(max, a.fromArray(xyz, i*3).distanceTo(b.fromArray(xyz, j*3)) / length);
    }
  }
  return max;
}

// Keep the legacy views for comparison. In the wider sweep the observation
// frame follows the thorax even when the subject is lying on one side.
// Neither the active pose nor any camera preset is modified by this test.
function catalogueViews(rig, atlas, bones, muscles, markBones, muscleRest) {
  const sides = ['right', 'left'].map((name, i) => {
    const parts = muscles.parts.filter(([, , segment, muscle]) =>
      segment === 'arm' && muscle.endsWith('deltoid muscle.' + name[0]));
    assert.ok(parts.length, 'Missing ' + name + ' deltoid');
    return { name, sign: i ? -1 : 1, labels: markBones(name), parts };
  });
  const result = { paths: 0, frames: 0, views: 0, exposed: [], exercises: [] };
  const inv = new Matrix4(), thorax = new Matrix4();
  for (const [index, spec] of exercises.entries()) {
    const paths = posePaths(spec);
    const samples = ['setup','stretch','resist','deepen','mistake'].map(key => [key, spec.poses[key]]);
    for (const [from, to] of paths) {
      for (const t of to === 'setup' ? [.25, .5, .75] : [.5]) {
        samples.push([from + '-' + to + '/' + t, sampleTransition(spec, from, to, t)]);
      }
    }
    result.paths += paths.length;
    const row = { id: index + 1, slug: spec.slug, samples: samples.map(([key]) => key) };
    for (const { name } of sides) row[name] = { maxDeltoidRatio: 0, largestRecessMM2: 0 };
    for (const [key, pose] of samples) {
      assert.ok(pose, spec.slug + '/' + key);
      rig.applyPose(pose);
      atlas.update();
      rig.root.updateMatrixWorld(true);
      thorax.copy(rig.joints.thoracic.matrixWorld).invert();
      for (const { name, sign, labels, parts } of sides) {
        inv.makeTranslation(.145 * sign, -.238, -.005).multiply(thorax);
        const xyz = positions(muscles.mesh, inv);
        const ratio = maxEdgeRatio(muscles.mesh, muscleRest, xyz, parts);
        assert.ok(Number.isFinite(ratio) && ratio > 0, spec.slug + '/' + key + ' invalid deltoid');
        if (ratio > row[name].maxDeltoidRatio) {
          row[name].maxDeltoidRatio = ratio;
          row[name].edgePose = key;
        }
        const counts = measure(bones.mesh, muscles.mesh, labels, positions(bones.mesh, inv), xyz, sign);
        for (const [i, areas] of counts.entries()) {
          const view = Object.keys(views)[i];
          if (areas.slice(0, 3).some(Boolean)) {
            result.exposed.push({ id: row.id, name, key, view, mm2: areas.slice(0, 3) });
          }
          if (areas[3] > row[name].largestRecessMM2) {
            row[name].largestRecessMM2 = areas[3];
            row[name].recessView = key + '/' + view;
          }
          result.views++;
        }
      }
      result.frames++;
    }
    result.exercises.push(row);
    if (row.id % 5 === 0) console.log('Bilateral shoulder projections', row.id, result.views, result.exposed.length);
  }
  assert.equal(result.exercises.length, 40);
  assert.equal(result.paths, 211);
  assert.equal(result.frames, 493);
  assert.equal(result.views, result.frames * 10);
  return result;
}

const report = {};
const bytes = await readFile('src/assets/human.glb');
const old = globalThis.fetch;
globalThis.fetch = async url => new Response(await readFile('public' + new URL(url,'https://localhost').pathname));
for (const mobile of [false, true]) {
  const rig = new HumanRig();
  rig.attachSurface(await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))));
  const atlas = new AnatomyAtlas(rig, mobile);
  await atlas.show('muscle', exercises[13]);
  const bones = atlas.layers.get('skeleton'), muscles = atlas.layers.get('muscle');
  const mesh = bones.mesh, skin = muscles.mesh;
  // Use neutral coordinates for the anatomical cut planes and original edge
  // lengths. The CPU atlas writes the displayed pose into position, while
  // the older skinned atlas keeps its rest coordinates in that attribute.
  const boneRest = bones.rest ?? mesh.geometry.attributes.position.array;
  const muscleRest = muscles.rest ?? skin.geometry.attributes.position.array;
  assert.equal(boneRest.length, 3 * mesh.geometry.attributes.position.count);
  assert.equal(muscleRest.length, 3 * skin.geometry.attributes.position.count);
  const deltoids = muscles.parts.filter(([, , segment, name]) =>
    segment === 'arm' && name.endsWith('deltoid muscle.r'));
  assert.ok(deltoids.length, 'Missing right deltoid');
  function markBones(side) {
    const labels = new Uint8Array(boneRest.length / 3);
    const sign = side === 'right' ? -1 : 1;
    for (const [first, count, segment, name] of bones.parts) {
      if (segment === 'scapula' && name === side + ' scapula') labels.fill(1, first, first + count);
      if (segment === 'shoulder' && name === side + ' humerus') {
        for (let i = first; i < first + count; i++) if (boneRest[3*i + 1] > 1.30) labels[i] = 2;
      }
      if (segment === 'clavicle' && name === side + ' clavicle') {
        for (let i = first; i < first + count; i++) if (sign * boneRest[3*i] > .090) labels[i] = 3;
      }
    }
    for (const id of [1,2,3]) assert.ok(labels.includes(id), 'Missing ' + side + ' shoulder region ' + id);
    return labels;
  }
  const labels = markBones('right');
  const total = [0,0,0];
  const poses = {};
  // Keep the original 30-view #13/#14 measurements and limits comparable.
  // Also report all 45 views including #4, with the fourth column in mm².
  const byView = Object.fromEntries(Object.keys(views).map(view => [view, [0, 0, 0, 0]]));
  const extended = { byView, poses: {}, longest: 0 };
  let longest = 0;
  const inv = new Matrix4();
  for (const id of [13,14,4]) for (const phase of ['setup','stretch','deepen']) {
    rig.applyPose(exercises[id-1].poses[phase]);
    atlas.update();
    rig.root.updateMatrixWorld(true);
    inv.makeTranslation(.145,-.238,-.005).multiply(new Matrix4().copy(rig.joints.thoracic.matrixWorld).invert());
    const deformed = positions(skin, inv);
    const results = measure(mesh, skin, labels, positions(mesh, inv), deformed);
    const key = id + '/' + phase;
    const ratio = maxEdgeRatio(skin, muscleRest, deformed, deltoids);
    extended.longest = Math.max(extended.longest, ratio);
    extended.poses[key] = Object.fromEntries(Object.keys(views).map((view, i) => [view, results[i]]));
    for (const [view, values] of Object.entries(extended.poses[key])) {
      for (let i = 0; i < values.length; i++) byView[view][i] += values[i];
    }
    if (id === 4) continue;
    poses[key] = Object.fromEntries(Object.keys(views).map((view, i) => [view, results[i].slice(0, 3)]));
    longest = Math.max(longest, ratio);
    for (const values of results) for (let i = 0; i < total.length; i++) total[i] += values[i];
  }
  const lod = mobile ? 'mobile' : 'desktop';
  const entry = exercises.find(e => e.slug === 'sternocleidomastoid');
  rig.applyPose(sampleTransition(entry, 'setup', 'stretch', .1));
  atlas.update();
  rig.root.updateMatrixWorld(true);
  const entryViews = {};
  for (const side of [1, -1]) {
    const mask = side === 1 ? labels : markBones('left');
    inv.makeTranslation(.145 * side, -.238, -.005)
      .multiply(new Matrix4().copy(rig.joints.thoracic.matrixWorld).invert());
    const rows = measure(mesh, skin, mask, positions(mesh, inv), positions(skin, inv), side);
    entryViews[side === 1 ? 'right' : 'left'] = Object.fromEntries(Object.keys(views).map((v,i) => [v, rows[i]]));
  }
  report[lod] = { total, longest, poses, extended, entryViews };
  if (process.argv.includes('--catalogue')) {
    report[lod].catalogue = catalogueViews(rig, atlas, bones, muscles, markBones, muscleRest);
  }
  console.log(lod, '30 views, summed exposed mm² (scapula/humerus/clavicle)', total,
    'maximum deltoid edge ratio', longest.toFixed(2));
  console.log(lod, '45 views by angle, summed mm² (scapula/humerus/clavicle/recess)', byView);
  atlas.dispose();
}
globalThis.fetch = old;
const output = process.argv.slice(2).find(arg => arg !== '--catalogue') ??
  (process.env.VALIDATION_REPORT_DIR && process.env.VALIDATION_REPORT_DIR + '/exposure.json');
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
for (const [lod, {total, longest, extended, entryViews, catalogue}] of Object.entries(report)) {
  if (catalogue) {
    assert.deepEqual(catalogue.exposed, [], lod + ' exposed shoulder bones during playback');
    for (const row of catalogue.exercises) for (const side of ['right','left']) {
      for (const [field, limit] of Object.entries(referencePeaks[lod])) {
        const value = row[side][field];
        assert.ok(value <= limit, lod + ' ' + row.slug + ' ' + side + ' ' + field + ' ' + value + ' > ' + limit);
      }
    }
  }
  for (const group of [extended.byView, entryViews.left, entryViews.right]) {
    for (const [view, row] of Object.entries(group)) {
      assert.deepEqual(row.slice(0,3), [0,0,0], lod + ' exposed shoulder bone in ' + view);
    }
  }
  assert.deepEqual(total, [0,0,0], lod + ' #13/#14 shoulder exposure');
  assert.ok(longest > 0 && longest < 4, lod + ' deltoid fold stretched');
  const { rear, axilla } = extended.byView;
  assert.ok(rear[3] + axilla[3] < 2200, lod + ' posterior axillary recess');
  assert.ok(extended.longest > 0 && extended.longest < 4, lod + ' #4 deltoid fold stretched');
}
