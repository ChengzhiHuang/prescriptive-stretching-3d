import { CreaseArea } from './CreaseArea';
import { CreaseAngle, legBend } from './CreaseAngle';
import { CompressionSurface } from './CompressionSurface';
import { SkinContacts } from './SkinContacts';
import { ElbowContact } from './ElbowContact';
import { HipContact } from './HipContact';
import * as THREE from 'three';
import type { SkinRings } from './AnatomicalWindow';
import { ShoulderChain } from './ShoulderChain';

const ramp = THREE.MathUtils.smoothstep;
// The compact GLB loader already validates dense, unnormalised accessors.
// Preserve component decoding for normalized or interleaved imports.
function components(attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) {
  if (attr instanceof THREE.BufferAttribute && !attr.normalized) return attr.array;
  const data = new Float64Array(attr.count * attr.itemSize);
  for (let i = 0; i < attr.count; i++) {
    for (let j = 0; j < attr.itemSize; j++) data[i * attr.itemSize + j] = attr.getComponent(i, j);
  }
  return data;
}

interface HipBand {
  leg: THREE.Bone;
  side: number;
  thigh: { index: number; base: number; taper: number }[];
  seat: { index: number; weight: number }[];
}

function wristFoldWeight(bone: THREE.Bone) {
  const { x, y, z, w } = bone.quaternion;
  const bend = THREE.MathUtils.smoothstep(2 * (x*x + z*z) - 1, -.57, -.06);
  // In #38 the dorsal crease already closes at 48° of right wrist extension.
  // Project the palm axis so the correction survives a quaternion sign flip
  // on the return path without affecting palmar flexion or lateral bends.
  return bone.name === 'wristR'
    ? Math.max(bend, THREE.MathUtils.smoothstep(2 * (x*w + y*z), .66, .74)) : bend;
}

interface Patch {
  joint: string;
  referenceZXY?: [number, number, number];
  vertices: number[]; // alternating vertex index and 8-bit falloff
}

/** Smooth the inside of the bend in posed space, with a fixed outer ring.
 * The rest mask tapers into the unmodified skin and excludes support points.
 * No inverse of a compressed skin matrix is needed, even after support IK. */
class JointFold {
  private readonly vertices: number[] = [];
  private readonly active: number;
  private readonly mask: number[];
  private readonly area = new CreaseArea();
  private readonly bends = new CreaseAngle();
  private readonly faces: number[] = [];
  private readonly offsets = [0];
  private readonly neighbors: number[] = [];
  private readonly weights: number[] = [];
  private readonly original: Float64Array;
  private readonly fitted: Float64Array;
  private readonly normals: Float64Array;
  private readonly scratch: Float64Array;
  private readonly shoulder?: ShoulderChain;
  private readonly hips?: THREE.Bone[];
  private hipContact?: HipContact;
  private readonly elbowContact?: ElbowContact;
  private readonly knee?: { base: number; pressure: number; patella: number }[];
  private readonly crest?: number[];
  private readonly bands?: HipBand[];
  private readonly normalBlend?: Float32Array;
  private readonly wrist?: number[];
  private readonly passes: number;
  private readonly smoothingRows: Int32Array;
  private readonly rates: Float64Array;
  private sixEnd = 0;
  private otherStart = 0;
  private readonly ranges: { start: number; count: number }[] = [];
  private readonly influences: { index: number; last: THREE.Matrix4 }[] = [];
  private readonly shapes: { index: number; last: number }[] = [];
  private readonly point = new THREE.Vector3();
  private readonly u = new THREE.Vector3();
  private readonly v = new THREE.Vector3();
  private engaged = false;

