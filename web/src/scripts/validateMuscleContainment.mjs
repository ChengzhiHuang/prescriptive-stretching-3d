// Use the final closed skin, before compositing any anatomical window.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Box3, BoxGeometry, Vector3 } from 'three';
import { loadHumanSurface } from '../engine/HumanSurface';
import { HumanRig, sampleTransition } from '../engine/HumanRig';
import { MuscleSystem } from '../engine/MuscleSystem';
import { FascicleSurface } from '../engine/FascicleSurface';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index';
import { posePaths } from './posePaths.mjs';
import { contourGrid } from './contourGrid.mjs';
import { ClosedSkin, overlaps, project, sweptOverlap } from './closedSkin.mjs';

const { values } = parseArgs({ options: { ids: { type: 'string' }, output: { type: 'string' } } });
const ids = values.ids?.split(',').map(Number) ?? exercises.map((_, i) => i + 1);
assert.equal(exercises.length, 40);
assert(ids.length && ids.every((i) => Number.isInteger(i) && exercises[i - 1]) && new Set(ids).size === ids.length);
const { steps, breaths } = contourGrid;
const totals = {
  paths: 0,
  frames: 0,
  bundles: 0,
  probes: 0,
  triangles: 0,
  swept: 0,
  intervals: 0,
  movingTriangles: 0,
};
const results = [];
const vec = new Vector3(),
  norm = new Vector3();
const bounds = new Box3(),
  previousBounds = new Box3(),
  envelope = new Box3();

// Independent negative controls for parity, a sliver crossing a face between
// all seven point probes, and a crossing only at an intermediate effort.
{
  const box = new BoxGeometry(1, 1, 1),
    test = new ClosedSkin(box);
  test.update(
    { writeBoundary: (xyz) => xyz.set(box.attributes.position.array) },
    vec.setScalar(-2),
    norm.setScalar(2)
  );
  assert(test.inside(project(vec.set(0, 0, 0))));
  assert(!test.inside(project(vec.set(0.501, 0.1, 0))));
  const face = [new Vector3(), new Vector3(1, 0, 0), new Vector3(0, 1, 0)];
  const sliver = [new Vector3(0.1, 0.1, -1), new Vector3(0.1, 0.1, 1), new Vector3(0.11, 0.1, 1)];
  assert(overlaps(sliver, face) && overlaps(face, sliver));
  const low = face.map((p) => p.clone().setZ(-0.3)),
    high = face.map((p) => p.clone().setZ(0.5));
  assert(!overlaps(face, low) && !overlaps(face, high) && overlaps(face, [...low, ...high]));
  assert(sweptOverlap(low, high, high, low));
  // All three individual point trajectories start and end on the same
  // side of the moving face for this parallel translation.
  const higher = high.map((p) => p.clone().setZ(0.8));
  assert(!sweptOverlap(low, face, high, higher));
  // The rested triangle stays clear. Contracting it halfway through
  // this motion would move part of the effort hull across the skin.
  const aside = (dx, z) => face.map((p) => p.clone().add(new Vector3(dx, 0, z)));
  const h0 = [...aside(-2, 0.2), ...aside(-2, -0.1)],
    h1 = [...aside(2, 0.2), ...aside(2, -0.1)];
  assert(!overlaps(face, h0) && !overlaps(face, h1));
  assert(!sweptOverlap(face, h0.slice(0, 3), face, h1.slice(0, 3)));
  assert(sweptOverlap(face, h0, face, h1));
  const inside = low.map((p) => project(p.clone().multiplyScalar(0.25)));
  assert(!test.intersects(inside));
  assert(test.intersects([...inside, ...inside.map((p) => p.clone().setZ(0.7))]));
  assert(test.intersects(inside.map((p, i) => (i ? p : p.clone().setZ(0.7)))));
  // Broad phase must cover BOTH moving boundaries. Here each endpoint
  // is disjoint, the box and the probe trade places on the x axis.
  const far = inside.map((p) => p.clone().add(new Vector3(2, 0, 0)));
  assert(!test.intersects(far));
  box.translate(2, 0, 0);
  test.update(
    { writeBoundary: (xyz) => xyz.set(box.attributes.position.array) },
    vec.setScalar(-3),
    norm.setScalar(3),
    true
  );
  assert(!test.intersects(inside) && test.intersects(inside, far));
  assert(!test.intersects(far, inside));
  box.dispose();
}

