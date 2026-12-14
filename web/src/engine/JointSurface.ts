import { CompressionSurface } from './CompressionSurface';
import { SkinContacts } from './SkinContacts';
import { ElbowContact } from './ElbowContact';
import { HipContact } from './HipContact';
import * as THREE from 'three';
import type { SkinRings } from './AnatomicalWindow';
import { ShoulderChain } from './ShoulderChain';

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
  private readonly knee?: number[];
  private readonly wrist?: number[];
  private readonly passes: number;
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
    if (def.joint.startsWith('knee')) this.knee = this.mask.slice();
    if (def.joint.startsWith('wrist')) this.wrist = this.mask.slice();
    this.active = this.vertices.length;
    // Split disjoint spans (the two sides of an elbow can be thousands
    // of vertices apart in the index). Coalesce small gaps to limit GL calls.
    for (const id of this.vertices.slice().sort((a, b) => a - b)) {
      const span = this.ranges.at(-1);
      if (span && id < span.start + span.count + 128) span.count = id + 1 - span.start;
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
        if (i < b && i < c) this.faces.push(i, b, c);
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
    this.original = new Float64Array(this.vertices.length * 3);
    this.fitted = this.original.slice();
    this.normals = this.original.slice();
    this.scratch = this.original.slice();
    this.passes = this.shoulder ? 22 : this.hips ? 32 : this.wrist ? 16 : 30;
  }

  private relax(field: Float64Array, passes: number) {
    const { neighbors, weights, offsets, active, mask, scratch } = this;
    const rate = this.shoulder ? .72 : .74;
    // Both buffers share a fixed boundary. A zero mask pins the vertex
    // through every iteration, even when neighbours on both sides move.
    scratch.set(field);
    let src = scratch, dst = field;
    for (let pass = 0; pass < passes; pass++) {
      for (let i = 0; i < active; i++) {
        const amount = rate * mask[i];
        if (!amount) continue;
        let x = 0, y = 0, z = 0;
        const end = offsets[i + 1];
        for (let j = offsets[i]; j < end; j++) {
          const k = neighbors[j], w = weights[j];
          x += w * src[k];
          y += w * src[k + 1];
          z += w * src[k + 2];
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
      const pressure = THREE.MathUtils.smoothstep(lift, .68, .82);
      for (let i=0;i<this.active;i++) {
        const m = this.knee[i];
        this.mask[i] = m * (1 - pressure * (1 - m));
      }
    }
    this.fitted.set(this.original);
    this.shoulder?.fit(mesh, this.fitted);
    if (this.hips) {
      this.hipContact ??= new HipContact(mesh, this.hips, this.vertices, this.active, this.offsets, this.neighbors);
      this.hipContact.fit(this.fitted);
    }
    this.relax(this.fitted, this.passes);
    this.hipContact?.limitStretch(this.fitted);
    this.shoulder?.finish(this.fitted, this.original);
    this.elbowContact?.fit(mesh, this.vertices, this.active, this.fitted);
    for (let i = 0; i < this.active; i++) {
      const k = i * 3, id = this.vertices[i];
      p.fromArray(this.fitted, k).sub(a.fromArray(this.original, k)).multiplyScalar(weight);
      delta.setXYZ(id, p.x, p.y, p.z);
      p.add(a).toArray(this.fitted, k);
    }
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
      p.fromArray(this.normals, 3 * i).normalize();
      normal.setXYZW(this.vertices[i], p.x, p.y, p.z, this.shoulder ? this.shoulder.blend[i] : weight * this.mask[i]);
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
  private readonly readSkin = (id: number, out: THREE.Vector3) => {
    const geo = this.geometry, { position, skinIndex, skinWeight } = geo.attributes;
    const morphs = geo.morphAttributes.position;
    let mx = 0, my = 0, mz = 0;
    if (morphs && this.morphTargetInfluences) {
      for (let k = 0; k < morphs.length; k++) {
        const w = this.morphTargetInfluences[k];
        if (!w) continue;
        mx += morphs[k].getX(id) * w;
        my += morphs[k].getY(id) * w;
        mz += morphs[k].getZ(id) * w;
      }
    }
    const x = position.getX(id) + mx, y = position.getY(id) + my, z = position.getZ(id) + mz;
    out.setScalar(0);
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(id, k);
      if (!w) continue;
      const m = this.skinMatrices[skinIndex.getComponent(id, k)].elements;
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
