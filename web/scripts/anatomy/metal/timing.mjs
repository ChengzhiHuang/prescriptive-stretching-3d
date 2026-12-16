// Offline verification, including on Linux without a Metal device. The
// release archive must cover both stages under the same wall-clock limit.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { budgetMS, full, name, pilot } from './campaign.mjs';

const { values, positionals } = parseArgs({
  options: { 'require-combined': { type:'boolean' } }, allowPositionals:true,
});
assert.ok(positionals.length<=2);
const [output, input] = positionals;
const combined = input && existsSync(join(input,'atlas','complete.json'));
const folder = combined ? join(input,'atlas') : input;
assert.ok(output, 'Provide a timing archive and optionally a fresh --full directory');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const docs = '../docs/九期/';
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const atlas = json(docs+'图谱与体表.json');
const precise = json(docs+'指骨精度.json');
const cases = json(docs+'图谱回归帧.json');
const reports = Object.fromEntries(['图谱与体表','指骨精度','图谱回归帧'].map(k=>[k,sha(docs+k+'.json')]));
const record = folder ? {
  host:{cpu:cpus()[0].model,arch:process.arch,platform:process.platform,node:process.version},
  reports, ...(combined ? {combined:json(join(input,'complete.json'))} : {}), ...json(join(folder,'complete.json')),
} : json(output);
const { sample, series, timings, jobs, elapsedMS, estimateMS } = record;
if (folder) assert.deepEqual(json(join(folder,'merged.json')),atlas);
assert.deepEqual(record.reports,reports);
assert.ok(record.host.arch==='arm64' && record.host.platform==='darwin');
assert.equal(record.budgetMS,budgetMS);
assert.ok(Number.isInteger(jobs) && jobs>0 && jobs<=4);
const milliseconds = n => Number.isSafeInteger(n) && n>0;
assert.ok([sample.ms, series.ms, estimateMS, elapsedMS].every(milliseconds));
assert.ok(estimateMS>sample.ms && estimateMS<budgetMS);
assert.ok(elapsedMS>=sample.ms+series.ms && elapsedMS<budgetMS);
assert.equal(record.totalFrames,atlas.totalFrames);
assert.equal(record.scannedFrames,atlas.scannedFrames);
assert.equal(record.denseFrames,38184);
assert.equal(timings.length,pilot.length+full.length);
const sum=(list,field)=>list.reduce((s,r)=>s+r[field],0);
for (const [jobsList,total] of [[pilot,sample],[full,series]]) {
  const rows=jobsList.map(job=>{
    const {kind,lod,breath,ids}=job;
    const row=timings.find(t=>t.key===name(job));
    const grid=atlas.runs.find(g=>g.lod===lod && g.breath===breath);
    assert.ok(row && grid,name(job));
    let count;
    if (kind==='dense') count=precise[lod].dense[breath].frames;
    else if (kind==='cases') count=cases[lod].cases.length;
    else {
      const metrics=ids.map(id=>grid.exercises[id]);
      if (kind==='atlas') {
        for (const r of metrics) assert.ok(!r.resumedFrames);
        assert.equal(row.frames,1+sum(metrics,'scannedFrames'));
        count=sum(metrics,'frames');
      } else count=metrics.reduce((s,r)=>s+22*r.paths+(r.returnSamplesWithHolds??0),0);
    }
    assert.equal(row.labels,1+count,row.key);
    assert.ok(Number.isSafeInteger(row.frames) && row.frames>=1 && row.frames<=row.labels);
    assert.ok(milliseconds(row.ms) && row.ms<=total.ms);
    assert.ok(row.builds>0 && row.blocks>0 && row.candidates>0 && row.gpuMS>=0);
    return row;
  });
  assert.equal(total.scanned,sum(rows,'frames'));
  assert.equal(total.frames,sum(rows,'labels'));
  assert.ok(sum(rows,'ms')<=jobs*(total.ms+rows.length));
}
const dense=timings.filter(t=>t.key.startsWith('dense-'));
assert.equal(record.denseScanned,sum(dense,'frames')-dense.length);
if (values['require-combined']) assert.ok(record.combined,'Missing the independent skeleton sweep');
if (record.combined) {
  const { combined:all, host, reports, ...atlasRun } = record;
  const { atlasMS, skeletonMS, sha256 } = all;
  assert.equal(all.budgetMS,budgetMS);
  assert.ok([all.elapsedMS, atlasMS, skeletonMS].every(milliseconds));
  assert.ok(all.elapsedMS<budgetMS && all.elapsedMS+1>=atlasMS+skeletonMS);
  assert.ok(skeletonMS>0 && atlasMS>=elapsedMS);
  assert.equal(all.atlasWorkers,jobs);
  assert.equal(all.skeletonWorkers,Math.min(2,jobs));
  assert.equal(all.skeletonFrames,42624);
  assert.equal(all.endpoints,402);
  assert.equal(sha256['merged.json'],reports['图谱与体表']);
  assert.equal(sha256['bones.json'],sha(docs+'骨间接触.json'));
  assert.equal(sha256['complete.json'],createHash('sha256').update(JSON.stringify(atlasRun,null,2)+'\n').digest('hex'));
  if (combined) assert.equal(sha(join(input,'bones.json')),sha256['bones.json']);
  const skeleton=json(docs+'骨间接触.json');
  assert.ok(skeleton.strictPass && skeleton.steps===100 && skeleton.paths===211);
  for (const flag of ['zeroCrossings','zeroPenetration','motionPass','bindPass']) assert.equal(skeleton[flag],true);
  for (const lod of ['desktop','mobile']) {
    const view=skeleton[lod];
    assert.equal(view.records.length,201);
    assert.equal(view.maxMM,0);
    assert.equal(view.intersections.frames,21312);
    assert.equal(view.intersections.failedFrames,0);
    assert.equal(view.intersections.hits.length,0);
    assert.equal(view.intersections.bones,222);
    assert.equal(view.intersections.pairsPerFrame,24531);
    assert.equal(view.pairs.length,12);
  }
  console.log('Verified both scans in',all.elapsedMS/1000,'seconds');
}
if (folder) writeFileSync(output,JSON.stringify(record,null,2)+'\n');
console.log('Verified',timings.length,'groups in',elapsedMS/1000,'seconds including pilot and report checks');
