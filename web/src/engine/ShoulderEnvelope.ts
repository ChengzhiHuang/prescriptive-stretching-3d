import { Bone, BufferGeometry, MathUtils, Triangle, Vector3 } from 'three';
import type { SkinRings } from './AnatomicalWindow';

const { smoothstep } = MathUtils;
// Superior shoulder-to-arm heights (m), starting at the joint pivot.
const STATION_M = .030;
const UPPER_PROFILE = [.045, .048, .047, .044, .041, .040];
const BEND = MathUtils.degToRad(48);
const COS_SQUARED = Math.cos(BEND) ** 2;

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
  private readonly slide: number[] = [];
  private readonly ring: number[] = [];
  private readonly capFaces: number[] = [];
  // Per row: position offset, neighbour count, bind weight, posed weight,
  // then the position offsets of the adjacent vertices in winding order.
  private readonly cap: number[] = [];
  private readonly front: number[] = [];
  private readonly hinges: number[] = [];
  private readonly posteriorEdges: number[] = [];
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
    geometry: BufferGeometry,
    vertices: number[],
    rings: SkinRings,
  ) {
    const chest = shoulder.parent!.parent!;
    this.elbow = shoulder.getObjectByName('elbow' + shoulder.name.at(-1)) as Bone;
    this.wrist = chest.getObjectByName(sign > 0 ? 'wristR' : 'wristL') as Bone;
    const { position } = geometry.attributes;
    const local = new Int32Array(position.count).fill(-1);
    vertices.forEach((id, i) => local[id] = i);

    for (const id of vertices) {
      const x = sign * position.getX(id), y = position.getY(id), z = position.getZ(id);
      // Move the facing chest wall along with the arm. A narrow band across
      // the compressed pectoral sheet can turn its triangles inside out.
      this.slide.push(smoothstep(x, .033, .142) * smoothstep(y, 1.18, 1.275) * (1 - smoothstep(y, 1.448, 1.473)));
      const shape = smoothstep(x, .12, .176) * smoothstep(y, 1.208, 1.253);
      if (shape) {
        const index = this.cap.length;
        this.cap.push(3 * local[id], 0, shape, 0);
        for (let j = rings.offsets[id]; j < rings.offsets[id + 1]; j += 2) {
          const other = local[rings.ids[j]];
          if (other >= 0) this.cap.push(3 * other);
        }
        const n = this.cap.length - index - 4;
        if (n) this.cap[index + 1] = n;
        else this.cap.length = index;
      }
      const weight = smoothstep(x, .15, .2) * smoothstep(y, 1.298, 1.344)
        * (1 - smoothstep(y, 1.383, 1.438)) * smoothstep(z, -.012, .042);
      if (!weight) continue;
      const row = this.front.length;
      this.front.push(3 * local[id], weight, 0);
      for (let j = rings.offsets[id]; j < rings.offsets[id + 1]; j += 2) {
        const other = local[rings.ids[j]];
        if (other >= 0) this.front.push(3 * other);
      }
      const count = this.front.length - row - 3;
      if (count) this.front[row + 2] = count;
      else this.front.length = row;
    }

    // Pair oriented half-edges on the exposed cap, excluding the natural
    // crease on the inside of the axilla. Keep winding order for the normals.
    const links = new Map<number, number>();
    const indices = geometry.index!.array;
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      if (local[a] < 0 || local[b] < 0 || local[c] < 0) continue;
      for (let j = 0; j < 3; j++) {
        const l = indices[i + j], r = indices[i + (j + 1) % 3], tip = indices[i + (j + 2) % 3];
        const x = sign * (position.getX(l) + position.getX(r)) / 2;
        const y = (position.getY(l) + position.getY(r)) / 2;
        const z = (position.getZ(l) + position.getZ(r)) / 2;
        // The posterior axillary fold spans the boundary between the moving
        // upper arm and the chest. Store one copy of each edge in that band.
        if (l < r && x > .11 && x < .20 && y > 1.24 && y < 1.36 && z < .01) {
          const rest = this.p.fromBufferAttribute(position, l).distanceTo(this.v.fromBufferAttribute(position, r));
          this.posteriorEdges.push(3 * local[l], 3 * local[r], rest);
        }
        const anterior = x > .17 && y > 1.298 && z > .02;
        if (x < .161 || y < 1.25 || (y < 1.40 && x < .189 && !anterior)) continue;
        const wing = links.get(local[r] + local[l] * vertices.length);
        if (wing === undefined) links.set(local[l] + local[r] * vertices.length, local[tip]);
        else this.hinges.push(3 * local[l], 3 * local[r], 3 * local[tip], 3 * wing);
      }
      const x = (position.getX(a) + position.getX(b) + position.getX(c)) / 3;
      const y = (position.getY(a) + position.getY(b) + position.getY(c)) / 3;
      if (sign * x > .117 && y > 1.302) this.capFaces.push(3 * local[a], 3 * local[b], 3 * local[c]);
    }

    // Sample an ellipse at the bind mesh's deltoid insertion. Equal angular
    // spacing avoids bias toward the densely triangulated inner arm.
    const samples = 28;
    for (let j = 0; j < samples; j++) {
      const angle = 2 * Math.PI * j / samples;
      this.p.set(sign * (.204 + .043 * Math.cos(angle)), 1.301, .05 * Math.sin(angle));
      let min = Infinity, best = 0;
      for (let i = 0; i < vertices.length; i++) {
        const d = this.v.fromBufferAttribute(position, vertices[i]).distanceToSquared(this.p);
        if (d < min) { min = d; best = i; }
      }
      this.ring.push(3 * best);
    }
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
    this.limitBends(points);
    this.limitPosteriorStretch(points);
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

    const lateral = this.shift, up = this.v;
    let riseWithHand = 0;
    if (support) {
      const clavicle = this.shoulder.parent!.matrixWorld;
      lateral.set(this.sign, 0, 0).transformDirection(clavicle);
      up.set(0, 1, 0).transformDirection(clavicle);
      // During side flexion the supporting wrist rises and the heel of
      // the oblique palm rolls medially. Track this in clavicle space
      // and smoothly release up to 23 mm of local tissue compression.
      const wristY = p.subVectors(this.supportWrist, center).dot(up);
      const travel = (wristY - .0735) * 2.17;
      riseWithHand = .5 * (.023 + Math.hypot(travel, .0004) - Math.hypot(travel - .023, .0004));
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
        const rise = .026 * gain * slide[i];
        const limit = Math.max(-.016, .012 + 1.09 * x) + riseWithHand;
        const excess = y + rise - limit;
        const pressure = .5 * (excess + Math.sqrt(excess * excess + .000012));
        p.addScaledVector(up, support * (rise - pressure * smoothstep(x, -.095, -.057)));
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

  /** Project a dihedral-angle constraint at each over-bent edge. The four
   * gradients sum to zero, so this step does not translate the patch.
   * Edges below the bend limit skip the trigonometric evaluation. */
  private limitBends(points: Float64Array) {
    const { hinges, tri: { a, b, c }, pivot: d, p: edge, v: gradB, shift: gradC, nudge: gradD } = this;
    for (let pass = 0; pass < 15; pass++) {
      let changed = false;
      for (let j = 0; j < hinges.length; j += 4) {
        const ia = hinges[j], ib = hinges[j + 1], ic = hinges[j + 2], id = hinges[j + 3];
        a.fromArray(points, ia);
        b.fromArray(points, ib);
        c.fromArray(points, ic);
        d.fromArray(points, id);
        edge.subVectors(b, a);
        gradC.subVectors(c, a).cross(edge);
        gradD.subVectors(a, d).cross(edge);
        const dot = gradC.dot(gradD);
        if (dot >= 0 && dot * dot > COS_SQUARED * gradC.lengthSq() * gradD.lengthSq()) continue;
        const h = gradC.length(), k = gradD.length();
        if (!h || !k) continue;
        const angle = Math.acos(MathUtils.clamp(dot / (h * k), -1, 1));
        const length = edge.length();
        const x = gradB.subVectors(c, a).dot(edge) / (length * length);
        const y = gradB.subVectors(d, a).dot(edge) / (length * length);
        const sign = gradB.dot(gradC) < 0 ? -1 : 1;
        gradC.multiplyScalar(length / (h * h));
        gradD.multiplyScalar(length / (k * k));
        // The edge vector is no longer needed. Reuse its storage for gradA.
        const gradA = edge.copy(gradC).multiplyScalar(x - 1).addScaledVector(gradD, y - 1);
        gradB.copy(gradC).multiplyScalar(-x).addScaledVector(gradD, -y);
        const denom = gradC.lengthSq() + gradD.lengthSq() + gradA.lengthSq() + gradB.lengthSq();
        const step = -sign * .86 * (angle - BEND) / denom;
        a.addScaledVector(gradA, step).toArray(points, ia);
        b.addScaledVector(gradB, step).toArray(points, ib);
        c.addScaledVector(gradC, step).toArray(points, ic);
        d.addScaledVector(gradD, step).toArray(points, id);
        if (angle > BEND + .014) changed = true;
      }
      if (!changed) break;
    }
  }
}
