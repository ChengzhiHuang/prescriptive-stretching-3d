// The native queue owns its submitted snapshot. Generate the next pose in
// the shared JS scratch while Metal filters the previous one.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

export function bindingWords(atlas) {
  const layers = ['muscle', 'skeleton'].map(key => atlas.layers.get(key));
  const words = new Uint32Array(6 * (layers[0].link.length + layers[1].link.length));
  let cursor = 0;
  for (const { nodes, weights, link } of layers) {
    assert.ok(nodes instanceof Uint16Array && weights instanceof Float32Array && nodes.length === weights.length);
    const bits = new Uint32Array(weights.buffer, weights.byteOffset, weights.length);
    for (const id of link) {
      const i = id * 4;
      if (i+3 >= nodes.length) throw Error('Bad vertex binding');
      words[cursor++] = nodes[i] | (nodes[i+1] << 16);
      words[cursor++] = nodes[i+2] | (nodes[i+3] << 16);
      for (let k=0; k<4; k++) words[cursor++] = bits[i+k];
    }
  }
  return words;
}

export function scanner(modulePath, header, offsets, faces, atlas) {
  const api = createRequire(import.meta.url)(modulePath);
  const shader = readFileSync('scripts/anatomy/metal/candidates.metal', 'utf8');
  const handle = api.create(shader, header, offsets, faces, atlas ? bindingWords(atlas) : new Uint32Array());
  return {
    submit: positions => api.submit(handle, positions),
    finish: () => api.finish(handle),
    stats: () => api.stats(handle),
  };
}
