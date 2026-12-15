import { CreaseArea } from './CreaseArea';
import { CreaseAngle, legBend } from './CreaseAngle';
import { Bone, BufferAttribute, BufferGeometry, MathUtils, Matrix4, Skeleton, Vector3 } from 'three';
import type { SkinRings } from './AnatomicalWindow';

const ramp = MathUtils.smoothstep;
type Mode = 'fold' | 'turn' | 'cross' | 'support' | 'knee';
type Sample = { id: number; x: number; y: number; z: number; mask: number };
type Reader = (i: number, out: Vector3) => Vector3;

// Smooth positive part. The 8 mm transition retains a compliant layer at
// contact without a discontinuous velocity when two surfaces first meet.
function pressure(d: number) {
  return d < -0.008 ? 0 : d > 0.008 ? d : (d + 0.008) ** 2 / 0.032;
}

/** Local patches are built only when the solved bones reach a contact pose.
 * All fields are expressed in the pelvis frame. A fixed one-ring boundary
 * makes the two sides meet the original mesh through the same vertices. */
class Patch {
  readonly samples: Sample[] = [];
  readonly ids: number[] = [];
  private readonly smooth: number[] = [];
  private readonly posterior: { index: number; rate: number }[] = [];
  private readonly neighbors: number[] = [];
  private readonly weights: number[] = [];
  private readonly offsets = [0];
  private readonly area = new CreaseArea();
  private readonly bends = new CreaseAngle();
  private readonly faces: number[] = [];
  private readonly edges: number[] = [];
  readonly points: Float64Array;
  readonly before: Float64Array;
  private readonly scratch: Float64Array;
  private readonly gains: Float64Array;
  private readonly a = new Vector3();
  private readonly b = new Vector3();
  private readonly c = new Vector3();
  private readonly n = new Vector3();

  constructor(geometry: BufferGeometry, skeleton: Skeleton, rings: SkinRings, mode: Mode, side: number) {
    const { position, skinIndex, skinWeight } = geometry.attributes;
    const local = new Int32Array(position.count).fill(-1);
    const add = (id: number) => (local[id] >= 0 ? local[id] : (local[id] = this.ids.push(id) - 1));
    for (let id = 0; id < position.count; id++) {
      const y = position.getY(id);
      if (y > 1.32 || (mode !== 'support' && mode !== 'knee' && y < 0.455)) continue;
      let slot = 0;
      for (let k = 1; k < 4; k++) if (skinWeight.getComponent(id, k) > skinWeight.getComponent(id, slot)) slot = k;
      const owner = skeleton.bones[skinIndex.getComponent(id, slot)].name;
      if (!/^(hip|knee|pelvis|thoracic|lumbar|ankle)/.test(owner)) continue;
      const x = position.getX(id) * side,
        z = position.getZ(id);
      let mask = 0;
      if (mode === 'knee') {
        if (x < .005 || y < .263 || y > .585) continue;
      } else if (mode === 'support') {
        if (x < 0 ? y > 0.26 : y < 0.34 || y > 0.6) continue;
      } else if (mode === 'turn') {
        if (x < -0.065 || x > 0.17 || y < 0.615 || y > 0.96) continue;
        mask =
          (1 - ramp(Math.abs(y - 0.78), 0.04, 0.12)) *
          (1 - ramp(x, 0.05, 0.116)) *
          ramp(x, -0.05, -0.02) *
          ramp(z, -0.096, -0.052);
      } else if (mode === 'cross') {
        if (y > 0.85) continue;
        mask = (1 - ramp(y, 0.793, 0.849)) * ramp(y, 0.475, 0.595) * (1 - ramp(Math.abs(x), 0.021, 0.073));
      } else {
        if (x < -0.08) continue;
        // Give the compression field a longer ramp down the thigh so
        // its lower edge does not form a second ridge in deep flexion.
        mask = (1 - ramp(Math.abs(y - 0.855), 0.09, y < .855 ? .194 : .177)) * ramp(x, -0.06, -0.01);
      }
      if (mode === 'fold' && mask && z < -.018 && x > .067) {
        const rate = .7 * mask * (1 - ramp(z, -.071, -.018)) * ramp(x, .067, .128);
        this.posterior.push({ index: this.samples.length, rate });
      }
      add(id);
      this.samples.push({ id, x, y, z, mask });
    }
    for (const [i, { id, mask, y }] of this.samples.entries()) {
      if (mask) this.smooth.push(i);
      let sum = 0;
      for (let k = rings.offsets[id]; k < rings.offsets[id + 1]; k += 2) {
        const j = rings.ids[k],
          n = add(j);
        const opposite = add(rings.ids[k + 1]);
        if (i < n && mode !== 'support') {
          const limit = legBend(position,id,j,mode === 'knee');
          if (limit) this.bends.register(i,n,opposite,this.ids,rings,local,0,this.samples.length,limit);
        }
        this.faces.push(n * 3, opposite * 3);
        if (i < n && i < opposite && n < this.samples.length && opposite < this.samples.length &&
            (mode === 'knee' || (y > .735 && y < .94 && mode !== 'support'))) {
          this.area.add(position, this.ids, i, n, opposite);
        }
        const len = this.a.fromBufferAttribute(position, id).distanceTo(this.b.fromBufferAttribute(position, j));
        this.neighbors.push(n * 3);
        const w = Math.max(0.001, len) ** -1.25;
        sum += w;
        this.weights.push(w);
        if (n > i && n < this.samples.length && y > 0.645 && y < 1.18 && len > 0.001) {
          this.edges.push(3 * i, 3 * n, 2.42 * Math.max(0.003, len));
        }
      }
      for (let k = this.offsets[i]; k < this.weights.length; k++) this.weights[k] /= sum;
      this.offsets.push(this.weights.length);
    }
    this.points = new Float64Array(this.ids.length * 3);
    this.before = this.points.slice();
    this.scratch = this.points.slice();
    this.gains = new Float64Array(this.smooth.length);
  }

