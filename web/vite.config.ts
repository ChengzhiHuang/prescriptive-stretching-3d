import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { compressSurface, packSurface } from './src/scripts/packSurface';

let isBuild = false;

export default defineConfig({
  base: './',
  // Embed the small catalogue in the entry module. Keeping the JSON in
  // public/ preserves the external catalogue API and development reloads.
  define: { __BOOK_INDEX__: readFileSync(new URL('./public/data/book_index.json', import.meta.url), 'utf8') },
  plugins: [{
    // Serve the original GLB in dev. Static hosts need not understand
    // Content-Encoding for .glb files, so ship a lossless gzip stream in prod.
    name: 'preload-human',
    configResolved(config) {
      isBuild = config.command === 'build';
    },
    async buildStart() {
      if (!isBuild) return;
      const glb = readFileSync(new URL('./src/assets/human.glb', import.meta.url));
      const source = compressSurface(await packSurface(glb));
      this.emitFile({ type: 'asset', name: 'human.glb.bin', source });
    },
    transformIndexHtml(_html, { bundle }) {
      const items = Object.values(bundle ?? {});
      const asset = items.find(item => item.type === 'asset' && item.names.includes('human.glb.bin'));
      if (bundle && !asset) throw new Error('Missing compressed human model');
      const href = asset ? './' + asset.fileName : '/src/assets/human.glb';
      // The first exercise is embedded in main. Fetch chapters on demand.
      const stage = items.find(item => item.type === 'chunk' && item.name === 'Stage3D');
      // Start the renderer in parallel with layout. The module tag and the
      // dynamic import in main share a URL and a single module instance.
      // main still owns stage creation, navigation and the loading fallback.
      const renderer = stage ? './' + stage.fileName : '';
      const tags = [{ tag: 'link', attrs: { id: 'human-model', rel: 'preload', as: 'fetch', href, crossorigin: 'anonymous' } }];
      if (!renderer) return tags;
      return [
        { tag: 'link', attrs: { rel: 'modulepreload', href: renderer, crossorigin: 'anonymous' } },
        ...tags,
        { tag: 'script', injectTo: 'body', attrs: { type: 'module', async: true, src: renderer, crossorigin: 'anonymous' } },
      ];
    },
  }],
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsDir: 'assets',
    chunkSizeWarningLimit: 1400,
  },
});
