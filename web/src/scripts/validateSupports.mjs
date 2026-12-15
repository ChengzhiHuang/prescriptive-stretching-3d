// Check support on the skinned mesh after the same easing, IK and soft-tissue
// deformation used for playback. Unsigned brace gaps complement the IPC sweep.
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { readFile } from 'node:fs/promises';
import { STRETCH_3D_SPECS } from '../data/stretches/index.ts';
import { HumanRig, sampleTransition } from '../engine/HumanRig.ts';
import { loadHumanSurface } from '../engine/HumanSurface.ts';
import { measureInterlacedHands } from './measureInterlacedHands.mjs';
import { braceDistance, scalpProbe, vertexRegions } from './skinClearance.mjs';

const MAX_GAP = 0.005;
const INTERVALS = 50;
const bytes = await readFile('src/assets/human.glb');
const skin = await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
const rig = new HumanRig();
assert(skin && rig.attachSurface(skin), 'Failed to attach the skinned body');
const mesh = rig.root.getObjectByName('HumanSurface');
const regions = vertexRegions(mesh);
const scalp = scalpProbe(mesh, regions);
const hands = braceDistance(mesh, regions, 'wristL', ['wristR']);
// A thigh or shin vertex alone is too broad a proxy for knee support.
// Select adjacent parts of the rest surface around each actual landmark.
rig.applyPose({});
function localPatch(socket, bones, radius) {
  const center = rig.getSocketWorldPos(socket);
  const point = new Vector3();
  const patch = bones.flatMap(bone => regions.get(bone)).filter(i =>
    mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld).distanceTo(center) <= radius);
  assert(patch.length, `Empty support patch at ${socket}`);
  regions.set(socket, patch);
}

localPatch('knee_jointL', ['hipL', 'kneeL'], 0.145);
localPatch('clavicle_medR', ['thoracic', 'clavicleR', 'neck'], 0.110);
const leftKnee = {
  rightHand: braceDistance(mesh, regions, 'wristR', ['knee_jointL']),
  leftHand: braceDistance(mesh, regions, 'wristL', ['knee_jointL']),
};

function verify(slug, measures, holdInMistake = false, heldOnly = false) {
  const spec = STRETCH_3D_SPECS[slug];
  const paths = [['setup', 'stretch'], ['stretch', 'resist'], ['resist', 'deepen'], ['deepen', 'setup']];
  if (spec.technique.resistance === 'move' && spec.phases[2].relaxSec) {
    paths.push(['resist', 'stretch'], ['stretch', 'deepen']);
  }
  if (spec.returnBend) paths.push(['stretch', 'setup']);
  if (holdInMistake) paths.push(['setup', 'mistake']);

  let samples = 0;
  const ranges = Object.entries(measures).map(([label, measure]) => ({ label, measure, min: Infinity, max: -Infinity }));
  for (const [from, to] of paths) {
    for (let i = 0; i <= INTERVALS; i++) {
      // The guiding hand rises from the lap and releases on the return.
      // It only needs to stay in contact from the end of the initial lift.
      if (heldOnly && ((from === 'setup' && i < INTERVALS) || (to === 'setup' && i > 0))) continue;
      rig.applyPose(sampleTransition(spec, from, to, i / INTERVALS));
      samples++;
      for (const check of ranges) {
        const gap = check.measure();
        assert(Number.isFinite(gap) && gap >= 0 && gap <= MAX_GAP,
          `${slug} ${from}→${to} ${i}/${INTERVALS} ${check.label} gap ${(gap * 1000).toFixed(3)} mm`);
        check.min = Math.min(check.min, gap);
        check.max = Math.max(check.max, gap);
      }
    }
  }
  const summary = ranges.map(({ label, min, max }) =>
    `${label} ${(min * 1000).toFixed(2)}…${(max * 1000).toFixed(2)} mm`);
  console.log(`✓ ${slug} (${samples} samples) ${summary.join(', ')}`);
}

// In the neck examples the hands remain in place even in the mistake demo.
verify('sternocleidomastoid', {
  clavicle: braceDistance(mesh, regions, 'wristR', ['clavicle_medR']),
  hands,
}, true);
verify('suboccipitals', measureInterlacedHands(rig, mesh, regions, scalp), true);
verify('supraspinatus-1', { hands });

// Both knee supports are required throughout the correct exercise and reset.
// The mistake demos leave that stance to show incomplete support or placement.
verify('psoas-iliacus', leftKnee);
verify('tensor-fasciae-latae', leftKnee);


// Ground the raised arm throughout the second levator exercise.
// The guiding hand is only held through the loaded phases.
verify('levator-scapulae-2', { nape: () => scalp(regions.get('wristR')) });
for (const slug of ['upper-trapezius', 'scalenes', 'levator-scapulae-1', 'levator-scapulae-2']) {
  verify(slug, { leftPalm: () => scalp(regions.get('wristL')) }, false, true);
}
