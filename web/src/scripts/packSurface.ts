import { gzipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { loadHumanSurface } from '../engine/HumanSurface';
import { buildShoulderBinding, shoulderFields } from '../engine/ShoulderBinding';
import { headerWords, surfaceMagic, tableOffset } from '../engine/SurfacePack';

function split(input: Uint8Array, planes: Uint8Array, width: 4 | 8) {
  let offset = 0;
  for (let k = 0; k < width; k++) {
    for (let i = k; i < input.length; i += width) planes[offset++] = input[i];
  }
}

// Native zlib produces different bytes across Node versions. Use the
// project's pinned codec and omit the wall-clock timestamp from the header.
export function compressSurface(data: ArrayBuffer) {
  return gzipSync(new Uint8Array(data), { level: 9, mtime: 0 });
}

/** Vite build only. Preserve the GLB and every binding coefficient bit-for-bit. */
export async function packSurface(bytes: Uint8Array): Promise<ArrayBuffer> {
  const glb = new Uint8Array(bytes);
  const model = await loadHumanSurface(Promise.resolve(glb.buffer));
  if (!model?.rings) throw Error('Missing human surface or adjacency');
  const { geometry, rings } = model;
  const tables = [-1, 1].flatMap((sign) => {
    const side = buildShoulderBinding(geometry, rings, sign);
    return shoulderFields.map((key) => side[key]);
  });
  const start = tableOffset(bytes.length);
  const data = new ArrayBuffer(start + tables.reduce((size, table) => size + table.byteLength, 0));
  const length = new DataView(glb.buffer).getUint32(12, true);
  const payload = length + 28;
  const file = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length)));
  const { attributes, indices } = file.meshes[0].primitives[0];
  const fields = [attributes.POSITION, attributes.NORMAL, indices].flatMap((id: number, field) => {
    const accessor = file.accessors[id];
    const view = file.bufferViews[accessor.bufferView];
    if (!view || view.byteStride || accessor.sparse) throw Error('Expected a dense surface attribute');
    const offset = payload + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    // Work backwards on integer bit patterns. Successive vertices often
    // share high bits, and adjacent triangles often repeat an edge.
    if (field === 2) {
      const values = new Uint16Array(glb.buffer, offset, accessor.count);
      for (let i = values.length - 1; i >= 2; --i) values[i] -= values[i - 2];
      return [offset, values.length];
    }
    const bits = new Uint32Array(glb.buffer, offset, 3 * accessor.count);
    for (let i = bits.length - 1; i >= 3; --i) bits[i] ^= bits[i - 3];
    return [offset, bits.length];
  });
  new Uint32Array(data, 0, headerWords).set([
    surfaceMagic,
    bytes.length,
    ...fields,
    ...tables.map((t) => t.length),
  ]);
  const encoded = new Uint8Array(data, headerWords * 4, bytes.length);
  encoded.set(glb.subarray(0, payload));
  split(glb.subarray(payload), encoded.subarray(payload), 4);
  const values = new Float64Array((data.byteLength - start) / 8);
  let offset = 0;
  for (const table of tables) {
    values.set(table, offset);
    offset += table.length;
  }
  split(new Uint8Array(values.buffer), new Uint8Array(data, start), 8);
  return data;
}
