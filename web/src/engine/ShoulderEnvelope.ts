import { Bone, MathUtils, Triangle, Vector3 } from 'three';
import { CreaseAngle } from './CreaseAngle';
import type { ShoulderBinding } from './ShoulderBinding';

const { smoothstep } = MathUtils;
// Superior shoulder-to-arm heights (m), starting at the joint pivot.
const STATION_M = .030;
const UPPER_PROFILE = [.045, .048, .047, .044, .041, .040];

/**
 * Recover the outer deltoid and proximal arm after axillary contact fitting.
 * All offsets address the shoulder's local packed position field, in metres.
 * The rendered skin and the tissue solver both consume these same positions.
 */
export class ShoulderEnvelope {
  private readonly elbow: Bone;
  private flex = 0;
  private readonly wrist: Bone;
  private readonly supportWrist = new Vector3();
  private support = 0;
  private readonly slide: Float64Array;
  private readonly axillary: Float64Array;
  private readonly ring: Float64Array;
  private readonly capFaces: Float64Array;
  // Per row: position offset, neighbour count, bind weight, posed weight,
  // then the position offsets of the adjacent vertices in winding order.
  private readonly cap: Float64Array;
  private readonly front: Float64Array;
  private readonly bends: CreaseAngle;
  private readonly posteriorEdges: Float64Array;
  private readonly heights = new Float64Array(UPPER_PROFILE.length);

  private readonly tri = new Triangle();
  private readonly p = new Vector3();
  private readonly v = new Vector3();
  private readonly pivot = new Vector3();
  private readonly shift = new Vector3();
  private readonly nudge = new Vector3();

  constructor(
    private readonly shoulder: Bone,
    private readonly sign: number,
    binding: ShoulderBinding,
  ) {
    const chest = shoulder.parent!.parent!;
    this.elbow = shoulder.getObjectByName('elbow' + shoulder.name.at(-1)) as Bone;
    this.wrist = chest.getObjectByName(sign > 0 ? 'wristR' : 'wristL') as Bone;
    this.slide = binding.slide;
    this.axillary = binding.axillary;
    this.ring = binding.ring;
    this.capFaces = binding.capFaces;
    this.cap = binding.cap.slice(); // contains a writable per-pose weight
    this.front = binding.front;
    this.posteriorEdges = binding.posteriorEdges;
    this.bends = new CreaseAngle(Array.from(binding.hinges));
  }

  /** A hand resting on the opposite shoulder can move independently of
   * every bone influencing this patch. Invalidate only if pressure changes. */
  get handSupport() {
    const wrist = this.p.setFromMatrixPosition(this.wrist.matrixWorld);
    const center = this.v.setFromMatrixPosition(this.shoulder.matrixWorld);
    return 1 - smoothstep(wrist.distanceTo(center), .16, .21);
  }

  supportChanged() {
    return this.flex !== this.flexion() || this.support !== this.handSupport ||
      (this.support > 0 && !this.supportWrist.equals(this.p.setFromMatrixPosition(this.wrist.matrixWorld)));
  }

  apply(points: Float64Array, center: Vector3, axis: Vector3, lift: number, support: number) {
    this.flex = this.flexion();
    this.support = support;
    if (support) this.supportWrist.setFromMatrixPosition(this.wrist.matrixWorld);
    this.alignArm(points, center, axis, lift);
    this.roundCap(points, center, axis);
    this.coverPivot(points, center, lift);
    if (lift) this.softenFront(points, lift);
    this.shapeAbductedArm(points, center, axis);
    this.softenAxilla(points, axis, support);
    this.balanceShaft(points, center, axis);
    this.balanceRoot(points, center, axis);
    this.bends.solve(points);
    this.limitPosteriorStretch(points);
  }