  constructor(def: Patch, private bone: THREE.Bone, geometry: THREE.BufferGeometry, neighbors: SkinRings) {
    const local = new Uint32Array(geometry.attributes.position.count);
    const add = (id: number) => {
      if (!local[id]) local[id] = this.vertices.push(id);
      return local[id]-1;
    };
    if (def.joint === 'pelvis') this.hips = bone.children.filter(c => /^hip[RL]$/.test(c.name)) as THREE.Bone[];
    if (def.joint.startsWith('elbow')) this.elbowContact = new ElbowContact(bone);
    if (def.joint.startsWith('shoulder')) {
      this.elbowContact = new ElbowContact(bone.getObjectByName('elbow' + bone.name.at(-1)) as THREE.Bone);
      this.shoulder = new ShoulderChain(bone, geometry, neighbors);
      this.mask = this.shoulder.relaxation;
      for (const vertex of this.shoulder.vertices) add(vertex);
    } else {
      this.mask = [];
      for (let i = 0; i < def.vertices.length; i += 2) {
        add(def.vertices[i]);
        this.mask.push(def.vertices[i + 1] / 255);
      }
    }
    const pos = geometry.attributes.position;
    if (def.joint.startsWith('knee')) {
      // The authored posterior fold stops above the calf belly. Extend
      // the transition down the calf and also register the anterior cap.
      const side = bone.name.endsWith('R') ? -1 : 1;
      for (let id = 0; id < pos.count; ++id) {
        const y = pos.getY(id);
        if (y < .219 || y > .561 || pos.getX(id) * side < .005) continue;
        if (y > .389 && pos.getZ(id) <= -.028) continue;
        const k = add(id);
        const calf = .062 * ramp(y, .219, .34) * (1 - ramp(y, .361, .389));
        this.mask[k] = Math.max(calf, this.mask[k] ?? 0);
      }
      this.knee = this.vertices.map((id, k) => ({
        base: this.mask[k],
        pressure: ramp(pos.getY(id), .342, .395),
        patella: ramp(pos.getZ(id), -.028, .047) *
          (1 - ramp(Math.abs((pos.getY(id) - .465) / .096), .14, 1)),
      }));
    }
    if (this.hips) {
      // Include the distal end of the hip twist, keeping the two leg
      // patches disjoint from the knee and the hanging hands.
      for (let id = 0; id < pos.count; ++id) {
        const y = pos.getY(id);
        const waist = Math.abs(pos.getX(id)) < .046 && pos.getZ(id) < -.065 && y > .85 && y < .98;
        if (((y > .618 && y < .697) || waist) && !local[id]) this.mask[add(id)] = 0;
      }
      this.bands = this.hips.map(leg => {
        const side = Math.sign(leg.position.x);
        const band: HipBand = { leg, side, thigh: [], seat: [] };
        this.vertices.forEach((id, index) => {
          const x = pos.getX(id), y = pos.getY(id);
          if ((x > 0 ? 1 : -1) !== side) return;
          const weight = ramp(Math.abs(x), .004, .06) * (1 - ramp(pos.getZ(id), -.065, .004)) *
            ramp(y, .696, .78) * (1 - ramp(y, .915, 1.01));
          const taper = ramp(y, .62, .685) * (1 - ramp(y, .73, .794));
          if (taper) band.thigh.push({ index, base: this.mask[index], taper });
          if (weight) band.seat.push({ index, weight });
        });
        return band;
      });
    }
    if (def.joint.startsWith('wrist')) this.wrist = this.mask.slice();
    this.active = this.vertices.length;
    if (this.knee || this.hips) this.normalBlend = new Float32Array(this.active);
    if (this.shoulder) {
      this.crest = [];
      this.vertices.forEach((id, i) => {
        // Leave the inner clavicle beneath the fingers fixed. The
        // lateral deltoid can relax right up to its superior contour.
        const x = Math.abs(pos.getX(id)), y = pos.getY(id);
        if (x > .090 && y > 1.234 && y < (x > .186 ? 1.46 : 1.427)) this.crest!.push(i);
      });
    }
    // Merge small gaps to limit GL calls. The shoulder can span multiple
    // islands. Bridge at most 1 KiB of unchanged offsets and normals at once.
    const maxGap = Math.floor(1024 / ((3 + 4) * Float32Array.BYTES_PER_ELEMENT));
    for (const id of this.vertices.slice().sort((a, b) => a - b)) {
      const span = this.ranges.at(-1);
      if (span && id <= span.start + span.count + maxGap) span.count = id + 1 - span.start;
      else this.ranges.push({ start: id, count: 1 });
    }
    // AnatomicalWindow stores the two opposite vertices of each incident
    // triangle in winding order. Visit a shared triangle only at its first
    // active corner. No additional full-mesh scan for each joint.
    // The closed, orientable mesh has one outgoing half-edge per
    // neighbour. Walk only that edge, avoiding a Set per vertex.
    const bind = geometry.attributes.position;
    const bp = bind.array;
    for (let i = 0; i < this.active; ++i) {
      const vertex = this.vertices[i];
      const x=bp[3*vertex], y=bp[3*vertex+1], z=bp[3*vertex+2];
      let sum = 0;
      for (let j = neighbors.offsets[vertex]; j < neighbors.offsets[vertex + 1]; j += 2) {
        const edge = neighbors.ids[j];
        const b = add(edge), c = add(neighbors.ids[j + 1]);
        if (i < b && (this.hips || this.knee)) {
          const limit = legBend(pos, vertex, edge);
          if (limit) this.bends.register(i,b,c,this.vertices,neighbors,local,1,this.active,limit);
        }
        if (i < b && i < c) {
          this.faces.push(i, b, c);
          if (!this.wrist && b < this.active && c < this.active) this.area.add(pos, this.vertices, i, b, c);
        }
        const d2 = Math.max(9e-6,(x-bp[3*edge])**2+(y-bp[3*edge+1])**2+(z-bp[3*edge+2])**2);
        const w = this.shoulder ? d2 ** (.5 * this.shoulder.distancePower[i]) : this.hips ? d2 ** -.725 : 1/Math.sqrt(d2);
        this.neighbors.push(3*b);
        this.weights.push(w);
        sum += w;
      }
      for (let j = this.offsets[i]; j < this.weights.length; j++) this.weights[j] /= sum;
      this.offsets.push(this.weights.length);
    }
    // A seated neck stretch can leave both knees and hips completely
    // stationary. Include the boundary ring when tracking what moved.
    const { skinIndex, skinWeight } = geometry.attributes;
    const ids = new Set<number>();
    for (const vertex of this.vertices) {
      for (let i = 0; i < 4; i++) {
        if (skinWeight.getComponent(vertex, i)) ids.add(skinIndex.getComponent(vertex, i));
      }
    }
    for (const index of ids) this.influences.push({ index, last: new THREE.Matrix4() });
    geometry.morphAttributes.position?.forEach((attr, index) => {
      if (this.vertices.some(i => attr.getX(i) || attr.getY(i) || attr.getZ(i))) this.shapes.push({ index, last: 0 });
    });
    this.smoothingRows = new Int32Array(this.active * 2);
    this.rates = new Float64Array(this.active);
    this.original = new Float64Array(this.vertices.length * 3);
    this.fitted = this.original.slice();
    this.normals = this.original.slice();
    this.scratch = this.original.slice();
    this.passes = this.shoulder ? 22 : this.hips ? 32 : this.wrist ? 16 : 30;
  }

