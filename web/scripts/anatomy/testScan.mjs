// Low-cost offline regression. No atlas assets or exercise sweeps are loaded.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captures, fingerGauge, verifyPrecisionCounts } from './cage/precisionRegression.mjs';
import { args, budgetMS, full, grids, mergeGrid, name, pilot, pilotIds, verifyJob } from './metal/campaign.mjs';

// Test the desktop lock and receipts even on an isolated CI runner.
process.env.GITHUB_ACTIONS = 'false';
delete process.env.STRETCH_SCAN_WORKERS;
const { reserveScan, scanJobs } = await import('./scanBudget.mjs');
const { checkpointScope } = await import('./scanCheckpoint.mjs');

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stretch-test-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return dir;
}

test('accelerated plan covers both LODs, all release grids, dense and off-grid witnesses', t => {
  const output=join(scratch(t),'not-created');
  const plan=JSON.parse(execFileSync(process.execPath,['scripts/anatomy/runMetal.mjs','--plan','--output',output],
    {env:{...process.env,STRETCH_SCAN_WORKERS:'5',PYTHON:'missing-python',CXX:'missing-compiler'}}));
  assert.equal(plan.jobs,4);
  assert.equal(budgetMS,1800000);
  assert.equal(plan.budgetSeconds,1800);
  assert.equal(existsSync(output),false);
  assert.equal(new Set([...full,...pilot].map(name)).size,full.length+pilot.length);
  assert.equal(grids.length,6);
  assert.deepEqual(pilotIds,[4,7,8,13,14,18,27,37,39,40]);
  for (const {lod,breath} of grids) {
    const match=j=>j.lod===lod && j.breath===breath;
    const sweep=full.filter(j=>match(j) && j.kind==='atlas');
    const diagnostic=pilot.filter(match);
    assert.equal(diagnostic.length,1);
    assert.equal(args(diagnostic[0]).at(-1),'21');
    assert.equal(full.filter(j=>match(j) && j.kind==='dense').length,1);
    assert.deepEqual(sweep.flatMap(j=>j.ids),Array.from({length:40},(_,i)=>i+1));
    for (const job of sweep) {
      const flags=args(job);
      assert.ok(flags.includes('--strict') && flags.includes('--jointGrid'));
      assert.equal(flags.includes('--returns'),breath===0.5);
      assert.equal(flags.includes('--extraFold'),job.ids.includes(27));
      assert.equal(flags.includes('--pectoral'),job.ids.includes(7));
    }
    const reports=new Map();
    for (const job of sweep) {
      const exercises=Object.fromEntries(job.ids.map(id=>[id,{frames:505,scannedFrames:400}]));
      const report={steps:100,breath,jointGrid:{ids:[13,18,19,27,29,40].filter(id=>job.ids.includes(id)),steps:200},
        [lod]:{hashes:{mesh:'A'},neutral:{frames:1,scannedFrames:1},exercises}};
      if (job.ids.includes(7)) report.pectoral={};
      if (job.ids.includes(27)) report.extraFold={};
      verifyJob(job,report,2001);
      assert.throws(()=>verifyJob(job,report,2000));
      reports.set(name(job),report);
    }
    assert.equal(Object.keys(mergeGrid({lod,breath},reports)[lod].exercises).length,40);
    reports.get(name(sweep[2]))[lod].hashes.mesh='B';
    assert.throws(()=>mergeGrid({lod,breath},reports),/Mixed/);
    reports.delete(name(sweep[1]));
    assert.throws(()=>mergeGrid({lod,breath},reports),/Missing/);
  }
});

test('preflight counts the playback grid without acquiring a lock, compiling or writing reports', t => {
  const output=join(scratch(t),'result.json');
  const text=execFileSync(process.execPath,['scripts/anatomy/runSurvey.mjs','--plan','--strict',
    '--jointGrid','--extraFold','--pectoral','--steps','100','--returns','--breath','0.5','--output',output],
    {encoding:'utf8',env:{...process.env,PYTHON:'missing-python',CXX:'missing-compiler'}});
  const plan=JSON.parse(text);
  assert.ok(plan.planOnly && plan.exercises===40 && plan.workers===1);
  assert.equal(plan.posesPerLod,27503);
  assert.equal(plan.timedReturnPosesPerLod,3185);
  assert.equal(plan.totalBeforeReuse,2*(plan.posesPerLod+1));
  assert.equal(existsSync(output),false);
});