const rig = new HumanRig();
const bytes = await readFile('src/assets/human.glb');
const asset = await loadHumanSurface(
  Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
);
assert(rig.attachSurface(asset));
const mesh = rig.root.getObjectByName('HumanSurface');
const boundary = new ClosedSkin(mesh.geometry);
const system = new MuscleSystem();

function sampleSet(geometry, spec) {
  const { position, normal, fiber } = geometry.attributes;
  const faces = geometry.index.array,
    edges = new Set();
  assert(position.count && faces.length && faces.length % 3 === 0);
  assert.equal(Boolean(fiber), spec.role !== 'nerve');
  for (let i = 0; i < faces.length; i += 3)
    for (let j = 0; j < 3; j++) {
      const a = faces[i + j],
        b = faces[i + ((j + 1) % 3)];
      edges.add(Math.min(a, b) * position.count + Math.max(a, b));
    }
  const links = Array.from(edges, (key) => [Math.floor(key / position.count), key % position.count]);
  const vertices = () => Array.from({ length: position.count }, () => new Vector3());
  let atRest = vertices(),
    active = vertices(),
    lastRest = vertices(),
    lastActive = vertices();
  const hull = [],
    start = [];
  const stats = {
    id: spec.id,
    role: spec.role ?? 'primary',
    outside: 0,
    intersections: 0,
    failedFrames: 0,
    movingIntersections: 0,
    failedIntervals: 0,
  };
  let contract = false;

  function prepare(resisted) {
    [atRest, lastRest] = [lastRest, atRest];
    [active, lastActive] = [lastActive, active];
    contract = resisted && Boolean(fiber);
    for (let i = 0; i < position.count; i++) {
      const p = atRest[i].fromBufferAttribute(position, i);
      if (contract) {
        const q = active[i].copy(p).addScaledVector(norm.fromBufferAttribute(normal, i), fiber.getW(i));
        bounds.expandByPoint(project(q));
      }
      bounds.expandByPoint(project(p));
    }
  }

  function check(label, moving) {
    const previous = stats.outside + stats.intersections;
    const priorHits = stats.movingIntersections;
    for (let effort = 0; effort <= Number(contract); effort++) {
      const points = effort ? active : atRest;
      const miss = (kind, i) => {
        stats.outside++;
        stats.firstOutside ??= { label, effort, kind, ring: Math.floor(i / geometry.ringStride) };
      };
      for (let i = 0; i < points.length; i++) if (!boundary.inside(points[i])) miss('vertex', i);
      for (const [a, b] of links) if (!boundary.inside(vec.lerpVectors(points[a], points[b], 0.5))) miss('edge', a);
      for (let i = 0; i < faces.length; i += 3) {
        vec
          .copy(points[faces[i]])
          .add(points[faces[i + 1]])
          .add(points[faces[i + 2]]);
        if (!boundary.inside(vec.multiplyScalar(1 / 3))) miss('face', faces[i]);
      }
      totals.probes += points.length + links.length + faces.length / 3;
    }
    start.length = hull.length = contract ? 6 : 3;
    for (let i = 0; i < faces.length; i += 3) {
      for (let k = 0; k < 3; ++k) {
        hull[k] = atRest[faces[i + k]];
        if (contract) hull[k + 3] = active[faces[i + k]];
        if (moving) {
          start[k] = lastRest[faces[i + k]];
          if (contract) start[k + 3] = lastActive[faces[i + k]];
        }
      }
      if (boundary.intersects(hull)) {
        stats.intersections++;
        stats.firstIntersection ??= { label, face: i / 3, contract };
      }
      if (moving && boundary.intersects(hull, start)) {
        stats.movingIntersections++;
        stats.firstSweep ??= { label, face: i / 3, contract };
      }
    }
    totals.triangles += faces.length / 3;
    if (contract) totals.swept += faces.length / 3;
    if (moving) totals.movingTriangles += faces.length / 3;
    if (stats.movingIntersections > priorHits) stats.failedIntervals++;
    if (stats.outside + stats.intersections > previous) stats.failedFrames++;
  }
  return { stats, prepare, check };
}

