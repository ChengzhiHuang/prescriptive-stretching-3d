// Usage from web/: node scripts/anatomy/precisionReport.mjs REPORT [RUN_DIRECTORY]
// Without inputs, verify the archived evidence against the files about to ship.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { captures, label, precisionGrid, sampleFile, verifyCaptures, verifyPrecisionCounts } from './cage/precisionRegression.mjs';

const [destination, directory] = process.argv.slice(2);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = readFileSync(sampleFile);
const bytes = gunzipSync(inputs);
const source = verifyCaptures(bytes, bytes.length / captures.length);
const specimen = arch => label(arch, 2300);
function boundary(arch) {
  const { frame } = source.find(s => s.name === specimen(arch));
  return new Float64Array(frame.buffer, frame.byteOffset, frame.length / 8);
}
const arm = boundary('arm64'), intel = boundary('x64');
let maxDelta = 0;
for (let i = 0; i < arm.length; i++) maxDelta = Math.max(maxDelta, Math.abs(arm[i] - intel[i]));
assert.ok(maxDelta > 0 && maxDelta < 1e-12);
const paths = [['setup','stretch'], ['stretch','resist'], ['resist','deepen'], ['deepen','setup'], ['setup','mistake']];
const levels = [0, 0.5, 1];
const lods = ['desktop', 'mobile'];
const platforms = ['arm64', 'x64'];
const types = ['muscleMuscle','muscleBone','boneBone','muscleSkin','boneSkin','muscleSelf','boneSelf'];
const expected = {
  reference: 'e35ac2082d19fb0009693f592457c398cd951199',
  captureSHA256: sha(inputs),
  skinDifferenceAt23PercentMM: maxDelta * 1000,
  minimumAltitudeUnitM: 2 ** -23,
  contactTypes: types,
};
const assetHashes = lod => Object.fromEntries(
  ['human.glb', 'cage.bin', ...['muscle','skeleton'].map(s => s + (lod === 'mobile' ? '-mobile' : '') + '.bin')]
    .map(file => [file, sha(readFileSync(file === 'human.glb' ? 'src/assets/human.glb' : 'public/anatomy/' + file))])
);
function coverage(fine, breath) {
  const grid = precisionGrid(paths, fine);
  const live = grid.map(([a,b,s]) => label('live/' + breath, s, a + '-' + b));
  const labels = live.concat(source.map(c => c.name));
  const counts = paths.map(([a,b]) => grid.filter(([u,v]) => a === u && b === v).length);
  assert.deepEqual(counts, fine ? [1001,1001,1001,1631,1721] : [0,0,0,7,47]);
  return { labels, digest: sha(JSON.stringify(labels)) };
}
function summarize(data, lod, fine, breath, previous = false) {
  const { labels, digest } = coverage(fine, breath);
  assert.equal(data.precisionRegression, fine ? 'dense' : 'focused');
  assert.equal(data.steps, 10000);
  assert.equal(data.breath, breath);
  const { hashes, exercises } = data[lod];
  const row = exercises[39];
  assert.deepEqual(Object.keys(exercises), ['39']);
  assert.deepEqual(row.labels, labels);
  assert.equal(row.frames, labels.length);
  verifyPrecisionCounts(row, fine);
  assert.deepEqual(row.finger.map(r => r.at), labels);
  for (const r of row.finger) {
    assert.equal(r.triangles, row.fingerMinimum.triangles);
    assert.ok(Number.isFinite(r.minGridUnits) && r.minGridUnits >= 0, 'Invalid gauge at ' + r.at);
  }
  assert.deepEqual(row.fingerMinimum, row.finger.reduce((a,b) => b.minGridUnits < a.minGridUnits ? b : a));
  for (const r of [data[lod].neutral, row]) {
    if (!previous) assert.ok(r.fingerMinimum.minGridUnits >= 1);
    if (!previous || r !== row) {
      assert.deepEqual(r.observations, []);
      for (const kind of types) assert.equal(r[kind].peakTriangles, 0);
    }
  }
  const result = {
    frames: labels.length, labelsSHA256: digest, fingerMinimum: row.fingerMinimum, contacts: row.observations,
  };
  if (!fine) result.captured = row.finger.slice(-source.length);
  return { hashes, result };
}

