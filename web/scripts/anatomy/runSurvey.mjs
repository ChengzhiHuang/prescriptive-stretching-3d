// Keep concurrent launches from overwriting the same /tmp bundle before
// admission control runs. The generated module only lives for this command.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

process.env.GOMAXPROCS = '1';
const dir = mkdtempSync(join(tmpdir(), 'stretch-survey-'));
try {
  const outfile = join(dir, 'survey.mjs');
  buildSync({ entryPoints: ['scripts/anatomy/survey.mjs'], outfile,
    bundle: true, platform: 'node', format: 'esm', define: { 'import.meta.env.BASE_URL': '"/"' } });
  await import(pathToFileURL(outfile).href);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
