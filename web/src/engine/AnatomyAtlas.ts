import {
  BufferAttribute, BufferGeometry, DataTexture, DynamicDrawUsage, FloatType, Group, Mesh,
  Matrix4, MeshStandardMaterial, RGBAFormat, Vector3,
} from 'three';
import { createFacelessHead, type HumanRig } from './HumanRig';
import type { JointSurface } from './JointSurface';
import { loadTissueData, TissueCage } from './TissueCage';
import { limbFrameNodes, RigidLimbs } from './RigidLimbs';
import type { Stretch3DSpec } from './types';

type Layer = 'skeleton' | 'muscle';
type Metadata = {
  version: 2;
  layer: Layer;
  vertices: number;
  indices: number;
  bindings: number;
  parts: [number, number, string, string][];
  targets: Record<string, [number, number][]>;
};

type AtlasLayer = {
  mesh: Mesh<BufferGeometry, MeshStandardMaterial>;
  parts: Metadata['parts'];
  colors: Uint8Array;
  targets: Metadata['targets'];
  nodes: Uint16Array;
  weights: Float32Array;
  link: Uint32Array;
  rest: Float32Array;
  points: Float32Array;
  active?: string;
};

function restoreIndices(data: Uint32Array, limit: number) {
  let value = 0;
  for (let i = 0; i < data.length; ++i) {
    value = (value + data[i]) >>> 0;
    if (value >= limit) throw Error('Invalid tissue vertex');
    data[i] = value;
  }
  return data;
}

// Opposite sides of a fascia have separate colours and normals but an identical
// position. Expand only after the common position has been evaluated and rounded.
function expand(link: Uint32Array, points: Float32Array, out: Float32Array) {
  for (let i = 0, j = 0; i < link.length; i++, j += 3) {
    const k = 3 * link[i];
    out[j] = points[k];
    out[j + 1] = points[k + 1];
    out[j + 2] = points[k + 2];
  }
}

function normalTexture(count: number) {
  const rows = Math.ceil(count / 256);
  const texture = new DataTexture(new Float32Array(rows * 1024), 256, rows, RGBAFormat, FloatType);
  return texture;
}

