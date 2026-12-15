import type { SurfaceData } from './SurfaceData';

// Keep the stage's byte-loading API independent of the decoder. Key by the
// download, not by URL. A cancelled load can be collected, and two stages
// must never share the mutable positions and skin weights of the same rig.
export const preparedSurfaces = new WeakMap<ArrayBuffer, SurfaceData>();

/** Start the one-shot decoder during the download. Keep the input until
 * the worker replies, so blocked worker scripts, timeouts and old browsers
 * can all run the same decoder locally without a second download. */
export async function fetchModelBytes(Parser?: new () => Worker): Promise<ArrayBuffer | null> {
  const bytes = downloadSurface();
  if (!Parser || typeof Worker === 'undefined') return bytes;
  let parser: Worker;
  try {
    parser = new Parser();
  } catch {
    return bytes;
  }
  let timeout: number | undefined;
  try {
    const result = new Promise<SurfaceData | null>(resolve => {
      parser.onerror = event => {
        event.preventDefault();
        resolve(null);
      };
      parser.onmessageerror = () => resolve(null);
      parser.onmessage = event => resolve(event.data);
    });
    const data = await bytes;
    if (!data) return null;
    parser.postMessage(data);
    // Bound only CPU work, never the network request.
    const stalled = new Promise<null>(resolve => {
      timeout = window.setTimeout(() => resolve(null), 160);
    });
    const parsed = await Promise.race([result, stalled]);
    if (parsed) preparedSurfaces.set(data, parsed);
    return data;
  } catch {
    return bytes;
  } finally {
    window.clearTimeout(timeout);
    parser.terminate();
  }
}

/** Start fetching and decompressing in parallel with the Three.js module.
 * Return null on failure to keep the procedural model usable offline. */
async function downloadSurface(): Promise<ArrayBuffer | null> {
  try {
    const url = document.querySelector<HTMLLinkElement>('#human-model')!.href;
    const response = await fetch(url);
    if (!response.ok) throw Error('Human model HTTP ' + response.status);
    let data: ArrayBuffer;
    if (url.endsWith('.bin') && response.body && typeof DecompressionStream !== 'undefined') {
      data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    } else {
      data = await response.arrayBuffer();
      if (url.endsWith('.bin')) {
        const { gunzipSync } = await import('three/examples/jsm/libs/fflate.module.js');
        data = gunzipSync(new Uint8Array(data)).buffer as ArrayBuffer;
      }
    }
    return data;
  } catch (error) {
    console.warn('无法读取人体网格，将使用简化模型。', error);
    return null;
  }
}
