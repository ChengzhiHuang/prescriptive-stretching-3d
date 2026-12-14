// Run with Node supporting --experimental-strip-types, or bundle with esbuild.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SkinnedMesh, Vector3 } from 'three';
import { HumanRig } from '../src/engine/HumanRig.ts';
import { ALL_STRETCH_3D_LIST } from '../src/data/stretches/index.ts';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { loadHumanSurface } from '../src/engine/HumanSurface.ts';

const file = await readFile(process.argv[2] || 'src/assets/human.glb');
const bytes = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
const { scene } = await new GLTFLoader().parseAsync(bytes, '');
const mesh = scene.getObjectByProperty('isSkinnedMesh', true);
assert.ok(mesh);
const { geometry, jointNames } = await loadHumanSurface(Promise.resolve(bytes));
assert.deepEqual(jointNames, mesh.skeleton.bones.map(b => b.name));
assert.deepEqual(geometry.userData, mesh.geometry.userData);
assert.equal(geometry.morphTargetsRelative, mesh.geometry.morphTargetsRelative);
const match = (actual, expected) => {
  assert.equal(actual.itemSize, expected.itemSize);
  assert.equal(actual.normalized, expected.normalized);
  assert.deepEqual(actual.array, expected.array);
};
match(geometry.index, mesh.geometry.index);
for (const [key, attr] of Object.entries(mesh.geometry.attributes)) match(geometry.attributes[key], attr);
for (const [name, targets] of Object.entries(mesh.geometry.morphAttributes)) {
  targets.forEach((target, i) => match(geometry.morphAttributes[name][i], target));
}
assert.deepEqual(new Uint8Array(bytes), new Uint8Array(file));
assert.equal(await loadHumanSurface(Promise.resolve(null)), null);
await assert.rejects(loadHumanSurface(Promise.resolve(bytes.slice(0, -4))));

const length = file.readUInt32LE(12);
const metadata = JSON.parse(file.toString('utf8', 20, 20 + length));
const primitive = metadata.meshes[0].primitives[0];
const offset = id => 28 + length + metadata.bufferViews[id].byteOffset;
async function corrupt(viewId, write) {
  const copy = bytes.slice(0);
  write(new DataView(copy), offset(viewId));
  await assert.rejects(loadHumanSurface(Promise.resolve(copy)), /corrupt human surface/);
}
await corrupt(metadata.accessors[primitive.indices].bufferView, (data, at) => data.setUint16(at, 65535, true));
await corrupt(metadata.accessors[primitive.attributes.POSITION].bufferView, (data, at) => data.setFloat32(at, NaN, true));
await corrupt(metadata.accessors[primitive.attributes.JOINTS_0].bufferView, (data, at) => data.setUint8(at, 255));
await corrupt(metadata.accessors[primitive.attributes.WEIGHTS_0].bufferView, (data, at) => data.setFloat32(at, NaN, true));
await corrupt(metadata.accessors[primitive.targets[0].POSITION].sparse.indices.bufferView,
  (data, at) => data.setUint16(at, 65535, true));
console.log('✓ GLTFLoader parity and rejection of invalid geometry, joints, weights and sparse targets');

// Exercise cached palette reads independently from the shader's displacement
// buffer. Check all vertices, including those outside corrective patches.
const rig = new HumanRig();
assert(rig.attachSurface({geometry, jointNames}));
const skin = rig.root.getObjectByName('HumanSurface');
const expected = new Vector3(), actual = new Vector3();
for (const [index, spec] of ALL_STRETCH_3D_LIST.entries()) {
  rig.setBreathing(index % 3 * .5);
  rig.applyPose(spec.poses.deepen);
  rig.updateFolds();
  for (let id = 0; id < geometry.attributes.position.count; ++id) {
    SkinnedMesh.prototype.getVertexPosition.call(skin, id, expected);
    skin.readSkin(id, actual);
    assert(actual.distanceToSquared(expected) < 1e-18, spec.slug + ' inconsistent skin palette at vertex ' + id);
  }
}
console.log('✓ Cached linear skinning matches Three.js at full extension for every exercise');
