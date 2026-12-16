// Run from web/ on the original registration with two Node binaries:
// node scripts/anatomy/cage/recordPrecision.mjs ARM64_NODE X64_NODE
// No atlas layers or expected output meshes are embedded in these fixtures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { captures, sampleFile, verifyCaptures } from './precisionRegression.mjs';

const [arm64, x64] = process.argv.slice(2);
assert.ok(arm64 && x64, 'Supply the arm64 and x64 Node executables');
const { outputFiles } = buildSync({
  bundle: true, platform: 'node', format: 'esm', write: false,
  define: { 'import.meta.env.BASE_URL': '"/"' },
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { Vector3 } from 'three';
      import { HumanRig, sampleTransition } from './src/engine/HumanRig.ts';
      import { loadHumanSurface } from './src/engine/HumanSurface.ts';
      import { ALL_STRETCH_3D_LIST as exercises } from './src/data/stretches/index.ts';
      const [arch, ...steps] = process.argv.slice(2);
      assert.equal(process.arch, arch);
      const rig = new HumanRig();
      const source = readFileSync('src/assets/human.glb');
      rig.attachSurface(await loadHumanSurface(Promise.resolve(Uint8Array.from(source).buffer)));
      const surface = rig.root.getObjectByName('HumanSurface');
      const points = new Float64Array(3 * surface.geometry.attributes.position.count);
      for (const step of steps) {
        rig.setBreathing(0);
        rig.applyPose(sampleTransition(exercises[38], 'setup', 'mistake', Number(step) / 10000));
        surface.writeBoundary(points, new Vector3());
        process.stdout.write(Buffer.from(points.slice().buffer));
      }`,
  },
});
const frames = new Array(captures.length);
for (const [arch, node] of Object.entries({ arm64, x64 })) {
  const indices = captures.flatMap(([platform], i) => platform === arch ? [i] : []);
  const steps = indices.map(i => String(captures[i][1]));
  const bytes = execFileSync(node, ['--input-type=module', '-', arch, ...steps], {
    input: outputFiles[0].contents, maxBuffer: 16 << 20,
  });
  const stride = bytes.length / indices.length;
  assert.ok(Number.isSafeInteger(stride) && stride > 0);
  indices.forEach((i, j) => { frames[i] = bytes.subarray(j * stride, (j + 1) * stride); });
}
const all = Buffer.concat(frames);
verifyCaptures(all, frames[0].length);
writeFileSync(sampleFile, gzipSync(all, { level: 9 }));
