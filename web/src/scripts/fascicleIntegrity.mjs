// Offline checks on the displayed teaching mesh. Neither the rig nor the
// shape solver supplies the measured widths or the intersection result.
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { overlaps } from './closedSkin.mjs';

const a = new Vector3(),
  b = new Vector3();
export const limits = {
  minAxis: 0.7,
  maxAxis: 1.13,
  maxAxisChange: 0.03,
  minMeanArea: 0.75,
  maxMeanArea: 1.3,
};

export function withinLimits(row) {
  return Object.keys(limits).every(
    (k) => Number.isFinite(row[k]) && (k.startsWith('min') ? row[k] >= limits[k] : row[k] <= limits[k])
  );
}

export function dimensions(geometry, stats, previous) {
  const {
    ringCount,
    ringStride,
    radii,
    thickness,
    attributes: { position },
  } = geometry;
  const quarter = (ringStride - 1) / 4;
  assert(Number.isInteger(quarter) && quarter > 0);
  const last = (previous.axes ??= new Float64Array(2 * ringCount));
  let nominal = 0,
    measured = 0;
  for (let i = 0; i < ringCount; ++i) {
    const base = i * ringStride;
    const area = radii[i] * thickness[i];
    let scale = 1;
    for (let j = 0; j < 2; ++j) {
      const u = base + j * quarter,
        id = 2 * i + j;
      a.fromBufferAttribute(position, u);
      b.fromBufferAttribute(position, u + 2 * quarter);
      const ratio = a.distanceTo(b) / (2 * (j ? thickness[i] : radii[i]));
      stats.minAxis = Math.min(stats.minAxis, ratio);
      stats.maxAxis = Math.max(stats.maxAxis, ratio);
      if (last[id]) stats.maxAxisChange = Math.max(stats.maxAxisChange, Math.abs(ratio - last[id]));
      last[id] = ratio;
      scale *= ratio;
    }
    measured += area * scale;
    nominal += area;
  }
  // An integral over the equally spaced sections, not an estimate of
  // physical muscle volume. It catches widespread, moderate narrowing.
  stats.minMeanArea = Math.min(stats.minMeanArea, measured / nominal);
  stats.maxMeanArea = Math.max(stats.maxMeanArea, measured / nominal);
}

// The fibre texture has a duplicate vertex at the seam of each ring.
// Weld just those pairs for adjacency. Bound successive face blocks and
// reject only pairs separated on a world axis before doing the exact SAT.
export function selfTest({ ringCount, ringStride, index }) {
  const ids = index.array,
    n = ids.length / 3;
  const key = ids.map((i) =>
    i < ringCount * ringStride && i % ringStride === ringStride - 1 ? i - ringStride + 1 : i
  );
  const block = 8,
    count = Math.ceil(n / block);
  const boxes = new Float64Array(6 * (n + count));
  const left = [],
    right = [];
  function apart(i, j) {
    return (
      boxes[i] > boxes[j + 3] ||
      boxes[j] > boxes[i + 3] ||
      boxes[i + 1] > boxes[j + 4] ||
      boxes[j + 1] > boxes[i + 4] ||
      boxes[i + 2] > boxes[j + 5] ||
      boxes[j + 2] > boxes[i + 5]
    );
  }
  function adjacent(i, j) {
    for (let k = i; k < i + 3; k++) {
      if (key[k] === key[j] || key[k] === key[j + 1] || key[k] === key[j + 2]) return true;
    }
    return false;
  }
  return (points) => {
    for (let i = 0; i < n; i++) {
      const u = points[ids[3 * i]],
        v = points[ids[3 * i + 1]],
        w = points[ids[3 * i + 2]],
        k = 6 * i;
      boxes[k] = Math.min(u.x, v.x, w.x);
      boxes[k + 3] = Math.max(u.x, v.x, w.x);
      boxes[k + 1] = Math.min(u.y, v.y, w.y);
      boxes[k + 4] = Math.max(u.y, v.y, w.y);
      boxes[k + 2] = Math.min(u.z, v.z, w.z);
      boxes[k + 5] = Math.max(u.z, v.z, w.z);
      const range = 6 * (n + Math.floor(i / block));
      for (let t = 0; t < 3; t++) {
        boxes[range + t] = i % block ? Math.min(boxes[range + t], boxes[k + t]) : boxes[k + t];
        boxes[range + t + 3] = i % block ? Math.max(boxes[range + t + 3], boxes[k + t + 3]) : boxes[k + t + 3];
      }
    }
    for (let p = 0; p < count; p++)
      for (let q = p; q < count; q++) {
        if (apart((n + p) * 6, (n + q) * 6)) continue;
        const endP = Math.min(n, (p + 1) * block),
          endQ = Math.min(n, (q + 1) * block);
        for (let i = p * block; i < endP; i++) {
          if (apart(6 * i, 6 * (n + q))) continue;
          for (let j = Math.max(i + 1, q * block); j < endQ; j++) {
            if (apart(6 * i, 6 * j) || adjacent(3 * i, 3 * j)) continue;
            for (let k = 0; k < 3; k++) {
              left[k] = points[ids[3 * i + k]];
              right[k] = points[ids[3 * j + k]];
            }
            if (overlaps(left, right)) return [i, j];
          }
        }
      }
    return null;
  };
}

// Negative controls exercise contact, separation, welds and both signs of
// the profile limits. The crossing triangles have no shared vertex.
{
  const hit = selfTest({ ringCount: 0, ringStride: 5, index: { array: new Uint16Array([0, 1, 2, 3, 4, 5]) } });
  const points = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0.2, 0.2, -1],
    [0.2, 0.2, 1],
    [0.6, 0.2, 1],
  ].map((p) => new Vector3(...p));
  assert.deepEqual(hit(points), [0, 1]);
  points[3].z = 1;
  assert.equal(hit(points), null);
  // The two triangles touch only at a UV seam. Omitting the weld must
  // produce a hit, while welding the duplicate first vertex permits it.
  points[4].copy(points[0]);
  assert.deepEqual(hit(points), [0, 1]);
  const welded = selfTest({ ringCount: 1, ringStride: 5, index: { array: new Uint16Array([0, 1, 2, 3, 4, 5]) } });
  assert.equal(welded(points), null);
  const normal = { minAxis: 1, maxAxis: 1, maxAxisChange: 0, minMeanArea: 1, maxMeanArea: 1 };
  assert(withinLimits(normal));
  for (const k of Object.keys(limits)) {
    assert(!withinLimits({ ...normal, [k]: k.startsWith('min') ? 0.5 : 1.5 }));
    assert(!withinLimits({ ...normal, [k]: NaN }));
  }
}
