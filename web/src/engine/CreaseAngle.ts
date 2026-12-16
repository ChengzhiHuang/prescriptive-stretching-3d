import { MathUtils, Vector3 } from 'three';
import type { BufferAttribute, InterleavedBufferAttribute } from 'three';
import type { SkinRings } from './AnatomicalWindow';

// Permit the deep folds between the thigh and abdomen or calf. On
// exposed surfaces distribute the same turn over several adjacent edges.
export function legBend(
  position: BufferAttribute | InterleavedBufferAttribute,
  a: number,
  b: number,
  loaded = false
) {
  const y = (position.getY(a) + position.getY(b)) / 2;
  if (y < 0.3 || y > 0.97 || (y > 0.55 && y < 0.618)) return 0;
  const x = Math.abs(position.getX(a) + position.getX(b)) / 2;
  const z = (position.getZ(a) + position.getZ(b)) / 2;
  if (y < 0.56) {
    if (z > 0.004 && y > 0.385) return 52;
    if (!loaded) return 0;
    return z > -0.015 || y < 0.385 ? 57 : 94;
  }
  if (y < 0.765 || (x > 0.04 && z < -0.01)) return 58;
  if (z < -0.07 && x < 0.04) return 120;
  if (z > 0.015 && y < 0.935) return 122;
  return 0;
}

// Scratch vectors are shared between synchronous patch solves.
const a = new Vector3(),
  b = new Vector3(),
  c = new Vector3(),
  d = new Vector3();
const edge = new Vector3(),
  gradB = new Vector3(),
  gradC = new Vector3(),
  gradD = new Vector3();

// SHD1 serializes the signed squared cosine of each shoulder limit. Math.cos
// can differ by one ULP between ARM64 and x64 (notably at 53°). Round the
// high-precision cosine of each binary64 degToRad result once, before squaring.
const shoulderCosines: Readonly<Partial<Record<number, number>>> = {
  48: 0.6691306063588582,
  53: 0.6018150231520484,
  57: 0.5446390350150271,
  133: -0.6819983600624984,
};

export class CreaseAngle {
  constructor(private readonly hinges: number[] = []) {}

  add(i: number, j: number, k: number, l: number, degrees: number) {
    const limit = MathUtils.degToRad(degrees),
      cosine = shoulderCosines[degrees] ?? Math.cos(limit);
    this.hinges.push(3 * i, 3 * j, 3 * k, 3 * l, limit, cosine * Math.abs(cosine));
  }

  // A patch may read its neighbours outside the moving region, but must
  // never displace a point on that fixed boundary.
  register(
    i: number,
    j: number,
    k: number,
    vertices: number[],
    rings: SkinRings,
    local: Int32Array | Uint32Array,
    base: number,
    count: number,
    degrees: number
  ) {
    if (j <= i || j >= count || k >= count) return;
    const start = vertices[i],
      end = vertices[j];
    for (let z = rings.offsets[start]; z < rings.offsets[start + 1]; z += 2) {
      if (rings.ids[z + 1] !== end) continue;
      const l = local[rings.ids[z]] - base;
      if (l >= 0 && l < count) this.add(i, j, k, l, degrees);
      break;
    }
  }

  /** Project a dihedral-angle constraint at each over-bent edge. The four
   * gradients sum to zero, so this step does not translate the patch.
   * Edges below the bend limit skip the trigonometric evaluation. */
  solve(points: Float64Array) {
    const { hinges } = this;
    if (!hinges.length) return;
    for (let pass = 0; pass < 15; pass++) {
      let changed = false;
      for (let j = 0; j < hinges.length; j += 6) {
        const ia = hinges[j],
          ib = hinges[j + 1],
          ic = hinges[j + 2],
          id = hinges[j + 3];
        // Most edges are below the limit. Test the two cross products
        // in registers before touching the projection's scratch vectors.
        const ax = points[ia],
          ay = points[ia + 1],
          az = points[ia + 2];
        const ex = points[ib] - ax,
          ey = points[ib + 1] - ay,
          ez = points[ib + 2] - az;
        const cx = points[ic] - ax,
          cy = points[ic + 1] - ay,
          cz = points[ic + 2] - az;
        const dx = ax - points[id],
          dy = ay - points[id + 1],
          dz = az - points[id + 2];
        const ux = cy * ez - cz * ey,
          uy = cz * ex - cx * ez,
          uz = cx * ey - cy * ex;
        const vx = dy * ez - dz * ey,
          vy = dz * ex - dx * ez,
          vz = dx * ey - dy * ex;
        const dot = ux * vx + uy * vy + uz * vz;
        const normC = ux * ux + uy * uy + uz * uz,
          normD = vx * vx + vy * vy + vz * vz;
        if (dot * Math.abs(dot) > hinges[j + 5] * normC * normD) continue;
        const limit = hinges[j + 4];
        const h = Math.sqrt(normC),
          k = Math.sqrt(normD);
        if (!h || !k) continue;
        a.set(ax, ay, az);
        b.fromArray(points, ib);
        c.fromArray(points, ic);
        d.fromArray(points, id);
        edge.set(ex, ey, ez);
        gradC.set(ux, uy, uz);
        gradD.set(vx, vy, vz);
        const angle = Math.acos(MathUtils.clamp(dot / (h * k), -1, 1));
        const length = edge.length();
        const x = gradB.subVectors(c, a).dot(edge) / (length * length);
        const y = gradB.subVectors(d, a).dot(edge) / (length * length);
        const sign = gradB.dot(gradC) < 0 ? -1 : 1;
        gradC.multiplyScalar(length / (h * h));
        gradD.multiplyScalar(length / (k * k));
        // The edge vector is no longer needed. Reuse its storage for gradA.
        const gradA = edge
          .copy(gradC)
          .multiplyScalar(x - 1)
          .addScaledVector(gradD, y - 1);
        gradB.copy(gradC).multiplyScalar(-x).addScaledVector(gradD, -y);
        const denom = gradC.lengthSq() + gradD.lengthSq() + gradA.lengthSq() + gradB.lengthSq();
        const step = (-sign * 0.86 * (angle - limit)) / denom;
        a.addScaledVector(gradA, step).toArray(points, ia);
        b.addScaledVector(gradB, step).toArray(points, ib);
        c.addScaledVector(gradC, step).toArray(points, ic);
        d.addScaledVector(gradD, step).toArray(points, id);
        if (angle > limit + 0.014) changed = true;
      }
      if (!changed) break;
    }
  }
}
