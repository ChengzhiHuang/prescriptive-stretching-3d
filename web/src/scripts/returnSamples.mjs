import assert from 'node:assert/strict';
import { PhasePlayback } from '../engine/PhasePlayback';

// Run the actual viewer clock from the start; breathing does not restart
// at the top of the stretch. Include each frame of the return and the
// neighbouring frames on the two holds. No sampling by path percentage.
export function* returnSamples(spec) {
  const timeline = new PhasePlayback(spec, 'setup', true);
  const frame = tick => ({ tick, pose: timeline.sample(), breath: timeline.breath });
  let lastDeep, count = 0;
  for (let tick = 0; tick < 240 * 60; tick++, timeline.advance(1 / 60)) {
    if (timeline.phase === 'deepen') lastDeep = frame(tick);
    if (!lastDeep || timeline.phase !== 'setup') continue;
    if (!count) {
      assert.equal(lastDeep.tick, tick - 1);
      yield lastDeep;
    }
    yield frame(tick);
    if (timeline.part === '保持') {
      assert.ok(count > 0, spec.slug + ' has no return frames');
      return;
    }
    count++;
  }
  throw Error(spec.slug + ' did not complete a return');
}