for (const id of ids) {
  const spec = exercises[id - 1],
    slug = spec.slug;
  const paths = posePaths(spec);
  totals.paths += paths.length;
  rig.setBreathing(0);
  rig.applyPose(spec.poses.setup);
  system.loadFascicles(spec.fascicles, rig);
  system.setAnatomyDetail(true);
  const setup = system.measureAll(rig);
  rig.applyPose(spec.poses.deepen);
  system.calibrateLengths(rig, setup, system.measureAll(rig));
  const meshes = system.group.children.filter((m) => m.geometry instanceof FascicleSurface);
  assert.equal(meshes.length, spec.fascicles.length);
  assert(meshes.length > 0 && system.group.visible && meshes.every((m) => m.visible && m.material.visible));
  const checks = meshes.map((m, j) => sampleSet(m.geometry, spec.fascicles[j]));
  totals.bundles += checks.length;
  const initial = totals.probes,
    start = totals.frames;
  const elongationPercent = [];
  for (const breath of breaths) {
    rig.setBreathing(breath);
    for (const [from, to] of paths) {
      const contract = from === 'resist' || to === 'resist';
      const lengthening =
        (slug === 'pectoralis-major-1' || slug === 'pectoralis-major-2') && (to === 'stretch' || to === 'deepen');
      let previous = -Infinity;
      for (let k = 0; k <= steps; k++) {
        const label = from + '-' + to + '@' + k + '/breath' + breath;
        rig.applyPose(sampleTransition(spec, from, to, k / steps));
        const { elongationPct } = system.update(rig, 'stretch', false, 0);
        if (lengthening) {
          assert(elongationPct > previous, slug + ' ' + label + ' non-increasing primary path');
          previous = elongationPct;
          if (k === steps) elongationPercent.push({ breath, to, elongationPct });
        }
        bounds.makeEmpty();
        for (const bundle of checks) bundle.prepare(contract);
        assert(
          Number.isFinite(bounds.min.lengthSq() + bounds.max.lengthSq()) && bounds.min.x > -8 && bounds.max.x < 8,
          slug + ' ' + label + ' invalid bundle bounds'
        );
        // Never connect two different paths, breathing levels or exercises.
        const moving = k > 0;
        envelope.copy(bounds);
        if (moving) {
          envelope.union(previousBounds);
          totals.intervals++;
        }
        boundary.update(mesh, envelope.min, envelope.max, moving);
        previousBounds.copy(bounds);
        for (const bundle of checks) bundle.check(label, moving);
        totals.frames++;
      }
    }
  }
  const bundles = checks.map((c) => c.stats);
  const rejected = bundles.filter((b) => b.failedFrames || b.failedIntervals);
  const frames = totals.frames - start;
  assert.equal(frames, breaths.length * paths.length * (steps + 1));
  results.push({
    id,
    slug,
    paths: paths.length,
    frames,
    probes: totals.probes - initial,
    bundles,
    elongationPercent,
  });
  console.log(
    '#' + id,
    slug,
    frames,
    'poses,',
    bundles.length - rejected.length + '/' + bundles.length,
    'contained',
    rejected.map((b) => b.id + ' ' + (b.firstOutside ?? b.firstIntersection ?? b.firstSweep).label).join(', ')
  );
}
const failures = results.filter((r) => r.bundles.some((b) => b.failedFrames || b.failedIntervals)).map((r) => r.id);
assert.equal(totals.intervals, totals.paths * steps * breaths.length);
assert.equal(totals.movingTriangles, (totals.triangles / (steps + 1)) * steps);
if (!values.ids) {
  assert.equal(totals.paths, 211);
  assert.equal(totals.bundles, 77, 'All teaching bundles, including deep targets, must be tested');
  assert.equal(totals.frames, 211 * (steps + 1) * breaths.length);
}
const report = { steps, breaths, ...totals, failures, results };
const output =
  values.output ?? (process.env.VALIDATION_REPORT_DIR && process.env.VALIDATION_REPORT_DIR + '/containment.json');
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log('Fascicle containment', ids.length - failures.length + '/' + ids.length, totals);
assert.deepEqual(failures, [], 'Bundles exceeded the skin in #' + failures.join(', #'));
