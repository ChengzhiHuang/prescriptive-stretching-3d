import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildSync } from 'esbuild';

// Build into a per-invocation temporary directory. No binary dependency,
// install hook, or platform-specific import in the web application.
export function buildNative(directory) {
  assert.ok(process.platform === 'darwin' && process.arch === 'arm64',
    'Requires Apple Silicon, Metal and command line tools. Use survey:atlas for portable CPU checks.');
  const include = resolve(dirname(process.execPath), '../include/node');
  assert.ok(existsSync(join(include, 'node_api.h')), 'Missing Node development headers in ' + include);
  const file = join(directory, 'scan.node');
  execFileSync(process.env.CXX || 'clang++', ['-O3', '-std=c++17', '-fobjc-arc', '-Wno-deprecated-declarations',
    '-framework', 'Foundation', '-framework', 'Metal', '-bundle', '-undefined', 'dynamic_lookup',
    '-I', include, 'scripts/anatomy/metal/scan.mm', '-o', file], {timeout: 60000});
  return file;
}

export function buildSurvey(directory) {
  const outfile = join(directory, 'survey.mjs');
  process.env.GOMAXPROCS = '1';
  buildSync({ entryPoints: ['scripts/anatomy/survey.mjs'], outfile,
    bundle: true, platform: 'node', format: 'esm', define: { 'import.meta.env.BASE_URL': '"/"' } });
  return outfile;
}
