import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { ALL_STRETCH_3D_LIST } from '../data/stretches/index.ts';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { MuscleSystem } from '../engine/MuscleSystem.ts';
import { FascicleSurface } from '../engine/FascicleSurface.ts';

const rig = new HumanRig();
const muscles = new MuscleSystem();
const slices = 100;
const paths = [['setup', 'stretch'], ['stretch', 'resist'], ['resist', 'deepen'], ['deepen', 'setup'], ['setup', 'mistake']];
const a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3();
let poses = 0, samples = 0, faces = 0, maxTurn = 0, maxKneeStep = 0;

function inspectBundle(mesh, spec, previous, context) {
  const { attributes: { position, normal, fiber }, index, ringCount, ringStride } = mesh.geometry;
  const last = ringCount * ringStride;
  assert.equal(position.count, last + 2, context);
  for (const [i, attachment] of [[last, spec.origin], [last + 1, spec.insertion]]) {
    a.fromBufferAttribute(position, i);
    assert(a.distanceTo(rig.getSocketWorldPos(attachment, b)) < 1e-6, context + ' detached ' + attachment);
  }

  for (let i = 0; i < ringCount; i++) {
    const first = i * ringStride, end = first + ringStride - 1;
    a.fromBufferAttribute(position, first);
    b.fromBufferAttribute(position, end);
    assert(a.distanceToSquared(b) < 1e-14, context + ' position seam');
    a.fromBufferAttribute(normal, first);
    b.fromBufferAttribute(normal, end);
    assert(a.distanceToSquared(b) < 1e-14, context + ' normal seam');

    // Track the actual transverse axis independently of its translation, so
    // normal locomotion is not mistaken for a frame flipping on its centerline.
    a.fromBufferAttribute(position, first);
    b.fromBufferAttribute(position, (first + end) / 2);
    const width = a.sub(b).normalize();
    if (previous.widths[i]) {
      maxTurn = Math.max(maxTurn, width.angleTo(previous.widths[i]));
      assert(width.dot(previous.widths[i]) > Math.cos(Math.PI / 18), context + ' ring flipped ' + i);
    }
    (previous.widths[i] ??= new Vector3()).copy(width);
  }

  // Reproduce full shader contraction as well as the ordinary posed mesh.
  // Compare triangle winding to the outward normals after each deformation.
  const points = previous.points ??= Array.from({ length: position.count }, () => new Vector3());
  for (let i = 0; i < position.count; ++i) {
    points[i].fromBufferAttribute(position, i);
    n.fromBufferAttribute(normal, i);
    assert(Math.abs(n.lengthSq() - 1) < 1e-5, context + ' invalid normal');
  }
  for (let effort = 0; effort <= (fiber ? 1 : 0); effort++) {
    if (effort) {
      for (let i = 0; i < points.length; i++) {
        points[i].addScaledVector(n.fromBufferAttribute(normal, i), fiber.getW(i));
      }
    }
    for (let i = 0; i < index.count; i += 3) {
      const u = index.array[i], v = index.array[i + 1], w = index.array[i + 2];
      const face = a.subVectors(points[v], points[u]).cross(b.subVectors(points[w], points[u]));
      n.fromBufferAttribute(normal, u).add(c.fromBufferAttribute(normal, v)).add(c.fromBufferAttribute(normal, w));
      if (!(face.dot(n) > 0)) throw Error(context + ' collapsed or inverted face ' + i / 3);
      faces++;
    }
  }
  samples++;
}

assert.equal(ALL_STRETCH_3D_LIST.length, 40);
for (const spec of ALL_STRETCH_3D_LIST) {
  rig.applyPose(spec.poses.setup);
  muscles.loadFascicles(spec.fascicles, rig);
  muscles.setAnatomyDetail(true);
  const start = muscles.measureAll(rig);
  rig.applyPose(spec.poses.deepen);
  muscles.calibrateLengths(rig, start, muscles.measureAll(rig));
  const bundles = muscles.group.children.filter(mesh => mesh.geometry instanceof FascicleSurface);
  assert.equal(bundles.length, spec.fascicles.length);
  const routes = spec.technique.resistance === 'move' && spec.phases[2].relaxSec
    ? [...paths, ['resist', 'stretch'], ['stretch', 'deepen']] : paths;
  if (spec.returnBend) routes.push(['stretch', 'setup']);
  for (const [from, to] of routes) {
    const previous = bundles.map(() => ({ widths: [] }));
    const landmarks = new Map(['kneeL', 'kneeR', 'wristL', 'wristR', 'elbowL', 'elbowR'].map(name => [name, new Vector3()]));
    let maxElbowStep = 0;
    for (let i = 0; i <= slices; i++) {
      rig.applyPose(sampleTransition(spec, from, to, i / slices));
      muscles.update(rig, 'stretch', false, 0);
      const context = spec.slug + ' ' + from + '→' + to + ' ' + i + '/' + slices;
      for (const [name, last] of landmarks) {
        const point = rig.getSocketWorldPos(name, a);
        const distance = i ? last.distanceTo(point) : 0;
        last.copy(point);
        const limit = name.startsWith('knee') || (spec.elbowOnJamb && name === 'elbowR') ? .015 : .030;
        assert(distance < limit, context + ' ' + name + ' jumped ' + distance + ' m');
        if (name === 'elbowR') maxElbowStep = Math.max(maxElbowStep, distance);
        else if (name.startsWith('knee')) maxKneeStep = Math.max(maxKneeStep, distance);
      }
      bundles.forEach((mesh, k) => inspectBundle(mesh, spec.fascicles[k], previous[k], context + ' ' + spec.fascicles[k].id));
      poses++;
    }
    if (spec.elbowOnJamb && from === 'deepen' && to === 'setup') {
      console.log(spec.slug + ' maximum elbow displacement per 1% of release: ' + (maxElbowStep * 1000).toFixed(2) + ' mm');
    }
  }
  rig.applyPose(spec.poses.resist);
  muscles.update(rig, 'resist', false, 0);
  const versions = () => bundles.map(mesh => Object.values(mesh.geometry.attributes).map(attr => attr.version));
  const before = versions();
  muscles.update(rig, 'resist', false, .5, false, 1);
  assert.deepEqual(versions(), before, spec.slug + ' stationary effort triggered geometry uploads');
}
muscles.dispose();
console.log('Maximum knee displacement per 1% of motion: ' + (maxKneeStep * 1000).toFixed(2) + ' mm');
console.log('✓ 40 exercises, ' + poses + ' poses, ' + samples + ' bundle samples, ' + faces +
  ' face checks. Maximum ring rotation per 1% of motion: ' + (maxTurn * 180 / Math.PI).toFixed(2) + '°');