test('local workers share one lock across Node and Python and release it on exit', async () => {
  assert.equal(scanJobs(8), 1);
  assert.equal(scanJobs(8,'5'), 5);
  assert.equal(scanJobs(2,'4'), 2);
  for (const invalid of ['0','6','2.5','20','']) assert.throws(()=>scanJobs(8,invalid));
  const release = await reserveScan();
  try {
    const attempted = spawnSync(process.env.PYTHON || 'python3', ['-B','scripts/scan_budget.py','--hold'],
      { encoding:'utf8', input:'', timeout:5000 });
    assert.equal(attempted.status,1);
    assert.match(attempted.stderr,/already active/);
  } finally { await release(); }
  await (await reserveScan())();
});

test('a receipt requires a complete, empty result and the same topology, assets, binary and posed vertices', t => {
  const dir=scratch(t), binary=join(dir,'scanner');
  writeFileSync(binary, 'v1');
  const pose = n => Float32Array.of(n, 0, 0);
  const open = (mesh='original', face=2) => checkpointScope(dir,binary,{mesh},
    Uint32Array.of(3,1),Uint32Array.of(0,1),Uint32Array.of(0,1,face))(39);
  const first=open();
  for (let i=0;i<4;i++) assert.equal(first.reuse(String(i),pose(i)),false);
  first.consume('-\n-');
  first.consume('\n3 4 1 0.02\n-\n-');
  assert.throws(() => first.finish(4)); // interrupted during the last frame
  appendFileSync(first.path,'partial receipt');
  const next=open();
  assert.equal(next.reuse('0',pose(0)),false);
  assert.equal(next.reuse('1',pose(1)),true);
  assert.equal(next.reuse('2',pose(2)),false);
  assert.equal(next.reuse('3',pose(3)),false);
  assert.equal(next.reuse('1',pose(1+2**-23)),false);
  assert.equal(next.reuse('another label',pose(1)),false);
  next.consume('-\n'.repeat(5));
  next.finish(5);
  assert.equal(next.reused,1);
  const recovered=open();
  assert.equal(recovered.reuse('0',pose(0)),false);
  assert.equal(recovered.reuse('2',pose(2)),true);
  function invalidated(run, start=0) {
    assert.equal(run.reuse('0',pose(start)),false);
    assert.equal(run.reuse('1',pose(1)),false);
  }
  invalidated(open(),.125);
  invalidated(open('changed'));
  invalidated(open('original',1));
  writeFileSync(binary, 'v2');
  invalidated(open());
});

test('finger checks follow the named part across remeshing and detect a single sub-grid triangle', () => {
  const finger = { name: 'distal phalanx of right index finger' };
  const other = { name: 'distal phalanx of left index finger' };
  const unit = 2 ** -23;
  // The longest edge is horizontal, so the shortest altitude is exact.
  const xyz = h => Float32Array.of(0,0,0, 8*unit,0,0, 4*unit,3*unit,0, 4*unit,h*unit,0);
  const faces = Uint32Array.of(0,1,3, 2,1,0, 3,0,1);
  const first = fingerGauge([finger,other], [0,1,3], faces);
  const remeshed = fingerGauge([other,finger], [0,1,3], faces);
  const control = fingerGauge([other,finger,other], [0,1,2,3], faces);
  for (const h of [0, .5, 1, 2]) {
    assert.deepEqual(first(xyz(h)), { triangles:1, minGridUnits:h });
    assert.deepEqual(remeshed(xyz(h)), { triangles:2, minGridUnits:h });
    assert.deepEqual(control(xyz(h)), { triangles:1, minGridUnits:3 });
  }
  assert.throws(() => remeshed(xyz(NaN)));
  assert.throws(() => fingerGauge([other], [0,3], faces));
  assert.throws(() => fingerGauge([finger,finger], [0,1,3], faces));
});

