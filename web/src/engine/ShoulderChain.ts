import { Bone, BufferGeometry, MathUtils, Matrix4, Quaternion, SkinnedMesh, Vector3 } from 'three';
import type { SkinRings } from './AnatomicalWindow';
import { ShoulderEnvelope } from './ShoulderEnvelope';

const { smoothstep, degToRad } = MathUtils;
const UP = new Vector3(0, 1, 0);

/** Store twice the dual part t*q/2. The factor of two then cancels when
 * extracting the blended translation. Bone transforms must be rigid. */
class RigidTransform {
  readonly matrix = new Matrix4();
  readonly real = new Quaternion();
  readonly dual = new Quaternion();

  setTranslation() {
    const t = this.matrix.elements;
    this.dual.set(t[12], t[13], t[14], 0).multiply(this.real);
  }
}

/**
 * A skin-only shoulder guide and an upper-arm twist chain. The solved joint
 * centers, arm direction, elbow, hands and contact constraints stay intact.
 * Operate in the same posed space as Three's skinning shader. The renderer
 * and CPU queries both use the final displacement from linear skinning.
 */
export class ShoulderChain {
  readonly vertices: number[] = [];
  readonly relaxation: number[] = [];
  readonly blend: number[] = [];
  readonly distancePower: number[] = [];

  private readonly sign: number;
  private readonly scapula: Bone;
  private readonly orientation = new Quaternion();
  private readonly swing = new Quaternion();
  private readonly cap = new Quaternion();
  private readonly real = new Quaternion();
  private readonly dual = new Quaternion();
  private readonly center = new Vector3();
  private readonly orientationAxis = new Vector3();
  private readonly direction = new Vector3();
  private readonly ribInverse = new Matrix4();
  private readonly pressure = new Vector3();
  private readonly wallNormal = new Vector3();
  private readonly acrossArm = new Vector3();
  private readonly wallFade: number[] = [];
  readonly envelope: ShoulderEnvelope;
  private readonly outer: number[] = [];
  private readonly baseMask: number[] = [];
  private support = 0;
  private readonly armFade: number[] = [];
  private readonly p = new Vector3();
  private readonly linear = new Vector3();
  private readonly weighted = new Vector3();
  private readonly transforms: RigidTransform[] = [];
  private readonly participation: number[] = [];
  private readonly axilla: number[] = [];
  private roll = 0;
  private lift = 0;

  constructor(private readonly shoulder: Bone, geometry: BufferGeometry, rings: SkinRings) {
    this.sign = shoulder.name.endsWith('R') ? -1 : 1;
    this.scapula = shoulder.parent!.getObjectByName('scapula' + shoulder.name.at(-1)) as Bone;
    const { position } = geometry.attributes;
    const occupied = new Set<number>();
    for (const { vertices } of geometry.userData.folds ?? []) {
      for (let i = 0; i < vertices.length; i += 2) occupied.add(vertices[i]);
    }
    // The lower boundary is above the elbow's most proximal corrective.
    // Include the two opposing axillary walls, even when the arm is down.
    for (let i = 0; i < position.count; i++) {
      const x = this.sign * position.getX(i), y = position.getY(i);
      const weight = smoothstep(x, .06, .12) * smoothstep(y, 1.233, 1.27) * (1 - smoothstep(y, 1.444, 1.475));
      // For a cross-body reach also include the opposing chest wall.
      // Leave the elbow's corrective and both support points independent.
      const chest = x > .004 && x < .151 && y > 1.10 && y < 1.46 && !occupied.has(i);
      if (!weight && !chest) continue;
      const medial = 1 - smoothstep(x, .099, .16);
      this.wallFade.push(smoothstep(x, .004, .059) * smoothstep(y, 1.10, 1.175) *
        (1 - smoothstep(y, 1.305 + .071 * medial, 1.39 + .06 * medial)));
      this.armFade.push(smoothstep(y, 1.233, 1.27));
      this.vertices.push(i);
      this.blend.push(weight);
      this.outer.push(smoothstep(x, .145, .205));
      this.relaxation.push(0);
      this.baseMask.push(smoothstep(x, .065, .123) * smoothstep(y, 1.25, 1.34) * (1 - smoothstep(y, 1.438, 1.475)));
      // At the posterior acromion the mesh has long, narrow triangles.
      // Equal weighting across their diagonals avoids a sharp ridge. Keep
      // length weighting on the fine axillary folds to preserve the crease.
      const rear = smoothstep(y, 1.375, 1.425) * (1 - smoothstep(position.getZ(i), .015, .035));
      this.distancePower.push(-1.75 * (1 - rear));
      this.axilla.push(smoothstep(1.41 - y, 0, .095));
    }
    this.envelope = new ShoulderEnvelope(shoulder, this.sign, geometry, this.vertices, rings);
  }

