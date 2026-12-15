import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Matrix3, Matrix4, Triangle, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { ALL_STRETCH_3D_LIST } from '../data/stretches/index.ts';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { CreaseAngle } from '../engine/CreaseAngle.ts';

// Exercise the signed squared-cosine fast path on both sides of 90°.
// An inactive edge must be bit-stable. A correction must preserve the
// centroid and must not move a point outside the four-vertex stencil.
for (const limit of [52, 122]) {
  for (const direction of [-1, 1]) {
    for (const delta of [-15, 35]) {
      const angle = (limit + delta) * Math.PI / 180;
      const edge = new CreaseAngle();
      edge.add(0, 1, 2, 3, limit);
      const xyz = new Float64Array([
        -0.01, 0, 0, 0.01, 0, 0, 0.002, 0.01, 0,
        0, -0.008 * Math.cos(angle), direction * 0.008 * Math.sin(angle), 1, 2, 3,
      ]);
      const initial = xyz.slice();
      const points = () => [0, 3, 6, 9].map(i => new Vector3().fromArray(xyz, i));
      const centre = () => points().reduce((sum, p) => sum.add(p), new Vector3()).multiplyScalar(0.25);
      const before = centre();
      edge.solve(xyz);
      if (delta < 0) assert.deepEqual(xyz, initial);
      assert.deepEqual(xyz.subarray(12), initial.subarray(12));
      assert(centre().distanceTo(before) < 1e-12);
      const [a, b, c, d] = points();
      const left = Triangle.getNormal(a, b, c, new Vector3());
      const right = Triangle.getNormal(b, a, d, new Vector3());
      assert(left.lengthSq() > 0.99 && right.lengthSq() > 0.99);
      assert(left.angleTo(right) * 180 / Math.PI < limit + 0.2);
    }
  }
}

// Measure the posed skin after FK, IK and support constraints, including the hidden side.
const rig = new HumanRig();
const bytes = await readFile(process.env.JOINT_MODEL || 'src/assets/human.glb');
const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
const [source] = scene.getObjectsByProperty('isSkinnedMesh', true);
scene.updateMatrixWorld(true);
const geometry = source.geometry.applyMatrix4(source.bindMatrix);
rig.attachSurface({ geometry, jointNames: source.skeleton.bones.map(b => b.name) });
const mesh = rig.root.getObjectByName('HumanSurface');
// A halo may read its neighbour's boundary. Two folds writing the same
// delta would make the visible seam depend on lazy wrist creation order.
for (const side of ['L', 'R']) mesh.prepareWrist(rig.joints['wrist' + side]);
const writers = new Map();
for (const fold of mesh.folds) {
  for (const id of fold.vertices.slice(0, fold.active)) {
    assert(!writers.has(id), `Overlapping joint corrections: ${writers.get(id)} / ${fold.bone.name}`);
    writers.set(id, fold.bone.name);
  }
}
const names = mesh.skeleton.bones.map(b => b.name);
const { position, skinIndex, skinWeight } = geometry.attributes;
const rest = Array.from({ length: position.count }, (_, i) => new Vector3().fromBufferAttribute(position, i));
const posed = rest.map(p => p.clone());
const owners = rest.map((_, i) => {
  let slot = 0;
  for (let k = 1; k < 4; k++) if (skinWeight.getComponent(i, k) > skinWeight.getComponent(i, slot)) slot = k;
  return names[skinIndex.getComponent(i, slot)];
});
const regions = [];
for (const side of ['R', 'L']) {
  const ownersByJoint = {
    shoulder: [], elbow: ['shoulder' + side, 'elbow' + side],
    hip: ['pelvis', 'lumbar', 'hip' + side], knee: ['hip' + side, 'knee' + side],
  };
  for (const [joint, bones] of Object.entries(ownersByJoint)) {
    const center = rig.getSocketWorldPos(joint + side);
    const includes = (mid, vertices) => {
      const x = mid.x * (side === 'R' ? -1 : 1);
      if (joint === 'shoulder') return x >= .085 && x <= .255 && mid.y >= 1.22 && mid.y <= 1.48;
      const radius = joint === 'hip' ? .14 : .105;
      return x > 0 && center.distanceTo(mid) <= radius && vertices.some(i => bones.includes(owners[i]));
    };
    regions.push({ key: joint + side, includes, edges: [], faces: [] });
  }
}