  // A fold's mask is fixed from the first position pass through the
  // last normal pass. Build one compact list of moving rows per solve.
  // Jacobi reads only the previous pass, so row order is immaterial.
  private prepareSmoothing() {
    const { smoothingRows: rows, rates, offsets, active, mask } = this;
    const rate = this.shoulder ? .72 : .74;
    let regular = 0, other = rows.length;
    for (let i=0; i<active; i++) {
      if (!mask[i]) continue;
      const start = offsets[i], six = offsets[i+1] - start === 6;
      const at = six ? regular : (other -= 2);
      if (six) regular += 2;
      rates[i] = rate * mask[i];
      rows[at] = i;
      rows[at+1] = start;
    }
    this.sixEnd = regular;
    this.otherStart = other;
  }

  private relax(field: Float64Array, passes: number) {
    const { neighbors, weights, offsets, smoothingRows: rows, rates, sixEnd, otherStart, scratch } = this;
    scratch.set(field);
    let src = scratch, dst = field;
    for (let pass = 0; pass < passes; pass++) {
      for (let q=0; q<sixEnd; q+=2) {
        const i = rows[q], start = rows[q+1], amount = rates[i];
        const a = neighbors[start], b = neighbors[start+1], c = neighbors[start+2];
        const d = neighbors[start+3], e = neighbors[start+4], f = neighbors[start+5];
        const u = weights[start], v = weights[start+1], w = weights[start+2];
        const r = weights[start+3], s = weights[start+4], t = weights[start+5];
        const x = u*src[a] + v*src[b] + w*src[c] + r*src[d] + s*src[e] + t*src[f];
        const y = u*src[a+1] + v*src[b+1] + w*src[c+1] + r*src[d+1] + s*src[e+1] + t*src[f+1];
        const z = u*src[a+2] + v*src[b+2] + w*src[c+2] + r*src[d+2] + s*src[e+2] + t*src[f+2];
        const k = i * 3;
        dst[k] = src[k] + amount * (x - src[k]);
        dst[k + 1] = src[k + 1] + amount * (y - src[k + 1]);
        dst[k + 2] = src[k + 2] + amount * (z - src[k + 2]);
      }
      for (let q=otherStart; q<rows.length; q+=2) {
        const i = rows[q], end = offsets[i+1], amount = rates[i];
        let x = 0, y = 0, z = 0;
        for (let j = rows[q+1]; j < end; j++) {
          const n = neighbors[j], w = weights[j];
          x += w * src[n];
          y += w * src[n + 1];
          z += w * src[n + 2];
        }
        const k = i * 3;
        dst[k] = src[k] + amount * (x - src[k]);
        dst[k + 1] = src[k + 1] + amount * (y - src[k + 1]);
        dst[k + 2] = src[k + 2] + amount * (z - src[k + 2]);
      }
      const tmp = dst;
      dst = src;
      src = tmp;
    }
    if (src !== field) field.set(src);
  }

