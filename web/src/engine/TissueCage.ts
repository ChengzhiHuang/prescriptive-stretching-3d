/** One harmonic solve drives both anatomical layers. The WASM module in the
 * trusted local asset is compiled from scripts/anatomy/cage/solve.c. */
interface CageExports {
  memory: WebAssembly.Memory;
  base(): number;
  initialize(address: number): number;
  solve(address: number): number;
  deform?(positions: number, nodes: number, weights: number, output: number, count: number): void;
}

// Bindings and their cell table must be from the same release. Version
// asset requests separately from the application bundle on static hosts.
export async function loadTissueData(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url + '?atlas=6', { signal });
  if (!response.ok) throw new Error('Anatomy HTTP ' + response.status);
  if (response.body && typeof DecompressionStream !== 'undefined') {
    return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  }
  const { gunzipSync } = await import('three/examples/jsm/libs/fflate.module.js');
  return gunzipSync(new Uint8Array(await response.arrayBuffer())).buffer as ArrayBuffer;
}

export class TissueCage {
  // The only adaptive split bisects the edge 7418–24064 in solve.c.
  private refined = false;
  private readonly extra: Float64Array;

  get midpoint(): Float64Array | undefined {
    return this.refined ? this.extra : undefined;
  }

  private constructor(
    private readonly kernel: CageExports,
    private readonly address: number,
    public readonly surfaceCount: number,
    public readonly rest: Float64Array,
    public readonly positions: Float64Array,
    public readonly tetrahedra: Uint16Array,
    private free: number,
  ) {
    this.extra = new Float64Array(positions.buffer, positions.byteOffset + positions.byteLength, 3);
  }

  static async load(url: string, signal?: AbortSignal): Promise<TissueCage> {
    return TissueCage.decode(await loadTissueData(url, signal));
  }

  /** Decode an already-decompressed cage.bin. */
  static async decode(bytes: ArrayBuffer): Promise<TissueCage> {
    const [magic, version, wasmLength, modelStart] = new Uint32Array(bytes, 0, 4);
    if (magic !== 0x45474143 || (version !== 1 && version !== 2) || modelStart !== 16 + wasmLength ||
        bytes.byteLength <= modelStart + 288 || (bytes.byteLength - modelStart) % 4 !== 0) {
      throw new Error('Unrecognized tissue cage');
    }
    const { instance } = await WebAssembly.instantiate(bytes.slice(16, modelStart));
    const kernel = instance.exports as unknown as CageExports;
    const start = kernel.base();
    const source = new Uint8Array(bytes, modelStart);
    const [n, nodes, cells, , , allocation] = new Uint32Array(bytes.slice(modelStart, modelStart + 32));
    if (n !== 11901 || nodes <= n || nodes >= 65536 || allocation < source.length || allocation > (32 << 20)) {
      throw new Error('Invalid tissue cage dimensions');
    }
    // Reserve address space before creating views. A later memory.grow would
    // detach every live buffer. The binding arrays replace the JS allocations
    // as each layer arrives. No vertices are allocated on the skin path.
    const free = start + allocation;
    const reserved = kernel.deform ? 24 * 1024 * 1024 : 0;
    const pages = Math.ceil((free + reserved - kernel.memory.buffer.byteLength) / 65536);
    if (pages > 0) kernel.memory.grow(pages);
    const buffer = kernel.memory.buffer;
    if (version === 1) {
      new Uint8Array(buffer, start, source.length).set(source);
    } else {
      // order_bindings.py groups each byte of the little-endian words so
      // gzip can compress similar values together. Restore directly into
      // the kernel once at load time, without a temporary copy per layer.
      new Uint8Array(buffer, start, 32).set(source.subarray(0, 32));
      const count = (source.length - 32) / 4;
      const words = new Uint32Array(buffer, start + 32, count);
      for (let i = 0, j = 32; i < count; ++i, ++j) {
        words[i] = source[j] | (source[j + count] << 8) |
          (source[j + count * 2] << 16) | (source[j + count * 3] << 24);
      }
    }
    const pointStart = kernel.initialize(start);
    if (!pointStart) throw new Error('Tissue cage has invalid neutral cells');
    return new TissueCage(kernel, start, n, new Float64Array(buffer, start + 288, nodes * 3),
      new Float64Array(buffer, pointStart, nodes * 3),
      new Uint16Array(buffer, start + 288 + nodes * 24, cells * 4), free);
  }

