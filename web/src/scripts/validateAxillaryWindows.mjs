// Geometry and visibility are separate. With the skin and muscles already
// in place, test the interpolated mask where the preset sees each tendon.
// No vertex IDs, screenshots, GPU, special camera or pose edits are used.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Box3, Matrix4, PerspectiveCamera, Vector3, MathUtils } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index.ts';
import { loadHumanSurface } from '../engine/HumanSurface.ts';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { MuscleSystem } from '../engine/MuscleSystem.ts';
import { Stage3D } from '../engine/Stage3D.ts';
import { posePaths } from './posePaths.mjs';
import { contourGrid } from './contourGrid.mjs';

const rig = new HumanRig();
const glb = await readFile('src/assets/human.glb');
assert(
  rig.attachSurface(
    await loadHumanSurface(Promise.resolve(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)))
  )
);
const muscles = new MuscleSystem();
const mesh = rig.root.getObjectByName('HumanSurface');
const { position, muscleWindow } = mesh.geometry.attributes;
const triangles = mesh.geometry.index.array;
const xyz = new Float64Array(position.count * 3);
const projected = Array.from({ length: position.count }, () => new Vector3());
const view = new Matrix4(),
  point = new Vector3(),
  opposite = new Vector3();
const camera = new PerspectiveCamera(36, 1280 / 694, 0.08, 28);
const controls = new OrbitControls(camera);
controls.minDistance = 0.65;
controls.maxDistance = 6.5;
const stage = Object.assign(Object.create(Stage3D.prototype), {
  rig,
  muscles,
  camera,
  controls,
  actionBodyBox: new Box3(),
  actionBodySamples: [],
  actionSampleCount: 0,
  viewportWidth: 1280,
  viewportHeight: 694,
  mobile: false,
  invalidate() {},
});

function project(v) {
  v.applyMatrix4(view);
  assert(v.z < 0);
  const inverseDepth = -1 / v.z;
  v.set(v.x * inverseDepth, v.y * inverseDepth, inverseDepth);
}

// The same screen pixel can belong to the raised arm or a hand held
// over the head. Interpolate the material point, not the deformed x/y.
const hit = { x: 0, y: 0, depth: 0 };

// Perspective-correct interpolation on the closest skin triangle. The
// offscreen pass also fades deep fragments 14–25 cm behind that surface.
function coverage(sample) {
  let nearest = 0,
    weight = 0;
  const { x, y } = sample;
  for (let f = 0; f < triangles.length; f += 3) {
    const i = triangles[f],
      j = triangles[f + 1],
      k = triangles[f + 2];
    const a = projected[i],
      b = projected[j],
      c = projected[k];
    if (
      x < Math.min(a.x, b.x, c.x) ||
      x > Math.max(a.x, b.x, c.x) ||
      y < Math.min(a.y, b.y, c.y) ||
      y > Math.max(a.y, b.y, c.y)
    )
      continue;
    const det = (a.x - c.x) * (b.y - c.y) - (a.y - c.y) * (b.x - c.x);
    if (Math.abs(det) < 1e-16) continue;
    const u = ((x - c.x) * (b.y - c.y) - (y - c.y) * (b.x - c.x)) / det;
    const v = ((a.x - c.x) * (y - c.y) - (a.y - c.y) * (x - c.x)) / det;
    const w = 1 - u - v;
    if (Math.min(u, v, w) < -1e-9) continue;
    const z = u * a.z + v * b.z + w * c.z;
    if (z <= nearest) continue;
    nearest = z;
    weight = (u * a.z * muscleWindow.getX(i) + v * b.z * muscleWindow.getX(j) + w * c.z * muscleWindow.getX(k)) / z;
    hit.x = (u * a.z * position.getX(i) + v * b.z * position.getX(j) + w * c.z * position.getX(k)) / z;
    hit.y = (u * a.z * position.getY(i) + v * b.z * position.getY(j) + w * c.z * position.getY(k)) / z;
  }
  assert(nearest > 0, 'Cross-section center projects outside the closed body');
  const behind = Math.abs(1 / sample.z - 1 / nearest);
  hit.depth = behind;
  return weight * (1 - MathUtils.smoothstep(behind, 0.14, 0.25));
}

const { steps, breaths } = contourGrid;
const minimum = 0.7;
const axilla = ['latissimus-dorsi-standing', 'latissimus-dorsi-seated', 'teres-major'];
// The overhead presets for the two supraspinatus stretches and the gluteal
// view also aim along an unobstructed line of sight through the skin. A hand
// crossing in front of the torso in other views should still occlude it.
const other = ['supraspinatus-1', 'supraspinatus-2', 'gluteus-maximus'];
const levator = ['levator-scapulae-1', 'levator-scapulae-2'];
const corner = 'pectoralis-major-2';
const results = [],
  shoulderAndHip = [],
  neck = [],
  anteriorFold = [];