  /** Remove the excess over the local shoulder curvature budget. Small
   * changes are left untouched, including the normal deltoid contour. */
  private fairCrest(crest: number[]) {
    const { neighbors, offsets, weights, fitted } = this;
    for (const id of crest) {
      const i = 3 * id;
      let x = 0, y = 0, z = 0;
      for (let j = offsets[id]; j < offsets[id + 1]; ++j) {
        const k = neighbors[j], w = weights[j];
        x += w * fitted[k];
        y += w * fitted[k + 1];
        z += w * fitted[k + 2];
      }
      x -= fitted[i];
      y -= fitted[i + 1];
      z -= fitted[i + 2];
      const d2 = x*x + y*y + z*z;
      if (d2 < .006 ** 2) continue;
      const gain = .64 * (1 - .006 / Math.sqrt(d2));
      fitted[i] += x * gain;
      fitted[i + 1] += y * gain;
      fitted[i + 2] += z * gain;
    }
  }

  /** Measure how far the support surface lifted during just this pass.
   * Exclude the taper at the boundary when finding the seat contact. */
  private smoothSeat(seat: HipBand['seat'], rate: number, passes: number) {
    const { fitted, neighbors, weights, offsets, scratch } = this;
    let before = Infinity, after = Infinity;
    for (let pass = 0; pass < passes; ++pass) {
      for (const { index, weight } of seat) {
        const i = 3 * index, strength = weight * rate;
        let x = 0, y = 0, z = 0;
        for (let j = offsets[index]; j < offsets[index + 1]; ++j) {
          const k = neighbors[j], w = weights[j];
          x += fitted[k] * w;
          y += fitted[k + 1] * w;
          z += fitted[k + 2] * w;
        }
        scratch[i] = fitted[i] + (x - fitted[i]) * strength;
        scratch[i + 1] = fitted[i+1] + (y - fitted[i+1]) * strength;
        scratch[i + 2] = fitted[i+2] + (z - fitted[i+2]) * strength;
        if (weight > .93) {
          if (!pass) before = Math.min(before, fitted[i+1]);
          if (pass === passes - 1) after = Math.min(after, scratch[i+1]);
        }
      }
      for (const { index } of seat) {
        const i = 3 * index;
        fitted[i] = scratch[i];
        fitted[i+1] = scratch[i+1];
        fitted[i+2] = scratch[i+2];
      }
    }
    return after > before ? after - before : 0;
  }