  read(read: Reader, delta: BufferAttribute, inverse: Matrix4) {
    const p = this.a;
    for (let i = 0; i < this.ids.length; i++) {
      const id = this.ids[i];
      read(id, p)
        .add(this.b.fromBufferAttribute(delta, id))
        .applyMatrix4(inverse)
        .toArray(this.before, 3 * i);
    }
    this.points.set(this.before);
  }

  relax(rate: number, iterations: number, back = 0) {
    const { neighbors, weights, offsets, samples, smooth } = this;
    // Precompute the boundary falloff just once per solve. Pinned vertices
    // are identical in both buffers, so iterations only visit the interior.
    const { gains } = this;
    for (let t = 0; t < smooth.length; t++) {
      const { mask, x, z } = samples[smooth[t]];
      const posterior = Math.max(ramp(z, -0.055, 0.01), 1 - ramp(x, 0.055, 0.108));
      gains[t] = rate * mask * (back ? MathUtils.lerp(ramp(z, -0.1, -0.015), posterior, back) : 1);
    }
    let src = this.points,
      dst = this.scratch;
    dst.set(src);
    for (let pass = 0; pass < iterations; pass++) {
      for (let t = 0; t < smooth.length; t++) {
        const i = smooth[t];
        const gain = gains[t];
        let x = 0,
          y = 0,
          w = 0;
        for (let j = offsets[i]; j < offsets[i + 1]; j++) {
          const k = neighbors[j],
            b = weights[j];
          x += b * src[k];
          y += b * src[k + 1];
          w += b * src[k + 2];
        }
        const k = 3 * i;
        dst[k] = src[k] + gain * (x - src[k]);
        dst[k + 1] = src[k + 1] + gain * (y - src[k + 1]);
        dst[k + 2] = src[k + 2] + gain * (w - src[k + 2]);
      }
      const tmp = src;
      src = dst;
      dst = tmp;
    }
    if (src !== this.points) this.points.set(src);
  }