const indices = geometry.index.array;
// Every oriented edge must be shared with exactly one reverse edge.
// Shared vertex indices keep the seam closed under all pose/morph updates.
const oriented = new Set();
const parent = Array.from({ length: rest.length }, (_, i) => i);
function component(i) {
  while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
  return i;
}
const active = new Set();
const seen = new Set();
const mid = new Vector3(), u = new Vector3(), v = new Vector3();
for (let i = 0; i < indices.length; i += 3) {
  const [a, b, c] = indices.subarray(i, i + 3);
  for (const [x, y] of [[a, b], [b, c], [c, a]]) {
    const directed = x * rest.length + y;
    assert(x !== y && !oriented.has(directed), 'Repeated directed edge ' + x + ' → ' + y);
    oriented.add(directed);
    parent[component(x)] = component(y);
    const key = Math.min(x, y) * rest.length + Math.max(x, y);
    if (seen.has(key)) continue;
    seen.add(key);
    const length = rest[x].distanceTo(rest[y]);
    if (length < .003) continue;
    mid.addVectors(rest[x], rest[y]).multiplyScalar(.5);
    for (const region of regions) {
      if (!region.includes(mid, [x, y])) continue;
      region.edges.push({ x, y, length });
      active.add(x).add(y);
    }
  }

  mid.copy(rest[a]).add(rest[b]).add(rest[c]).multiplyScalar(1 / 3);
  const normal = u.subVectors(rest[b], rest[a]).cross(v.subVectors(rest[c], rest[a])).clone();
  const area = normal.length() * .5;
  assert(area > 1e-14, "Degenerate rest triangle");
  normal.multiplyScalar(1 / normal.lengthSq());
  // For each face, precompute its three vertices' mean influence per bone.
  // Comparing against a rotated bind normal avoids flagging a rigid turn.
  const weights = new Map();
  for (const vertex of [a, b, c]) {
    for (let slot = 0; slot < 4; slot++) {
      const weight = skinWeight.getComponent(vertex, slot);
      if (weight === 0) continue;
      const joint = skinIndex.getComponent(vertex, slot);
      weights.set(joint, (weights.get(joint) ?? 0) + weight / 3);
    }
  }
  for (const region of regions) {
    if (!region.includes(mid, [a, b, c])) continue;
    region.faces.push({ a, b, c, normal, weights: [...weights], area, previous: new Vector3() });
    active.add(a).add(b).add(c);
  }
}

assert.equal(oriented.size, seen.size * 2, 'Open boundary in body mesh');
assert.equal(new Set(parent.map((_, i) => component(i))).size, 1, 'Detached body part');
console.log('✓ One closed body mesh:', rest.length, 'vertices,', seen.size, 'paired edges');
const rotations = names.map(() => new Matrix3());
const matrix = new Matrix4();
const reference = new Vector3(), rotatedNormal = new Vector3();
function deform() {
  mesh.skeleton.update();
  rotations.forEach((rotation, i) => rotation.setFromMatrix4(matrix.fromArray(mesh.skeleton.boneMatrices, 16 * i)));
  for (const i of active) mesh.getVertexPosition(i, posed[i]);
}