  /** Soften only the loaded side. In a wide fold, restore volume around
   * the femoral head in pelvis space before blending the inferior rim. */
  private roundSeat({ leg, side, seat }: HipBand) {
    const { fitted } = this;
    const gain = ramp(1 - leg.quaternion.w ** 2, .29, .705);
    for (const { index, weight } of seat) this.normalBlend![index] = weight * gain;
    if (!gain) return;
    const pelvis = this.bone.matrixWorld;
    const swing = this.point.set(0, -1, 0).applyQuaternion(leg.quaternion);
    const spread = ramp(side * swing.x, .48, .78) * ramp(swing.y, -.08, .27);
    const rate = gain * (.60 + .2 * spread);
    let lost = this.smoothSeat(seat, rate, 5);
    if (spread) {
      const center = this.point.setFromMatrixPosition(leg.matrixWorld);
      const pressure = this.u.set(.010 * side, -.035, -.006)
        .applyMatrix4(pelvis).sub(this.v.setFromMatrixPosition(pelvis));
      for (const { index, weight } of seat) {
        const m = weight * gain * spread;
        this.v.fromArray(fitted, 3 * index).sub(center).multiplyScalar(1 + .30 * m)
          .add(center).addScaledVector(pressure, m).toArray(fitted, 3 * index);
      }
    }
    // A high knee with an upright pelvis pulls the posterior rim tight.
    // Relax the displaced rim without letting either pass lift the seat.
    const high = ramp(this.point.set(0, -1, 0).transformDirection(leg.matrixWorld).y, .38, .60)
      * ramp(pelvis.elements[5], .5, .84);
    if (high) lost += this.smoothSeat(seat, rate * high, 4);
    const descent = lost * ramp(pelvis.elements[5], .35, .76);
    for (const { index, weight } of seat) fitted[3 * index + 1] -= descent * weight;
  }

  private supportPatella(lift: number) {
    this.normalBlend!.fill(0);
    if (lift <= .33) return;
    const gain = ramp(lift, .33, .72);
    const height = .009 + .004 * ramp(lift, .68, .80);
    // Outward bisector of thigh and shank, in the solved pose.
    const direction = this.u.set(0, 1, 0).applyQuaternion(this.bone.quaternion);
    direction.y -= 1;
    direction.transformDirection(this.bone.parent!.matrixWorld);
    for (let i = 0; i < this.active; ++i) {
      const { patella } = this.knee![i];
      if (!patella) continue;
      this.normalBlend![i] = gain * patella;
      this.point.fromArray(this.fitted, 3 * i)
        .addScaledVector(direction, height * patella * gain).toArray(this.fitted, 3 * i);
    }
  }

