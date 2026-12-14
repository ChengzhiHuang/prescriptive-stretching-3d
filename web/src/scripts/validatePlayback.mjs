import assert from 'node:assert/strict';
import { ALL_STRETCH_3D_LIST, STRETCH_3D_SPECS } from '../data/stretches/index.ts';
import { PhasePlayback } from '../engine/PhasePlayback.ts';
import { HumanRig } from '../engine/HumanRig.ts';

const rig = new HumanRig();
function skeleton(pose) {
  rig.applyPose(pose);
  return Object.values(rig.joints).flatMap(joint => joint.matrixWorld.toArray());
}
const distance = (a, b) => Math.max(...a.map((value, i) => Math.abs(value - b[i])));
const count = { hold: 0, move: 0 };
for (const spec of ALL_STRETCH_3D_LIST) {
  const timeline = new PhasePlayback(spec, 'setup', false);
  for (const info of spec.phases.slice(1)) {
    const start = skeleton(timeline.sample());
    timeline.select(info.id, true);
    assert(distance(start, skeleton(timeline.sample())) < 1e-6, spec.slug + ': first frame jumped');
    const samples = [], efforts = [];
    let holdTime, arrival;
    for (let tick = 0; timeline.playing; tick++) {
      assert(tick < 5000, spec.slug + ': single step never stopped');
      if (['进入','发力','维持','卸力'].includes(timeline.part)) {
        samples.push(skeleton(timeline.sample()));
        efforts.push(timeline.effort);
      }
      if (timeline.part === '保持' && holdTime === undefined) {
        holdTime = timeline.remaining;
        arrival = timeline.sample();
      }
      timeline.advance(.05);
    }
    assert.equal(timeline.phase, info.id);
    assert.equal(timeline.remaining, 0);
    assert.equal(timeline.effort, 0);
    assert(samples.length > 10);
    const travel = Math.max(...samples.map(pose => distance(samples[0], pose)));
    if (info.id === 'resist' && spec.technique.resistance === 'hold') {
      assert(travel < 1e-6, spec.slug + ': isometric joint moved');
      assert(Math.max(...efforts) === 1 && efforts.at(-1) < .02);
      assert(spec.forceArrows.some(a => a.phases.includes('resist') && a.kind === 'effort'), spec.slug);
    } else {
      assert(travel > .001, spec.slug + ': no posed movement in ' + info.id);
    }
    if (info.id === 'resist') count[spec.technique.resistance]++;
    if (spec.slug === 'gastrocnemius' && info.id === 'stretch') {
      assert(Math.abs(holdTime - 60) < .051);
      assert(distance(skeleton(arrival), skeleton(spec.poses.stretch)) < 1e-6);
    }
  }
}
assert.deepEqual(count, { hold: 34, move: 6 });
// Page 100: fold the knee before bringing the leg back from abduction.
for (const from of ['stretch', 'deepen']) {
  const wall = STRETCH_3D_SPECS.gracilis;
  const exit = new PhasePlayback(wall, from, false);
  exit.select('setup', true);
  const spread = wall.poses[from].hipR.abduct;
  const neutral = wall.poses.setup.hipR.abduct;
  let returned = false;
  for (let tick = 0; tick < 200 && exit.part === '就位'; tick++) {
    const pose = exit.sample();
    if (pose.hipR.abduct < spread - 1 && pose.hipR.abduct > neutral + 1) {
      assert(pose.kneeR.flex > 20, 'Gracilis: knee must already be bent during return');
      returned = true;
    }
    exit.advance(.025);
  }
  assert(returned && exit.sample().kneeR.flex === 0, 'Gracilis: return ends in the original straight-leg setup');
}
const spec = STRETCH_3D_SPECS['pectoralis-minor-standing'];
const p = new PhasePlayback(spec, 'setup', false);
for (const phase of ['stretch','deepen','resist','setup','stretch','stretch','deepen']) {
  const before = skeleton(p.sample());
  p.select(phase, false);
  assert(distance(before, skeleton(p.sample())) < 1e-6, 'Interrupted path must start at the visible joints');
  p.advance(.47);
  p.setPlaying(false);
  const frozen = [p.cursor, p.time, p.breath, p.effort, p.remaining];
  p.advance(1.1);
  assert.deepEqual([p.cursor, p.time, p.breath, p.effort, p.remaining], frozen);
  p.setPlaying(true);
  p.advance(.17);
  assert(p.time > frozen[1]);
}
console.log('✓ All 40 exercises: continuous approach and deepening, 34 stationary and 6 moving resistances, calf holds 60 seconds after arrival, rapid retarget/pause/resume.');