  /** Smooth the displacement field on the outer buttock. Diffusing
   * the positions themselves would flatten the gluteal relief a second
   * time. The inner crease and the contact boundary stay fixed. */
  fairPosterior() {
    const { posterior, offsets, neighbors, weights, points, scratch, before } = this;
    for (let pass = 0; pass < 3; ++pass) {
      for (const { index: i, rate } of posterior) {
        for (let c = 0; c < 3; ++c) {
          let sum = 0;
          for (let j = offsets[i]; j < offsets[i + 1]; ++j) {
            const k = neighbors[j] + c;
            sum += weights[j] * (points[k] - before[k]);
          }
          const k = 3 * i + c;
          scratch[k] = rate * (sum + before[k] - points[k]);
        }
      }
      for (const { index } of posterior) {
        const i = 3 * index;
        points[i] += scratch[i];
        points[i+1] += scratch[i+1];
        points[i+2] += scratch[i+2];
      }
    }
  }

  limit() {
    const { points: p, edges } = this;
    for (let pass = 0; pass < 12; pass++) {
      let any = false;
      for (let k = 0; k < edges.length; k += 3) {
        const a = edges[k],
          b = edges[k + 1],
          limit = edges[k + 2];
        const x = p[b] - p[a],
          y = p[b + 1] - p[a + 1],
          z = p[b + 2] - p[a + 2];
        const d = x * x + y * y + z * z;
        if (d <= limit * limit) continue;
        const t = 0.45 * (1 - limit / Math.sqrt(d));
        p[a] += t * x;
        p[a + 1] += t * y;
        p[a + 2] += t * z;
        p[b] -= t * x;
        p[b + 1] -= t * y;
        p[b + 2] -= t * z;
        any = true;
      }
      if (!any) break;
    }
  }

  write(gain: number, pelvis: Matrix4, delta: BufferAttribute, normal: BufferAttribute, undo: number[]) {
    const { samples, points, before, a, b, c, n, faces, offsets } = this;
    const m = pelvis.elements;
    this.bends.solve(points);
    for (let i = 0; i < samples.length * 3; i++) points[i] = before[i] + gain * (points[i] - before[i]);
    this.area.solve(points);
    for (let i = 0; i < samples.length; i++) {
      const id = samples[i].id;
      a.fromArray(points, 3 * i);
      b.fromArray(before, 3 * i).sub(a);
      if (b.lengthSq() < 1e-16) continue;
      const x = delta.getX(id),
        y = delta.getY(id),
        z = delta.getZ(id);
      undo.push(id, x, y, z, normal.getX(id), normal.getY(id), normal.getZ(id), normal.getW(id));
      delta.setXYZ(
        id,
        x - m[0] * b.x - m[4] * b.y - m[8] * b.z,
        y - m[1] * b.x - m[5] * b.y - m[9] * b.z,
        z - m[2] * b.x - m[6] * b.y - m[10] * b.z
      );
      const blend = ramp(b.length(), 0, 0.004);
      n.setScalar(0);
      for (let j = 2 * offsets[i]; j < 2 * offsets[i + 1]; j += 2) {
        n.add(
          b
            .fromArray(points, faces[j])
            .sub(a)
            .cross(c.fromArray(points, faces[j + 1]).sub(a))
        );
      }
      n.transformDirection(pelvis);
      const old = normal.getW(id);
      if (old > 0) n.lerp(c.fromBufferAttribute(normal, id), old * (1 - blend)).normalize();
      normal.setXYZW(id, n.x, n.y, n.z, old + (1 - old) * blend);
    }
  }
}

export class CompressionSurface {
  private readonly patches = new Map<string, Patch>();
  private readonly undo: number[] = [];
  private readonly inverse = new Matrix4();
  private readonly thighL = new Vector3();
  private readonly thighR = new Vector3();
  private readonly torso = new Vector3();
  private readonly p = new Vector3();
  private readonly axis = new Vector3();
  private readonly n = new Vector3();
  private readonly center = new Vector3();

