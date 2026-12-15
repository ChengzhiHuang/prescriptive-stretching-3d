import * as THREE from 'three';
import type { FascicleSpec } from './types';

const RINGS = 29;
const SIDES = 12;
const STRIDE = SIDES + 1; // duplicate seam for continuous texture interpolation
const LAST = RINGS - 1;
const cos = Array.from({ length: STRIDE }, (_, i) => Math.cos(2 * Math.PI * (i % SIDES) / SIDES));
const sin = Array.from({ length: STRIDE }, (_, i) => Math.sin(2 * Math.PI * (i % SIDES) / SIDES));
const vectors = () => Array.from({ length: RINGS }, () => new THREE.Vector3());

// Stylized cross sections in the local frame of the underlying body part. A
// fan spreads at its origin; a strap maintains breadth almost to the insertion.
const spindle = { width: 1.08, depth: .87, peak: .49, spread: .24 };
const strap = { width: 1.27, depth: .66, peak: .46, spread: .42 };
const fan = { width: 1.67, depth: .57, peak: .34, spread: .77 };
const latissimus = { width: 1.94, depth: .38, peak: .31, spread: .90 };
const distalTendon = { width: 1.16, depth: .83, peak: .32, spread: .32 };
function section(spec: FascicleSpec) {
  const side = spec.window.slice(-1);
  if (spec.id.startsWith("lat-")) return { bone: "thoracic", shape: latissimus };
  switch (spec.window.slice(0, -1)) {
    case 'nape': return { bone: 'thoracic', shape: spec.id.startsWith('ut-') ? fan : strap };
    case 'frontNeck':
    case 'occipital': return { bone: 'neck', shape: spindle };
    case 'chest':
    case 'back':
    case 'scapula': return { bone: 'thoracic', shape: fan };
    case 'shoulderTop': return { bone: 'clavicle' + side, shape: strap };
    case 'waist': return { bone: 'lumbar', shape: strap };
    case 'buttock': return { bone: 'pelvis', shape: spec.id.startsWith('glut-') ? fan : strap };
    case 'hipFront': return { bone: 'pelvis', shape: spec.id.startsWith('iliacus') ? fan : spindle };
    case 'thighSide': return { bone: 'hip' + side, shape: { ...distalTendon, peak: .2 } };
    case 'thighFront':
    case 'thighBack':
    case 'innerThigh': return { bone: 'hip' + side, shape: spindle };
    case 'calfBack':
    case 'shin': return { bone: 'knee' + side, shape: distalTendon };
    case 'upperArmFront':
    case 'upperArmBack': return { bone: 'shoulder' + side, shape: spindle };
    default: return { bone: 'elbow' + side, shape: distalTendon };
  }
}

// Neighboring heads can share both a wrapping landmark and a terminal tendon.
// Separate the muscle bellies only, leaving their attachment coordinates intact.
const offsets: Record<string, number> = {
  'gastroc-medial': .018, 'gastroc-lateral': -.018,
  'ham-biceps-femoris': -.016, 'ham-semitendinosus': .016,
  'ext-digitorum': -.008, 'ext-ulnaris': .008,
  'ecrl-belly': -.006, 'ecrb-belly': .006,
};

// Jacobi stencil radii in equal arc-length intervals. Broad sheets at a
// bony turn need a wider transition than a straight or gently curved strap.
const ordinary = [1, 1, 1];
const shortTurn = [2, 1, 1, 1];
const scapularTurn = [3, 2, 1, 1, 1, 1];
const broadTurn = [4, 3, 2, 2, 1, 1];
function wrapSpans(id: string) {
  if (id.startsWith('teres-')) return shortTurn;
  if (id.startsWith('infra')) return scapularTurn;
  if (/^(supra|glut-max-|glut-med-|iliacus-)/.test(id)) return broadTurn;
  return ordinary;
}