  update(mesh: THREE.SkinnedMesh, read: (id: number, out: THREE.Vector3) => THREE.Vector3, delta: THREE.BufferAttribute, normal: THREE.BufferAttribute): boolean {
    const q = this.bone.quaternion;
    const lift = 2 * (q.x * q.x + q.z * q.z) - 1;
    // The solved limb axis is unaffected by forearm pronation or axial twist.
    const weight = this.shoulder ? 1 : this.wrist
      ? wristFoldWeight(this.bone) : this.hips
      ? THREE.MathUtils.smoothstep(Math.max(...this.hips.map(({quaternion: h}) => h.x*h.x + h.z*h.z)), .001, .09)
      : THREE.MathUtils.smoothstep(lift, -.69, .19);
    if (!weight && !this.engaged) return false;
    const bones = mesh.skeleton.bones;
    const morph = mesh.morphTargetInfluences;
    if (weight && this.engaged && !this.wrist && !this.elbowContact?.changed() &&
        !this.shoulder?.envelope.supportChanged() &&
        this.influences.every(s => s.last.equals(bones[s.index].matrixWorld)) &&
        this.shapes.every(s => s.last === morph?.[s.index])) return false;
    this.engaged = weight > 0;
    for (const s of this.influences) s.last.copy(bones[s.index].matrixWorld);
    for (const s of this.shapes) s.last = morph![s.index];
    for (const { start, count } of this.ranges) {
      delta.addUpdateRange(3 * start, 3 * count);
      normal.addUpdateRange(4 * start, 4 * count);
    }
    if (!weight) {
      for (let i = 0; i < this.active; i++) {
        delta.setXYZ(this.vertices[i], 0, 0, 0);
        normal.setXYZW(this.vertices[i], 0, 0, 0, 0);
      }
      return true;
    }
    const p = this.point, a = this.u, b = this.v;
    for (let i = 0; i < this.vertices.length; i++) read(this.vertices[i], p).toArray(this.original, 3 * i);
    if (this.wrist) {
      // Follow the actual plane of deviation as the forearm turns. Only
      // relax the facing pads of the crease, keeping the heel supported.
      const bind = mesh.skeleton.boneInverses[bones.indexOf(this.bone)];
      a.set(0,-1,0).applyQuaternion(q);
      a.y=0;
      a.normalize();
      // Taper before the other hand's grip so the supporting palm stays in place.
      const extension = this.bone.name === 'wristR'
        ? THREE.MathUtils.smoothstep(2*(q.x*q.w+q.y*q.z), .66, .74) : 0;
      for (let i=0;i<this.active;i++) {
        p.fromBufferAttribute(mesh.geometry.attributes.position,this.vertices[i]).applyMatrix4(bind);
        const keepGrip = 1 - extension * THREE.MathUtils.smoothstep(-p.y, .008, .022);
        this.mask[i] = this.wrist[i] * keepGrip * THREE.MathUtils.smoothstep(a.dot(p),-.011,.012);
      }
    }
    if (this.knee) {
      // During calf contact, narrow the smoothing band at the inner
      // condyle before separating the two sides of the popliteal fold.
      const contact = ramp(lift, .68, .82);
      for (let i = 0; i < this.active; ++i) {
        const { base, pressure } = this.knee[i];
        this.mask[i] = base * (1 - contact * (1 - base) * pressure);
      }
    }
    this.fitted.set(this.original);
    this.shoulder?.fit(mesh, this.fitted);
    if (this.hips) {
      this.hipContact ??= new HipContact(mesh, this.hips, this.vertices, this.active, this.offsets, this.neighbors);
      this.hipContact.fit(this.fitted);
      for (const { leg, thigh } of this.bands!) {
        const twist = .041 * ramp(Math.abs(leg.rotation.y), .7, 1.45);
        const bend = .096 * ramp(1 - leg.quaternion.w ** 2, .25, .78);
        const amount = Math.max(twist, bend);
        for (const { index, base, taper } of thigh) this.mask[index] = Math.max(base, amount * taper);
      }
    }
    this.prepareSmoothing();
    this.relax(this.fitted, this.passes);
    if (this.bands) for (const band of this.bands) this.roundSeat(band);
    this.hipContact?.limitStretch(this.fitted);
    this.shoulder?.finish(this.fitted, this.original);
    this.elbowContact?.fit(mesh, this.vertices, this.active, this.fitted);
    if (this.crest) this.fairCrest(this.crest);
    if (this.knee) this.supportPatella(lift);
    if (weight < 1) {
      for (let k = 0; k < 3 * this.active; ++k) {
        this.fitted[k] = this.original[k] + weight * (this.fitted[k] - this.original[k]);
      }
    }
    this.bends.solve(this.fitted);
    this.area.solve(this.fitted);
    this.normals.fill(0);
    for (let i = 0; i < this.faces.length; i += 3) {
      const j = 3 * this.faces[i], k = 3 * this.faces[i + 1], l = 3 * this.faces[i + 2];
      p.fromArray(this.fitted, j);
      a.fromArray(this.fitted, k).sub(p).cross(b.fromArray(this.fitted, l).sub(p));
      for (let corner = i; corner < i + 3; corner++) {
        const n = 3 * this.faces[corner];
        this.normals[n] += a.x;
        this.normals[n + 1] += a.y;
        this.normals[n + 2] += a.z;
      }
    }
    for (let i = 0; i < this.normals.length; i += 3) p.fromArray(this.normals, i).normalize().toArray(this.normals, i);
    this.relax(this.normals, 4);
    for (let i = 0; i < this.active; i++) {
      const k = 3 * i;
      p.fromArray(this.fitted, k).sub(a.fromArray(this.original, k));
      delta.setXYZ(this.vertices[i], p.x, p.y, p.z);
      p.fromArray(this.normals, k).normalize();
      const blend = this.shoulder ? this.shoulder.blend[i] : weight * Math.max(this.mask[i], this.normalBlend?.[i] ?? 0);
      normal.setXYZW(this.vertices[i], p.x, p.y, p.z, blend);
    }
    return true;
  }
}

