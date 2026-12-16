// Optional, local, append-only receipts for fully checked contact-free poses.
// Re-evaluate the real decoder on resume. Never trust a frame label by itself.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = (...input) => {
  const hash = createHash('sha256');
  for (const bytes of input) hash.update(bytes);
  return hash.digest('hex');
};

export function checkpointScope(directory, executable, assets, header, offsets, faces) {
  if (!directory) return;
  assert.notEqual(process.env.GITHUB_ACTIONS, 'true', 'CI must rescan all poses');
  mkdirSync(directory, { recursive: true });
  const scope = digest('atlas-v1', process.platform, process.arch, process.version,
    digest(readFileSync(executable)), JSON.stringify(assets), header, offsets, faces);
  return id => new Checkpoint(directory, scope, id);
}

class Checkpoint {
  constructor(directory, scope, id) {
    this.path = join(directory, scope + '-' + id + '.log');
    const text = existsSync(this.path) ? readFileSync(this.path, 'utf8') : '';
    // Ignore incomplete writes, including a last line missing its terminator.
    this.known = new Set(text.split('\n').slice(0, -1).filter(key => /^[a-f0-9]{64}$/.test(key)));
    if (text && !text.endsWith('\n')) appendFileSync(this.path, '!\n');
    this.pending = [];
    this.completed = 0;
    this.reused = 0;
    this.scope = scope;
    this.tail = '';
    this.empty = true;
  }

  reuse(label, positions) {
    // The first pose defines the BVH ordering. Always send it, even on resume.
    const first = this.pending.length === 0;
    if (first) this.scope = digest(this.scope, positions);
    const key = digest(this.scope, digest(label), positions);
    if (!first && this.known.has(key)) {
      this.reused++;
      return true;
    }
    this.pending.push(key);
    return false;
  }

  consume(bytes) {
    const lines = (this.tail + bytes.toString('ascii')).split('\n');
    this.tail = lines.pop();
    for (const line of lines) {
      if (line !== '-') {
        this.empty = false;
        continue;
      }
      const key = this.pending[this.completed++];
      assert.ok(key, 'Unexpected scanner response');
      if (this.empty && !this.known.has(key)) {
        appendFileSync(this.path, key + '\n', { mode: 0o600 });
        this.known.add(key);
      }
      this.empty = true;
    }
  }

  finish(count) {
    assert.equal(this.tail, '');
    assert.ok(this.empty);
    assert.equal(this.completed, count);
    assert.equal(this.pending.length, count);
  }
}
