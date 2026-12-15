import { parseSurface, surfaceTransfers } from './SurfaceData';

self.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
  const model = parseSurface(data);
  self.postMessage(model, { transfer: surfaceTransfers(model) });
};