export class JointSurface extends THREE.SkinnedMesh {
  private readonly folds: JointFold[];
  private readonly compression: CompressionSurface;
  private readonly contacts: SkinContacts;
  private readonly delta: THREE.BufferAttribute;
  private readonly normalPatch: THREE.BufferAttribute;
  private dirty = true;
  private readonly pendingWrists = new Map<THREE.Bone, () => JointFold>();
  // Share each rigid transform between all the vertices it drives.
  // The posed-space offsets are applied after the same linear blend as the GPU.
  private readonly skinMatrices: THREE.Matrix4[] = [];
  private readonly positions = components(this.geometry.attributes.position);
  private readonly jointIds = components(this.geometry.attributes.skinIndex);
  private readonly jointWeights = components(this.geometry.attributes.skinWeight);
  private readonly positionMorphs = this.geometry.morphAttributes.position?.map(components);

  private readonly readSkin = (id: number, out: THREE.Vector3) => {
    const { positions, jointWeights, jointIds, positionMorphs: morphs, morphTargetInfluences } = this;
    const offset = id * 3;
    let mx = 0, my = 0, mz = 0;
    if (morphs && morphTargetInfluences) {
      for (let k = 0; k < morphs.length; k++) {
        const w = morphTargetInfluences[k];
        if (!w) continue;
        mx += morphs[k][offset] * w;
        my += morphs[k][offset + 1] * w;
        mz += morphs[k][offset + 2] * w;
      }
    }
    const x = positions[offset] + mx, y = positions[offset + 1] + my, z = positions[offset + 2] + mz;
    out.setScalar(0);
    for (let k = 0; k < 4; k++) {
      const w = jointWeights[id * 4 + k];
      if (!w) continue;
      const m = this.skinMatrices[jointIds[id * 4 + k]].elements;
      out.x += w * (m[0] * x + m[4] * y + m[8] * z + m[12]);
      out.y += w * (m[1] * x + m[5] * y + m[9] * z + m[13]);
      out.z += w * (m[2] * x + m[6] * y + m[10] * z + m[14]);
    }
    return out.applyMatrix4(this.bindMatrixInverse);
  };