  bindings(count: number) {
    const buffer = this.positions.buffer;
    const base = this.free;
    const end = base + count * 36;
    if (!this.kernel.deform || end > buffer.byteLength) {
      return { nodes: new Uint16Array(count * 4), weights: new Float32Array(count * 4),
        points: new Float32Array(count * 3) };
    }
    this.free = end;
    return { nodes: new Uint16Array(buffer, base, count * 4),
      weights: new Float32Array(buffer, base + count * 8, count * 4),
      points: new Float32Array(buffer, base + count * 24, count * 3) };
  }

  /** Pass the final posed skin positions in GLB vertex order. The returned
   * view is overwritten at the next solve. Copy it to keep a prior pose. */
  solve(surface: Float64Array | Float32Array): Float64Array {
    if (surface.length !== this.surfaceCount * 3) throw new RangeError('Wrong cage boundary length');
    this.positions.set(surface);
    const status = this.kernel.solve(this.address);
    this.refined = status === 7;
    if (!status) throw new Error('Tissue cage has an inverted cell');
    return this.positions;
  }

  /** Four cage-node indices and four weights per output vertex. */
  map(nodes: Uint16Array | Uint32Array, weights: Float32Array | Float64Array,
      output: Float32Array | Float64Array, p = this.positions): void {
    if (nodes.length !== weights.length || nodes.length * 3 !== output.length * 4) {
      throw new RangeError('Wrong tissue binding length');
    }
    // Use the same dyadic grid as the offline intersection checks.
    const grid = 8388608;
    const split = this.refined && p === this.positions;
    if (!split && this.kernel.deform && p === this.positions && nodes instanceof Uint16Array
      && weights instanceof Float32Array && output instanceof Float32Array
      && nodes.buffer === p.buffer && weights.buffer === p.buffer && output.buffer === p.buffer) {
      this.kernel.deform(p.byteOffset, nodes.byteOffset, weights.byteOffset, output.byteOffset, nodes.length / 4);
      return;
    }
    const edgeA = 3 * 7418, edgeB = 3 * 24064;
    const dx = 2 * this.extra[0] - p[edgeA] - p[edgeB];
    const dy = 2 * this.extra[1] - p[edgeA + 1] - p[edgeB + 1];
    const dz = 2 * this.extra[2] - p[edgeA + 2] - p[edgeB + 2];
    for (let i = 0, j = 0; i < nodes.length; i += 4, j += 3) {
      const a = 3 * nodes[i], b = 3 * nodes[i + 1], c = 3 * nodes[i + 2], d = 3 * nodes[i + 3];
      const x = weights[i], y = weights[i + 1], z = weights[i + 2], w = weights[i + 3];
      let px = x * p[a] + y * p[b] + z * p[c] + w * p[d];
      let py = x * p[a + 1] + y * p[b + 1] + z * p[c + 1] + w * p[d + 1];
      let pz = x * p[a + 2] + y * p[b + 2] + z * p[c + 2] + w * p[d + 2];
      if (split && (a === edgeA || b === edgeA || c === edgeA || d === edgeA)) {
        // Transfer equal weights from the edge ends to its midpoint. This
        // maps either child cell without rewriting the rest-space binding.
        const wa = a === edgeA ? x : b === edgeA ? y : c === edgeA ? z : w;
        const wb = a === edgeB ? x : b === edgeB ? y : c === edgeB ? z : d === edgeB ? w : 0;
        const shared = Math.min(wa, wb);
        px += shared * dx;
        py += shared * dy;
        pz += shared * dz;
      }
      output[j] = Math.round(px * grid) / grid;
      output[j + 1] = Math.round(py * grid) / grid;
      output[j + 2] = Math.round(pz * grid) / grid;
    }
  }
}