test('dense duplicate intervals must preserve all samples and exclude frozen capture inputs', () => {
  const frames=captures.length+4;
  const run={first:1,end:3,sha256:'a'.repeat(64)};
  const row={frames,scannedFrames:frames-2,identicalRuns:[run],
    finger:Array.from({length:frames},()=>({minGridUnits:1.5,triangles:5}))};
  verifyPrecisionCounts(row,true);
  assert.throws(()=>verifyPrecisionCounts(row,false));
  assert.throws(()=>verifyPrecisionCounts({...row,scannedFrames:frames-3},true));
  assert.throws(()=>verifyPrecisionCounts({...row,identicalRuns:[run,run]},true));
  assert.throws(()=>verifyPrecisionCounts({...row,identicalRuns:[{...run,first:2,end:4}]},true));
  row.finger[2].minGridUnits=1.4;
  assert.throws(()=>verifyPrecisionCounts(row,true));
});

test('BVH incremental refits agree with fresh scans including repeated faults and unchanged boxes', t => {
  const scan=join(scratch(t),'scan');
  execFileSync(process.env.CXX || 'c++',['-std=c++17','-O3','scripts/anatomy/intersections.cpp','-o',scan]);
  execFileSync(scan,['--self-test']);
  const u32 = values => Buffer.from(Uint32Array.from(values).buffer);
  const xyz = values => Buffer.from(Float32Array.from(values).buffer);
  // Part 0 has a split BVH. Its vertices are deliberately interleaved
  // with part 1. Moving one vertex changes an intersection within a
  // constant AABB. Part 2 is the independently moving skin.
  const front=[0,0,0, .25,0,-1, 1,0,0, .25,0,1, 0,1,0, .25,1,0];
  const far=[3,0,0, 4,0,0, 3,1,0];
  const skin=[0,0,2, 1,0,2, 0,1,2];
  const off=[...front];
  off[3]=off[9]=off[15]=2;
  const folded=[...front];
  folded[10]=.75;
  const frame=(a,z=2) => xyz([...a,...far,...skin.map((v,k)=>k%3===2?z:v)]);
  const poses=[frame(off),frame(off),frame(front),frame(front),frame(folded),
    frame(folded,.125),frame(folded,.125),frame(front),frame(off),frame(off)];
  const header=Buffer.concat([u32([12,7,1,3,0]),u32([0,5,6,7]),
    u32([0,2,4,...Array(4).fill([6,7,8]).flat(),1,3,5,9,10,11])]);
  function run(samples) {
    return execFileSync(scan,['-','--atlas'],{input:Buffer.concat([header,...samples]),encoding:'utf8'});
  }
  const expected=poses.map(p=>run([p]));
  assert.equal(expected[0],'-\n');
  assert.match(expected[2],/0 1 1 750\n/);
  assert.notEqual(expected[2],expected[4]);
  assert.match(expected[5],/1 2 1 /);
  assert.equal(run(poses),expected.join(''));
  assert.equal(run(poses.slice().reverse()),expected.reverse().join(''));
  assert.notEqual(spawnSync(scan,['-','--atlas'],{cwd:scratch(t),
    input:Buffer.concat([header,poses[0],poses[1].subarray(1)])}).status,0);
});