  constructor(geometry: THREE.BufferGeometry, material: THREE.MeshStandardMaterial, bones: Record<string, THREE.Bone>, neighbors: SkinRings) {
    super(geometry, material);
    this.compression = new CompressionSurface(geometry, bones, neighbors);
    this.contacts = new SkinContacts(geometry,bones);
    const patches: Patch[] = [...(geometry.userData.posteriorCaps ?? []), ...(geometry.userData.folds ?? [])];
    // Cache the wrist neighbourhood only when a hand curls or a wrist bends.
    // As with the other folds, build its stencil from the undeformed rest mesh.
    const runs = geometry.userData.contacts;
    if (runs) for (const side of ['R','L']) {
      const joint = 'wrist' + side;
      this.pendingWrists.set(bones[joint], () => {
        const vertices: number[] = [];
        const position = geometry.attributes.position;
        for (const span of [runs[joint], runs['elbow'+side]]) {
          for (let k = 0; k < span.length; k += 2) for (let i = span[k]; i < span[k+1]; i++) {
            const w = 1 - THREE.MathUtils.smoothstep(Math.abs(position.getY(i) - .861), .020, .060);
            if (w > .001) vertices.push(i, 255*w);
          }
        }
        return new JointFold({joint, vertices}, bones[joint], geometry, neighbors);
      });
    }
    this.folds = patches.map(def => new JointFold(def, bones[def.joint], geometry, neighbors));
    const count = geometry.attributes.position.count;
    this.delta = new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.normalPatch = new THREE.BufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('foldDelta', this.delta);
    geometry.setAttribute('foldNormal', this.normalPatch);
    const original = material.onBeforeCompile.bind(material);
    material.onBeforeCompile = (shader, renderer) => {
      original(shader, renderer);
      shader.vertexShader = 'attribute vec3 foldDelta; attribute vec4 foldNormal;\n' + shader.vertexShader
        .replace('#include <skinning_vertex>', '#include <skinning_vertex>\ntransformed += foldDelta;')
        .replace('#include <skinnormal_vertex>', '#include <skinnormal_vertex>\nobjectNormal = mix(normalize(objectNormal), foldNormal.xyz, foldNormal.w);');
    };
  }

  prepareWrist(bone: THREE.Bone) {
    const create = this.pendingWrists.get(bone);
    if (!create) return;
    this.folds.push(create());
    this.pendingWrists.delete(bone);
  }

  private interlace = false;

  markPoseDirty(interlace = false) {
    this.interlace = interlace;
    this.dirty = true;
  }

  updateFolds() {
    if (!this.dirty) return;
    this.dirty = false;
    // HumanRig binds a world-space rest surface with relative morphs.
    const { bones, boneInverses } = this.skeleton;
    for (let i = 0; i < bones.length; ++i) {
      (this.skinMatrices[i] ??= new THREE.Matrix4()).multiplyMatrices(bones[i].matrixWorld, boneInverses[i]);
    }
    for (const bone of this.pendingWrists.keys()) {
      if (wristFoldWeight(bone)) this.prepareWrist(bone);
    }
    // Three clears pending ranges after upload. Multiple pose evaluations
    // between draws (seeking or viewing the atlas) must not lose earlier edits.
    // Bound memory even when many positions are sampled without a renderer.
    for (const attribute of [this.delta, this.normalPatch]) {
      if (attribute.updateRanges.length > 512) {
        attribute.clearUpdateRanges();
        attribute.addUpdateRange(0, attribute.array.length);
      }
    }
    let changed = this.compression.reset(this.delta, this.normalPatch);
    if (this.contacts.reset(this.delta)) changed = true;
    for (const fold of this.folds) {
      if (fold.update(this, this.readSkin, this.delta, this.normalPatch)) changed = true;
    }
    if (this.contacts.resolve(this.readSkin, this.delta, this.skeleton, this.interlace)) changed = true;
    if (this.compression.resolve(this.readSkin, this.delta, this.normalPatch, this.skeleton)) changed = true;
    if (changed) {
      this.delta.needsUpdate = true;
      this.normalPatch.needsUpdate = true;
    }
  }

  /** Read the complete boundary in one pass. The fold solver has already
   * combined every bone with its inverse bind transform for this pose. */
  writeBoundary(target: Float64Array, point: THREE.Vector3) {
    this.updateFolds();
    const delta = this.delta.array;
    for (let i = 0, j = 0; i < this.delta.count; i++, j += 3) {
      this.readSkin(i, point);
      target[j] = point.x + delta[j];
      target[j+1] = point.y + delta[j+1];
      target[j+2] = point.z + delta[j+2];
    }
  }

  override getVertexPosition(id: number, out: THREE.Vector3) {
    this.updateFolds();
    super.getVertexPosition(id, out);
    out.x += this.delta.getX(id);
    out.y += this.delta.getY(id);
    out.z += this.delta.getZ(id);
    return out;
  }
}
