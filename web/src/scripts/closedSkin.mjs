// Offline only. Work in an oblique projection so that axial seams are not
// parallel to the rays. The shear is invertible and is the same for all layers.
import { Vector3 } from 'three';

export function project(v) {
  v.x += 0.193627 * v.z;
  v.y -= 0.310513 * v.z;
  return v;
}

const axis = new Vector3(),
  u = new Vector3(),
  v = new Vector3();
const triangle = [null, null, null],
  previous = [null, null, null];
const edges = [
  [0, 1],
  [1, 2],
  [2, 0],
];
const sweptEdges = [...edges, [3, 4], [4, 5], [5, 3], [0, 3], [1, 4], [2, 5]];

function side(n, face, hull) {
  const a = n.dot(face[0]),
    b = n.dot(face[1]),
    c = n.dot(face[2]);
  const low = Math.min(a, b, c),
    high = Math.max(a, b, c);
  let below = true,
    above = true;
  for (let i = 0; i < hull.length; i++) {
    const p = n.dot(hull[i]);
    if (p >= low) below = false;
    if (p <= high) above = false;
    if (!below && !above) return 0;
  }
  return below ? -1 : 1;
}

// A fixed direction with the same strict ordering at both times also
// separates every intermediate pair of points. This compares simultaneous
// motion, so two disjoint sheets translating together can pass the test
// even if their separate world-space swept volumes overlap.
function separates(n, face, hull, otherFace, otherHull) {
  const sign = side(n, face, hull);
  return sign !== 0 && (!otherFace || side(n, otherFace, otherHull) === sign);
}

// A vertex shader displaces a vertex linearly in effort. Every intermediate
// triangle lies in the convex hull of the two end triangles. A separating
// plane proves the whole interval clear. Conservative rejection if none is
// found, including coplanar contacts and tiny crossings between probe points.
export function overlaps(face, hull, otherFace, otherHull) {
  const normal = axis.crossVectors(u.subVectors(face[1], face[0]), v.subVectors(face[2], face[0]));
  if (separates(normal, face, hull, otherFace, otherHull)) return false;
  const nx = normal.x,
    ny = normal.y,
    nz = normal.z;
  for (let i = 0; i < hull.length; i += 3) {
    axis.crossVectors(u.subVectors(hull[i + 1], hull[i]), v.subVectors(hull[i + 2], hull[i]));
    if (separates(axis, face, hull, otherFace, otherHull)) return false;
  }
  for (const [i, j] of edges) {
    u.subVectors(face[i], face[j]);
    if (separates(axis.crossVectors(u, v.set(nx, ny, nz)), face, hull, otherFace, otherHull)) return false;
    for (const [a, b] of hull.length === 3 ? edges : sweptEdges) {
      if (separates(axis.crossVectors(u, v.subVectors(hull[a], hull[b])), face, hull, otherFace, otherHull))
        return false;
    }
  }
  // The hull sides need not be planar. Include all three-point support
  // planes and the diagonals of the deformed sides before rejecting.
  if (hull.length === 6) {
    for (let i = 0; i < 5; i++)
      for (let j = i + 1; j < 6; j++) {
        u.subVectors(hull[i], hull[j]);
        for (let k = j + 1; k < 6; k++) {
          if (separates(axis.crossVectors(u, v.subVectors(hull[k], hull[j])), face, hull, otherFace, otherHull))
            return false;
        }
        for (const [a, b] of edges) {
          if (separates(axis.crossVectors(u, v.subVectors(face[a], face[b])), face, hull, otherFace, otherHull))
            return false;
        }
      }
  }
  return true;
}

// When separation rotates during a step, bisect time. The endpoints of
// each subinterval still enclose all effort values. Exhaustion is a failure,
// never an assumption that a short-lived crossing can be ignored.
const midpoints = Array.from({ length: 10 }, () => ({
  face: Array.from({ length: 3 }, () => new Vector3()),
  hull: [],
}));
export function sweptOverlap(a, h, b, k, depth = 0) {
  if (!overlaps(a, h, b, k) || !overlaps(b, k, a, h)) return false;
  if (depth === midpoints.length) return true;
  const { face, hull } = midpoints[depth];
  hull.length = h.length;
  for (let i = 0; i < 3; i++) face[i].lerpVectors(a[i], b[i], 0.5);
  for (let i = 0; i < h.length; i++) (hull[i] ??= new Vector3()).lerpVectors(h[i], k[i], 0.5);
  return sweptOverlap(a, h, face, hull, depth + 1) || sweptOverlap(face, hull, b, k, depth + 1);
}

const cell = (x) => Math.floor(x * 64);
const key = (x, y) => y * 1024 + x;
function crosses(a, b, p) {
  return a.y > p.y !== b.y > p.y && (b.x - a.x) * (p.y - a.y) > (b.y - a.y) * (p.x - a.x) === b.y > a.y;
}

export class ClosedSkin {
  constructor(geometry) {
    const count = geometry.attributes.position.count;
    this.xyz = new Float64Array(3 * count);
    this.points = Array.from({ length: count }, () => new Vector3());
    this.prior = Array.from({ length: count }, () => new Vector3());
    this.faces = geometry.index.array;
    this.bounds = new Float64Array(this.faces.length * 2);
    this.grid = new Map();
    this.stamp = new Uint32Array(this.faces.length / 3);
    this.visit = 0;
    this.vec = new Vector3();
  }