// A two-bone interpolation of a reference normal cannot represent the
// corrective twist. Record it diagnostically; test actual collapse separately.
function measureFaces(faces, stats, continuous = false) {
  let flips = 0, count = 0, bindArea = 0, currentArea = 0, folded = 0, collapsed = 0;
  const centroid = origin.set(0,0,0);
  for (const f of faces) centroid.add(posed[f.a]).add(posed[f.b]).add(posed[f.c]);
  centroid.multiplyScalar(1/(3*faces.length));
  let volume = 0;
  for (const { a, b, c, normal, weights, area, previous } of faces) {
    reference.set(0, 0, 0);
    for (const [joint, weight] of weights) {
      reference.addScaledVector(rotatedNormal.copy(normal).applyMatrix3(rotations[joint]), weight);
    }
    const cross = u.subVectors(posed[b], posed[a]).cross(v.subVectors(posed[c], posed[a]));
    const deformed = .5*cross.length();
    assert(Number.isFinite(deformed), 'Invalid posed face');
    if (cross.dot(reference) < -.01) { count++; folded += area; }
    // Track actual oriented faces through the same transition. LBS normals
    // alone can oppose a valid DQ rotation, especially over the axilla.
    if (continuous && cross.dot(previous) < -deformed) flips += area;
    previous.copy(cross).normalize();
    if (deformed < .1*area) collapsed += area;
    currentArea += deformed;
    bindArea += area;
    volume += Math.abs(cross.dot(ray.subVectors(posed[a],centroid))) / 6;
  }
  stats.rapidFlipArea = Math.max(stats.rapidFlipArea ?? 0, flips / bindArea);
  if (!stats.referenceVolume) stats.referenceVolume = volume;
  stats.minVolume = Math.min(stats.minVolume, volume/stats.referenceVolume);
  stats.areaRatio = Math.min(stats.areaRatio, currentArea/bindArea);
  stats.foldedFraction = Math.max(stats.foldedFraction, folded/bindArea);
  stats.collapsedFraction = Math.max(stats.collapsedFraction, collapsed/bindArea);
  return count;
}

