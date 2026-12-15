// Offline geometry only, in millimetres. The narrow direction can rotate
// around the humerus. A diameter along a single fixed direction misses it.
import assert from 'node:assert/strict';

function cross(a, b, p) {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

// A minimum-width strip enclosing a polygon has one support along a
// convex hull edge. Walk its opposite support in counterclockwise order.
export function minimumWidth(points) {
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const hull = [];
  function add(p, base) {
    while (hull.length >= base + 2 && cross(hull.at(-2), hull.at(-1), p) <= 0) hull.pop();
    hull.push(p);
  }
  for (const p of points) add(p, 0);
  const last = hull.length - 1;
  for (let i = points.length - 2; i >= 0; --i) add(points[i], last);
  hull.pop();
  const n = hull.length;
  assert(n >= 3, 'Collapsed shoulder section');
  let min = Infinity;
  for (let i = 0, j = 1; i < n; ++i) {
    const a = hull[i],
      b = hull[(i + 1) % n];
    while (cross(a, b, hull[(j + 1) % n]) > cross(a, b, hull[j])) j = (j + 1) % n;
    min = Math.min(min, cross(a, b, hull[j]) / Math.hypot(b.x - a.x, b.y - a.y));
  }
  assert(Number.isFinite(min) && min > 0, 'Invalid shoulder width');
  return min;
}

// Follow only the closed section through the selected deltoid crest.
// A plane can also cut the head, other arm and torso. Edge identity,
// not distance in the section plane, distinguishes touching loops.
export function armSections(faces, along, up, depth) {
  const wing = new Map(),
    count = along.length;
  for (let i = 0; i < faces.length; i += 3) {
    for (let j = 0; j < 3; ++j) {
      const key = faces[i + j] * count + faces[i + ((j + 1) % 3)];
      assert(!wing.has(key), 'Non-manifold directed skin edge');
      wing.set(key, faces[i + ((j + 2) % 3)]);
    }
  }
  return function section(plane, start, end, calipers) {
    let a = start,
      b = end,
      high = -Infinity,
      low = Infinity,
      remaining = faces.length;
    const points = [];
    do {
      assert(along[a] <= plane && along[b] > plane && --remaining > 0, 'Missing or open arm section');
      const t = (plane - along[a]) / (along[b] - along[a]);
      const y = up[a] + t * (up[b] - up[a]);
      if (calipers) points.push({ x: depth[a] + t * (depth[b] - depth[a]), y });
      high = Math.max(high, y);
      low = Math.min(low, y);
      const c = wing.get(a * count + b);
      if (along[c] <= plane) a = c;
      else b = c;
    } while (a !== start || b !== end);
    return calipers ? minimumWidth(points) : high - low;
  };
}