export class FascicleSurface extends THREE.BufferGeometry {
  readonly ringCount = RINGS;
  readonly ringStride = STRIDE;
  private readonly centers = vectors();
  private readonly tangents = vectors();
  private readonly factors = new Float32Array(RINGS);
  private readonly widths = vectors();
  private readonly depths = vectors();
  private readonly radii = new Float32Array(RINGS);
  private readonly thickness = new Float32Array(RINGS);
  private readonly spread = new Float32Array(RINGS);
  private readonly belly = new Float32Array(RINGS);
  private readonly axis = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly offset = new THREE.Vector3();
  private readonly frame: THREE.Bone;
  private readonly spans: readonly number[];
  private readonly pos = new THREE.BufferAttribute(new Float32Array((RINGS * STRIDE + 2) * 3), 3);
  private readonly norm = new THREE.BufferAttribute(new Float32Array((RINGS * STRIDE + 2) * 3), 3);

  constructor(spec: FascicleSpec, joints: Record<string, THREE.Bone>) {
    super();
    const { bone, shape } = section(spec);
    this.frame = joints[bone];
    this.spans = wrapSpans(spec.id);
    // Use a side-facing plane for the iliotibial tract, otherwise the local
    // coronal plane. This rotates *with* the body, including in supine poses.
    this.axis.set(0, 0, 1);
    if (spec.window.startsWith('thighSide')) this.axis.set(1, 0, 0);
    // The palm is thin along local X. Rotate the broad part of the oval
    // with the radius, through pronation and a full wrist bend.
    if (spec.window.startsWith('forearm')) this.axis.set(1, 0, 0);
    if (spec.window.startsWith('shoulderTop')) this.axis.set(0, 1, -.35).normalize();
    // The two gluteal sheets follow different planes on the posterior
    // pelvis, even though they converge on the same distal attachment.
    if (spec.id === 'glut-max-sup') this.axis.set(-.16, .50, 1).normalize();
    if (spec.id === 'glut-max-inf') this.axis.set(.18, .63, 1).normalize();

    const center = RINGS * STRIDE;
    const indices: number[] = [];
    const fibers = new THREE.BufferAttribute(new Float32Array((center + 2) * 4), 4);
    const nerve = spec.role === 'nerve';
    const tendon = spec.tendonRatio ?? .2;
    const tract = spec.window.startsWith('thighSide');
    const proximal = shape.peak < .4 ? .12 : tendon;
    const distal = tract ? .64 : tendon;
    for (let i = 0; i < RINGS; ++i) {
      const u = i / LAST;
      const tendonMix = 1 - THREE.MathUtils.smoothstep(Math.min(u / proximal, (1 - u) / distal), .25, 1);
      const x = u < shape.peak ? u / shape.peak : (1 - u) / (1 - shape.peak);
      const profile = Math.sin(Math.PI * .5 * x) * (1 - .75 * tendonMix);
      const endWidth = THREE.MathUtils.lerp(shape.spread, tract ? .78 : .23, u);
      this.radii[i] = spec.radius * (nerve ? 1 : THREE.MathUtils.lerp(endWidth, shape.width, profile));
      if (shape === latissimus) this.radii[i] *= 1 - .57*THREE.MathUtils.smoothstep(u,.58,.84);
      this.thickness[i] = spec.radius * (nerve ? 1 : THREE.MathUtils.lerp(tract ? .12 : .22, shape.depth, profile));
      this.belly[i] = nerve ? 0 : profile;
      this.spread[i] = (offsets[spec.id] ?? 0) * profile;

      for (let j = 0; j <= SIDES; ++j) {
        const a = i * STRIDE + j, b = a + STRIDE;
        fibers.setXYZW(a, j / SIDES, u, tendonMix, .095 * spec.radius * profile * profile);
        if (j === SIDES) continue;
        if (i < LAST) indices.push(a, a + 1, b, b, a + 1, b + 1);
        // Both tendons terminate in closed disks centered on the socket.
        if (i === 0) indices.push(center, a + 1, a);
        if (i === LAST) indices.push(center + 1, a, a + 1);
      }
    }
    if (spec.window.startsWith('forearmPalm')) this.shapeFlexors();
    fibers.setXYZW(center, 0, 0, 1, 0);
    fibers.setXYZW(center + 1, 0, 1, 1, 0);
    this.setAttribute('position', this.pos.setUsage(THREE.DynamicDrawUsage));
    this.setAttribute('normal', this.norm.setUsage(THREE.DynamicDrawUsage));
    if (!nerve) this.setAttribute('fiber', fibers);
    this.setIndex(indices);
    this.boundingSphere = new THREE.Sphere();
  }

