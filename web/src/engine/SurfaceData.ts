import { SkinRings } from './SkinRings';
import { unpackSurface } from './SurfacePack';

interface Accessor {
  type: string;
  count: number;
  componentType: number;
  bufferView?: number;
  byteOffset?: number;
  normalized?: boolean;
  sparse?: {
    count: number;
    indices: { bufferView: number; componentType: number; byteOffset?: number };
    values: { bufferView: number; byteOffset?: number };
  };
}

interface PackedSurface {
  nodes: {
    name: string;
    mesh?: number;
    skin?: number;
    children?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    matrix?: number[];
  }[];
  skins: { joints: number[] }[];
  buffers: { byteLength: number }[];
  bufferViews: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
  accessors: Accessor[];
  meshes: {
    primitives: {
      mode?: number;
      attributes: Record<string, number>;
      indices: number;
      targets?: { POSITION: number; NORMAL: number }[];
      extras?: Record<string, unknown>;
    }[];
  }[];
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsupported or corrupt human surface');
}

/** Decode the single untransformed mesh from build_human_glb.py without
 * loading the renderer. Dense arrays need private storage because the rig
 * edits weights and hand poses. Expand only sparse shape keys. */
export function parseSurface(source: ArrayBuffer) {
  const { glb: data, bindings } = unpackSurface(source);
  check(data.byteLength >= 28);
  const header = new DataView(data);
  const word = (i: number) => header.getUint32(i, true);
  check(word(0) === 0x46546c67 && word(4) === 2 && word(8) === data.byteLength && word(16) === 0x4e4f534a);
  const length = word(12),
    start = 28 + length;
  check(start <= data.byteLength && length % 4 === 0);
  check(word(start - 4) === 0x004e4942 && word(start - 8) + start === data.byteLength);
  const file: PackedSurface = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length)));
  check(file.buffers.length === 1 && file.buffers[0].byteLength === data.byteLength - start);
  check(file.meshes.length === 1 && file.meshes[0].primitives.length === 1 && file.skins.length === 1);
  const meshNodes = file.nodes.filter((n) => n.mesh !== undefined);
  check(meshNodes.length === 1 && meshNodes[0].mesh === 0 && meshNodes[0].skin === 0);
  let node = meshNodes[0];
  for (let i = 0; ; i++) {
    check(i < file.nodes.length && !node.matrix && !node.translation && !node.rotation && !node.scale);
    const id = file.nodes.indexOf(node);
    const parent = file.nodes.find((n) => n.children?.includes(id));
    if (!parent) break;
    node = parent;
  }
  const prim = file.meshes[0].primitives[0];
  check(prim.mode == null || prim.mode === 4);
  const jointNames = file.skins[0].joints.map((i) => file.nodes[i].name);
  check(
    jointNames.length &&
      jointNames.every((name) => typeof name === 'string' && name.length > 0) &&
      new Set(jointNames).size === jointNames.length
  );

  function view(id: number, component: number, size: number) {
    check(Number.isSafeInteger(size) && size > 0);
    const info = file.bufferViews[id];
    const Type = component === 5126 ? Float32Array : component === 5123 ? Uint16Array : Uint8Array;
    check(info.buffer === 0 && !info.byteStride && info.byteLength === size * Type.BYTES_PER_ELEMENT);
    const offset = info.byteOffset ?? 0;
    check(Number.isInteger(offset) && offset >= 0 && offset + info.byteLength <= file.buffers[0].byteLength);
    const array = new Type(data, start + offset, size);
    if (array instanceof Float32Array) {
      for (let i = 0; i < size; i++) if (!Number.isFinite(array[i])) check(false);
    }
    return array;
  }
  const attr = prim.attributes;
  const count = file.accessors[attr.POSITION].count;
  check(Number.isInteger(count) && count > 0 && count <= 65536);
  function attribute(id: number, width: number, component = 5126) {
    const a = file.accessors[id];
    check(
      a.type === (width === 1 ? 'SCALAR' : 'VEC' + width) &&
        a.componentType === component &&
        (width === 1 ? a.count > 0 && a.count % 3 === 0 : a.count === count) &&
        !a.byteOffset &&
        !a.normalized
    );
    if (!a.sparse) {
      check(a.bufferView !== undefined);
      return view(a.bufferView, component, a.count * width).slice();
    }
    const s = a.sparse;
    check(
      component === 5126 &&
        width === 3 &&
        a.bufferView == null &&
        s.count > 0 &&
        s.count <= count &&
        s.indices.componentType === 5123 &&
        !s.indices.byteOffset &&
        !s.values.byteOffset
    );
    const ids = view(s.indices.bufferView, 5123, s.count);
    const values = view(s.values.bufferView, 5126, s.count * 3);
    const dense = new Float32Array(count * 3);
    for (let i = 0; i < s.count; i++) {
      check(ids[i] < count && (!i || ids[i] > ids[i - 1]));
      for (let j = 0; j < 3; j++) dense[ids[i] * 3 + j] = values[i * 3 + j];
    }
    return dense;
  }

  const position = attribute(attr.POSITION, 3);
  const normal = attribute(attr.NORMAL, 3);
  const joints = attribute(attr.JOINTS_0, 4, 5121);
  const weights = attribute(attr.WEIGHTS_0, 4);
  const indices = attribute(prim.indices, 1, 5123);
  for (let i = 0; i < indices.length; i++) if (indices[i] >= count) check(false);
  for (let i = 0; i < weights.length; i += 4) {
    let sum = 0;
    for (let j = i; j < i + 4; j++) {
      if (joints[j] >= jointNames.length || weights[j] < 0 || weights[j] > 1) check(false);
      sum += weights[j];
    }
    check(Math.abs(sum - 1) <= 0.01);
    const scale = 1 / sum;
    for (let j = i; j < i + 4; j++) weights[j] *= scale;
  }
  const poses = prim.targets?.map((t) => attribute(t.POSITION, 3));
  const normals = prim.targets?.map((t) => attribute(t.NORMAL, 3));
  const rings = new SkinRings(count, indices);
  return {
    position,
    normal,
    joints,
    weights,
    indices,
    poses,
    normals,
    bindings,
    jointNames,
    rings,
    extras: prim.extras,
  };
}

export type SurfaceData = ReturnType<typeof parseSurface>;

/** All shoulder fields share one backing store. Transfer it only once. */
export function surfaceTransfers(value: SurfaceData): ArrayBuffer[] {
  const { position, normal, joints, weights, indices, rings, poses, normals, bindings } = value;
  const arrays: ArrayBufferView[] = [
    position,
    normal,
    joints,
    weights,
    indices,
    rings.offsets,
    rings.ids,
    ...(poses ?? []),
    ...(normals ?? []),
  ];
  if (bindings) arrays.push(bindings[0].vertices);
  return arrays.map((a) => a.buffer as ArrayBuffer);
}