  constructor(private geometry: BufferGeometry, private joints: Record<string, Bone>, private rings: SkinRings) {}

  reset(delta: BufferAttribute, normal: BufferAttribute) {
    const { undo } = this;
    const changed = !!undo.length;
    for (let k = undo.length - 8; k >= 0; k -= 8) {
      const id = undo[k];
      delta.setXYZ(id, undo[k + 1], undo[k + 2], undo[k + 3]);
      normal.setXYZW(id, undo[k + 4], undo[k + 5], undo[k + 6], undo[k + 7]);
    }
    if (changed) this.upload(delta, normal);
    undo.length = 0;
    return changed;
  }

  // Patches visit the mesh in vertex order. Coalesce nearby dirty ranges
  // before Three.js sorts them, including the previous pose on release.
  private upload(delta: BufferAttribute, normal: BufferAttribute) {
    const { undo } = this;
    let first = undo[0],
      last = first;
    for (let k = 8; k <= undo.length; k += 8) {
      const next = undo[k];
      if (k === undo.length || next < last || next > last + 8) {
        const count = last - first + 1;
        delta.addUpdateRange(3 * first, 3 * count);
        normal.addUpdateRange(4 * first, 4 * count);
        first = next;
      }
      last = next;
    }
  }

  resolve(read: Reader, delta: BufferAttribute, normal: BufferAttribute, skeleton: Skeleton) {
    const { joints: j, thighL, thighR, torso, axis, n, center, p, undo } = this;
    const pelvis = j.pelvis.matrixWorld;
    thighL.set(0, -1, 0).applyQuaternion(j.hipL.quaternion);
    thighR.set(0, -1, 0).applyQuaternion(j.hipR.quaternion);
    torso.set(0, 1, 0).applyQuaternion(j.lumbar.quaternion);
    const patch = (mode: Mode, side: number) => {
      const key = mode + side;
      if (!this.patches.has(key)) this.patches.set(key, new Patch(this.geometry, skeleton, this.rings, mode, side));
      const field = this.patches.get(key)!;
      field.read(read, delta, this.inverse.copy(pelvis).invert());
      return field;
    };
    for (const side of [1, -1]) {
      // The calf and distal thigh have just been moved apart by the
      // contact solver. Carry this displacement across the lateral edge
      // without closing the flexion crease.
      const bend = side > 0 ? j.kneeL.quaternion : j.kneeR.quaternion;
      const kneeLoad = ramp(2*(bend.x*bend.x + bend.z*bend.z)-1, .39, .57);
      if (kneeLoad) patch('knee',side).write(kneeLoad,pelvis,delta,normal,undo);
      const thigh = side > 0 ? thighL : thighR,
        hip = side > 0 ? j.hipL : j.hipR;
      const outward = side * thigh.x;
      const wide = ramp(outward, 0.59, 0.7);
      const fold = Math.max(
        ramp(thigh.dot(torso), 0.45, 0.625) * (1 - ramp(Math.abs(hip.rotation.y), 0.92, 1.15)),
        wide * ramp(thigh.y, 0.12, 0.22)
      );
      const turn =
        ramp(Math.abs(hip.rotation.y), 1.48, 1.56) * (1 - ramp(outward, 0.24, 0.34)) * ramp(thigh.y, 0.05, 0.27);
      // A moving bisector separates thigh and abdomen. The front of the
      // hip transitions monotonically across the fold instead of welding
      // both layers to the same plane. In abduction protect the gluteal cap.
      if (fold) {
        const field = patch('fold', side);
        n.subVectors(thigh, torso);
        n.x += side * (0.26 - 0.31 * wide);
        n.normalize();
        axis.addVectors(thigh, torso).normalize();
        for (let i = 0; i < field.samples.length; i++) {
          const { x, y, z } = field.samples[i];
          p.fromArray(field.points, i * 3).sub(hip.position);
          const h = p.dot(axis);
          const d = 0.89 - y;
          const u = p.dot(n) - 0.024 - h * 0.01;
          const sign = Math.sign(d),
            near = 1 - ramp(Math.abs(d), 0.012, 0.077);
          const offset = near * (0.21 * d - u) + (1 - near) * sign * pressure(0.003 - sign * u);
          const fade =
            ramp(x, -0.021, 0.017) *
            (1 - ramp(y, 1.24, 1.32)) *
            ramp(y, 0.465, 0.55) *
            ramp(h, -0.018, 0.052) *
            (1 - wide + wide * ramp(z, -0.115, -0.05));
          p.addScaledVector(n, offset * fade)
            .add(hip.position)
            .toArray(field.points, i * 3);
        }
        field.relax(0.64, 51, Math.max(0.0001, wide));
        field.fairPosterior();
        field.limit();
        field.write(fold, pelvis, delta, normal, undo);
      } else if (turn) {
        // External rotation winds the inner-thigh rings into the groin.
        // Untwist the medial strip before limiting strain at its boundary.
        const field = patch('turn', side);
        field.relax(0.72, 22);
        for (let i = 0; i < field.samples.length; i++) {
          const { x, y } = field.samples[i];
          const mix =
            ramp(x, -0.008, 0.007) * (1 - ramp(x, 0.023, 0.073)) * (1 - ramp(Math.abs(y - 0.769), 0.021, 0.064));
          field.points[3 * i] += side * mix * (0.782 - y) * 0.55;
        }
        field.relax(0.55, 8);
        field.limit();
        field.write(turn, pelvis, delta, normal, undo);
      }
    }
    // Inter-thigh sliding plane when the two knees cross in the coronal projection.
    const crossed = ramp(thighR.x - thighL.x, 0.29, 0.45);
    if (crossed) {
      const field = patch('cross', 1);
      n.set(1, 0.58, 0.85).normalize();
      for (let i = 0; i < field.samples.length; i++) {
        const { x, y } = field.samples[i];
        p.fromArray(field.points, i * 3);
        const sign = Math.sign(x);
        const amount = pressure(0.004 - sign * (p.dot(n) + 0.047)) * sign;
        const fade = (1 - ramp(y, 0.793, 0.849)) * ramp(y, 0.475, 0.595) * ramp(Math.abs(x), 0, 0.007);
        p.addScaledVector(n, fade * amount).toArray(field.points, i * 3);
      }
      field.relax(0.63, 24);
      field.write(crossed, pelvis, delta, normal, undo);
    }
    // Crossed ankle on the opposite thigh. Use the nearest point on the
    // shin shaft rather than the visual ankle marker, which can overhang.
    if (thighR.z > 0.55 && thighL.z > 0.75) {
      center.setFromMatrixPosition(j.kneeL.matrixWorld);
      p.setFromMatrixPosition(j.kneeR.matrixWorld).sub(center);
      axis.set(0, -1, 0).transformDirection(j.kneeR.matrixWorld);
      const t = -p.dot(axis);
      n.copy(p).addScaledVector(axis, t);
      const amount = (1 - ramp(n.length(), 0.096, 0.115)) * ramp(t, 0.21, 0.31) * (1 - ramp(t, 0.43, 0.51));
      if (amount) {
        const field = patch('support', 1);
        n.transformDirection(this.inverse);
        center.applyMatrix4(this.inverse);
        for (let i = 0; i < field.samples.length; i++) {
          const { x } = field.samples[i];
          p.fromArray(field.points, i * 3).sub(center);
          const sign = x < 0 ? 1 : -1;
          const fade = 1 - ramp(p.length(), 0.09, 0.143);
          const d = pressure(5 * (0.0005 - sign * (p.dot(n) - 0.055))) / 5;
          p.addScaledVector(n, d * fade * sign)
            .add(center)
            .toArray(field.points, 3 * i);
        }
        field.write(amount, pelvis, delta, normal, undo);
      }
    }
    if (undo.length) this.upload(delta, normal);
    return !!undo.length;
  }
}
