// Run with Node from web/. --work DIR also exports the float64 pose
// streams used by the offline atlas subdivision and intersection tests.
// --pectoral adds both chest stretches on a separate 1% grid.
// --breath 1 uses full inhalation. --dense samples all motions at 100 steps.
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
         rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { check, topology } from './checks.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: {
  work: { type: 'string' },
  report: { type: 'string' },
  reference: { type: 'string' },
  cage: { type: 'string', default: join(root, 'public/anatomy/cage.bin') },
  dense: { type: 'boolean', default: false },
  pectoral: { type: 'boolean', default: false },
  breath: { type: 'string', default: process.env.STRETCH_BREATH ?? '0' },
} });
const scratch = mkdtempSync(join(tmpdir(), 'verify-tissue-'));
const bundle = (name, entry) => {
  const outfile = join(scratch, name + '.mjs');
  buildSync({ entryPoints: [join(root, entry)], format: 'esm', platform: 'node', bundle: true, outfile });
  return outfile;
};

function verify(cage, script, base, refined, steps, ids, stream) {
  const source = join(scratch, 'skin-' + steps);
  execFileSync(process.execPath, [script, source, ids, String(steps)], { cwd: root,
    env: { ...process.env, JOINT_MODEL: 'src/assets/human.glb', STRETCH_BREATH: values.breath } });
  const meta = JSON.parse(readFileSync(join(source, 'index.json'), 'utf8'));
  const skin = new Float64Array(3 * cage.surfaceCount);
  const input = openSync(join(source, 'poses.f64'), 'r');
  const names = [];
  let out, dest;
  if (values.work && stream) {
    dest = resolve(values.work, stream);
    mkdirSync(dest, { recursive: true });
    out = openSync(join(dest, 'poses.f64'), 'w');
  }
  let minimum = Infinity, adaptive = 0;
  try {
    for (const name of meta.frames) {
      if (readSync(input, skin) !== skin.byteLength) throw Error('Short sample for ' + name);
      try {
        cage.solve(skin);
      } catch (error) {
        throw new Error('Volume solve failed at ' + name, { cause: error });
      }
      for (let i = 0; i < skin.length; i++) {
        if (cage.positions[i] !== skin[i]) throw Error(name + ' changed skin coordinate ' + i);
      }
      const shape = cage.midpoint ? refined : base;
      if (cage.midpoint) ++adaptive;
      minimum = Math.min(minimum, check(cage, shape, name));
      if (stream !== 'extra' && cage.midpoint) throw Error('Unexpected adaptive frame ' + name);
      if (stream === 'extra' && !cage.midpoint) continue;
      if (out !== undefined && writeSync(out, shape.points) !== shape.points.byteLength) {
        throw Error('Short write for ' + name);
      }
      names.push(name);
    }
    if (dest) {
      const index = stream === 'production' ? meta : { frames: names };
      writeFileSync(join(dest, 'index.json'), JSON.stringify(index));
    }
  } finally {
    closeSync(input);
    if (out !== undefined) closeSync(out);
  }
  console.log({ breath: Number(values.breath), steps, ids: ids || 'all', frames: meta.frames.length, adaptive, minJacobian: minimum });
}

try {
  const { TissueCage } = await import(pathToFileURL(bundle('cage', 'src/engine/TissueCage.ts')).href);
  const open = path => {
    const file = gunzipSync(readFileSync(path));
    return TissueCage.decode(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));
  };
  const cage = await open(values.cage);
  if (values.report) {
    const { stress } = await import(pathToFileURL(bundle('stress', 'scripts/anatomy/cage/stress.mjs')).href);
    const reference = values.reference ? await open(values.reference) : null;
    const report = await stress(cage, root, values.cage, reference, values.reference);
    writeFileSync(values.report, JSON.stringify(report, null, 2) + '\n');
  } else {
    const script = bundle('skin', 'src/scripts/surfaceSamples.mjs');
    const base = topology(cage, false), refined = topology(cage, true);
    if (values.pectoral) verify(cage, script, base, refined, 100, '7,8', 'pectoral');
    verify(cage, script, base, refined, 10, '', 'production');
    verify(cage, script, base, refined, 100, values.dense ? '' : '27', 'extra');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
