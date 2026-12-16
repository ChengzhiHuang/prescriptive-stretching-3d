// Offline only. Use the same POSIX lock as IPC, bone checks and tissue fitting.
// Hold it across exercises, including compilation, so another run fails early.
import { spawn } from 'node:child_process';
import { availableParallelism, getPriority, setPriority } from 'node:os';

const ci = process.env.GITHUB_ACTIONS === 'true';
export function scanJobs(requested, limit=process.env.STRETCH_SCAN_WORKERS ?? '1') {
  // Raising --jobs alone must not override the local resource budget.
  // Keep the exclusive lock for the whole run, even when explicitly enlarged.
  if (!ci && !/^[1-5]$/.test(limit)) throw Error('STRETCH_SCAN_WORKERS must be 1 to 5');
  // Leave one logical processor for pose evaluation on a larger runner.
  const jobs = Math.min(requested, ci ? Math.min(3, availableParallelism()) : Number(limit));
  if (jobs < requested) console.warn('Geometry scan: limiting', requested, 'workers to', jobs);
  return jobs;
}

export async function reserveScan() {
  if (ci) return async () => {};
  try { setPriority(Math.max(12, getPriority())); }
  catch (error) {
    if (error.code !== 'ERR_SYSTEM_ERROR' && error.code !== 'EPERM') throw error;
  }
  const child = spawn(process.env.PYTHON || 'python3', ['-B', 'scripts/scan_budget.py', '--hold'],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  let ready = false, releasing = false;
  const closed = new Promise(resolve => child.once('close', resolve));
  const acquired = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => {
      if (!ready) reject(new Error('Could not reserve the local geometry scan'));
      else if (!releasing) {
        console.error('Geometry lock lost, aborting the survey');
        process.exit(1);
      }
    });
    child.stdout.setEncoding('utf8');
    let response = '';
    child.stdout.on('data', chunk => {
      response += chunk;
      if (response === 'ready\n') {
        ready = true;
        resolve();
      }
    });
  });
  await acquired;
  return async () => {
    releasing = true;
    child.stdin.end();
    await closed;
  };
}
