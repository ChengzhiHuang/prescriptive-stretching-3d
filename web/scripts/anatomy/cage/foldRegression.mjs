// The original #27 fold required a local subdivision. A smoother boundary
// can now stay regular at the same percentages. Test that real pose AND
// replay the exact former boundary through the production adaptive solver.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { check, topology } from './checks.mjs';

export function* replayFold(cage, root = '.') {
  const bytes = gunzipSync(readFileSync(join(root, 'scripts/anatomy/cage/fold-v8.f64.gz')));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    '3073a459ac8fc850e344bcf667fe0a25b0cafc33b0bba63136461b2e8cfad1b3',
    'Changed v8 boundary. Rebuild with record_fold.sh from the original commit.'
  );
  const stride = cage.surfaceCount * 3;
  assert.equal(bytes.length, 7 * stride * Float64Array.BYTES_PER_ELEMENT);
  const points = new Float64Array(bytes.buffer, bytes.byteOffset, 7 * stride);
  const shape = topology(cage, true);
  for (let i = 0; i < 7; i++) {
    const name = 'v8/27/setup-mistake/' + (52 + i);
    const boundary = points.subarray(i * stride, (i + 1) * stride);
    cage.solve(boundary);
    assert.ok(cage.midpoint, name + ' failed to exercise the adaptive split');
    assert.deepEqual(cage.positions.subarray(0, stride), boundary);
    const jacobian = check(cage, shape, name);
    yield { name, positions: shape.points, jacobian };
  }
}