  private solveCap() {
    const { shoulder, direction, sign, cap, swing } = this;
    const q = shoulder.quaternion;
    this.orientationAxis.setFromMatrixColumn(shoulder.parent!.parent!.matrixWorld,0);
    this.center.setFromMatrixPosition(shoulder.matrixWorld);
    this.orientation.setFromRotationMatrix(shoulder.parent!.matrixWorld);
    direction.set(0, -1, 0).applyQuaternion(q);
    this.lift = smoothstep(direction.y, -.25, .2);
    this.roll = 0;
    if (this.lift) {
      // Use the raised axis as the pole at overhead extension. Swing is
      // nonsingular there even when flexion crosses 180 degrees. Unwrap the
      // twist on the same anatomical side despite quaternion sign changes.
      swing.setFromUnitVectors(UP, direction).multiply(cap.set(0, 0, sign, 0));
      const offset = this.real.copy(swing).invert().multiply(q);
      let angle = 2 * Math.atan2(offset.y, offset.w);
      if (angle * sign < -.7) angle += sign * 2 * Math.PI;
      if (angle * sign > 2 * Math.PI - .7) angle -= sign * 2 * Math.PI;
      // Roll the cap in a stable intermediate plane. Restore the residual
      // rotation along the humerus after fitting the shoulder girdle.
      const plane = sign * degToRad(120) + .48 * this.scapula.quaternion.z;
      const extension = smoothstep(-direction.z, .3, .9);
      this.roll = (angle - plane) * this.lift * (1 - .65 * extension);
      cap.setFromAxisAngle(UP, angle - this.roll).premultiply(swing);
    } else {
      cap.copy(q);
    }
    if (this.lift < 1) {
      // Near the side of the ribcage the lower pole is well conditioned.
      // Move most of the axial turn out of the armpit and into the shaft.
      const twist = 2 * Math.atan2(q.w < 0 ? -q.y : q.y, Math.abs(q.w));
      const residual = .85 * (1 - this.lift) * twist;
      cap.multiply(this.real.setFromAxisAngle(UP, -residual));
      this.roll += residual;
    }
    // Use a single hemisphere about the forward/outward mid-swing across
    // both charts. Choosing by w would flip the dual blend above 180°.
    if (cap.w + .5 * (sign * cap.z - cap.x) < 0) cap.set(-cap.x, -cap.y, -cap.z, -cap.w);
    const lowered = 1 - smoothstep(direction.y, -.35, -.10);
    this.direction.applyQuaternion(this.orientation);
    cap.premultiply(this.orientation);

    // Estimate compression from the proximal humerus in ribcage space.
    // The envelope widens over the pectoral wall. Split pressure between
    // the two skin sheets without translating the shoulder or elbow.
    this.pressure.setScalar(0);
    if (lowered) {
      const ribs = shoulder.parent!.parent!.matrixWorld;
      const mid = this.p.copy(this.center).addScaledVector(direction, .08)
        .applyMatrix4(this.ribInverse.copy(ribs).invert());
      const x = mid.x / (.19 + .065 * smoothstep(mid.z, .025, .10));
      const z = (mid.z - .020) / .20;
      const depth = MathUtils.clamp(.2185 * (1 - Math.hypot(x, z)), 0, .05);
      this.pressure.set(x, 0, 1.25 * z).transformDirection(ribs).multiplyScalar(depth * lowered);
    }
  }

