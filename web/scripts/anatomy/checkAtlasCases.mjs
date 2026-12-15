// Compare the actual samples replayed by the scanner with the independent
// list of reproduced failures. An empty or shortened replay must fail too.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const archive = read('../docs/九期/图谱回归帧.json');
const live = read(process.argv[2]);
assert.ok(live.focusedRegression && live.breath === 0.5 && live.steps === 100);
const detectors = ['muscleMuscle', 'muscleBone', 'boneBone', 'muscleSkin', 'boneSkin', 'muscleSelf', 'boneSelf'];
assert.deepEqual(archive.detectors, detectors);
const witnessed = new Set();
const key = ({ id, sample }) => id + '/' + sample;
const expected = archive.desktop.cases.map(key).sort();
assert.ok(expected.length >= 21 && new Set(expected).size === expected.length);
for (const lod of ['desktop', 'mobile']) {
  const { cases, after } = archive[lod];
  assert.deepEqual(cases.map(key).sort(), expected);
  assert.deepEqual(live[lod].hashes, after);
  const replayed = [];
  for (const [id, row] of Object.entries(live[lod].exercises)) {
    assert.equal(row.labels.length, row.frames);
    assert.deepEqual(row.observations, []);
    for (const name of detectors) assert.equal(row[name].peakTriangles, 0);
    for (const sample of row.labels) replayed.push(key({ id, sample }));
  }
  assert.deepEqual(replayed.sort(), expected, lod + ' missing or duplicate regression frames');
  for (const entry of cases) {
    for (const name of detectors) assert.equal(entry.after[name], 0);
    for (const hit of entry.previousContacts) {
      assert.ok(detectors.includes(hit.type) && hit.mm > 0);
      witnessed.add(key(entry));
    }
  }
}
assert.deepEqual([...witnessed].sort(), expected);
console.log('Replayed all', expected.length, 'previously failing poses on each detail level.');
