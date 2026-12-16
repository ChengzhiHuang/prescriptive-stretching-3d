// With the same motion, the last few bits of a posed boundary can differ
// between JS engines. The nonlinear solve can then project different cells.
// Replay the original boundary conditions through the current volume solver.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { check, topology } from './checks.mjs';

export const sampleFile = 'scripts/anatomy/cage/finger-v9.f64.gz';
// Platform, progress in 1/10000 of the transition, SHA-256 of the float64
// boundary. Include the control for 23% as well as both ends of the sweep.
export const captures = [
  ['arm64', 2300, '820e7924b1e0d6befbcd16c49299c0f60569e48f90f2c37ae4cae42be1028f1d'],
  ['x64', 2300, 'd8d34f794a51ba1568a0db9f64b83f10a4a48419930c63e06532415dc00523b7'],
  ['x64', 2210, '3be3d2aa136a3d9990aa459f2b29c757d75ec865bee9fba05c5f5eab1eb7c73c'],
  ['x64', 2278, '74d664c7d43d40818bbb183a8802dbf00c69b845aa0cd41a6674214bbaec5bb3'],
  ['x64', 2333, 'd24aecea26e025842283b1797611eb19b5559bace96bc4cbf7e3725f856cd3be'],
  ['arm64', 2680, '3ba4c6beaa7ab425a68004631897e8be3366370fa3d45bda482a4cbec74d8431'],
  ['x64', 9528, '3f16665e133bffb04e9d55134fd16742085bc6df24f8bca012ae9500d78e0c33'],
  ['arm64', 9741, '4a80e9227623f7c15ede3d71d885bd15ee3b9612b1d3f33981b048c6e689d9c1'],
  ['x64', 9788, 'c8661eb9440491a7af2366d09bf35f386bbd8b44ec1d1659fb3be45f81f0161b'],
];

// Check both sides of each observed fold. The release pass includes all five
// paths at 0.1% and resolves the three sensitive intervals at 0.01%.
export function precisionGrid(paths, fine) {
  const mistake = new Set([
    0, 1740, 1760, 2200, 2210, 2211, 2212, 2213, 2214, 2278, 2286, 2290, 2300, 2310,
    2318, 2333, 2348, 2352, 2362, 2400, 2680, 3160, 4510, 9400, 9504, 9528, 9621,
    9730, 9741, 9750, 9757, 9759, 9760, 9770, 9773, 9777, 9778, 9780, 9788, 9790, 9795, 9826,
    9830, 9862, 9869, 9955, 10000,
  ]);
  const returning = new Set([7000, 7349, 7350, 7351, 7557, 7560, 7700]);
  for (const [, step] of captures) assert.ok(mistake.has(step));
  const samples = [];
  for (const [from, to] of paths) {
    const path = from + '-' + to;
    const steps = path === 'setup-mistake' ? mistake : path === 'deepen-setup' ? returning : new Set();
    if (fine) {
      for (let i = 0; i <= 10000; i += 10) steps.add(i);
      if (steps === mistake) {
        for (let i = 2200; i <= 2400; i++) steps.add(i);
        for (let i = 9400; i <= 10000; i++) steps.add(i);
      }
      if (steps === returning) for (let i = 7000; i <= 7700; i++) steps.add(i);
    }
    for (const step of [...steps].sort((a, b) => a - b)) samples.push([from, to, step]);
  }
  assert.equal(samples.length, fine ? 6355 : 54, 'Missing live precision samples');
  return samples;
}

export const label = (origin, step, path = 'setup-mistake') => origin + '/39/' + path + '/' + (step / 100);

// Only adjacent, byte-identical live poses may share a result. Preserve every
// label and gauge reading. Always scan the nine archived inputs independently.
export function verifyPrecisionCounts(row, fine) {
  const ranges = row.identicalRuns ?? [];
  assert.ok(Array.isArray(ranges) && (fine || !ranges.length));
  let last=-1, skipped=0;
  for (const {first,end,sha256} of ranges) {
    assert.ok(Number.isInteger(first) && Number.isInteger(end) && first>last && end>first &&
      end<row.frames-captures.length && /^[0-9a-f]{64}$/.test(sha256), 'Invalid duplicate pose interval');
    const base=row.finger[first];
    for (let i=first+1;i<=end;i++) {
      assert.equal(row.finger[i].minGridUnits,base.minGridUnits);
      assert.equal(row.finger[i].triangles,base.triangles);
    }
    skipped+=end-first;
    last=end;
  }
  assert.equal(row.finger.length,row.frames);
  assert.equal(row.scannedFrames+skipped,row.frames);
}

export function verifyCaptures(bytes, stride) {
  assert.equal(bytes.length, captures.length * stride, 'Truncated precision regression data');
  return captures.map(([platform, step, hash], i) => {
    const frame = bytes.subarray(i * stride, (i + 1) * stride);
    const name = label(platform, step);
    assert.equal(createHash('sha256').update(frame).digest('hex'), hash, 'Changed boundary for ' + name);
    return { name, frame };
  });
}

export function* replayPrecision(cage, root = '.') {
  const size = 3 * cage.surfaceCount;
  const frames = verifyCaptures(gunzipSync(readFileSync(join(root, sampleFile))), size * Float64Array.BYTES_PER_ELEMENT);
  const shape = topology(cage, false);
  for (const { name, frame } of frames) {
    const boundary = new Float64Array(frame.buffer, frame.byteOffset, size);
    cage.solve(boundary);
    assert.ok(!cage.midpoint, name + ' unexpectedly split');
    assert.deepEqual(cage.positions.subarray(0, size), boundary);
    check(cage, shape, name);
    yield name;
  }
}

// The smallest altitude is twice the triangle area divided by its longest
// edge. Use the posed, rounded output of the actual decoder. topology() has
// already validated each part's contiguous face range on this detail level.
export function fingerGauge(parts, offsets, faces) {
  const name = 'distal phalanx of right index finger';
  const ids = parts.flatMap((part, i) => part.name === name ? [i] : []);
  assert.equal(ids.length, 1, 'Expected one ' + name);
  const part = ids[0];
  const triangles = offsets[part + 1] - offsets[part];
  assert.ok(triangles > 0);
  const coords = faces.slice(3 * offsets[part], 3 * offsets[part + 1]).map(i => 3 * i);
  return (p) => {
    let minSquared = Infinity;
    for (let k = 0; k < coords.length; k += 3) {
      const a = coords[k], b = coords[k + 1], c = coords[k + 2];
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      const wx = ux - vx, wy = uy - vy, wz = uz - vz;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const longestSquared = Math.max(
        ux * ux + uy * uy + uz * uz, vx * vx + vy * vy + vz * vz, wx * wx + wy * wy + wz * wz
      );
      minSquared = Math.min(minSquared, (nx * nx + ny * ny + nz * nz) / longestSquared);
    }
    assert.ok(Number.isFinite(minSquared), 'Invalid or collapsed ' + name);
    return { triangles, minGridUnits: Math.sqrt(minSquared) * 2 ** 23 };
  };
}
