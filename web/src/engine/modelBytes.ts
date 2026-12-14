/** Start fetching and decompressing in parallel with the Three.js module.
 * Return null on failure to keep the procedural model usable offline. */
export async function fetchModelBytes(): Promise<ArrayBuffer | null> {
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