test('indexed triangle pairs match the reference across tree levels, aliases, folds and changing poses', t => {
  const dir=scratch(t), ref=join(dir,'reference'), fast=join(dir,'indexed');
  const build=(target,cpp)=>execFileSync(process.env.CXX || 'c++',
    ['-std=c++17','-O3','-ffp-contract=off','scripts/anatomy/'+cpp,'-o',target]);
  build(ref,'intersections.cpp');
  build(fast,'indexedScan.cpp');
  const u32 = x => Buffer.from(Uint32Array.from(x).buffer);
  const data = x => Buffer.from(Float32Array.from(x).buffer);
  const normalize = text => text.split('-\n').map(row=>row.trim().split('\n').sort());
  let hits=0;
  function compare(offsets,indices,aliases,frames) {
    const head=[frames[0].length/3,indices.length/3,1,offsets.length-1,0];
    const blocks=[u32(offsets),u32(indices)],poses=frames.map(data);
    const topology=[u32([...head,aliases.length]),...blocks,u32(aliases.flatMap(i=>[i,0,0,0,0,0]))];
    const reference=Buffer.concat([u32(head),...blocks,...poses]);
    const input=Buffer.concat([...topology,...poses]);
    const original=execFileSync(ref,['-','--atlas'],{input:reference,encoding:'utf8'});
    const actual=execFileSync(fast,[],{input,encoding:'utf8'});
    assert.deepEqual(normalize(actual),normalize(original));
    hits+=original.includes(' ')?1:0;
    return {input,actual};
  }
  // Two moving triangles share a single vertex. A third has an identical
  // spatial binding to the first but the opposite winding and a distinct label.
  const base=[0,0,0,1,0,0,0,1,0];
  const poses=[-1,1,1,-1].map(x=>[...base,x,x,-1,0,0,1,...base,.25,0,-1,.25,0,1,.25,1,0]);
  const {input,actual}=compare([0,2,3,4],[0,1,2,3,0,4,7,6,5,8,9,10],[0,1,2,3,4,0,1,2],poses);
  assert.match(actual,/0 0 1 /);
  assert.match(actual,/0 1 1 /);
  assert.match(actual,/1 2 1 /);
  assert.notEqual(spawnSync(fast,[],{input:input.subarray(0,-1)}).status,0);
  const inconsistent=Buffer.from(input);
  inconsistent.writeFloatLE(.5,inconsistent.length-4*(poses[0].length-15));
  assert.match(spawnSync(fast,[],{input:inconsistent}).stderr.toString(),/Inconsistent/);
  let state=71;
  const random=()=>((state=Math.imul(1664525,state)+1013904223)>>>0)/2147483648-1;
  for (const n of [3,4,5,15,16,17,63,64,65,255,256,257]) {
    const faces=Array.from({length:n},(_,i)=>[i%4?3*i:0,3*i+1,3*i+2]).flat();
    const keys=Array.from({length:(n-1)*3},(_,i)=>i);
    const frames=[1,2**-18,2**-7].map(z=>Array.from({length:n*9},(_,i)=>random()*(i%3===2?z:1)));
    compare([0,Math.floor(n/3),Math.floor(n*2/3),n],faces,keys,frames);
  }
  assert.ok(hits>=9);
});

test('combined plan counts skeleton and atlas separately and does no work without --full', t => {
  const output=join(scratch(t),'untouched');
  const args=['-B','scripts/anatomy/completeScan.py','--output',output];
  for (const workers of [1,2,4,5]) {
    const plan=JSON.parse(execFileSync(process.env.PYTHON || 'python3',args,{
      encoding:'utf8',env:{...process.env,STRETCH_SCAN_WORKERS:String(workers),CXX:'no-compiler'},
    }));
    assert.deepEqual(plan,{
      planOnly:true,budgetSeconds:1800,atlasWorkers:Math.min(4,workers),
      skeletonWorkers:Math.min(2,workers),atlasFrames:152284,denseFrames:38184,skeletonFrames:42624,endpoints:402,
    });
    assert.ok(!existsSync(output));
  }
});

test('release timing requires two complete scans within one shared deadline', t => {
  const archive = '../docs/九期/图谱扫描性能.json';
  const sample = JSON.parse(readFileSync(archive, 'utf8'));
  const file = join(scratch(t), 'timing.json');
  const verify = path => spawnSync(process.execPath,
    ['scripts/anatomy/metal/timing.mjs', '--require-combined', path], { encoding:'utf8' });
  const valid = verify(archive);
  assert.equal(valid.status, 0, valid.stderr);
  for (const [fault, change] of Object.entries({
    incomplete: q => delete q.combined,
    expired: q => q.combined.elapsedMS = budgetMS,
    understated: q => q.combined.elapsedMS = q.combined.atlasMS,
    missingGroup: q => q.timings.pop(),
    missingFrame: q => q.combined.skeletonFrames--,
    excessiveWorkers: q => q.combined.atlasWorkers = 6,
    staleBoneReport: q => q.combined.sha256['bones.json'] = '0'.repeat(64),
    partialRun: q => q.combined.skeletonMS = 0,
  })) {
    const altered = structuredClone(sample);
    change(altered);
    writeFileSync(file, JSON.stringify(altered));
    const failure = verify(file);
    assert.notEqual(failure.status, 0, fault);
    assert.match(failure.stderr, /AssertionError/, fault);
  }
});
