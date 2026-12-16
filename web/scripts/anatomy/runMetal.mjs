// Apple Silicon only. A launch always checks a fresh pilot before admitting
// the release grids. Time includes native compilation and report verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { reserveScan, scanJobs } from './scanBudget.mjs';
import { buildNative, buildSurvey } from './metal/build.mjs';
import { args, budgetMS, full, grids, gridFile, lods, mergeGrid, name, pilot, verifyJob } from './metal/campaign.mjs';
import { testNative } from './metal/differential.mjs';

const start=performance.now();
const elapsed=()=>Math.round(performance.now()-start);
const { values }=parseArgs({options:{
  jobs:{type:'string',default:'4'}, output:{type:'string'},
  full:{type:'boolean'}, pilot:{type:'boolean'}, plan:{type:'boolean'},
}});
assert.ok([values.plan,values.pilot,values.full].filter(Boolean).length<=1);
assert.match(values.jobs,/^[1-4]$/);
const jobs=scanJobs(Number(values.jobs));
const projectionFrames=127354+6*6364; // previous standard run, plus dense with no reuse
const active=new Set();
const reports=new Map();
const timings=[];
let aborted=false;
const save=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n',{flag:'wx'});

if (!values.full && !values.pilot) {
  console.log(JSON.stringify({planOnly:true,jobs,budgetSeconds:budgetMS/1000,
    pilot:pilot.map(args),full:full.map(args),atlasFrames:152284,denseFrames:38184}));
} else {
  assert.notEqual(process.env.GITHUB_ACTIONS,'true','CI uses the independent CPU reference');
  assert.ok(!values.full || values.output,'Use --full --output NEW_DIRECTORY');
  await launch();
}

async function launch() {
  const release=await reserveScan();
  const output=values.output && resolve(values.output);
  let scratch;
  function abort() {
    aborted=true;
    for (const worker of active) void worker.terminate();
  }
  const watchdog=setTimeout(abort,Math.max(1,budgetMS-elapsed()));
  const interrupt=()=>abort();
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,interrupt);
  try {
    if (output) mkdirSync(output); // prohibit old shards and stale success markers
    scratch=mkdtempSync(join(tmpdir(),'stretch-metal-'));
    const metalModule=buildNative(scratch);
    const bundle=buildSurvey(scratch);
    testNative(scratch,metalModule);
    const sample=await batch(pilot,bundle,metalModule);
    // Include the worker startup, exercise-specific rebuilds and a scheduling
    // allowance. Do not silently start a long CPU fallback on a slow machine.
    const estimateMS=elapsed()+Math.ceil(sample.ms/sample.scanned*projectionFrames)+60000;
    const fits=estimateMS<budgetMS;
    console.log('Pilot',JSON.stringify({...sample,estimateMS,fits}));
    if (output) save(join(output,'pilot.json'),{jobs,sample,estimateMS,fits,timings});
    if (!values.full) return;
    assert.ok(fits,'Pilot exceeds 30-minute budget. No full scan started.');
    const series=await batch(full,bundle,metalModule);
    const verified=publishReports(output);
    assert.ok(!aborted && elapsed()<budgetMS,'Full scan exceeded the 30-minute budget');
    const summary={jobs,budgetMS,elapsedMS:elapsed(),sample,estimateMS,series,...verified,timings};
    save(join(output,'complete.json'),summary);
    console.log('Complete',JSON.stringify({...summary,timings:undefined}));
  } finally {
    clearTimeout(watchdog);
    for (const signal of ['SIGINT','SIGTERM']) process.off(signal,interrupt);
    aborted=true;
    await Promise.allSettled([...active].map(worker=>worker.terminate()));
    try { if (scratch) rmSync(scratch,{recursive:true,force:true}); }
    finally { await release(); }
  }
}

async function batch(work,bundle,metalModule) {
  const begin=elapsed(), queue=work.slice();
  let frames=0, scanned=0, count=0;
  async function next() {
    while (queue.length) {
      assert.ok(!aborted && elapsed()<budgetMS,'Cancelled or out of time');
      const job=queue.shift(), key=name(job), since=elapsed();
      const info=await runWorker(bundle,metalModule,job);
      assert.ok(!reports.has(key));
      verifyJob(job,info.report,info.stats.frames);
      reports.set(key,info.report);
      frames+=info.frames;
      scanned+=info.stats.frames;
      timings.push({key,ms:elapsed()-since,labels:info.frames,...info.stats});
      console.log(Math.round(elapsed()/1000)+'s',++count+'/'+work.length,key,'labels',frames,'scanned',scanned);
    }
  }
  await Promise.all(Array.from({length:jobs},next));
  assert.equal(count,work.length);
  return {frames,scanned,ms:elapsed()-begin};
}

function runWorker(bundle,metalModule,job) {
  return new Promise((done,fail)=>{
    const worker=new Worker(bundle,{argv:args(job),workerData:{metalModule}});
    active.add(worker);
    let report,stats,frames=0;
    worker.on('message',message=>{
      if (message.report) report=message.report;
      else {
        frames+=message.frames;
        stats=message.stats;
      }
    });
    worker.once('error',fail);
    worker.once('exit',code=>{
      active.delete(worker);
      if (code || aborted || !report || !stats) fail(Error('Incomplete or interrupted '+name(job)));
      else done({report,stats,frames});
    });
  });
}

function publishReports(output) {
  const standard=[];
  let denseFrames=0,denseScanned=0;
  const cases={steps:100,breath:0.5,focusedRegression:true};
  for (const grid of grids) {
    const {lod,breath}=grid;
    const report=mergeGrid(grid,reports);
    const file=join(output,gridFile(grid));
    save(file,report);
    standard.push(file);
    const dense=reports.get(name({...grid,kind:'dense'}));
    const measured=dense[lod].exercises[39];
    denseFrames+=measured.frames;
    denseScanned+=measured.scannedFrames;
    save(join(output,lod+'-dense-'+breath+'.json'),dense);
    const pilotReport=reports.get(name(pilot.find(j=>j.lod===lod && j.breath===breath)));
    for (const other of [dense,pilotReport]) assert.deepEqual(other[lod].hashes,report[lod].hashes);
    save(join(output,'between-'+lod+'-'+breath+'.json'),pilotReport);
  }
  for (const lod of lods) cases[lod]=reports.get(name({kind:'cases',lod,breath:0.5}))[lod];
  const replay=join(output,'finalCases.json');
  save(replay,cases);
  const combined=join(output,'merged.json');
  for (const [script,...argv] of [['atlasReport.mjs',combined,...standard],['checkAtlasCases.mjs',replay]])
    execFileSync(process.execPath,['scripts/anatomy/'+script,...argv],{stdio:'inherit',timeout:Math.max(1,budgetMS-elapsed())});
  const {totalFrames,scannedFrames}=JSON.parse(readFileSync(combined));
  assert.equal(totalFrames,152284);
  assert.equal(denseFrames,38184);
  return {totalFrames,scannedFrames,denseFrames,denseScanned};
}