const origin = new Vector3(), ray = new Vector3();
const all = [];
const poses = ['setup','stretch','resist','deepen','mistake'];
rig.applyPose({});
deform();
for (const region of regions) {
  const volume = {};
  measureFaces(region.faces,volume);
  region.referenceVolume=volume.referenceVolume;
}
for (const spec of ALL_STRETCH_3D_LIST) {
  const stats = Object.fromEntries(regions.map(({ key, edges, faces, referenceVolume }) => [key, {
    referenceVolume, minVolume: 1, areaRatio: 1, foldedFraction: 0, collapsedFraction: 0,
    min: 1, max: 1, inverted: 0, stretched: 0, compressed: 0, faces: faces.length, edges: edges.length,
  }]));
  let samples = 0;
  function measure(pose, frame, continuous = false) {
    rig.applyPose(pose);
    deform();
    samples++;
    for (const region of regions) {
      const s = stats[region.key];
      const inverted = measureFaces(region.faces, s, continuous);
      let stretched = 0, compressed = 0;
      for (const { x, y, length } of region.edges) {
        const ratio = posed[x].distanceTo(posed[y]) / length;
        assert(Number.isFinite(ratio), spec.slug + '/' + region.key + ': invalid posed edge');
        if (ratio < s.min) {
          s.min = ratio;
          s.shortest = [x, y, frame];
        }
        if (ratio > s.max) {
          s.max = ratio;
          s.longest = [x, y, frame];
        }
        if (ratio > 3) stretched++;
        if (ratio < .2) compressed++;
      }
      const severity = 2 * stretched + compressed + inverted;
      if (severity > (s.reviewScore ?? -1)) {
        s.reviewScore = severity;
        s.reviewFrame = frame;
      }
      s.inverted = Math.max(s.inverted, inverted);
      s.stretched = Math.max(s.stretched, stretched);
      s.compressed = Math.max(s.compressed, compressed);
    }
  }
  for (const phase of poses) measure(spec.poses[phase], phase);
  const paths = [['setup', 'stretch'], ['stretch', 'resist'], ['resist', 'deepen'], ['deepen', 'setup'], ['setup', 'mistake']];
  if (spec.technique.resistance === 'move' && spec.phases[2].relaxSec) {
    paths.push(['resist', 'stretch'], ['stretch', 'deepen']);
    if (spec.returnBend) paths.push(['stretch', 'setup']);
  }
  for (const [from, to] of paths) {
    for (let i = 0; i <= 20; i++) {
      measure(sampleTransition(spec, from, to, i / 20), `${from}>${to}@${i}`, i > 0);
    }
  }
  all.push({ slug: spec.slug, samples, stats });
}
const result = { exercises: all };
if (process.env.JOINT_REPORT) await writeFile(process.env.JOINT_REPORT,JSON.stringify(result));
console.log('Exercises:',all.length,'poses:',all.reduce((a,b)=>a+b.samples,0));
for (const [slug,joint] of [['pectoralis-minor-standing','shoulderR'],['tensor-fasciae-latae','elbowL'],['quadratus-lumborum-seated','hipL'],['rectus-femoris-supine','kneeL']]) {
  const r=all.find(e=>e.slug===slug);
  console.log(slug, joint, JSON.stringify(r?.stats[joint]));
}
if (!process.env.JOINT_BASELINE) {
  assert.equal(all.length, 40);
  // The fast boundary reader drives the tissue solver and the profile
  // checks. Compare it to Three's independent skinned vertex accessor at
  // every authored endpoint, including breathing while the pose is held.
  const xyz = new Float64Array(position.count * 3);
  const fast = new Vector3(), rendered = new Vector3();
  let maxError = 0;
  for (const spec of ALL_STRETCH_3D_LIST) for (const phase of poses) {
    rig.setBreathing(0);
    rig.applyPose(spec.poses[phase]);
    for (const breath of [0, 0.5, 1]) {
      rig.setBreathing(breath);
      mesh.writeBoundary(xyz, fast);
      for (let i = 0; i < position.count; i++) {
        mesh.getVertexPosition(i, rendered);
        maxError = Math.max(maxError, fast.fromArray(xyz, i * 3).distanceToSquared(rendered));
      }
      assert(maxError < 1e-18, spec.slug + ' boundary diverged at ' + phase + ' breath ' + breath);
    }
  }
  rig.setBreathing(0);
  console.log('Maximum difference between boundary readers (m)', Math.sqrt(maxError));
  const folds = geometry.userData.folds;
  assert.deepEqual(folds.map(p => p.joint).sort(), ['elbowL','elbowR','kneeL','kneeR','pelvis']);
  const affected = [...folds, ...geometry.userData.posteriorCaps].flatMap(patch =>
    patch.vertices.filter((_, i) => i % 2 === 0));
  assert.equal(new Set(affected).size, affected.length, 'A correction would overwrite another joint');
  for (const item of all) for (const [joint, s] of Object.entries(item.stats)) {
    const message = item.slug + '/' + joint;
    assert(s.minVolume >= .4, message + ' lost most of its enclosed local volume');
    assert(s.rapidFlipArea < .025, message + ' abrupt normal reversal across a joint patch');
    assert(s.areaRatio >= .5, message + ' collapsed joint surface');
    assert(s.collapsedFraction < .1, message + ' excessive local area loss');
  }
  rig.applyPose({});
  assert(mesh.morphTargetInfluences.every(w => w === 0), 'Neutral bind shape');
  const shapes = geometry.userData.raisedShoulders;
  assert.equal(shapes.length, 2);
  for (const { joint, index, referenceZXY } of shapes) {
    const [z, x, y] = referenceZXY ?? [150, 0, 0];
    rig.applyPose({ [joint]: { abduct: Math.abs(z), flex: -x, extRot: Math.abs(y) } });
    assert.equal(mesh.morphTargetInfluences[index], 1, joint + ' raised shape must engage');
    for (const other of shapes.filter(s => s.joint !== joint)) assert.equal(mesh.morphTargetInfluences[other.index], 0);
  }
  for (const { key, edges, faces } of regions) {
    assert(edges.length > 300 && faces.length > 200, key + ' has insufficient coverage');
  }
  for (const { slug, stats } of all) for (const [joint, measurements] of Object.entries(stats)) {
    assert(measurements.max <= 3, slug + '/' + joint + ': edge stretched more than 3×');
  }
}