  // Spread the load over the axillary wall as the arm rises. Keep the
  // correction small under a supported hand to retain palm contact.
  private softenAxilla(points: Float64Array, axis: Vector3, support: number) {
    const { p, v, cap } = this;
    const up = p.set(0, 1, 0).transformDirection(this.shoulder.parent!.parent!.matrixWorld);
    const lift = smoothstep(axis.dot(up), -.22, .56);
    if (!lift && !support) return;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < cap.length; i += 4 + cap[i + 1]) {
        const k = cap[i], count = cap[i + 1], weight = cap[i + 2];
        const w = weight * (support * .045 + lift * .22 * this.axillary[k / 3]);
        if (!w) continue;
        p.setScalar(0);
        for (let j = 0; j < count; j++) p.add(v.fromArray(points, cap[i + 4 + j]));
        v.fromArray(points, k).lerp(p.multiplyScalar(1 / count), w).toArray(points, k);
      }
    }
  }

  /** The crease relaxation can flatten the superior deltoid when the
   * humerus turns out. Rebalance the shoulder-to-shaft profile in the
   * thoracic frame. Neither the camera nor the exercise enters the fit. */
  private shapeAbductedArm(points: Float64Array, center: Vector3, axis: Vector3) {
    const { p, v, nudge: up, shift: across, cap, heights } = this;
    const ribs = this.shoulder.parent!.parent!.matrixWorld;
    const lateral = v.set(this.sign, 0, 0).transformDirection(ribs).dot(axis);
    if (lateral <= .34) return;
    up.set(0, 1, 0).transformDirection(ribs);
    const turn = v.set(0, 0, 1).transformDirection(this.shoulder.matrixWorld).dot(up);
    const gain = smoothstep(lateral, .34, .43) * smoothstep(turn, .56, .76)
      * (1 - smoothstep(Math.abs(axis.dot(up)), .61, .74)) * (1 - this.support);
    if (!gain) return;
    up.addScaledVector(axis, -axis.dot(up)).normalize();
    across.crossVectors(up, axis);
    // A parabolic support function samples the upper contour without
    // switching abruptly between adjacent rings of the irregular mesh.
    heights.fill(-Infinity);
    for (let i = 0; i < cap.length; i += 4 + cap[i + 1]) {
      p.fromArray(points, cap[i]).sub(center);
      const x = p.dot(axis), y = p.dot(up);
      if (y < -.04 || Math.abs(p.dot(across)) > .085) continue;
      for (let j = 0; j < heights.length; j++) {
        const h = x - j * STATION_M;
        heights[j] = Math.max(heights[j], y - 30 * h * h);
      }
    }
    if (!Number.isFinite(heights[0])) return;
    for (let j = 0; j < heights.length; j++) {
      heights[j] = MathUtils.clamp(UPPER_PROFILE[j] - heights[j], -.023, .048);
    }
    for (let i = 0; i < cap.length; i += 4 + cap[i + 1]) {
      const k = cap[i];
      p.fromArray(points, k).sub(center);
      const x = p.dot(axis), y = p.dot(up);
      const w = gain * cap[i + 2] * smoothstep(x, -.080, -.004) * (1 - smoothstep(x, .129, .168))
        * smoothstep(y, -.055, .006) * (1 - smoothstep(Math.abs(p.dot(across)), .038, .086));
      if (!w) continue;
      const t = MathUtils.clamp(x / STATION_M, 0, heights.length - 1);
      const j = Math.min(heights.length - 2, Math.floor(t));
      const offset = MathUtils.lerp(heights[j], heights[j + 1], t - j);
      p.addScaledVector(up, w * offset).add(center).toArray(points, k);
    }
  }

  /** A rolled arm can lose width opposite a projecting deltoid. Measure
   * the radius about the solved shaft, in the ribcage frame, so the
   * exposed side and the compressed side share a smooth correction.
   * Taper out before the elbow, axillary seam and supporting hand. */
  private balanceShaft(points: Float64Array, center: Vector3, axis: Vector3) {
    const { p, v, cap } = this;
    const ribs = this.shoulder.parent!.parent!.matrixWorld;
    const forward = v.set(0, 0, 1).transformDirection(ribs).dot(axis);
    const inward = v.set(-this.sign, 0, 0).transformDirection(ribs).dot(axis);
    const height = v.set(0, 1, 0).transformDirection(ribs).dot(axis);
    const behind = smoothstep(-forward, .21, .54) * smoothstep(height, -.26, -.04)
      * (1 - smoothstep(-inward, .33, .44));
    const across = smoothstep(forward, .23, .56) * smoothstep(inward, .04, .23);
    if ((!behind && !across) || this.support === 1) return;
    for (let i = 0; i < cap.length; i += 4 + cap[i + 1]) {
      const k = cap[i], h = p.fromArray(points, k).sub(center).dot(axis);
      const fade = cap[i + 2] * smoothstep(h, 0, .038) * (1 - smoothstep(h, .112, .161));
      if (!fade) continue;
      const radial = v.copy(p).addScaledVector(axis, -h);
      const radius = radial.length();
      const loss = Math.min(radius * .56, .013, Math.max(0, .048 - radius));
      const excess = (1 - smoothstep(radius, .072, .100)) * Math.max(0, radius - .056);
      const relief = behind * (.90 * loss - .76 * excess) + across * (.37 * loss - .33 * excess);
      p.addScaledVector(radial, (1 - this.support) * fade * relief / Math.max(radius, 1e-6))
        .add(center).toArray(points, k);
    }
  }


  // Overhead external rotation and wide abduction can squeeze the root
  // of the deltoid, even with a normal shaft diameter further down the
  // humerus. Restore its proximal cross section in the thoracic frame.
  private balanceRoot(points: Float64Array, center: Vector3, axis: Vector3) {
    if (this.support === 1) return;
    const { p, v, shift, slide } = this;
    const ribs = this.shoulder.parent!.parent!.matrixWorld;
    const lateral = v.set(this.sign, 0, 0).transformDirection(ribs).dot(axis);
    if (lateral <= .12) return;
    const up = v.set(0, 1, 0).transformDirection(ribs);
    const height = up.dot(axis);
    const turn = shift.set(0, 0, 1).transformDirection(this.shoulder.matrixWorld);
    const roll = turn.dot(up);
    const forward = v.set(0, 0, 1).transformDirection(ribs);
    const rear = -forward.dot(axis);
    const high = smoothstep(height, .18, .56) * smoothstep(lateral, .12, .265) *
      smoothstep(rear, .005, .30) * smoothstep(turn.dot(forward), .12, .38);
    const wide = smoothstep(lateral, .81, .95) * smoothstep(height, -.12, .14) *
      smoothstep(rear, 0, .14) * smoothstep(roll, .93, .97);
    const blend = (.36 * high + .34 * wide) * (1 - this.support);
    if (!blend) return;
    for (let i = 0; i < slide.length; ++i) {
      if (!slide[i]) continue;
      const k = 3 * i;
      p.fromArray(points, k).sub(center);
      const h = p.dot(axis);
      const fade = smoothstep(h, -.083, -.002) * (1 - smoothstep(h, .014, .094));
      if (!fade) continue;
      const radial = v.copy(p).addScaledVector(axis, -h);
      const weight = blend * slide[i] * fade * (1 - smoothstep(radial.length(), .028, .086));
      if (weight) p.addScaledVector(radial, weight).add(center).toArray(points, k);
    }
  }

  /** Ease the last 0.01 of the allowed stretch ratio towards 3. The
   * correction starts with zero slope and preserves the edge midpoint. */
  private limitPosteriorStretch(points: Float64Array) {
    const { posteriorEdges: edges, p, v, shift } = this;
    for (let i = 0; i < edges.length; i += 3) {
      const a = edges[i], b = edges[i + 1], rest = edges[i + 2];
      shift.subVectors(v.fromArray(points, b), p.fromArray(points, a));
      const squared = shift.lengthSq();
      if (squared <= (2.99 * rest) ** 2) continue;
      const length = Math.sqrt(squared), excess = length - 2.99 * rest;
      shift.multiplyScalar(.5 * excess * excess / ((excess + .01 * rest) * length));
      p.add(shift).toArray(points, a);
      v.sub(shift).toArray(points, b);
    }
  }

  private flexion() {
    const { x, z } = this.elbow.quaternion;
    // Hinge flexion from 90 to 120 degrees, independent of pronation.
    return smoothstep(2 * (x*x + z*z) - 1, 0, .5);
  }

  /** In a forward reach with the forearm folded back, the outer deltoid
   * can form a second corner above the elbow. Fit a rounded proximal end
   * about the humeral axis, then even out only the exposed part of it.
   * Keep the medial axillary fold and the opposite hand contact intact. */
  private roundCap(points: Float64Array, center: Vector3, axis: Vector3) {
    if (!this.flex || this.support === 1) return;
    const chest = this.shoulder.parent!.parent!.matrixWorld;
    const { shift: outside, nudge: up, p, v, cap } = this;
    up.set(0, 1, 0).transformDirection(chest);
    const forward = v.set(0, 0, 1).transformDirection(chest);
    const gain = smoothstep(-axis.dot(up), .46, .67) * (1 - this.support)
      * smoothstep(axis.dot(forward), .18, .46) * this.flex;
    if (!gain) return;
    outside.set(this.sign, 0, 0).transformDirection(chest);
    outside.addScaledVector(axis, -outside.dot(axis)).normalize();
    for (let i = 0; i < cap.length; i += 4 + cap[i + 1]) {
      const k = cap[i], h = p.fromArray(points, k).sub(center).dot(axis);
      const side = smoothstep(p.dot(outside), -.027, .028);
      const weight = cap[i + 2] * gain * side * (1 - smoothstep(h, .065, .145));
      cap[i + 3] = weight;
      if (!weight) continue;
      v.copy(p).addScaledVector(axis, -Math.max(.026, h));
      const radius = v.length(), ideal = .058;
      const blend = smoothstep(radius, .018, .036) * (1 - smoothstep(radius, .067, .105));
      p.addScaledVector(v, .69 * weight * blend * (ideal - radius) / Math.max(radius, 1e-6))
        .add(center).toArray(points, k);
    }
    for (let pass = 0; pass < 5; pass++) {
      for (let i = 0; i < cap.length; i += 4 + cap[i + 1]) {
        const k = cap[i], count = cap[i + 1], weight = cap[i + 3];
        if (!weight) continue;
        p.setScalar(0);
        for (let j = 0; j < count; j++) p.add(v.fromArray(points, cap[i + 4 + j]));
        p.multiplyScalar(1 / count);
        v.fromArray(points, k).lerp(p, weight * .51).toArray(points, k);
      }
    }
  }

  private alignArm(points: Float64Array, center: Vector3, axis: Vector3, lift: number) {
    const { shift, p, ring, slide } = this;
    shift.setScalar(0);
    for (const i of ring) shift.add(p.fromArray(points, i));
    shift.multiplyScalar(1 / ring.length).sub(center);
    shift.addScaledVector(axis, -shift.dot(axis));
    const offset = shift.length();
    // Preserve a small natural eccentricity. Share large translations with
    // the chest rather than moving the joint or shortening the humerus.
    shift.multiplyScalar(-(1 - lift) * Math.max(0, Math.min(.022, offset - .006) / Math.max(offset, 1e-6)));
    const bulge = .023 + .040 * lift + .086 * this.support;
    const raisedFade = 1 - smoothstep(lift, .99, 1);
    for (let i = 0; i < slide.length; i++) {
      const k = 3 * i;
      p.fromArray(points, k).sub(center);
      const h = p.dot(axis);
      const radiusSq = p.lengthSq() - h * h;
      const zone = (1 - smoothstep(radiusSq, .007, .021)) * smoothstep(h, -.02, .070)
        * (1 - smoothstep(h, .11, .175));
      const radial = zone * slide[i] * bulge * raisedFade;
      p.multiplyScalar(1 + radial).addScaledVector(axis, -radial * h)
        .addScaledVector(shift, zone * slide[i]).add(center).toArray(points, k);
    }
  }

  private coverPivot(points: Float64Array, center: Vector3, lift: number) {
    const { capFaces, tri, nudge, pivot, p, slide, support } = this;
    // During elevation two neighbouring faces can trade places as the
    // closest face. Blend their normals over a 2 mm band to avoid a pop.
    const blend = smoothstep(lift, 0, .105) * (1 - smoothstep(lift, .48, .65)) * (1 - support);
    let best = Infinity;
    const normal = this.v.setScalar(0);
    nudge.setScalar(0);
    for (let q = 0; q < capFaces.length; q += 3) {
      tri.a.fromArray(points, capFaces[q]);
      tri.b.fromArray(points, capFaces[q + 1]);
      tri.c.fromArray(points, capFaces[q + 2]);
      tri.closestPointToPoint(center, p);
      const ds = p.distanceToSquared(center);
      if (ds <= .018 ** 2 && blend) {
        normal.addScaledVector(tri.getNormal(this.shift), Math.exp(-ds / .000004));
      }
      if (ds < best) {
        best = ds;
        pivot.copy(p);
        tri.getNormal(nudge);
      }
    }
    // Signed clearance also handles a pivot outside the relaxed skin.
    // Distribute the correction over a curved patch, preserving the crease.
    p.copy(pivot).sub(center);
    const depth = (nudge.dot(p) < 0 ? -1 : 1) * Math.sqrt(best);
    const clearance = .017;
    if (depth >= clearance) return;
    if (best > 1e-12) nudge.copy(p).multiplyScalar(1 / depth);
    if (blend && depth > -.012) {
      nudge.lerp(normal.normalize(), blend * smoothstep(depth, -.012, -.005)).normalize();
      pivot.copy(center).addScaledVector(nudge, depth);
    }
    nudge.multiplyScalar(clearance - depth);

    const lateral = this.shift, up = this.v, anterior = tri.a;
    let riseWithHand = 0, floor = 0, roll = 0, transfer = 0;
    if (support) {
      const clavicle = this.shoulder.parent!.matrixWorld;
      lateral.set(this.sign, 0, 0).transformDirection(clavicle);
      anterior.set(0, 0, 1).transformDirection(clavicle);
      up.set(0, 1, 0).transformDirection(clavicle);
      // During side flexion the supporting wrist rises and the heel of
      // the oblique palm rolls medially. Track this in clavicle space
      // and smoothly release up to 23 mm of local tissue compression.
      const wristY = p.subVectors(this.supportWrist, center).dot(up);
      // Load moves from the lateral cap onto the clavicle beneath the
      // palm, then releases as the hand rises off the contact plane.
      transfer = 1 - smoothstep(wristY, .066, .070);
      roll = 1 - smoothstep(wristY, .063, .067);
      const travel = (wristY - .0735) * 2.17;
      riseWithHand = .5 * (.023 + Math.hypot(travel, .0004) - Math.hypot(travel - .023, .0004));
      // Use the wrist's lateral travel to unload the shoulder as the
      // heel of the palm rolls away from the clavicle.
      const travelAcross = Math.abs(lateral.dot(this.supportWrist) - lateral.dot(center));
      floor = -.012 - .004 * smoothstep(riseWithHand, 0, .023)
        - .0035 * smoothstep(wristY, .069, .073) * (1 - smoothstep(wristY, .074, .081))
        + .003 * smoothstep(travelAcross, .036, .044) * (1 - smoothstep(riseWithHand, 0, .008));
    }
    for (let i = 0; i < slide.length; i++) {
      const k = 3 * i;
      p.fromArray(points, k);
      const gain = Math.exp(-220 * p.distanceToSquared(pivot));
      if (support) {
        // Under the palm, displace tissue laterally and compress the medial
        // surface against a compliant, sloping contact plane in clavicle space.
        p.addScaledVector(lateral, .035 * support * gain * slide[i]);
        const x = lateral.dot(p) - lateral.dot(center);
        const y = up.dot(p) - up.dot(center);
        const rise = .025 * gain * slide[i];
        const offset = .0105 + .002 * transfer + 1.02 * x;
        const limit = .5 * (offset + floor + Math.hypot(offset-floor,.003)) + riseWithHand;
        const excess = y + rise - limit;
        const pressure = .5 * (excess + Math.sqrt(excess * excess + .000012));
        // As the wrist rolls down, carry a portion of the load across
        // the crest. Keep the posterior thumb contact out of this band.
        const fore = anterior.dot(p) - anterior.dot(center);
        const load = roll * smoothstep(fore, -.023, -.005) * smoothstep(x, -.081, -.039)
          * smoothstep(y + rise, -.040, .001);
        const release = load * (.013 - .017 * smoothstep(x, -.021, .003));
        p.addScaledVector(up, support * (rise - pressure * smoothstep(x, -.120, -.042) + release));
      }
      p.addScaledVector(nudge, (1 - support) * gain * slide[i]).toArray(points, k);
    }
  }

  // Raised shoulders compress the long anterior triangles. Relax just this
  // strip before the angular constraint, leaving the lateral volume intact.
  private softenFront(points: Float64Array, lift: number) {
    const { front, p, v } = this;
    for (let pass = 0; pass < 4; pass++) {
      for (let j = 0; j < front.length;) {
        const index = front[j++], weight = front[j++], count = front[j++];
        p.setScalar(0);
        for (let k = 0; k < count; k++) p.add(v.fromArray(points, front[j++]));
        p.multiplyScalar(1 / count);
        v.fromArray(points, index).lerp(p, weight * .6 * lift).toArray(points, index);
      }
    }
  }
}
