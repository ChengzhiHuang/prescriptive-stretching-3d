import { BufferGeometry, Vector3, MathUtils } from 'three';

type Bones = [number, number, string, string][];
const hand = /(scaphoid|lunate|triquetral|pisiform|hamate|capitate|trapez|metacarpal|finger|thumb)/;
const foot = /(talus|calcaneus|cuboid|cuneiform|navicular|metatarsal|toe)/;
// Each support plane is measured along the shaft (coefficient 1) with
// an added transverse slope. Sample the distal face, rim and side walls.
const directions = [[0, 0, 1]];
for (const tilt of [.45, 1, 5]) {
  for (let j = 1; j <= 12; ++j) {
    const angle = 2 * Math.PI * j / 12;
    directions.push([tilt * Math.cos(angle), tilt * Math.sin(angle), Math.sqrt(1 + tilt * tilt)]);
  }
}

function indices(parts: Bones, match: (name: string) => boolean) {
  const list: number[] = [];
  for (const [first, count, , name] of parts) if (match(name)) {
    for (let i = 3 * first, end = i + 3 * count; i < end; i += 3) list.push(i);
  }
  if (!list.length) throw Error('Missing joint interface');
  return list;
}

function centre(p: Float32Array, ids: number[], out: Vector3) {
  let x = 0, y = 0, z = 0;
  for (const i of ids) {
    x += p[i];
    y += p[i + 1];
    z += p[i + 2];
  }
  return out.set(x / ids.length, y / ids.length, z / ids.length);
}

/** Fit a support envelope to the currently displayed rigid bone end.
 * Bind landmarks select the vertices once, even after a change of LOD. */
class Epiphysis {
  private readonly end: number[];
  private readonly start: number[];
  private readonly clearance: number;
  private readonly planes = new Float64Array(directions.length * 4);
  readonly origin = new Vector3();
  readonly axis = new Vector3();
  slope = 0;

  constructor(name: string, parts: Bones, rest: Float32Array) {
    const ids = indices(parts, n => n === name);
    const low = Math.min(...ids.map(i => rest[i + 1]));
    this.end = ids.filter(i => rest[i + 1] < low + .036);
    this.start = ids.filter(i => rest[i + 1] > low + .16);
    if (!this.start.length) throw Error('Missing shaft of ' + name);
    // Contact allowance in metres. The lateral malleolus has a steeper
    // curvature than the tibial plateau and needs more chord clearance.
    this.clearance = name.endsWith('fibula') ? .00115 : name.endsWith('tibia') ? .00018 : .00085;
  }

  fit(p: Float32Array) {
    centre(p, this.end, this.origin);
    centre(p, this.start, this.axis).sub(this.origin).normalize();
  }

  supports(a: Vector3, e: Vector3, t: Vector3, p: Float32Array) {
    const h = this.planes;
    for (let j = 0; j < directions.length; ++j) {
      const dir = directions[j], x = dir[0], z = dir[1];
      const u = a.x + e.x * x + t.x * z;
      const v = a.y + e.y * x + t.y * z;
      const w = a.z + e.z * x + t.z * z;
      let min = Infinity;
      for (const i of this.end) min = Math.min(min, p[i]*u + p[i+1]*v + p[i+2]*w);
      h[4*j] = u;
      h[4*j+1] = v;
      h[4*j+2] = w;
      h[4*j+3] = min - this.clearance * dir[2];
    }
  }

  // Required displacement along the shaft, and its derivative as the
  // joint slides sideways. Stop as soon as a plane excludes this point.
  penetration(p: Float32Array, contact: number[], shift: Vector3, across: Vector3) {
    const h = this.planes;
    let depth = -Infinity, best = 0;
    for (const j of contact) {
      const x = p[j]+shift.x, y = p[j+1]+shift.y, z = p[j+2]+shift.z;
      let d = Infinity, index = 0;
      for (let i = 0; i < h.length; i += 4) {
        const proj = x*h[i] + y*h[i+1] + z*h[i+2] - h[i+3];
        if (proj < d) {
          index = i;
          d = proj;
          if (d <= depth) break;
        }
      }
      if (d > depth) { best = index; depth = d; }
    }
    this.slope = h[best]*across.x + h[best+1]*across.y + h[best+2]*across.z;
    return depth;
  }
}

class Joint {
  private readonly a: Epiphysis;
  private readonly b: Epiphysis;
  private readonly offset: number[] = [];
  private readonly contact: number[] = [];
  private readonly weights: number[] = [];
  private readonly shift = new Vector3();
  private readonly across = new Vector3();
  private readonly metacarpal: number[];
  private readonly forward = new Vector3();

