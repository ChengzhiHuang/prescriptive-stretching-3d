// Export the actual CPU positions used by the WebGL material for IPC. This is
// a build-time diagnostic, not another source of animation keyframes.
import { mkdirSync, openSync, writeFileSync, writeSync, closeSync } from 'node:fs';
import { posePaths } from './posePaths.mjs';
import { returnSamples } from './returnSamples.mjs';
import { precisionGrid } from '../../scripts/anatomy/cage/precisionRegression.mjs';
import { Vector3 } from 'three';
import { loadHumanSurface } from '../engine/HumanSurface';
import { HumanRig, sampleTransition } from '../engine/HumanRig';
import { ALL_STRETCH_3D_LIST } from '../data/stretches/index';
import { readFile } from 'node:fs/promises';

const [dir, ids = '', count = '0', grid = 'time'] = process.argv.slice(2);
if (!['time', 'spatial', 'returns', 'precision'].includes(grid)) throw new Error('Unknown sampling grid ' + grid);
if (grid === 'precision' && (ids !== '39' || count !== '10000')) throw new Error('Expected the #39 precision grid');
mkdirSync(dir, { recursive: true });
const file = await readFile(process.env.JOINT_MODEL || 'src/assets/human.glb');
const surface = await loadHumanSurface(Promise.resolve(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)));
const { geometry, jointNames } = surface;
const { position, skinIndex, skinWeight } = geometry.attributes;
const owners = Array.from({ length: position.count }, (_, i) => {
  let k = 0;
  for (let j = 1; j < 4; ++j) if (skinWeight.getComponent(i, j) > skinWeight.getComponent(i, k)) k = j;
  return jointNames[skinIndex.getComponent(i, k)];
});
const rig = new HumanRig();
rig.attachSurface(surface);
const breath = Number(process.env.STRETCH_BREATH || 0);
if (!(breath >= 0 && breath <= 1)) throw new Error('Expected STRETCH_BREATH in [0,1]');
rig.setBreathing(breath);
const mesh = rig.root.getObjectByName('HumanSurface');
const point = new Vector3();
const frames = [];
const points = new Float64Array(position.array.length);
const fd = openSync(dir + '/poses.f64', 'w');
const record = (pose, tag) => {
  rig.applyPose(pose);
  if (grid === 'precision') mesh.writeBoundary(points, point);
  else for (let i = 0; i < position.count; i++) mesh.getVertexPosition(i, point).toArray(points, i * 3);
  writeSync(fd, points);
  frames.push(tag);
};
writeFileSync(dir + '/bind.f32', position.array);
writeFileSync(dir + '/faces.u32', Uint32Array.from(geometry.index.array));
record({}, 'neutral');
for (const [i, authored] of ALL_STRETCH_3D_LIST.entries()) {
  if (ids && !ids.split(',').map(Number).includes(i + 1)) continue;
  if (grid === 'precision') {
    for (const [a, b, step] of precisionGrid(posePaths(authored), true)) {
      record(sampleTransition(authored, a, b, step / 10000), '39/' + a + '-' + b + '/' + step);
    }
    continue;
  }
  if (grid === 'returns') {
    for (const frame of returnSamples(authored)) {
      rig.setBreathing(frame.breath);
      record(frame.pose, (i + 1) + '/playback/' + frame.tick);
    }
    continue;
  }
  // Only used when reproducing an offline fit on the original uniform
  // spatial grid. IPC and release validation sample the playback clock.
  const spec = grid === 'spatial' && authored.returnPace ? { ...authored, returnPace: undefined } : authored;
  const n = +count;
  if (!n) {
    for (const phase of ['setup','stretch','resist','deepen','mistake']) record(spec.poses[phase], (i+1)+'/'+phase);
    continue;
  }
  for (const [a,b] of posePaths(spec)) {
    for (let j=0; j<=n; j++) record(sampleTransition(spec,a,b,j/n), (i+1)+'/'+a+'-'+b+'/'+j);
  }
}
closeSync(fd);
writeFileSync(dir+'/index.json', JSON.stringify({frames, owners}));
