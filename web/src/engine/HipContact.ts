import { Bone, MathUtils, Matrix3, Matrix4, Quaternion, SkinnedMesh, Vector3 } from 'three';
import { hipSwing } from './HipSwing';

const ramp = MathUtils.smoothstep;
const Y = new Vector3(0, 1, 0);

interface Sample {
  offset: number;
  rest: Vector3;
  thigh: number;
  fold: number;
  release: number;
  cap: number;
  swing: number;
}

interface Leg {
  hip: Bone;
  helper: Bone;
  samples: Sample[];
  edges: { a: number; b: number; limit: number }[];
  strength: number;
}

/** The proximal thigh turns less than the knee during strong external
 * rotation. Split the twist along the thigh, preserving the seated gluteal
 * arc. Work in pelvis space without moving the leg bones or contact targets. */
export class HipContact {
  private readonly legs: Leg[];
  private readonly frame = new Matrix3();
  private readonly correction = new Quaternion();
  private readonly turn = new Quaternion();
  private readonly p = new Vector3();
  private readonly q = new Vector3();
  private readonly delta = new Vector3();

  constructor(mesh: SkinnedMesh, hips: Bone[], vertices: number[], active: number, offsets: number[], neighbors: number[]) {
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    const { bones, boneInverses } = mesh.skeleton;
    this.legs = hips.map(hip => {
      const joint = bones.indexOf(hip);
      const helper = hip.parent!.getObjectByName('hipFold' + hip.name.at(-1)) as Bone;
      const auxiliary = bones.indexOf(helper);
      const samples: Sample[] = [];
      const edges: Leg['edges'] = [];
      const center = new Vector3().setFromMatrixPosition(new Matrix4().copy(boneInverses[joint]).invert());
      for (let i = 0; i < active; ++i) {
        const id = vertices[i];
        const rest = this.p.fromBufferAttribute(position, id);
        const { x, y, z } = rest;
        const onSide = x * center.x > 0;
        // The two ramps meet the unmodified thigh and iliac crest with
        // zero derivative. Keep the unmodified joint weights elsewhere.
        const release = ramp(y, .62, .787) * (1 - ramp(y, .886, .96));
        let thigh = 0, fold = 0;
        if (release) for (let k = 0; k < 4; k++) {
          const index = skinIndex.getComponent(id, k);
          if (index === joint) thigh += skinWeight.getComponent(id, k);
          if (index === auxiliary) fold += skinWeight.getComponent(id, k);
        }
        const cap = onSide ? ramp(Math.abs(x), .008, .075) * (1 - ramp(Math.abs(y - center.y), .055, .193))
          * (1 - ramp(z, -.06, .038)) : 0;
        if (cap || thigh || fold) {
          samples.push({ offset: 3 * i, rest: rest.clone().sub(center), thigh, fold, release, cap,
            swing: ramp(center.y - y, -.12, .16) });
        }
        if (!onSide || y > .85) continue;
        for (let k = offsets[i]; k < offsets[i + 1]; k++) {
          const j = neighbors[k] / 3;
          if (j <= i || j >= active || position.getY(vertices[j]) > .85) continue;
          const length = rest.distanceTo(this.q.fromBufferAttribute(position, vertices[j]));
          edges.push({ a: 3 * i, b: 3 * j, limit: 2.6 * length });
        }
      }
      edges.sort((a, b) => b.limit - a.limit);
      return { hip, helper, samples, edges, strength: 0 };
    });
  }

  fit(points: Float64Array) {
    const { p, q, turn, correction, delta } = this;
    for (const leg of this.legs) {
      const { hip, helper } = leg;
      const pelvis = hip.parent!.matrixWorld;
      this.frame.setFromMatrix4(pelvis);
      // The rig uses XZY. The last rotation is about the femoral shaft.
      const twist = hip.rotation.y;
      leg.strength = ramp(Math.abs(twist), .5, 1.25);
      const bend = ramp(1 - hip.quaternion.w ** 2, .59, .89);
      if (!leg.strength && !bend) continue;
      for (const { offset, rest, thigh, fold, release, cap, swing } of leg.samples) {
        const angle = -twist * leg.strength * release;
        if (angle && (thigh || fold)) {
          // Replace only the contributions of hip and hipFold. All other
          // skinning, including lumbar side bends, remains intact.
          correction.setFromAxisAngle(Y, angle).premultiply(hip.quaternion);
          delta.copy(rest).applyQuaternion(correction)
            .sub(p.copy(rest).applyQuaternion(hip.quaternion)).multiplyScalar(thigh);
          if (fold) {
            hipSwing(correction, .5, turn);
            q.copy(rest).applyQuaternion(turn).sub(p.copy(rest).applyQuaternion(helper.quaternion));
            delta.addScaledVector(q, fold);
          }
          delta.applyMatrix3(this.frame);
          points[offset] += delta.x;
          points[offset + 1] += delta.y;
          points[offset + 2] += delta.z;
        }
        if (cap && bend) {
          // The posterior surface wraps around the femoral head. Retaining
          // some external rotation keeps the loaded seat surface broad.
          correction.setFromAxisAngle(Y, .52 * angle).premultiply(hip.quaternion);
          hipSwing(correction, swing, turn);
          p.copy(rest).applyQuaternion(turn).add(hip.position).applyMatrix4(pelvis);
          q.fromArray(points, offset).lerp(p, cap * bend).toArray(points, offset);
        }
      }
    }
  }

  /** Bound residual strain at the twist falloff after smoothing. Only pairs
   * with two active endpoints can move. Never shift the boundary ring. */
  limitStretch(points: Float64Array) {
    const { p, q, delta } = this;
    for (const { strength, edges } of this.legs) {
      if (!strength) continue;
      for (let pass = 0; pass < 3; pass++) {
        for (const { a, b, limit } of edges) {
          p.fromArray(points, a);
          q.fromArray(points, b);
          const d2 = delta.subVectors(p, q).lengthSq();
          if (d2 <= limit * limit) continue;
          const pull = .5 * strength * (1 - limit / Math.sqrt(d2));
          p.addScaledVector(delta, -pull).toArray(points, a);
          q.addScaledVector(delta, pull).toArray(points, b);
        }
      }
    }
  }
}
