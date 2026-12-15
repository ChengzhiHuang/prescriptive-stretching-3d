import type { TypedArray } from 'three';

/** Packed one-ring adjacency. Every incident face contributes the opposite
 * two vertices, in winding order. Both skin corrections and flood filling
 * use this index without allocating an array per vertex. */
export class SkinRings {
  readonly offsets: Uint32Array;
  readonly ids: Uint32Array;

  constructor(count: number, indices: TypedArray) {
    this.offsets = new Uint32Array(count + 1);
    this.ids = new Uint32Array(indices.length * 2);
    for (let i = 0; i < indices.length; i++) this.offsets[indices[i] + 1] += 2;
    for (let i = 1; i <= count; i++) this.offsets[i] += this.offsets[i - 1];
    const next = this.offsets.slice();
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i],
        b = indices[i + 1],
        c = indices[i + 2];
      this.ids[next[a]++] = b;
      this.ids[next[a]++] = c;
      this.ids[next[b]++] = c;
      this.ids[next[b]++] = a;
      this.ids[next[c]++] = a;
      this.ids[next[c]++] = b;
    }
  }
}