function collect(lod) {
  const reference = {}, focused = {}, dense = {};
  const hashes = assetHashes(lod);
  for (const arch of platforms) {
    const before = summarize(read(join(directory, 'raw-' + arch + '.json')), lod, false, 0, true);
    reference[arch] = before;
    const after = summarize(read(join(directory, 'fixed-' + arch + '.json')), lod, false, 0);
    assert.deepEqual(after.hashes, hashes);
    focused[arch] = after.result;
  }
  for (const level of levels) {
    const data = read(join(directory, lod + '-dense-' + level + '.json'));
    const run = summarize(data, lod, true, level);
    assert.deepEqual(run.hashes, hashes);
    dense[level] = run.result;
  }
  return { hashes, reference, focused, dense };
}

const report = directory ? {
  ...expected,
  method: [
    '第 39 项逐帧检查肌肉视图中的肌肉、骨骼和体表。接触记录中的 mm 为横向交线的总长度，n 为相交三角面对数。',
    'focused 在两种指令集上各查 54 个实时姿态，另重放 9 份双精度体表输入。reference 为同样检查在修正前的结果。',
    'dense 为 5 条路径各 1001 帧，定姿进入错误示范的 22%–24%、94%–100% 和回程的 70%–77% 各加密至 0.01%。每档每个呼吸值加上固定输入共 6364 帧。',
    'fingerMinimum 是右手食指末节指骨全部三角面的最短高。单位为坐标网格间距。at 末段的小数以百分比表示路径进度。',
  ],
  desktop: collect('desktop'),
  mobile: collect('mobile'),
} : read(destination);

for (const [key, value] of Object.entries(expected)) assert.deepEqual(report[key], value);
for (const lod of lods) {
  const { hashes, reference, focused, dense } = report[lod];
  assert.deepEqual(hashes, assetHashes(lod));
  assert.deepEqual(reference.arm64.hashes, reference.x64.hashes, 'Different reference assets');
  assert.deepEqual(Object.keys(reference.arm64.hashes).sort(), Object.keys(hashes).sort());
  for (const hash of Object.values(reference.arm64.hashes)) assert.match(hash, /^[0-9a-f]{64}$/);
  const validate = (row, fine, breath) => {
    const { labels, digest } = coverage(fine, breath);
    assert.equal(row.frames, labels.length);
    assert.equal(row.labelsSHA256, digest);
    assert.deepEqual(row.contacts, []);
    const { minGridUnits, triangles, at } = row.fingerMinimum;
    assert.ok(labels.includes(at) && Number.isInteger(triangles) && triangles > 0);
    assert.equal(triangles, focused.arm64.fingerMinimum.triangles);
    assert.ok(Number.isFinite(minGridUnits) && minGridUnits >= 1);
  };
  for (const arch of platforms) {
    const current = focused[arch];
    validate(current, false, 0);
    assert.deepEqual(current.captured.map(r => r.at), source.map(c => c.name));
    for (const sample of current.captured) {
      assert.equal(sample.triangles, current.fingerMinimum.triangles);
      assert.ok(Number.isFinite(sample.minGridUnits) && sample.minGridUnits >= current.fingerMinimum.minGridUnits);
    }
    const prior = reference[arch].result;
    assert.equal(prior.frames, current.frames);
    assert.equal(prior.labelsSHA256, current.labelsSHA256);
    assert.deepEqual(prior.captured.map(r => r.at), source.map(c => c.name));
    const { labels } = coverage(false, 0);
    for (const hit of prior.contacts) {
      assert.ok(labels.includes(hit.at) && types.includes(hit.type) && Number.isInteger(hit.n) && hit.n > 0 && hit.mm > 0);
    }
    const reproduced = (at, type) => prior.contacts.some(r => r.at === at && r.type === type && r.n > 0 && r.mm > 0);
    if (lod === 'mobile') {
      assert.ok(reproduced(specimen('x64'), 'boneSelf') && !reproduced(specimen('arm64'), 'boneSelf'));
      assert.ok(reproduced(label('x64', 2210), 'muscleSelf'));
    } else {
      assert.ok(reproduced(label('x64', 2333), 'muscleBone'));
      assert.ok(reproduced(label('x64', 9528), 'muscleMuscle'));
    }
  }
  assert.deepEqual(focused.arm64.captured, focused.x64.captured);
  for (const level of levels) validate(dense[level], true, level);
}
if (directory) writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
console.log('Verified #39 captures, both architectures, both detail levels and all 6 dense runs.');
