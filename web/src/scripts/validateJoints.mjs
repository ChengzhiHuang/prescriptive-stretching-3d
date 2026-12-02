import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Matrix3, Matrix4, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { ALL_STRETCH_3D_LIST } from '../data/stretches/index.ts';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';

// Measure the posed skin after FK, IK and support constraints, including the hidden side.
const rig = new HumanRig();
const bytes = await readFile(process.env.JOINT_MODEL || 'src/assets/human.glb');
const { scene } = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
const [source] = scene.getObjectsByProperty('isSkinnedMesh', true);
scene.updateMatrixWorld(true);
const geometry = source.geometry.applyMatrix4(source.bindMatrix);
const names = source.skeleton.bones.map(b => b.name);
rig.attachSurface({ geometry, jointNames: names });
const mesh = rig.root.getObjectByName('HumanSurface');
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
const active = new Set();
const seen = new Set();
const mid = new Vector3(), u = new Vector3(), v = new Vector3();
for (let i = 0; i < indices.length; i += 3) {
  const [a, b, c] = indices.subarray(i, i + 3);
  for (const [x, y] of [[a, b], [b, c], [c, a]]) {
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
  if (normal.length() < .000012) continue;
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
    region.faces.push({ a, b, c, normal, weights: [...weights] });
    active.add(a).add(b).add(c);
  }
}

const rotations = names.map(() => new Matrix3());
const matrix = new Matrix4();
const reference = new Vector3(), rotatedNormal = new Vector3();
function deform() {
  mesh.skeleton.update();
  rotations.forEach((rotation, i) => rotation.setFromMatrix4(matrix.fromArray(mesh.skeleton.boneMatrices, 16 * i)));
  for (const i of active) mesh.getVertexPosition(i, posed[i]);
}

function facesTurningInward(faces) {
  let count = 0;
  for (const { a, b, c, normal, weights } of faces) {
    reference.set(0, 0, 0);
    for (const [joint, weight] of weights) {
      reference.addScaledVector(rotatedNormal.copy(normal).applyMatrix3(rotations[joint]), weight);
    }
    const cross = u.subVectors(posed[b], posed[a]).cross(v.subVectors(posed[c], posed[a]));
    if (cross.dot(reference) < -.01) count++;
  }
  return count;
}

const all = [];
const poses = ['setup','stretch','resist','deepen','mistake'];
const edgesOfConcern = {};
// Adjacent triangles that formed the bright ridge in the reader's rear view.
const rearEdges = [[232,243],[233,234],[231,242],[64,245],[64,139]].map(([a,b]) => {
  const faces = [];
  for (let i = 0; i < indices.length; i += 3) {
    const triangle = Array.from(indices.subarray(i, i + 3));
    if (triangle.includes(a) && triangle.includes(b)) faces.push(triangle);
  }
  assert.equal(faces.length, 2);
  for (const triangle of faces) for (const vertex of triangle) active.add(vertex);
  return { edge: [a,b], faces, peak: 0, stretch: 0 };
});
function faceNormal([a,b,c]) {
  return new Vector3().subVectors(posed[b], posed[a]).cross(v.subVectors(posed[c], posed[a]));
}
const creases = {};
const probes = {
  'tensor-fasciae-latae': ['deepen',6619,6636],
  'quadratus-lumborum-seated': ['deepen',7505,7510],
  'rectus-femoris-supine': ['mistake',7799,7780],
};
for (const spec of ALL_STRETCH_3D_LIST) {
  const stats = Object.fromEntries(regions.map(({ key, edges, faces }) => [key, {
    min: 1, max: 1, inverted: 0, stretched: 0, compressed: 0, faces: faces.length, edges: edges.length,
  }]));
  let samples = 0;
  function measure(pose, frame) {
    rig.applyPose(pose);
    deform();
    samples++;
    for (const region of regions) {
      const s = stats[region.key];
      const inverted = facesTurningInward(region.faces);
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
    if (spec.slug === 'pectoralis-minor-standing' && !frame.includes('mistake')) {
      for (const ridge of rearEdges) {
        const [first, second] = ridge.faces.map(faceNormal);
        const angle = first.angleTo(second) * 180 / Math.PI;
        ridge.peak = Math.max(ridge.peak, angle);
        if (frame === 'stretch') ridge.stretch = angle;
      }
    }
    const probe = probes[spec.slug];
    if (probe && frame === probe[0]) {
      const [,a,b] = probe;
      creases[spec.slug] = posed[a].distanceTo(posed[b]) / rest[a].distanceTo(rest[b]);
    }
    if (spec.slug === 'pectoralis-minor-standing' && ['setup','stretch','deepen'].includes(frame))
      edgesOfConcern[frame] = posed[330].distanceTo(posed[351]) / rest[330].distanceTo(rest[351]);
  }
  for (const phase of poses) measure(spec.poses[phase], phase);
  const paths = [['setup', 'stretch'], ['stretch', 'resist'], ['resist', 'deepen'], ['deepen', 'setup'], ['setup', 'mistake']];
  if (spec.technique.resistance === 'move' && spec.phases[2].relaxSec) {
    paths.push(['resist', 'stretch'], ['stretch', 'deepen']);
  }
  for (const [from, to] of paths) {
    for (let i = 0; i <= 20; i++) {
      measure(sampleTransition(spec, from, to, i / 20), `${from}>${to}@${i}`);
    }
  }
  all.push({ slug: spec.slug, samples, stats });
}
const result = { edgeRestMm: rest[330].distanceTo(rest[351]) * 1000, edgeRatio: edgesOfConcern, rearEdges, creases, exercises: all };
if (process.env.JOINT_REPORT) await writeFile(process.env.JOINT_REPORT,JSON.stringify(result));
console.log('Exercises:',all.length,'poses:',all.reduce((a,b)=>a+b.samples,0),'right axilla:',edgesOfConcern);
for (const [slug,joint] of [['pectoralis-minor-standing','shoulderR'],['tensor-fasciae-latae','elbowL'],['quadratus-lumborum-seated','hipL'],['rectus-femoris-supine','kneeL']]) {
  const r=all.find(e=>e.slug===slug);
  console.log(slug, joint, JSON.stringify(r?.stats[joint]));
}
if (!process.env.JOINT_BASELINE) {
  assert.equal(all.length, 40);
  for (const ridge of rearEdges) assert(ridge.peak < 60, 'Posterior shoulder crease on edge ' + ridge.edge + ': ' + ridge.peak);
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
  assert(creases['tensor-fasciae-latae'] >= .25, 'Elbow crease collapsed');
  assert(creases['quadratus-lumborum-seated'] >= .10, 'Hip crease collapsed');
  assert(creases['rectus-femoris-supine'] >= .20, 'Knee crease collapsed');
  for (const { key, edges, faces } of regions) {
    assert(edges.length > 300 && faces.length > 200, key + ' has insufficient coverage');
  }
  assert(Math.abs(result.edgeRestMm - 3.363) < .02);
  assert(Object.values(edgesOfConcern).every(n=>n<=3),'Right axillary fold exceeds 3×');
  for (const { slug, stats } of all) for (const [joint, measurements] of Object.entries(stats)) {
    assert(measurements.max <= 3, slug + '/' + joint + ': edge stretched more than 3×');
  }
}