  /** Distribute the two independently routed flexor bellies toward the
   * elbow. Conserve the integral of cross-sectional area on the uniform
   * arc-length grid, keeping both insertion disks and shader effort intact. */
  private shapeFlexors() {
    const proximal = (u: number) =>
      Math.sin(Math.PI * THREE.MathUtils.clamp((u - .03) / .29, 0, 1)) ** 2;
    let displaced = 0, capacity = 0;
    for (let i = 0; i < RINGS; i++) {
      const u = i / LAST;
      const scale = 1 - .21 * THREE.MathUtils.smoothstep(u, .23, .50) *
        (1 - THREE.MathUtils.smoothstep(u, .79, 1));
      const area = this.radii[i] * this.thickness[i];
      displaced += area * (1 - scale * scale);
      capacity += area * scale * scale * proximal(u);
      this.radii[i] *= scale;
      this.thickness[i] *= scale;
    }
    for (let i = 0; i < RINGS; i++) {
      const scale = Math.sqrt(1 + displaced * proximal(i / LAST) / capacity);
      this.radii[i] *= scale;
      this.thickness[i] *= scale;
    }
  }

  deform(curve: THREE.CatmullRomCurve3, restLength: number, length: number): void {
    const { centers, tangents, widths, depths, offset, pos, norm } = this;
    const straight = curve.points.length === 2;
    offset.setFromMatrixColumn(this.frame.matrixWorld, 0);
    for (let i = 0; i < RINGS; ++i) {
      if (straight) centers[i].lerpVectors(curve.points[0], curve.points[1], i / LAST);
      else curve.getPointAt(i / LAST, centers[i]);
      if (this.spread[i]) centers[i].addScaledVector(offset, this.spread[i]);
    }
    if (!straight) {
      // Smooth over a short arc around the wrap. The two fixed endpoints
      // retain their socket positions, even for tightly folded limbs.
      for (let pass = 0; pass < this.spans.length; pass++) {
        for (let i = 1; i < LAST; i++) {
          const span = Math.min(i, LAST - i, this.spans[pass]);
          tangents[i].lerpVectors(centers[i - span], centers[i + span], .5);
        }
        for (let i = 1; i < LAST; i++) centers[i].lerp(tangents[i], .5);
      }
    }
    for (let i = 0; i < RINGS; ++i) {
      const incoming = offset.subVectors(centers[i], centers[Math.max(i - 1, 0)]).normalize();
      tangents[i].subVectors(centers[Math.min(i + 1, LAST)], centers[i]).normalize().add(incoming).normalize();
    }
    // Anchor the frame inside the belly. Parallel transport both ways avoids
    // switching the reference axis and flipping all fibers during a bend.
    const middle = LAST / 2;
    const direction = offset.copy(this.axis).transformDirection(this.frame.matrixWorld);
    widths[middle].crossVectors(direction, tangents[middle]);
    if (widths[middle].lengthSq() < 1e-10) {
      widths[middle].crossVectors(offset.setFromMatrixColumn(this.frame.matrixWorld, 1), tangents[middle]);
    }
    widths[middle].normalize();
    for (const step of [-1, 1]) {
      for (let i = middle + step; i >= 0 && i <= LAST; i += step) {
        this.rotation.setFromUnitVectors(tangents[i - step], tangents[i]);
        widths[i].copy(widths[i - step]).applyQuaternion(this.rotation);
      }
    }

    // Approximate constant belly volume as the path lengthens. Keep attachment
    // widths fixed and narrow the inner bend before neighboring rings fold.
    const scale = THREE.MathUtils.clamp(Math.sqrt(restLength / Math.max(length, 1e-6)), .82, 1.12);
    const { factors } = this;
    for (let i = 0; i < RINGS; i++) {
      factors[i] = 1 + (scale - 1) * this.belly[i];
      if (!i) continue;
      const turn = tangents[i].distanceTo(tangents[i - 1]);
      if (turn < .001) continue;
      const advance = .68 * centers[i].distanceTo(centers[i - 1]);
      if (this.spans === ordinary) {
        const limit = advance / turn;
        factors[i] = Math.min(factors[i], limit / this.radii[i]);
        factors[i - 1] = Math.min(factors[i - 1], limit / this.radii[i - 1]);
      } else {
        // Project the ellipse onto the actual bending direction. Using
        // the major radius on a flat sheet pinches both axes even when
        // only its shallow dimension is on the inside of the turn.
        const delta = offset.subVectors(tangents[i], tangents[i - 1]);
        for (let j = i - 1; j <= i; ++j) {
          const x = delta.dot(widths[j]) * this.radii[j];
          const y = delta.dot(depths[j].crossVectors(tangents[j], widths[j])) * this.thickness[j];
          const extent = Math.sqrt(x*x + y*y);
          if (extent * factors[j] > advance) factors[j] = advance / extent;
        }
      }
    }
    for (let i = 1; i < RINGS; i++) factors[i] = Math.min(factors[i], factors[i - 1] + .15);
    for (let i = LAST - 1; i >= 0; i--) factors[i] = Math.min(factors[i], factors[i + 1] + .15);
    const sphere = this.boundingSphere!;
    sphere.center.copy(centers[middle]);
    let reachSq = 0, maxRadius = 0;
    for (let i = 0; i < RINGS; ++i) {
      const p = centers[i], T = tangents[i], X = widths[i], Y = depths[i].crossVectors(T, X);
      const factor = factors[i];
      const before = Math.max(0, i - 1), after = Math.min(LAST, i + 1);
      const span = centers[after].distanceTo(centers[before]);
      const r = this.radii[i] * factor, d = this.thickness[i] * factor;

      // Include the longitudinal slope in the normal at the tendon transition.
      const dr = (this.radii[after] * factors[after] - this.radii[before] * factors[before]) / Math.max(span, 1e-6);
      const dd = (this.thickness[after] * factors[after] - this.thickness[before] * factors[before]) / Math.max(span, 1e-6);
      for (let j = 0, a = i * STRIDE; j <= SIDES; ++j, ++a) {
        const x = cos[j] * r, y = sin[j] * d;
        pos.setXYZ(a, p.x + x * X.x + y * Y.x, p.y + x * X.y + y * Y.y, p.z + x * X.z + y * Y.z);
        const nx = cos[j] * d, ny = sin[j] * r;
        const nz = -(nx * cos[j] * dr + ny * sin[j] * dd);
        offset.set(nx * X.x + ny * Y.x + nz * T.x, nx * X.y + ny * Y.y + nz * T.y, nx * X.z + ny * Y.z + nz * T.z).normalize();
        norm.setXYZ(a, offset.x, offset.y, offset.z);
      }
      reachSq = Math.max(reachSq, sphere.center.distanceToSquared(p));
      maxRadius = Math.max(maxRadius, r, d);
    }
    sphere.radius = Math.sqrt(reachSq) + 1.15 * maxRadius;
    for (const i of [0, LAST]) {
      const idx = RINGS * STRIDE + (i === 0 ? 0 : 1);
      const p = centers[i], n = offset.copy(tangents[i]).multiplyScalar(i === 0 ? -1 : 1);
      pos.setXYZ(idx, p.x, p.y, p.z);
      norm.setXYZ(idx, n.x, n.y, n.z);
    }
    pos.needsUpdate = norm.needsUpdate = true;
  }
}