function atlasHead(): BufferGeometry {
  // The fallback surface uses a long neck insert. The atlas has actual cervical
  // tissues, so round off the jaw and expose the neck while keeping crown height.
  const geometry = createFacelessHead();
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const y = position.getY(i);
    const t = Math.max(0, Math.min(1, (y + .085) / .038));
    const round = .43 + .57 * Math.sqrt(t * (2 - t));
    position.setXYZ(i, position.getX(i) * round, .165 + (y - .165) * .855,
      (position.getZ(i) - .012) * round * 1.04 + .004);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** The same WebGL buffers and atlas skeleton survive exercise and mode changes. */
export class AnatomyAtlas {
  private readonly group = new Group();
  private readonly head = new Mesh(atlasHead(), new MeshStandardMaterial({
    color: 0xd8cec1, roughness: .76,
  }));
  private readonly loading = new Map<Layer, Promise<AtlasLayer>>();
  private readonly layers = new Map<Layer, AtlasLayer>();
  private readonly abort = new AbortController();
  private generation = 0;
  private checkOpeningPose = false;
  private boundary?: Float64Array;

  constructor(private readonly rig: HumanRig, private readonly mobile: boolean) {
    this.group.name = 'AnatomyAtlas';
    this.head.name = 'AtlasHead';
    this.head.matrixAutoUpdate = false;
    this.group.add(this.head);
    this.group.visible = false;
    rig.root.add(this.group);
  }

  async show(mode: Layer | 'skin', spec: Stretch3DSpec): Promise<void> {
    const version = ++this.generation;
    this.checkOpeningPose = false;
    if (mode === 'skin' || this.abort.signal.aborted) {
      this.group.visible = false;
      return;
    }
    try {
      await Promise.all(mode === 'muscle'
        ? [this.get('skeleton'), this.get('muscle')]
        : [this.get('skeleton')]);
    } catch (error) {
      if (this.generation !== version) return;
      throw error;
    }
    if (this.generation !== version) return;
    const muscles = this.layers.get('muscle');
    if (muscles) {
      muscles.mesh.visible = mode === 'muscle';
      if (mode === 'muscle') this.highlight(muscles, spec.slug);
    }
    this.layers.get('skeleton')!.mesh.visible = true;
    this.group.visible = true;
    this.update();
    this.checkOpeningPose = mode === 'muscle';
  }

  private readonly point = new Vector3();
  private cage?: TissueCage;
  private cageRequest?: Promise<TissueCage>;
  private nodes?: DataTexture;
  private surface?: JointSurface;
  private limbs?: RigidLimbs;
  private readonly rootInverse = new Matrix4();

  private getCage() {
    if (!this.cageRequest) {
      this.cageRequest = TissueCage.load(import.meta.env.BASE_URL + 'anatomy/cage.bin', this.abort.signal)
        .then(cage => {
          if (this.abort.signal.aborted) throw new DOMException('Atlas disposed', 'AbortError');
          this.nodes = normalTexture(cage.positions.length / 3 + limbFrameNodes);
          return this.cage = cage;
        }).catch(error => {
          this.cageRequest = undefined;
          throw error;
        });
    }
    return this.cageRequest;
  }

  update(): void {
    if (!this.group.visible || !this.cage || !this.nodes) return;
    const cage = this.cage;
    this.surface ??= this.rig.root.getObjectByName('HumanSurface') as JointSurface;
    if (!this.surface || this.surface.geometry.attributes.position.count !== cage.surfaceCount) {
      throw Error('Anatomy requires its matching body surface');
    }
    this.rootInverse.copy(this.rig.root.matrixWorld).invert();
    this.head.matrix.multiplyMatrices(this.rootInverse, this.rig.joints.head.matrixWorld);
    this.head.matrixWorldNeedsUpdate = true;
    // Include final IK, grip, breathing, deep-fold and contact corrections.
    const p = cage.positions;
    // show() prepares a complete mesh. The first render samples the pose
    // again. In muscle view every tissue position derives from the boundary,
    // so an identical boundary needs neither another solve nor another map.
    // Bones in skeleton view also depend on the fitted limb frames.
    const size = 3 * cage.surfaceCount;
    if (this.checkOpeningPose) {
      this.checkOpeningPose = false;
      const next = (this.boundary ??= new Float64Array(size));
      this.surface.writeBoundary(next, this.point);
      let i = 0;
      while (i < size && Object.is(next[i], p[i])) ++i;
      if (i === size) return;
      cage.solve(next);
    } else {
      this.surface.writeBoundary(p, this.point);
      cage.solve(p.subarray(0, size));
    }
    this.updateLayers(cage, this.nodes, this.surface);
  }

  private updateLayers(cage: TissueCage, texture: DataTexture, surface: JointSurface): void {
    const p = cage.positions;
    const data = texture.image.data as unknown as Float32Array;
    for (let i = 0, j = 0; i < p.length; i += 3, j += 4) {
      data[j] = p[i];
      data[j + 1] = p[i + 1];
      data[j + 2] = p[i + 2];
    }
    texture.needsUpdate = true;
    const skeleton = this.layers.get('skeleton')!;
    const boneView = !this.layers.get('muscle')?.mesh.visible;
    if (boneView) this.limbs ??= new RigidLimbs(skeleton.mesh.geometry, skeleton.parts,
      skeleton.rest, cage.rest, surface.skeleton, this.rig.joints);
    this.limbs?.setEnabled(boneView);
    for (const { mesh, nodes, weights, points, link } of this.layers.values()) {
      if (!mesh.visible) continue;
      cage.map(nodes, weights, points);
      const position = mesh.geometry.getAttribute('position') as BufferAttribute;
      expand(link, points, position.array as Float32Array);
      if (boneView && mesh === skeleton.mesh) {
        this.limbs!.update(this.rootInverse, position.array as Float32Array, data);
      }
      position.needsUpdate = true;
    }
  }

  dispose(): void {
    this.generation++;
    this.abort.abort();
    this.group.visible = false;
    this.group.removeFromParent();
    this.head.geometry.dispose();
    this.head.material.dispose();
    for (const { mesh } of this.layers.values()) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    this.layers.clear();
    this.loading.clear();
    this.nodes?.dispose();
    this.boundary = undefined;
    this.checkOpeningPose = false;
    this.cage = undefined;
    this.cageRequest = undefined;
    this.limbs = undefined;
    this.group.clear();
  }

  private get(layer: Layer): Promise<AtlasLayer> {
    let result = this.loading.get(layer);
    if (!result) {
      result = this.load(layer).catch(error => {
        this.loading.delete(layer);
        throw error;
      });
      this.loading.set(layer, result);
    }
    return result;
  }

  private async load(layer: Layer): Promise<AtlasLayer> {
    const url = import.meta.env.BASE_URL + 'anatomy/' + layer + (this.mobile ? '-mobile' : '') + '.bin';
    const { signal } = this.abort;
    // Stream the layer immediately while the shared solver is compiling.
    const [bytes, cage] = await Promise.all([loadTissueData(url, signal), this.getCage()]);
    if (signal.aborted) throw new DOMException('Atlas disposed', 'AbortError');
    const result = this.decode(bytes, layer, cage);
    result.mesh.name = layer === 'muscle' ? 'AtlasMuscles' : 'AtlasSkeleton';
    result.mesh.visible = false;
    result.mesh.frustumCulled = false;
    this.group.add(result.mesh);
    this.layers.set(layer, result);
    return result;
  }

  /** Packed streams from scripts/anatomy/pack_tissues.py, little endian. */
  private decode(bytes: ArrayBuffer, layer: Layer, cage: TissueCage): AtlasLayer {
    const size = new DataView(bytes).getUint32(0, true);
    const meta: Metadata = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, size)));
    const { vertices: n, indices: count, bindings: b } = meta;
    let offset = 4 + size;
    if (meta.layer !== layer || meta.version !== 2 || ![n, count, b].every(x => Number.isSafeInteger(x) && x > 0)
        || count % 3 || offset + n * (layer === 'muscle' ? 12 : 10) + count * 4 + b * 12 !== bytes.byteLength) {
      throw Error('Invalid anatomy mesh layout');
    }
    const index = restoreIndices(new Uint32Array(bytes, offset, count), n);
    offset += count * 4;
    const link = restoreIndices(new Uint32Array(bytes, offset, n), b);
    offset += n * 4;
    const geometry = new BufferGeometry();
    if (layer === 'muscle') {
      geometry.setAttribute('fiber', new BufferAttribute(new Int16Array(bytes, offset, n), 1));
      offset += n * 2;
    }
    const packed = new Uint8Array(bytes, offset);
    const read24 = (j: number) => packed[j] | packed[j+1] << 8 | packed[j+2] << 16;
    const { nodes, weights, points } = cage.bindings(b);
    const cells = cage.tetrahedra, nodeCount = cage.positions.length / 3;
    let cursor = 0;
    for (let i = 0; i < nodes.length; i += 4, cursor += 3) {
      const code = read24(cursor), cell = (code >>> 6) * 4;
      const a = code >> 4 & 3, b = code >> 2 & 3, c = code & 3;
      if (cell >= cells.length || a === b || a === c || b === c) throw Error('Invalid tissue cell');
      nodes[i] = cells[cell + a];
      nodes[i+1] = cells[cell + b];
      nodes[i+2] = cells[cell + c];
      nodes[i+3] = cells[cell + 6 - a - b - c];
      if (nodes[i] >= nodeCount || nodes[i+1] >= nodeCount ||
          nodes[i+2] >= nodeCount || nodes[i+3] >= nodeCount) throw Error('Invalid cage node');
    }
    const normal = new Int16Array(n * 3);
    for (let i = 0; i < normal.length; i += 3, cursor += 3) {
      const code = read24(cursor);
      let x = (code >> 12) / 2047.5 - 1, y = (code & 4095) / 2047.5 - 1;
      const z = 1 - Math.abs(x) - Math.abs(y);
      if (z < 0) {
        const u = (1 - Math.abs(y)) * Math.sign(x);
        y = (1 - Math.abs(x)) * Math.sign(y);
        x = u;
      }
      const scale = 32767 / Math.sqrt(x*x + y*y + z*z);
      normal[i] = Math.round(x * scale);
      normal[i+1] = Math.round(y * scale);
      normal[i+2] = Math.round(z * scale);
    }
    // The first three coefficients are exact binary fractions. The largest
    // coefficient is stored implicitly so the partition always sums to one.
    const unit = 16777216;
    for (let i = 0; i < weights.length; i += 4, cursor += 9) {
      const a = read24(cursor), b = read24(cursor + 3), c = read24(cursor + 6);
      const remaining = unit - a - b - c;
      if (remaining < 0) throw Error('Invalid cage weight');
      weights[i] = a / unit;
      weights[i+1] = b / unit;
      weights[i+2] = c / unit;
      weights[i+3] = remaining / unit;
    }
    const colors = new Uint8Array(bytes, offset + cursor, n * 3);

    // Each validated binding contributes four 16-bit indices. Copy those
    // as two words to every linked vertex, keeping the original byte order.
    const frame = new Uint16Array(n * 4);
    const nodePairs = new Uint32Array(nodes.buffer, nodes.byteOffset, nodes.length / 2);
    const framePairs = new Uint32Array(frame.buffer);
    for (let i = 0; i < link.length; i++) {
      const source = 2 * link[i];
      framePairs[2*i] = nodePairs[source];
      framePairs[2*i+1] = nodePairs[source+1];
    }
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(n * 3), 3).setUsage(DynamicDrawUsage));
    geometry.setAttribute('normal', new BufferAttribute(normal, 3, true));
    geometry.setAttribute('frame', new BufferAttribute(frame, 4));
    geometry.setAttribute('color', new BufferAttribute(layer === 'muscle' ? colors.slice() : colors, 3, true));
    geometry.setIndex(new BufferAttribute(index, 1));
    const material = new MeshStandardMaterial({ vertexColors: true, roughness: layer === 'muscle' ? .62 : .79 });
    // A normal is a covector. Apply the cofactor of the posed cell on the
    // GPU, including shear and local compression, with no per-frame normal upload.
    material.customProgramCacheKey = () => 'tissue-' + layer;
    material.onBeforeCompile = shader => {
      shader.uniforms.cageNodes = { value: this.nodes };
      shader.vertexShader = `
        uniform highp sampler2D cageNodes;
        attribute vec4 frame;
        vec3 cageNode(float i) {
          int id = int(i);
          return texelFetch(cageNodes, ivec2(id & 255, id >> 8), 0).xyz;
        }
      ` + shader.vertexShader.replace('#include <beginnormal_vertex>', `
        vec3 ori = cageNode(frame.x);
        vec3 e1 = cageNode(frame.y) - ori;
        vec3 e2 = cageNode(frame.z) - ori;
        vec3 e3 = cageNode(frame.w) - ori;
        vec3 objectNormal = normalize(normal.x * cross(e2,e3) +
          normal.y * cross(e3,e1) + normal.z * cross(e1,e2));
      `);
      if (layer === 'muscle') {
        shader.vertexShader = 'attribute float fiber; varying float vFiber;\n' +
          shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvFiber = fiber * 0.0625;');
        shader.fragmentShader = 'varying float vFiber;\n' +
          shader.fragmentShader.replace('#include <color_fragment>', `
            #include <color_fragment>
            float fade = 1.0 - smoothstep(0.85, 3.0, fwidth(vFiber));
            diffuseColor.rgb *= 1.0 + fade * (0.074 * sin(vFiber) + 0.033 * cos(vFiber * 1.71));
          `);
      }
    };
    const mesh = new Mesh(geometry, material);
    return {
      mesh, parts: meta.parts, colors, targets: meta.targets, nodes, weights, points, link,
      // The runtime needs only posed locations. Diagnostics can reconstruct
      // the undeformed buffer on demand, even at a non-neutral starting pose.
      get rest() {
        const neutral = new Float32Array(points.length), rest = new Float32Array(3 * n);
        cage.map(nodes, weights, neutral, cage.rest);
        expand(link, neutral, rest);
        return rest;
      },
    };
  }

  private highlight(layer: AtlasLayer, slug: string): void {
    if (layer.active === slug) return;
    const attribute = layer.mesh.geometry.getAttribute('color') as BufferAttribute;
    const colors = attribute.array as Uint8Array;
    for (const [start, count] of layer.targets[layer.active ?? ''] ?? []) {
      colors.set(layer.colors.subarray(start * 3, (start + count) * 3), start * 3);
      attribute.addUpdateRange(start * 3, count * 3);
    }
    for (const [start, count] of layer.targets[slug] ?? []) {
      attribute.addUpdateRange(start * 3, count * 3);
      for (let i = start * 3; i < (start + count) * 3; i += 3) {
        const shade = Math.min(1, layer.colors[i] / 76);
        colors[i] = 204 * shade;
        colors[i + 1] = 20 * shade + layer.colors[i + 1] * .17;
        colors[i + 2] = 14 * shade + layer.colors[i + 2] * .17;
      }
    }
    attribute.needsUpdate = true;
    layer.active = slug;
  }
}