  constructor(parts: Bones, rest: Float32Array, private side: string, private ankle: boolean) {
    this.a = new Epiphysis(side + (ankle ? ' tibia' : ' radius'), parts, rest);
    this.b = new Epiphysis(side + (ankle ? ' fibula' : ' ulna'), parts, rest);
    this.metacarpal = ankle ? [] : indices(parts, name => name === side + ' fifth metacarpal bone');
    const group = ankle ? foot : hand;
    // Move all shared joint faces together. Taper along the metacarpals /
    // metatarsals so the fingertips and toes retain their authored support.
    for (const i of indices(parts, name => name.includes(side) && group.test(name))) {
      const f = ankle ? (.095 - rest[i+2]) / .041 : (rest[i+1] - .772) / .064;
      if (f <= 0) continue;
      const gain = f >= 1 ? 1 : f*f*(3-2*f);
      this.offset.push(i);
      this.weights.push(gain);
      if (gain > .96) this.contact.push(i);
    }
    if (!this.contact.length) throw Error('Empty distal contact patch');
  }

  apply(p: Float32Array) {
    const a = this.a, b = this.b, t = this.shift;
    a.fit(p);
    b.fit(p);
    const u = a.axis, v = this.across.subVectors(b.origin, a.origin);
    const w = this.forward.crossVectors(u, v).normalize();
    v.crossVectors(w, u);
    a.supports(u, v, w, p);
    b.supports(u, v, w, p);

    // Solve simultaneous talar support in the mortise. At the wrist the
    // radius is primary and the ulna supplies a unilateral constraint.
    // Bound the lateral Newton step inside the current bracket. During
    // large lateral excursions also glide along the anterior recess.
    // When the fifth metacarpal folds back along the ulnar styloid,
    // let the carpus roll around the rim instead of opening the radial gap.
    let wristGlide = 0;
    if (!this.ankle) {
      centre(p, this.metacarpal, t).sub(b.origin);
      wristGlide = .016 * MathUtils.smoothstep(t.dot(v), .008, .030) *
        MathUtils.smoothstep(t.dot(u), -.034, -.008);
      wristGlide += .001 * MathUtils.smoothstep(t.dot(v), .022, .028) *
        MathUtils.smoothstep(t.dot(u), -.012, -.006);
    }
    let dx = 0, lo = -.022, hi = .022;
    for (let k = 0; k <= 8; ++k) {
      const glide = wristGlide + .42 * Math.max(0, dx - .005) + .40 * Math.min(0, dx + .002);
      t.copy(v).multiplyScalar(dx).addScaledVector(w, this.side === 'left' ? -glide : glide);
      const da = a.penetration(p, this.contact, t, v);
      const db = b.penetration(p, this.contact, t, v);
      const diff = db - da + (this.ankle ? 0 : .15 * dx);
      if (k === 8 || Math.abs(diff) < .00005 || (!this.ankle && diff < 0)) {
        t.addScaledVector(u, -Math.max(da, db));
        break;
      }
      if (diff > 0) hi = dx;
      else lo = dx;
      const next = dx - diff / Math.max(b.slope - a.slope, .9);
      dx = next > lo && next < hi ? next : (lo + hi) * .5;
    }
    // Match the exact binary grid used by TissueCage.map. Both sides of
    // each internal joint surface must land on identical coordinates.
    const grid = 8388608;
    for (let j = 0; j < this.offset.length; ++j) {
      const i = this.offset[j], gain = this.weights[j];
      p[i] = Math.round((p[i] + gain*t.x) * grid) / grid;
      p[i+1] = Math.round((p[i+1] + gain*t.y) * grid) / grid;
      p[i+2] = Math.round((p[i+2] + gain*t.z) * grid) / grid;
    }
  }
}

/** Skeleton-only contact pass. No edits to the articulated long bones,
 * shared tissue bindings, animation controls or view transforms. */
export class DistalJoints {
  private readonly groups: Joint[] = [];
  constructor(geometry: BufferGeometry, parts: Bones, rest: Float32Array) {
    if (geometry && geometry.attributes.position.count * 3 !== rest.length)
      throw Error('Incomplete distal reference');
    for (const side of ['left','right']) for (const ankle of [false,true])
      this.groups.push(new Joint(parts, rest, side, ankle));
  }
  update(positions: Float32Array) {
    for (const group of this.groups) group.apply(positions);
  }
}
