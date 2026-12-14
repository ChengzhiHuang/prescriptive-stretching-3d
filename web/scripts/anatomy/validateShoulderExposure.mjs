// Run from web/ with node_modules/.bin/esbuild scripts/anatomy/validateShoulderExposure.mjs
// --bundle --platform=node --format=esm --define:import.meta.env.BASE_URL='"/"'
// --outfile=/tmp/shoulder.mjs && node /tmp/shoulder.mjs
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { loadHumanSurface } from '../../src/engine/HumanSurface';
import { gunzipSync } from 'node:zlib';
import { Matrix4, Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas';
import { HumanRig } from '../../src/engine/HumanRig';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index';

// In the thoracic frame, the same orthographic 300 x 290 mm field is
// centred on the right shoulder. One sample per mm². Draw both atlas
// meshes with backface culling and a shared depth buffer. Exclude the
// teaching overlays so they can never mask missing tissue.
const views = {
  back: [0, 0, -1], rear: [-.62, -.08, -.8], axilla: [-.65, -.62, -.63],
  side: [-1, 0, 0], front: [-.78, -.05, .7],
};
const width = 300, height = 290;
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

function measure(mesh, skin, labels, inverse) {
  const bones = positions(mesh, inverse), muscles = positions(skin, inverse);
  const results = [];
  for (const direction of Object.values(views)) {
    const z = new Vector3(...direction).normalize();
    const x = new Vector3(0,1,0).cross(z).normalize(), y = new Vector3().crossVectors(z,x);
    const depth = new Float32Array(width*height).fill(-Infinity);
    const visible = new Uint8Array(width*height);
    project(mesh, bones, x, y, z, depth, visible, labels);
    project(skin, muscles, x, y, z, depth, visible);
    const counts = [0,0,0,0];
    for (const id of visible) counts[id]++;
    results.push(counts.slice(1));
  }
  return results;
}

function maxEdgeRatio(skin, xyz, deltoids) {
  const { index, attributes: { position } } = skin.geometry;
  let max = 0;
  const a = new Vector3(), b = new Vector3();
  for (let k = 0; k < index.count; k += 3) {
    const first = index.array[k];
    if (!deltoids.some(([start, n]) => first >= start && first < start + n)) continue;
    for (let edge = 0; edge < 3; edge++) {
      const i = index.array[k + edge], j = index.array[k + (edge + 1) % 3];
      const length = a.fromBufferAttribute(position, i).distanceTo(b.fromBufferAttribute(position, j)) * 1000;
      if (length < 1) continue;
      max = Math.max(max, a.fromArray(xyz, i*3).distanceTo(b.fromArray(xyz, j*3)) / length);
    }
  }
  return max;
}

const report = {};
const bytes = await readFile('src/assets/human.glb');
const old = globalThis.fetch;
let deltoids;
globalThis.fetch = async url => {
  const response = await readFile('public' + url);
  if (url.includes('muscle')) {
    const header = gunzipSync(response);
    deltoids = JSON.parse(header.subarray(4, 4 + header.readUInt32LE())).deltoids.R;
  }
  return new Response(response);
};
for (const mobile of [false, true]) {
  const rig = new HumanRig(), atlas = new AnatomyAtlas(rig, mobile);
  rig.attachSurface(await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))));
  await atlas.show('muscle', exercises[13]);
  const mesh = rig.root.getObjectByName('AtlasSkeleton'), skin = rig.root.getObjectByName('AtlasMuscles');
  const {position, skinIndex} = mesh.geometry.attributes;
  const labels = new Uint8Array(position.count);
  for (let i = 0; i < position.count; i++) {
    const bone = mesh.skeleton.bones[skinIndex.getX(i)].name;
    if (bone === 'atlasScapulaR') labels[i] = 1;
    if (bone === 'shoulderR' && position.getY(i) > 1.30) labels[i] = 2;
    if (bone === 'clavicleR' && position.getX(i) < -.090) labels[i] = 3;
  }
  for (const id of [1,2,3]) assert.ok(labels.includes(id), 'Missing shoulder region ' + id);
  const total = [0,0,0];
  const poses = {};
  let longest = 0;
  const inv = new Matrix4();
  for (const id of [13,14]) for (const phase of ['setup','stretch','deepen']) {
    rig.applyPose(exercises[id-1].poses[phase]);
    atlas.update();
    rig.root.updateMatrixWorld(true);
    inv.makeTranslation(.145,-.238,-.005).multiply(new Matrix4().copy(rig.joints.thoracic.matrixWorld).invert());
    const results = measure(mesh, skin, labels, inv);
    poses[id + '/' + phase] = Object.fromEntries(Object.keys(views).map((view, i) => [view, results[i]]));
    longest = Math.max(longest, maxEdgeRatio(skin, positions(skin, inv), deltoids));
    for (const values of results) for (let i = 0; i < values.length; i++) total[i] += values[i];
  }
  const lod = mobile ? 'mobile' : 'desktop';
  report[lod] = { total, longest, poses };
  console.log(lod, '30 views, summed exposed mm² (scapula/humerus/clavicle)', total,
    'maximum deltoid edge ratio', longest.toFixed(2));
  atlas.dispose();
}
globalThis.fetch = old;
const output = process.argv[2];
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
for (const [lod, {total, longest}] of Object.entries(report)) {
  assert.ok(total[0] < 4000 && total[1] < 2800 && total[2] < 1300, lod + ' shoulder exposure');
  assert.ok(longest > 0 && longest < 4, lod + ' deltoid fold stretched');
}