  update(mesh, lower, upper, moving = false) {
    [this.points, this.prior] = [this.prior, this.points];
    this.moving = moving;
    const { xyz, points, prior, faces, bounds, grid } = this;
    mesh.writeBoundary(xyz, this.vec);
    for (let i = 0; i < points.length; i++) {
      const p = project(points[i].fromArray(xyz, i * 3));
      if (!Number.isFinite(p.x + p.y + p.z) || Math.abs(p.x) >= 8) throw Error('Invalid body boundary');
    }
    for (const list of grid.values()) list.length = 0;
    for (let i = 0; i < faces.length; i += 3) {
      const a = points[faces[i]],
        b = points[faces[i + 1]],
        c = points[faces[i + 2]];
      const d = moving ? prior[faces[i]] : a,
        e = moving ? prior[faces[i + 1]] : b,
        f = moving ? prior[faces[i + 2]] : c;
      const x0 = Math.min(a.x, b.x, c.x, d.x, e.x, f.x),
        x1 = Math.max(a.x, b.x, c.x, d.x, e.x, f.x);
      const y0 = Math.min(a.y, b.y, c.y, d.y, e.y, f.y),
        y1 = Math.max(a.y, b.y, c.y, d.y, e.y, f.y);
      // Only trim in projection. Include the entire depth of every ray,
      // even in a crossed-limb pose or when the camera looks away.
      if (x1 < lower.x || x0 > upper.x || y1 < lower.y || y0 > upper.y) continue;
      const k = 2 * i;
      bounds[k] = x0;
      bounds[k + 1] = x1;
      bounds[k + 2] = y0;
      bounds[k + 3] = y1;
      bounds[k + 4] = Math.min(a.z, b.z, c.z, d.z, e.z, f.z);
      bounds[k + 5] = Math.max(a.z, b.z, c.z, d.z, e.z, f.z);
      const right = cell(x1),
        top = cell(y1);
      for (let y = cell(y0); y <= top; y++)
        for (let x = cell(x0); x <= right; x++) {
          const id = key(x, y);
          let list = grid.get(id);
          if (!list) grid.set(id, (list = []));
          list.push(i);
        }
    }
  }

  inside(p) {
    const { grid, points, faces, bounds } = this;
    const bucket = grid.get(key(cell(p.x), cell(p.y)));
    if (!bucket) return false;
    let inside = false;
    for (let j = 0; j < bucket.length; j++) {
      const i = bucket[j],
        k = i * 2;
      if (
        p.x < bounds[k] ||
        p.x > bounds[k + 1] ||
        p.y < bounds[k + 2] ||
        p.y > bounds[k + 3] ||
        p.z > bounds[k + 5]
      )
        continue;
      const a = points[faces[i]],
        b = points[faces[i + 1]],
        c = points[faces[i + 2]];
      // Half-open edge convention counts a shared edge exactly once.
      if ((crosses(a, b, p) !== crosses(b, c, p)) === crosses(c, a, p)) continue;
      if (p.z < bounds[k + 4]) {
        inside = !inside;
        continue;
      }
      axis.crossVectors(u.subVectors(b, a), v.subVectors(c, a));
      if (axis.dot(u.subVectors(a, p)) * axis.z > 0) inside = !inside;
    }
    return inside;
  }

  intersects(hull, start) {
    if (start && (!this.moving || start.length !== hull.length)) throw Error('Missing matching start of sweep');
    const { grid, points, prior, faces, bounds, stamp } = this;
    let x0 = Infinity,
      y0 = Infinity,
      z0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity,
      z1 = -Infinity;
    for (let i = 0; i < hull.length; i++) {
      const p = hull[i];
      x0 = Math.min(x0, p.x);
      x1 = Math.max(x1, p.x);
      y0 = Math.min(y0, p.y);
      y1 = Math.max(y1, p.y);
      z0 = Math.min(z0, p.z);
      z1 = Math.max(z1, p.z);
      if (start) {
        const q = start[i];
        x0 = Math.min(x0, q.x);
        x1 = Math.max(x1, q.x);
        y0 = Math.min(y0, q.y);
        y1 = Math.max(y1, q.y);
        z0 = Math.min(z0, q.z);
        z1 = Math.max(z1, q.z);
      }
    }
    const right = cell(x1),
      top = cell(y1),
      visit = ++this.visit;
    for (let y = cell(y0); y <= top; y++)
      for (let x = cell(x0); x <= right; x++) {
        const bucket = grid.get(key(x, y));
        if (!bucket) continue;
        for (let j = 0; j < bucket.length; j++) {
          const i = bucket[j],
            k = i * 2;
          if (
            z0 > bounds[k + 5] ||
            z1 < bounds[k + 4] ||
            x0 > bounds[k + 1] ||
            x1 < bounds[k] ||
            y0 > bounds[k + 3] ||
            y1 < bounds[k + 2] ||
            stamp[i / 3] === visit
          )
            continue;
          stamp[i / 3] = visit;
          triangle[0] = points[faces[i]];
          triangle[1] = points[faces[i + 1]];
          triangle[2] = points[faces[i + 2]];
          if (start) {
            for (let k = 0; k < 3; k++) previous[k] = prior[faces[i + k]];
            if (sweptOverlap(previous, start, triangle, hull)) return true;
          } else if (overlaps(triangle, hull)) return true;
        }
      }
    return false;
  }
}
