// Each validator has its own rig and buffers. Keep the original 1% and
// half-percent grids, both pectoral versions and the clock-driven returns.
// Run the longest independent checks first. Do not nest process pools.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { reserveScan, scanJobs } from './anatomy/scanBudget.mjs';

const { values } = parseArgs({ options: { jobs: { type: 'string', default: '4' } } });
assert.match(values.jobs, /^[1-4]$/);
const jobs = scanJobs(Number(values.jobs));
const plan = [
  ['MuscleContainment'],
  ['AxillaryWindows'],
  ['PectoralContour', '--bilateral'],
  ['Contours'],
  ['Muscles'],
  ['PectoralContour', '--bilateral', '--returns'],
  ['Contours', '--returns'],
  ['PectoralContour'],
];
const queue = plan.slice();
const active = new Set();
const release = await reserveScan();
let directory, passed = 0;
try {
  directory = mkdtempSync(join(tmpdir(), 'stretch-profiles-'));
  process.env.GOMAXPROCS = '1';
  buildSync({
    entryPoints: [...new Set(plan.map(([n]) => 'src/scripts/validate' + n + '.mjs'))],
    bundle: true, platform: 'node', format: 'esm', outdir: directory, outExtension: { '.js': '.mjs' },
    define: { 'import.meta.env.BASE_URL': '"/"' },
  });
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (queue.length) {
      const [check, ...argv] = queue.shift();
      const label = [check, ...argv].join(' ');
      const begin = performance.now();
      await new Promise((resolve, reject) => {
        const worker = new Worker(join(directory, 'validate' + check + '.mjs'), { argv });
        active.add(worker);
        worker.once('error', reject);
        worker.once('exit', code => {
          active.delete(worker);
          if (code !== 0) reject(Error(label + ' exited ' + code));
          else resolve();
        });
      });
      console.log(++passed + '/' + plan.length, label, Math.round((performance.now() - begin) / 1000) + 's');
    }
  }));
  assert.equal(passed, plan.length);
} finally {
  queue.length = 0;
  await Promise.allSettled([...active].map(worker => worker.terminate()));
  try { if (directory) rmSync(directory, { recursive: true, force: true }); }
  finally { await release(); }
}