  fit(mesh: SkinnedMesh, fitted: Float64Array) {
    this.solveCap();
    this.support = this.envelope.handSupport;
    const { bones, boneInverses } = mesh.skeleton;
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    const { transforms, p, linear, weighted, real, dual } = this;
    const arm = bones.indexOf(this.shoulder);
    for (let j = 0; j < bones.length; j++) {
      const transform = transforms[j] ??= new RigidTransform();
      const q = transform.real;
      if (j === arm) {
        q.copy(this.cap);
        transform.matrix.makeRotationFromQuaternion(q).setPosition(this.center).multiply(boneInverses[j]);
      } else {
        transform.matrix.multiplyMatrices(bones[j].matrixWorld, boneInverses[j]);
        q.setFromRotationMatrix(transform.matrix);
        if (q.dot(this.orientation) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
      }
      transform.setTranslation();
    }

    for (let i = 0; i < this.vertices.length; i++) {
      // Keep the exposed cap full when the arm is low. In a raised arm or
      // under the opposite palm, preserve the stronger contact relaxation.
      this.relaxation[i] = this.baseMask[i] * (1 - .81 * this.outer[i] * (1 - this.lift) * (1 - this.support));
      if (!this.blend[i]) {
        this.participation[i] = 0;
        continue;
      }
      const id = this.vertices[i];
      p.fromBufferAttribute(position, id);
      linear.setScalar(0);
      real.set(0, 0, 0, 0);
      dual.set(0, 0, 0, 0);
      this.participation[i] = 0;
      for (let k = 0; k < 4; k++) {
        const w = skinWeight.getComponent(id, k);
        if (!w) continue;
        const j = skinIndex.getComponent(id, k);
        if (j === arm) this.participation[i] = w;
        const { matrix, real: q, dual: d } = transforms[j];
        linear.addScaledVector(weighted.copy(p).applyMatrix4(matrix), w);
        real.x += w * q.x; real.y += w * q.y; real.z += w * q.z; real.w += w * q.w;
        dual.x += w * d.x; dual.y += w * d.y; dual.z += w * d.z; dual.w += w * d.w;
      }
      const length = real.length();
      if (length > 1e-6) {
        p.applyQuaternion(real.normalize());
        dual.multiply(real.conjugate());
        // Projecting the normalized dual part perpendicular to the real
        // quaternion only affects the discarded scalar of dual*conj(real).
        p.addScaledVector(weighted.set(dual.x, dual.y, dual.z), 1 / length);
        linear.lerp(p, .29);
      }
      const side = smoothstep(this.participation[i], .18, .78) - .45;
      linear.addScaledVector(this.pressure, side * this.axilla[i]).toArray(fitted, 3 * i);
    }
  }

  finish(fitted: Float64Array, original: Float64Array) {
    const { p, direction, center, weighted, swing, wallNormal, acrossArm } = this;
    // When the arm crosses the chest, the line perpendicular to both
    // the ribcage vertical and humerus separates the facing skin sheets.
    // Work in posed space so leaning and reclining share the same contact.
    const ribs = this.shoulder.parent!.parent!.matrixWorld;
    p.copy(direction).transformDirection(this.ribInverse.copy(ribs).invert());
    const inward = -this.sign * p.x;
    // Once the arm lies nearly parallel to the frontal plane this
    // unilateral chest approximation is no longer a valid separator.
    const crossing = smoothstep(inward, .6, .78) * (1 - smoothstep(p.z, .32, .5));
    const closing = .89 * smoothstep(inward, .075, .18) * smoothstep(p.z, .08, .22) *
      (1 - smoothstep(p.y, -.11, 0)) * (1 - crossing);
    let wall = 0, axis = 0;
    if (closing) {
      wallNormal.set(this.sign * p.z, 0, inward).transformDirection(ribs);
      acrossArm.crossVectors(wallNormal, direction);
      axis = acrossArm.dot(center);
      const origin = wallNormal.dot(p.setFromMatrixPosition(ribs));
      wall = origin + MathUtils.clamp(wallNormal.dot(center) - origin - .043, .08, .16);
    }
    for (let i = 0; i < this.vertices.length; ++i) {
      if (!this.blend[i] && !closing) continue;
      const k = 3 * i;
      p.fromArray(fitted, k);
      if (this.blend[i] && (this.lift || this.roll)) {
        p.sub(center);
        const h = p.dot(direction);
        const shaft = this.participation[i];
        // A smooth radial correction restores deltoid volume lost to the
        // inner crease fit. Leave the axis and elbow position unchanged.
        const belly = smoothstep(h, -.025, .04) * (1 - smoothstep(h, .08, .157));
        const radiusSq = p.lengthSq() - h * h;
        const gain = .24 * belly * this.lift * smoothstep(shaft, .04, .44) * (1 - smoothstep(radiusSq, .005, .018));
        p.multiplyScalar(1 + gain).addScaledVector(direction, -gain * h);
        const t = smoothstep(h, .025, .17) * smoothstep(shaft, .08, .52);
        if (t > 0) p.applyQuaternion(swing.setFromAxisAngle(direction, -this.roll * t));
        p.add(center);
      }
      if (this.blend[i] && this.lift) {
        // A spatially smooth flare at the neck of the humerus preserves
        // the cap where upper-arm and thoracic contributions converge.
        weighted.copy(this.center).addScaledVector(this.orientationAxis, -.024*this.sign);
        p.sub(weighted);
        const h = p.dot(direction);
        const g = .145*this.lift*Math.exp(-175*p.lengthSq());
        p.multiplyScalar(1+g).addScaledVector(direction,-h*g).add(weighted);
      }
      p.lerp(weighted.fromArray(original, k), 1 - this.blend[i]);
      if (closing && this.wallFade[i]) {
        // Blend across the actual axillary fold by humeral contribution.
        // A partial projection keeps a depth gradient in the compressed
        // wall instead of flattening all incident faces onto the plane.
        const falloff = 1 - smoothstep(Math.abs(acrossArm.dot(p) - axis), .055, .156);
        const arm = smoothstep(this.participation[i], .24, .64);
        const depth = wallNormal.dot(p) - wall;
        const out = this.armFade[i] * arm * MathUtils.clamp(.018 - depth, 0, .04);
        const compression = (1 - arm) * MathUtils.clamp(.018 + depth, 0, .066);
        p.addScaledVector(wallNormal, closing * this.wallFade[i] * falloff * (out - compression));
      }
      p.toArray(fitted, k);
    }
    this.envelope.apply(fitted, center, direction, this.lift, this.support);
  }
}
