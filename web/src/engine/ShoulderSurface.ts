import * as THREE from 'three';

interface CapDefinition {
  joint: string;
  referenceZXY: [number, number, number];
  vertices: number[]; // alternating vertex index and 8-bit falloff
}

/** The superior deltoid can nearly flatten under linear skinning. Relax the posed
 * cap with its surrounding ring fixed, so rotation or support IK never requires
 * inverting a near-singular skin matrix to recover the shape. */
class ShoulderCap {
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
  private readonly reference: THREE.Quaternion;
  private engaged = false;

  constructor(def: CapDefinition, private bone: THREE.Bone, geometry: THREE.BufferGeometry) {
    const local = new Map<number, number>();
    const add = (id: number) => {
      if (!local.has(id)) {
        local.set(id, this.vertices.length);
        this.vertices.push(id);
      }
      return local.get(id)!;
    };
    this.mask = [];
    for (let i = 0; i < def.vertices.length; i += 2) {
      add(def.vertices[i]);
      this.mask.push(def.vertices[i + 1] / 255);
    }
    this.active = this.vertices.length;
    const index = geometry.index!;
    const adjacent = this.vertices.map(() => new Set<number>());
    for (let i = 0; i < index.count; i += 3) {
      const ids = [index.getX(i), index.getX(i + 1), index.getX(i + 2)];
      if (!ids.some(id => (local.get(id) ?? Infinity) < this.active)) continue;
      const triangle = ids.map(add);
      this.faces.push(...triangle);
      for (const a of triangle) {
        if (a >= this.active) continue;
        for (const b of triangle) if (a !== b) adjacent[a].add(b);
      }
    }
    const bind = geometry.attributes.position;
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    for (let i = 0; i < this.active; i++) {
      a.fromBufferAttribute(bind, this.vertices[i]);
      let sum = 0;
      for (const j of adjacent[i]) {
        const weight = 1 / Math.max(.003, a.distanceTo(b.fromBufferAttribute(bind, this.vertices[j])));
        this.weights.push(weight);
        this.neighbors.push(3 * j);
        sum += weight;
      }
      for (let j = this.offsets[i]; j < this.weights.length; j++) this.weights[j] /= sum;
      this.offsets.push(this.weights.length);
    }
    this.original = new Float64Array(this.vertices.length * 3);
    this.fitted = this.original.slice();
    this.normals = this.original.slice();
    this.scratch = this.original.slice();
    const [z, x, y] = def.referenceZXY.map(THREE.MathUtils.degToRad);
    this.reference = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, 'ZXY'));
  }

  private relax(field: Float64Array, passes: number) {
    for (let pass = 0; pass < passes; pass++) {
      this.scratch.set(field);
      for (let i = 0; i < this.active; i++) {
        let x = 0, y = 0, z = 0;
        for (let j = this.offsets[i]; j < this.offsets[i + 1]; j++) {
          const k = this.neighbors[j], w = this.weights[j];
          x += w * this.scratch[k];
          y += w * this.scratch[k + 1];
          z += w * this.scratch[k + 2];
        }
        const k = i * 3, amount = .74 * this.mask[i];
        field[k] += amount * (x - field[k]);
        field[k + 1] += amount * (y - field[k + 1]);
        field[k + 2] += amount * (z - field[k + 2]);
      }
    }
  }

  update(read: (id: number, out: THREE.Vector3) => THREE.Vector3, delta: THREE.BufferAttribute, normal: THREE.BufferAttribute): boolean {
    const q = this.bone.quaternion;
    const lift = 2 * (q.x * q.x + q.z * q.z) - 1;
    const weight = THREE.MathUtils.smoothstep(lift, -.35, .68) *
      THREE.MathUtils.smoothstep(Math.abs(q.dot(this.reference)), .65, .92);
    if (!weight && !this.engaged) return false;
    this.engaged = weight > 0;
    if (!weight) {
      for (let i = 0; i < this.active; i++) {
        delta.setXYZ(this.vertices[i], 0, 0, 0);
        normal.setXYZW(this.vertices[i], 0, 0, 0, 0);
      }
      return true;
    }
    const p = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3();
    for (let i = 0; i < this.vertices.length; i++) read(this.vertices[i], p).toArray(this.original, 3 * i);
    this.fitted.set(this.original);
    this.relax(this.fitted, 22);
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
      normal.setXYZW(this.vertices[i], p.x, p.y, p.z, weight * this.mask[i]);
    }
    return true;
  }
}

export class ShoulderSurface extends THREE.SkinnedMesh {
  private readonly caps: ShoulderCap[];
  private readonly delta: THREE.BufferAttribute;
  private readonly normalPatch: THREE.BufferAttribute;
  private dirty = true;
  private readonly readSkin = (id: number, out: THREE.Vector3) => super.getVertexPosition(id, out);

  constructor(geometry: THREE.BufferGeometry, material: THREE.MeshStandardMaterial, bones: Record<string, THREE.Bone>) {
    super(geometry, material);
    this.caps = (geometry.userData.posteriorCaps ?? []).map((def: CapDefinition) => new ShoulderCap(def, bones[def.joint], geometry));
    const count = geometry.attributes.position.count;
    this.delta = new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.normalPatch = new THREE.BufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('shoulderDelta', this.delta);
    geometry.setAttribute('shoulderNormal', this.normalPatch);
    const original = material.onBeforeCompile.bind(material);
    material.onBeforeCompile = (shader, renderer) => {
      original(shader, renderer);
      shader.vertexShader = 'attribute vec3 shoulderDelta; attribute vec4 shoulderNormal;\n' + shader.vertexShader
        .replace('#include <skinning_vertex>', '#include <skinning_vertex>\ntransformed += shoulderDelta;')
        .replace('#include <skinnormal_vertex>', '#include <skinnormal_vertex>\nobjectNormal = mix(normalize(objectNormal), shoulderNormal.xyz, shoulderNormal.w);');
    };
  }

  markPoseDirty() { this.dirty = true; }

  updateShoulders() {
    if (!this.dirty) return;
    this.dirty = false;
    let changed = false;
    for (const cap of this.caps) {
      if (cap.update(this.readSkin, this.delta, this.normalPatch)) changed = true;
    }
    if (changed) {
      this.delta.needsUpdate = true;
      this.normalPatch.needsUpdate = true;
    }
  }

  override getVertexPosition(id: number, out: THREE.Vector3) {
    this.updateShoulders();
    super.getVertexPosition(id, out);
    out.x += this.delta.getX(id);
    out.y += this.delta.getY(id);
    out.z += this.delta.getZ(id);
    return out;
  }
}
