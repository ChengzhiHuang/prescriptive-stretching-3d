// Run with Node from web/. --work DIR also exports the float64 pose
// streams used by the offline atlas subdivision and intersection tests.
// --pectoral adds both chest stretches on a separate 1% grid.
// --breath 1 uses full inhalation. --dense samples all motions at 100 steps
// and retains regular frames too, for fitting at the same density as QA.
// An additional dense export can select e.g. --ids 13,18,19,27,29,40 --steps 200.
// The regular all-book pass and the independent release checks stay unchanged.
// --spatial exports the original motion path before playback retiming.
// --precision adds the dense #39 motion path for a new offline fit.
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
import { replayFold } from './foldRegression.mjs';
import { replayPrecision } from './precisionRegression.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: {
  work: { type: 'string' },
  report: { type: 'string' },
  reference: { type: 'string' },
  cage: { type: 'string', default: join(root, 'public/anatomy/cage.bin') },
  dense: { type: 'boolean', default: false },
  precision: { type: 'boolean', default: false },
  ids: { type: 'string' },
  steps: { type: 'string' },
  spatial: { type: 'boolean', default: false },
  returns: { type: 'boolean', default: false },
  pectoral: { type: 'boolean', default: false },
  breath: { type: 'string', default: process.env.STRETCH_BREATH ?? '0' },
} });
const steps = Number(values.steps ?? 100);
if (values.precision && (!values.work || values.report || values.spatial)) {
  throw Error('--precision requires --work and the playback time grid');
}
if (values.steps !== undefined || values.ids !== undefined) {
  if (!values.dense || values.report) throw Error('--steps and --ids require a dense pose export');
  if (!Number.isSafeInteger(steps) || steps < 100 || steps % 100) {
    throw Error('Dense exports must include the 1% grid');
  }
  const ids = values.ids?.split(',').map(Number) ?? [];
  if (!ids.every(id => Number.isInteger(id) && id >= 1 && id <= 40) || new Set(ids).size !== ids.length) {
    throw Error('Expected distinct exercise IDs between 1 and 40');
  }
}
const scratch = mkdtempSync(join(tmpdir(), 'verify-tissue-'));
const bundle = (name, entry) => {
  const outfile = join(scratch, name + '.mjs');
  buildSync({ entryPoints: [join(root, entry)], format: 'esm', platform: 'node', bundle: true, outfile });
  return outfile;
};

function verify(cage, script, base, refined, steps, ids, stream) {
  const source = join(scratch, 'skin-' + steps);
  const grid = stream === 'returns' ? 'returns' : stream === 'motion39' ? 'precision' : values.spatial ? 'spatial' : 'time';
  execFileSync(process.execPath, [script, source, ids, String(steps), grid], { cwd: root,
    env: { ...process.env, JOINT_MODEL: 'src/assets/human.glb', STRETCH_BREATH: values.breath } });
  const meta = JSON.parse(readFileSync(join(source, 'index.json'), 'utf8'));
  const skin = new Float64Array(3 * cage.surfaceCount);
  const input = openSync(join(source, 'poses.f64'), 'r');
  function openStream(key) {
    if (!values.work) return;
    const dest = resolve(values.work, key);
    mkdirSync(dest, { recursive: true });
    return { dest, frames: [], fd: openSync(join(dest, 'poses.f64'), 'w') };
  }
  const main = openStream(stream);
  // Adaptive splits have a different number of nodes. Keep the two
  // topologies in separate files even if the adaptive frames move in time.
  const regular = stream === 'extra' && values.dense ? openStream('dense') : undefined;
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
      const out = stream === 'extra' && !cage.midpoint ? regular : main;
      if (!out) continue;
      if (writeSync(out.fd, shape.points) !== shape.points.byteLength) {
        throw Error('Short write for ' + name);
      }
      out.frames.push(name);
    }
    for (const out of [main, regular]) {
      if (!out) continue;
      const index = stream === 'production' ? meta : { frames: out.frames };
      writeFileSync(join(out.dest, 'index.json'), JSON.stringify(index));
    }
  } finally {
    closeSync(input);
    for (const out of [main, regular]) if (out) closeSync(out.fd);
  }
  console.log({ breath: stream === 'returns' ? 'playback' : Number(values.breath), steps, ids: ids || 'all', frames: meta.frames.length, adaptive, minJacobian: minimum });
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
    if (values.returns) verify(cage, script, base, refined, 60, '', 'returns');
    if (values.pectoral) verify(cage, script, base, refined, 100, '7,8', 'pectoral');
    if (values.precision) verify(cage, script, base, refined, 10000, '39', 'motion39');
    verify(cage, script, base, refined, 10, '', 'production');
    verify(cage, script, base, refined, steps, values.dense ? values.ids ?? '' : '27', 'extra');
    if (values.work) {
      const dir = resolve(values.work, 'historical');
      mkdirSync(dir, { recursive: true });
      const frames = [], chunks = [];
      for (const { name, positions } of replayFold(cage, root)) {
        frames.push(name);
        chunks.push(Buffer.from(positions.slice().buffer));
      }
      writeFileSync(join(dir, 'index.json'), JSON.stringify({ frames }));
      writeFileSync(join(dir, 'poses.f64'), Buffer.concat(chunks));

      // Preserve the original projection inputs in the offline fit, too.
      // The regular grid alone takes only one numerical branch per machine.
      const precision = resolve(values.work, 'precision');
      mkdirSync(precision, { recursive: true });
      const labels = [], positions = [];
      for (const name of replayPrecision(cage, root)) {
        labels.push(name);
        positions.push(Buffer.from(cage.positions.slice().buffer));
      }
      writeFileSync(join(precision, 'index.json'), JSON.stringify({ frames:labels }));
      writeFileSync(join(precision, 'poses.f64'), Buffer.concat(positions));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