const maxThroughArm = 0.05;
const views = [...axilla, ...other, ...levator].map((slug) => [slug, 0]);
views.push([levator[1], 2], [corner, 0]);
for (const [slug, preset] of views) {
  const sideView = preset === 2;
  const spec = exercises.find((s) => s.slug === slug);
  rig.setBreathing(0);
  rig.setTargetMuscles(spec.fascicles);
  muscles.loadFascicles(spec.fascicles, rig);
  muscles.setAnatomyDetail(true);
  stage.currentSpec = spec;
  stage.sampleAction(spec);
  controls.target.set(0, 0.9, 0);
  camera.position.set(0.95, 1.25, 2.25);
  stage.setCameraPreset(spec.cameras[preset], true);
  camera.updateMatrixWorld(true);
  const bundles = muscles.group.children.filter((m) => m.geometry.ringCount);
  assert.equal(bundles.length, spec.fascicles.length);
  const row = { slug, preset: spec.cameras[preset].id, poses: 0, samples: 0, min: 1, failed: 0 };
  if (slug === corner) {
    assert.equal(bundles.length, 4);
    Object.assign(row, { occluded: 0, maxLeak: 0, minSection: 0.5, minPeak: 1 });
    anteriorFold.push(row);
  } else if (levator.includes(slug)) {
    row.occluded = 0;
    row.maxLeak = 0;
    neck.push(row);
  } else if (axilla.includes(slug)) results.push(row);
  else shoulderAndHip.push(row);
  for (const breath of breaths) {
    rig.setBreathing(breath);
    for (const [from, to] of posePaths(spec))
      for (let step = 0; step <= steps; step++) {
        rig.applyPose(sampleTransition(spec, from, to, step / steps));
        muscles.update(rig, 'stretch', false, 0);
        mesh.writeBoundary(xyz, point);
        view.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
        for (let i = 0; i < projected.length; i++) project(projected[i].fromArray(xyz, 3 * i));
        row.poses++;
        for (const [bi, m] of bundles.entries()) {
          const {
            ringCount,
            ringStride,
            attributes: { position: p },
          } = m.geometry;
          view.multiplyMatrices(camera.matrixWorldInverse, m.matrixWorld);
          const tendon = spec.fascicles[bi].tendonRatio ?? .2;
          let peak = 0;
          for (let k = 0; k < ringCount; k++) {
            const fraction = k / (ringCount - 1);
            // In the rear corner view we expect opposite outcomes at the
            // two ends. Follow each head's own tendon length, not ring IDs.
            if (slug === corner && fraction > tendon && fraction < 1 - tendon) continue;
            point.fromBufferAttribute(p, k * ringStride);
            opposite.fromBufferAttribute(p, k * ringStride + (ringStride - 1) / 2);
            project(point.lerp(opposite, 0.5));
            const value = coverage(point);
            assert(Number.isFinite(value));
            // The rear view must retain every exposed section, including
            // the tips. A foreground hand has to remain opaque. The side
            // view independently checks the deltoid over the scapular tip.
            if (sideView || (levator.includes(slug) && hit.y < 1) || (slug === corner && fraction <= tendon)) {
              if (sideView && !(hit.x < -0.145 && hit.depth > 0.1)) continue;
              row.samples++;
              row.occluded++;
              row.maxLeak = Math.max(row.maxLeak, value);
              if (value > (sideView ? maxThroughArm : 0)) row.failed++;
              continue;
            }
            row.samples++;
            if (value < row.min) {
              row.min = value;
              row.worst = { breath, from, to, step, bundle: spec.fascicles[bi].id, fraction: k / (ringCount - 1) };
            }
            if (slug === corner) {
              const sign = spec.fascicles[bi].insertion.endsWith('L') ? 1 : -1;
              // A continuous wrap must stay on this arm, with at least
              // one strong section on every tendon at every pose.
              if (value < row.minSection || sign * hit.x <= .12) row.failed++;
              peak = Math.max(peak, value);
            } else if (value < minimum) row.failed++;
          }
          if (slug === corner) {
            row.minPeak = Math.min(row.minPeak, peak);
            if (peak < minimum) row.failed++;
          }
        }
      }
  }
  if (sideView) {
    assert(row.occluded > 0, 'Side view did not exercise the raised arm');
    delete row.min;
  } else {
    assert(row.samples > (row.occluded || 0));
    if (slug === corner) assert(row.occluded >= row.poses * bundles.length);
    if (slug === levator[1])
      assert(row.occluded > 0 && row.occluded < 0.02 * row.samples, 'Hand occlusion changed');
  }
  assert(row.poses === breaths.length * (steps + 1) * posePaths(spec).length);
  console.log(slug, row.preset, row.samples, sideView ? row.maxLeak : row.min, row.worst || '', row.failed);
}
muscles.dispose();
const dir = process.env.VALIDATION_REPORT_DIR;
if (dir)
  await writeFile(
    dir + '/axillary-windows.json',
    JSON.stringify({ steps, breaths, minimum, maxThroughArm, results, shoulderAndHip, neck, anteriorFold }, null, 2) + '\n'
  );
assert(
  [...results, ...shoulderAndHip, ...neck, ...anteriorFold].every((r) => !r.failed),
  'Interrupted target window or projection onto foreground tissue'
);
