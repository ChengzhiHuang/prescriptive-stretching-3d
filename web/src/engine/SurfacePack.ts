// Order in the packed surface. All entries are exact JS numbers, including
// distances, trigonometric thresholds and winding-ordered local indices.
export const shoulderFields = [
  'vertices',
  'blend',
  'distancePower',
  'wallFade',
  'outer',
  'baseMask',
  'armFade',
  'axilla',
  'slide',
  'axillary',
  'ring',
  'capFaces',
  'cap',
  'front',
  'posteriorEdges',
  'hinges',
] as const;
export type ShoulderBinding = Record<(typeof shoulderFields)[number], Float64Array>;
export type ShoulderPair = readonly [ShoulderBinding, ShoulderBinding];

// SHD1. Magic, GLB size, three [byte offset, scalar count] pairs for
// positions/normals/indices and the length of each shoulder field.
export const surfaceMagic = 0x31444853;
export const lengthsStart = 8;
export const headerWords = lengthsStart + 2 * shoulderFields.length;
export const tableOffset = (size: number) => headerWords * 4 + Math.ceil(size / 8) * 8;

// Reassemble the four bytes of each word. The two halves of a Float64
// field use separate planes but are written to alternating words.
function restore(planes: Uint8Array, destination: Uint32Array, stride: 1 | 2) {
  const count = destination.length / stride;
  for (let half = 0; half < stride; half++) {
    const start = 4 * half * count;
    for (let i = start, end = start + count, j = half; i < end; ++i, j += stride) {
      destination[j] =
        planes[i] | (planes[count + i] << 8) | (planes[2 * count + i] << 16) | (planes[3 * count + i] << 24);
    }
  }
}

export function unpackSurface(data: ArrayBuffer): { glb: ArrayBuffer; bindings?: ShoulderPair } {
  if (data.byteLength < 4 || new DataView(data).getUint32(0, true) !== surfaceMagic) return { glb: data };
  if (data.byteLength < headerWords * 4) throw Error('Truncated packed surface');
  const header = new Uint32Array(data, 0, headerWords);
  const size = header[1],
    start = tableOffset(size);
  let expected = start;
  for (let i = lengthsStart; i < header.length; i++) expected += header[i] * 8;
  if (size < 28 || size % 4 || expected !== data.byteLength) throw Error('Invalid packed surface lengths');

  const source = new Uint8Array(data, headerWords * 4, size);
  const payload = new DataView(data, source.byteOffset).getUint32(12, true) + 28;
  if (payload > size || payload % 4) throw Error('Invalid packed surface payload');
  const glb = new ArrayBuffer(size);
  new Uint8Array(glb).set(source.subarray(0, payload));
  restore(source.subarray(payload), new Uint32Array(glb, payload), 1);
  for (const field of [2, 4, 6]) {
    const offset = header[field],
      count = header[field + 1],
      width = field === 6 ? 2 : 4;
    if (offset < payload || offset % width || !count || count % 3 || offset + width * count > size) {
      throw Error('Invalid packed surface attribute');
    }
    if (field === 6) {
      const indices = new Uint16Array(glb, offset, count);
      for (let i = 2; i < count; ++i) indices[i] += indices[i - 2];
    } else {
      const bits = new Uint32Array(glb, offset, count);
      for (let i = 3; i < count; ++i) bits[i] ^= bits[i - 3];
    }
  }

  // Retain only the tables once the GLB attributes have been decoded.
  const tables = new Float64Array((data.byteLength - start) / 8);
  restore(new Uint8Array(data, start), new Uint32Array(tables.buffer), 2);
  let field = lengthsStart,
    offset = 0;
  function readSide() {
    const binding = {} as ShoulderBinding;
    for (const key of shoulderFields) {
      const length = header[field++];
      binding[key] = tables.subarray(offset, offset + length);
      offset += length;
    }
    const count = binding.vertices.length;
    if (
      !count ||
      binding.hinges.length % 6 ||
      binding.capFaces.length % 3 ||
      binding.posteriorEdges.length % 3 ||
      [
        binding.blend,
        binding.distancePower,
        binding.wallFade,
        binding.outer,
        binding.baseMask,
        binding.armFade,
        binding.axilla,
        binding.slide,
        binding.axillary,
      ].some((v) => v.length !== count)
    ) {
      throw Error('Invalid shoulder binding');
    }
    // Variable-width rows drive bounded loops in the live contact solver.
    for (const [values, stride, countIndex] of [
      [binding.cap, 4, 1],
      [binding.front, 3, 2],
    ] as const) {
      for (let j = 0; j < values.length; ) {
        const neighbors = values[j + countIndex];
        if (!Number.isSafeInteger(neighbors) || neighbors < 1 || j + stride + neighbors > values.length) {
          throw Error('Invalid shoulder neighborhood');
        }
        j += stride + neighbors;
      }
    }
    return binding;
  }
  return { glb, bindings: [readSide(), readSide()] };
}
