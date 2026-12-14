import {
  Bone, BufferAttribute, BufferGeometry, Group, MathUtils, Matrix4, Mesh, MeshStandardMaterial, Skeleton, SkinnedMesh,
} from 'three';
import { createFacelessHead, type HumanRig } from './HumanRig';
import { atlasForearm } from './AtlasForearm';
import { atlasInterlace } from './AtlasHand';
import { HandSurface } from './HandSurface';
import { atlasShoulder } from './AtlasShoulder';
import type { Stretch3DSpec } from './types';

type Layer = 'skeleton' | 'muscle';
type Metadata = {
  version: 1;
  parts?: [number,number,string,string][];
  layer: Layer;
  vertices: number;
  indices: number;
  joints: [string, number, number, number][];
  targets: Record<string, [number, number][]>;
  deltoids?: Record<string, [number, number][]>;
};

type AtlasLayer = {
  mesh: SkinnedMesh<BufferGeometry, MeshStandardMaterial>;
  parts?: Metadata['parts'];
  hands: (HandSurface | undefined)[];
  guides: (() => void)[];
  colors: Uint8Array;
  targets: Metadata['targets'];
  active?: string;
};

// The clavicular fibres pass in front of the joint, the acromial and
// spinal fibres around its outer surface. Rotating all three bellies about
// a single pivot pulls the scapular origin away when the arm approaches 180°.
function deltoidWrap(side: string, ranges: [number, number][], shoulder: Bone,
                      geometry: BufferGeometry, bones: Bone[], inverses: Matrix4[]) {
  const arm = bones.indexOf(shoulder);
  const clavicle = bones.indexOf(shoulder.parent as Bone);
  const blade = bones.findIndex(b => b.name === 'scapula' + side);
  const sign = side === 'R' ? -1 : 1;
  const pivot = new Bone(), front = new Bone();
  pivot.name = 'deltoidWrap' + side;
  front.name = 'deltoidClavicular' + side;
  const joint = bones.length;
  bones.push(pivot, front);
  inverses.push(inverses[arm].clone(), inverses[arm].clone());
  const { position, skinIndex: indices } = geometry.attributes;
  const weights = geometry.getAttribute('skinWeight') as BufferAttribute;
  const samples: [number, number, number, number][] = [];
  for (const [start, n] of ranges) {
    let anterior = false;
    for (let i = start; i < start + n; i++) {
      if (indices.getX(i) === clavicle || indices.getY(i) === clavicle) {
        anterior = true;
        break;
      }
    }
    for (let i = start; i < start + n; i++) {
      const slot = indices.getX(i) === arm ? 0 : 1;
      const w = weights.array[i * 4 + slot];
      if (!w || indices.getComponent(i, slot) !== arm || weights.getZ(i)) continue;
      if (w === 255) indices.setY(i, anterior ? clavicle : blade);
      indices.setZ(i, joint + Number(anterior));
      // Measure along the fibre fan, in metres relative to the bind shoulder.
      // Keep the broad medial origin near the spine of the scapula and the
      // narrow distal insertion on the moving humerus.
      const lateral = Math.abs(position.getX(i)), down = 1.401 - position.getY(i);
      const belly = anterior ? MathUtils.smoothstep(down, -.010, .031)
        : MathUtils.smoothstep(down + (lateral - .190) * .18, -.021, .055) * MathUtils.smoothstep(lateral, .108, .185);
      const distal = MathUtils.smoothstep(down, .030, .097);
      const wrap = belly * (1 - distal);
      samples.push([i * 4, weights.array[i * 4], wrap, slot === 0 ? distal : 1 - wrap - distal]);
    }
  }
  let previous = -1;
  return () => {
    const { x, z } = shoulder.quaternion;
    const lift = MathUtils.smoothstep(2 * (x * x + z * z) - 1, .25, .94);
    pivot.position.copy(shoulder.position);
    pivot.position.x += sign * .009 * lift;
    pivot.position.y -= .019 * lift;
    pivot.position.z -= .020 * lift;
    pivot.rotation.set(-1.85 * lift, -sign * .7 * lift, sign * .5 * lift);
    pivot.scale.setScalar(1 - .02 * lift);
    pivot.updateMatrix();
    pivot.matrixWorld.multiplyMatrices(shoulder.parent!.matrixWorld, pivot.matrix);
    front.position.copy(shoulder.position);
    front.position.x += sign * .027 * lift;
    front.position.y -= .020 * lift;
    front.position.z += .016 * lift;
    front.rotation.set(-.25 * lift, -sign * .1 * lift, sign * 2.72 * lift);
    front.updateMatrix();
    front.matrixWorld.multiplyMatrices(shoulder.parent!.matrixWorld, front.matrix);
    if (lift === previous) return;
    previous = lift;
    for (const [offset, first, fraction, target] of samples) {
      const added = Math.round(255 * fraction * lift);
      const keep = Math.min(255 - added, Math.round(first * (1 - lift) + 255 * target * lift));
      weights.array[offset] = keep;
      weights.array[offset + 1] = 255 - added - keep;
      weights.array[offset + 2] = added;
    }
    for (const [start, count] of ranges) weights.addUpdateRange(start * 4, count * 4);
    weights.needsUpdate = true;
  };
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
  }

  update(): void {
    if (!this.group.visible) return;
    // Skinned layers follow the rig's existing bone matrices on the GPU.
    this.head.matrix.copy(this.rig.root.matrixWorld).invert().multiply(this.rig.joints.head.matrixWorld);
    this.head.matrixWorldNeedsUpdate = true;
    for (const { mesh, hands, parts, guides } of this.layers.values()) {
      if (!mesh.visible) continue;
      for (const wrap of guides) wrap();
      if (!this.rig.grip && !this.rig.interlace && !hands.length) continue;
      for (let i = 0; i < 2; i++) {
        const grip = this.rig.grip?.[i] ?? 0;
        if ((grip || this.rig.interlace) && !hands[i]) {
          const wrist = this.rig.joints[i ? 'wristL' : 'wristR'];
          const index = mesh.skeleton.bones.indexOf(wrist);
          const inverse = mesh.skeleton.boneInverses[index];
          const side = i ? -1 : 1;
          hands[i] = new HandSurface(mesh.geometry, index, inverse, side,
            atlasInterlace(mesh.geometry, inverse, side, parts));
        }
        hands[i]?.setAmount(grip, i === 0 && this.rig.releasingRightHand, this.rig.interlace);
      }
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
      mesh.skeleton.dispose();
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    this.layers.clear();
    this.loading.clear();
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
    const response = await fetch(url, { signal });
    if (!response.ok) throw Error('Anatomy ' + layer + ' HTTP ' + response.status);
    let bytes: ArrayBuffer;
    if (response.body && typeof DecompressionStream !== 'undefined') {
      bytes = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    } else {
      const { gunzipSync } = await import('three/examples/jsm/libs/fflate.module.js');
      bytes = gunzipSync(new Uint8Array(await response.arrayBuffer())).buffer as ArrayBuffer;
    }
    if (signal.aborted) throw new DOMException('Atlas disposed', 'AbortError');
    const result = this.decode(bytes, layer);
    result.mesh.name = layer === 'muscle' ? 'AtlasMuscles' : 'AtlasSkeleton';
    result.mesh.visible = false;
    result.mesh.frustumCulled = false;
    this.group.add(result.mesh);
    this.layers.set(layer, result);
    return result;
  }

  /** Packed little-endian streams written by web/scripts/anatomy/build_atlas.py. */
  private decode(bytes: ArrayBuffer, layer: Layer): AtlasLayer {
    const view = new DataView(bytes);
    const jsonSize = view.getUint32(0, true);
    const meta: Metadata = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, jsonSize)));
    const n = meta.vertices, start = 4 + jsonSize;
    const Index = n > 65535 ? Uint32Array : Uint16Array;
    if (meta.layer !== layer || meta.version !== 1 || !Number.isSafeInteger(n) || n <= 0 ||
        meta.indices % 3 || start + n * 20 + meta.indices * Index.BYTES_PER_ELEMENT !== bytes.byteLength) {
      throw Error('Invalid anatomy mesh layout');
    }
    const bones = meta.joints.map(([key]) => this.rig.joints[key]);
    if (bones.some(bone => !bone)) throw Error('Atlas does not match human rig');
    // Never derive inverse bind matrices from the currently displayed exercise.
    const inverses = meta.joints.map(([, x, y, z]) => new Matrix4().makeTranslation(-x, -y, -z));
    const positions = Float32Array.from(new Int16Array(bytes, start, n * 3), value => value / 16384);
    const colors = new Uint8Array(bytes, start + n * 14, n * 4);
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(positions, 3));
    geometry.setAttribute('skinIndex', new BufferAttribute(new Uint8Array(bytes, start + n * 6, n * 4), 4));
    geometry.setAttribute('skinWeight', new BufferAttribute(new Uint8Array(bytes, start + n * 10, n * 4), 4, true));
    geometry.setAttribute('color', new BufferAttribute(layer === 'muscle' ? colors.slice() : colors, 4, true));
    geometry.setIndex(new BufferAttribute(new Index(bytes, start + n * 20, meta.indices), 1));
    geometry.computeVertexNormals();
    const material = new MeshStandardMaterial({ vertexColors: true, roughness: layer === 'muscle' ? .62 : .79 });
    if (layer === 'muscle') {
      geometry.setAttribute('fiber', new BufferAttribute(new Int16Array(bytes, start + n * 18, n), 1));
      // Band-limited striations in bind-space follow each individual muscle when it bends.
      material.onBeforeCompile = shader => {
        shader.vertexShader = 'attribute float fiber; varying float vFiber;\n' +
          shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvFiber = fiber * 0.0625;');
        shader.fragmentShader = 'varying float vFiber;\n' +
          shader.fragmentShader.replace('#include <color_fragment>', `
            #include <color_fragment>
            float fade = 1.0 - smoothstep(0.85, 3.0, fwidth(vFiber));
            diffuseColor.rgb *= 1.0 + fade * (0.074 * sin(vFiber) + 0.033 * cos(vFiber * 1.71));
          `);
      };
    }
    const mesh = new SkinnedMesh(geometry, material);
    const guides = Object.entries(meta.deltoids ?? {}).map(([side, ranges]) =>
      deltoidWrap(side, ranges, this.rig.joints['shoulder' + side], geometry, bones, inverses));
    for (const side of ['R', 'L'] as const) {
      if (layer === 'skeleton') guides.push(atlasForearm(side, bones));
      guides.push(atlasShoulder(side, bones, inverses, geometry, meta.targets['latissimus-dorsi-standing'], meta.parts));
    }
    mesh.bind(new Skeleton(bones, inverses), new Matrix4());
    return { mesh, parts: meta.parts, hands: [], guides, colors, targets: meta.targets };
  }

  private highlight(layer: AtlasLayer, slug: string): void {
    if (layer.active === slug) return;
    const attribute = layer.mesh.geometry.getAttribute('color') as BufferAttribute;
    const colors = attribute.array as Uint8Array;
    for (const [start, count] of layer.targets[layer.active ?? ''] ?? []) {
      colors.set(layer.colors.subarray(start * 4, (start + count) * 4), start * 4);
      attribute.addUpdateRange(start * 4, count * 4);
    }
    for (const [start, count] of layer.targets[slug] ?? []) {
      attribute.addUpdateRange(start * 4, count * 4);
      for (let i = start * 4; i < (start + count) * 4; i += 4) {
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
