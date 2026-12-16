// Exercise the production atlas decoder, bind corrections and grip/IK code.
// No scanner or runtime readback is shipped with the web viewer.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { parseArgs, promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { bindingWords, scanner } from './metal/backend.mjs';
import { Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { loadHumanSurface } from '../../src/engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';
import { posePaths } from '../../src/scripts/posePaths.mjs';
import { returnSamples } from '../../src/scripts/returnSamples.mjs';
import { jointGrid } from '../../src/scripts/contourGrid.mjs';
import { replayFold } from './cage/foldRegression.mjs';
import { reserveScan, scanJobs } from './scanBudget.mjs';
import { checkpointScope } from './scanCheckpoint.mjs';
import { captures, fingerGauge, label as precisionLabel, precisionGrid, replayPrecision, verifyPrecisionCounts } from './cage/precisionRegression.mjs';

// The local Metal driver reserves the common lock once for the entire pool.
const metalModule = !isMainThread && workerData?.metalModule;
const {values} = parseArgs({options: {
  ids:{type:'string'}, steps:{type:'string', default:'10'}, jobs:{type:'string', default:'1'},
  output:{type:'string'}, lod:{type:'string', default:'both'},
  checkpoint:{type:'string'}, plan:{type:'boolean'}, indexed:{type:'boolean'},
  breath:{type:'string', default:'0'},
  jointGrid:{type:'boolean'}, returns:{type:'boolean'}, cases:{type:'boolean'},
  precision:{type:'boolean'}, fine:{type:'boolean'},
  extraFold:{type:'boolean'}, pectoral:{type:'boolean'}, detail:{type:'boolean'}, strict:{type:'boolean'}, baseline:{type:'string'},
}});
const steps = Number(values.steps), requestedJobs = Number(values.jobs);
const breath = Number(values.breath);
assert.ok(breath >= 0 && breath <= 1, 'Expected --breath in [0,1]');
// These contacts were missed at the breathing endpoints. Keep the original
// 1% phase samples and the actual playback ticks, without any mesh indices.
// Exercise each witness at *both* detail levels, even if only one failed.
const cases = {
  5: ['playback/3068', 'playback/3077'],
  7: ['setup-mistake/57'],
  // Recheck the deltoid and humerus after changing the proximal arm
  // profile. Include the original witnesses, both controls and real ticks.
  8: ['setup-mistake/63', 'setup-mistake/41', 'deepen-setup/99', 'playback/3076'],
  9: ['resist-deepen/82', 'setup-mistake/34', 'deepen-setup/53', 'playback/2427'],
  11: ['setup-mistake/51', 'resist-deepen/84', 'playback/3023'],
  17: ['resist-deepen/85'],
  20: ['playback/2641'],
  23: ['resist-deepen/64', 'playback/3002'],
  24: ['playback/2665'],
  26: ['setup-mistake/85'],
  39: ['deepen-setup/40'],
};
if (values.cases) {
  assert.ok(!values.ids && !values.returns && !values.extraFold && !values.jointGrid &&
    !values.pectoral && !values.baseline && steps===100 && breath===0.5, 'Use validate:atlas-cases for the focused regression');
  if (!values.plan) console.log('Focused regression only. The full atlas grids are required separately.');
}
assert.ok(!values.fine || values.precision, '--fine requires --precision');
if (values.precision) {
  assert.ok(values.strict && !values.cases && !values.ids && !values.returns && !values.extraFold &&
    !values.jointGrid && !values.pectoral && !values.baseline && (values.fine || values.lod==='both') &&
    steps===10000 && (values.fine ? [0,0.5,1].includes(breath) : breath===0),
    'Use validate:atlas-precision for the cross-platform regression');
}
const ids = values.precision ? [39] : values.cases ? Object.keys(cases).map(Number) :
  values.ids ? values.ids.split(',').map(Number) : exercises.map((_, i) => i+1);
assert.ok(Number.isInteger(steps) && steps > 0 && Number.isInteger(requestedJobs) && requestedJobs > 0 && requestedJobs <= 16);
const jobs = scanJobs(requestedJobs);
if (metalModule) assert.ok(jobs===1 && values.strict && !values.checkpoint && !values.baseline && !values.output);
if (values.indexed)
  assert.ok(values.strict && !metalModule && !values.checkpoint && !values.baseline,
    'Indexed CPU scans need a fresh strict atlas run');
if (values.checkpoint !== undefined)
  assert.ok(values.strict && values.checkpoint && !values.baseline && process.env.GITHUB_ACTIONS!=='true',
    'Use --checkpoint DIR only for a local strict scan');
assert.ok(ids.every(id => Number.isInteger(id) && exercises[id-1]) && ids.length === new Set(ids).size);
assert.ok(['both','mobile','desktop'].includes(values.lod));
let dir, scan;
const run = promisify(execFile);
const point = new Vector3(), other = new Vector3();

function deform(mesh, out, base, sample) {
  const {position} = mesh.geometry.attributes;
  assert.equal(position.itemSize, 3);
  if (mesh.isSkinnedMesh) {
    // Keep historical atlas files measurable through the same geometry API.
    for (let i=0; i<position.count; i++) mesh.getVertexPosition(i,point).toArray(out,base+3*i);
  } else {
    assert.ok(position.array instanceof Float32Array && !position.isInterleavedBufferAttribute);
    out.set(position.array,base);
  }
  // Cross-check the fast path against Three, varying the chosen vertices by frame.
  for (let i=sample%101; i<position.count; i+=1009) {
    assert.ok(mesh.getVertexPosition(i,point).distanceTo(other.fromArray(out,base+3*i)) < 1e-6);
  }
}

// For the skinned reference atlas only. The cage decoder has no skeleton
// and exports the hand assignments of the entire structure, tendons included.
function boundHand(mesh, first, end) {
  const {skinIndex,skinWeight} = mesh.geometry.attributes;
  for (let i=first; i<end; i++) for (let j=0; j<4; j++) {
    if (!skinWeight.getComponent(i,j)) continue;
    const bone=mesh.skeleton.bones[skinIndex.getComponent(i,j)].name;
    if (bone==='wristL' || bone==='wristR') return bone;
  }
}

const contactTypes = ['muscleMuscle','muscleBone','boneBone','muscleSkin','boneSkin','muscleSelf','boneSelf'];

// Count labels before any byte-level reuse. This also checks the measured
// stream, so the cheap preflight cannot silently drift from the real grid.
function sampleCount(id, returns) {
  if (!id) return 1;
  if (values.cases) return cases[id].length;
  const paths=posePaths(exercises[id-1]);
  if (values.precision) return precisionGrid(paths,values.fine).length+captures.length;
  let perPath=steps+1;
  const extra = (grid,first=1,end=grid-1) => {
    let n=0;
    for (let i=first;i<=end;i++) if ((i*steps)%grid) n++;
    return n;
  };
  if (values.pectoral && (id===7 || id===8)) perPath+=extra(100);
  if (values.jointGrid && jointGrid.includes(id)) perPath+=extra(200);
  const fold=id===27 && values.extraFold ? 7+(values.jointGrid ? 0 : extra(100,52,58)) : 0;
  return paths.length*perPath+fold+returns;
}

function printPlan() {
  let frames=0, timed=0;
  for (const id of ids) {
    let count=0;
    if (values.returns) for (const _ of returnSamples(exercises[id-1])) count++;
    timed+=count;
    frames+=sampleCount(id,count);
  }
  const lods=values.lod==='both' ? ['desktop','mobile'] : [values.lod];
  console.log(JSON.stringify({planOnly:true,exercises:ids.length,lods,breath,workers:Math.min(jobs,ids.length),
    posesPerLod:frames,timedReturnPosesPerLod:timed,neutralPerLod:1,
    totalBeforeReuse:(frames+1)*lods.length}));
}

function topology(layers, skin) {
  const parts=[], offsets=[0];
  const faces=new Uint32Array(layers.reduce((size,[mesh]) => size+mesh.geometry.index.count,skin.index.count));
  let nv=0, cursor=0;
  for (const [mesh, meta] of layers) {
    const idx=mesh.geometry.index.array;
    assert.equal(idx.length,meta.indices);
    assert.equal(idx.length%3,0);
    assert.equal(meta.vertices,mesh.geometry.attributes.position.count);
    assert.ok(meta.hands || mesh.isSkinnedMesh, 'Missing hand metadata');
    const hands=new Set();
    let pos=0, start=0;
    for (const [first, count, segment, name] of meta.parts) {
      assert.ok(name && segment && first===start && count>0);
      start+=count;
      const hand=meta.hands ? meta.hands[name] : boundHand(mesh,first,start);
      if (hand) {
        assert.ok(hand==='wristL' || hand==='wristR', 'Unexpected hand assignment for '+name);
        hands.add(hand);
      }
      parts.push({name,segment,hand});
      while (pos<idx.length && idx[pos]<start) {
        for (let j=0;j<3;++j) {
          const v=idx[pos++];
          if (v<first || v>=start) throw Error(name+' has mixed faces');
          faces[cursor++]=nv+v;
        }
      }
      assert.ok(cursor/3 > offsets.at(-1), name);
      offsets.push(cursor/3);
    }
    assert.equal(start,meta.vertices); assert.equal(pos,idx.length);
    assert.equal(hands.size,2,'Expected tissue labels for both hands in '+meta.layer);
    nv+=start;
  }
  // Even though the atlas and the skin are drawn in separate modes, a
  // chord between two vertices of a tissue must stay inside the posed body.
  parts.push({name:'HumanSurface',segment:'skin'});
  for (const v of skin.index.array) faces[cursor++]=nv+v;
  nv+=skin.attributes.position.count;
  offsets.push(cursor/3);
  assert.equal(cursor,faces.length);
  return {parts, nv, faces, offsets:Uint32Array.from(offsets)};
}

async function survey(mobile) {
  const files = new Map();
  const hashes = {};
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  globalThis.fetch = async url => {
    const requestURL = new URL(url,'https://localhost');
    assert.equal(requestURL.searchParams.get('atlas'),'7');
    url = requestURL.pathname;
    const bytes=readFileSync('public'+url);
    hashes[url.split('/').at(-1)] = digest(bytes);
    // cage.bin is a binary solver payload without a JSON header.
    const match=/\/(muscle|skeleton)(?:-mobile)?\.bin$/.exec(url);
    if (match) {
      const b=gunzipSync(bytes);
      const meta=JSON.parse(b.subarray(4,4+b.readUInt32LE()));
      assert.equal(meta.layer,match[1]);
      files.set(meta.layer,meta);
    }
    return new Response(bytes);
  };
  const rig = new HumanRig();
  const file = readFileSync('src/assets/human.glb');
  hashes['human.glb'] = digest(file);
  rig.attachSurface(await loadHumanSurface(Promise.resolve(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength))));
  rig.setBreathing(breath);
  const atlas=new AnatomyAtlas(rig,mobile);
  await atlas.show('muscle',exercises[0]);
  const layers = ['muscle','skeleton'].map(key => [atlas.layers.get(key).mesh,files.get(key)]);
  const {parts, nv, faces, offsets}=topology(layers,atlas.surface.geometry);
  const measure = values.strict ? fingerGauge(parts,offsets,faces) : null;
  const skin=parts.length-1;
  const nm=files.get('muscle').parts.length;
  const header=Uint32Array.of(nv,faces.length/3,nm,parts.length,0);
  const receipts=checkpointScope(values.checkpoint,scan,hashes,header,offsets,faces);
  const device=metalModule && scanner(metalModule,header,offsets,faces,atlas);
  const streamHeader=[header,offsets,faces];
  if (values.indexed) {
    const bindings=bindingWords(atlas);
    assert.equal(bindings.length,6*(nv-atlas.cage.surfaceCount));
    streamHeader[0]=Uint32Array.of(...header,bindings.length/6);
    streamHeader.push(bindings);
  }
  const out=new Float32Array(nv*3);
  const bytes=Buffer.from(out.buffer);
  const reference = new Map();
  async function check(id) {
    const spec=exercises[id-1], labels=[];
    const resolution=[], identicalRuns=[];
    let worstFinger;
    const paths=id ? posePaths(spec) : [];
    const checkpoint=receipts?.(id);
    const slots=[];
    let prior, sent=0, returnSamplesWithHolds=0;
    let lastProgress=performance.now();
    // Stream complete meshes with backpressure rather than writing several
    // GB per path to disk. Pose evaluation and snapshotting are synchronous.
    // Each scanner owns its last snapshot; never yield the shared scratch.
    function* record(pose,tag,expansion=breath) {
      // Workers interleave between snapshots. Restore the selected grid
      // after a different worker sampled a live return.
      rig.setBreathing(expansion);
      rig.applyPose(pose);
      atlas.update();
      yield* collect(tag,!values.precision || values.fine);
    }
    function* collect(tag,allowReuse=!values.precision) {
      rig.root.updateMatrixWorld(true);
      assert.ok(layers[0][0].matrixWorld.equals(layers[1][0].matrixWorld), 'Different atlas coordinate frames');
      let base=0;
      for (const [mesh,meta] of layers) {
        deform(mesh,out,base,labels.length);
        base+=3*meta.vertices;
      }
      // Historical adaptive samples carry their own skin coordinates too.
      assert.equal(out.length-base,3*atlas.cage.surfaceCount);
      out.set(atlas.cage.positions.subarray(0,out.length-base),base);
      labels.push(tag);
      if (measure) {
        const sample={at:tag,...measure(out)};
        if (!worstFinger || sample.minGridUnits < worstFinger.minGridUnits) worstFinger=sample;
        if (values.precision && id) resolution.push(sample);
      }
      if (performance.now()-lastProgress>=120000) {
        console.log(mobile?'mobile':'desktop',id,tag,'poses',labels.length,'sent',sent,'resumed',checkpoint?.reused ?? 0);
        lastProgress=performance.now();
      }
      if (allowReuse && prior && bytes.equals(prior)) {
        if (values.precision) {
          const index=labels.length-1;
          const previous=identicalRuns.at(-1);
          if (previous?.end===index-1) previous.end=index;
          else identicalRuns.push({first:index-1,end:index,sha256:digest(bytes)});
        }
        slots.push(slots.at(-1));
        return;
      }
      if (checkpoint?.reuse(tag,bytes)) {
        slots.push(-1);
        if (allowReuse) prior=Buffer.from(bytes);
        return;
      }
      slots.push(sent++);
      if (device) {
        prior ??= Buffer.allocUnsafe(bytes.length);
        bytes.copy(prior);
      } else prior=Buffer.from(bytes);
      yield prior;
    }
    function* stream() {
      if (!device) for (const block of streamHeader)
        yield Buffer.from(block.buffer,block.byteOffset,block.byteLength);
      if (id && values.precision) {
        assert.ok(paths.some(([a,b]) => a==='setup' && b==='mistake'));
        const grid=precisionGrid(paths,values.fine);
        const origin='live/'+breath;
        for (const [a,b,step] of grid) {
          const pose=sampleTransition(spec,a,b,step/steps);
          yield* record(pose,precisionLabel(origin,step,a+'-'+b));
        }
        for (const name of replayPrecision(atlas.cage)) {
          atlas.updateLayers(atlas.cage, atlas.nodes, atlas.surface);
          yield* collect(name);
        }
        assert.deepEqual(labels,[
          ...grid.map(([a,b,step]) => precisionLabel(origin,step,a+'-'+b)),
          ...captures.map(([arch,step]) => precisionLabel(arch,step)),
        ]);
        assert.equal(new Set(labels).size,labels.length,'Duplicated precision sample');
        assert.equal(labels.length,values.fine ? 6364 : 63,'Missing precision samples');
        return;
      }
      if (id && values.cases) {
        for (const label of cases[id]) {
          const [path, step] = label.split('/');
          if (path === 'playback') continue;
          const [a, b] = path.split('-');
          assert.ok(paths.some(([from,to]) => a===from && b===to), label);
          yield* record(sampleTransition(spec,a,b,Number(step)/100),label);
        }
        if (cases[id].some(label => label.startsWith('playback/'))) {
          for (const frame of returnSamples(spec)) {
            const label = 'playback/'+frame.tick;
            if (cases[id].includes(label)) yield* record(frame.pose,label,frame.breath);
          }
        }
        assert.deepEqual(labels,cases[id],spec.slug);
        return;
      }
      if (!id) yield* record({},'neutral');
      else for (const [a,b] of paths) for (let s=0;s<=steps;s++)
        yield* record(sampleTransition(spec,a,b,s/steps),a+'-'+b+'/'+s);
      assert.equal(labels.length,id?paths.length*(steps+1):1);
      // Keep the normal samples in their original order, then add every
      // missing 1% posture for the unilateral and bilateral chest stretches.
      if (values.pectoral && (id===7 || id===8)) {
        for (const [a,b] of paths) for (let i=1;i<100;i++) {
          if ((i*steps)%100) yield* record(sampleTransition(spec,a,b,i/100),a+'-'+b+'/'+i+'%');
        }
        assert.ok(labels.length >= paths.length*101);
      }
      // Add the intervening poses without replacing any of the regular
      // release samples. Include support, release and mistake paths alike.
      if (values.jointGrid && jointGrid.includes(id)) {
        for (const [a,b] of paths) for (let i=1;i<200;i++) {
          if ((i*steps)%200) yield* record(sampleTransition(spec,a,b,i/200),a+'-'+b+'/'+(i/2)+'%');
        }
        assert.ok(labels.length >= paths.length*201);
      }
      if (id===27 && values.extraFold) {
        // Preserve all seven live samples even on a coarse diagnostic run.
        // The historical samples separately require the adaptive solver.
        for (let i=52;i<=58;i++) {
          if (!values.jointGrid && (i*steps)%100) yield* record(sampleTransition(spec,'setup','mistake',i/100),'setup-mistake/'+i+'%');
        }
        for (const {name} of replayFold(atlas.cage)) {
          atlas.updateLayers(atlas.cage, atlas.nodes, atlas.surface);
          yield* collect(name);
        }
      }
      if (id && values.returns) {
        for (const frame of returnSamples(spec)) {
          yield* record(frame.pose,'playback/'+frame.tick,frame.breath);
          returnSamplesWithHolds++;
        }
        assert.ok(returnSamplesWithHolds > 2);
      }
    }
    let stdout='';
    if (device) {
      for (const _ of stream()) stdout+=device.submit(out);
      stdout+=device.finish();
    } else {
      const child=run(scan,values.indexed ? [] : ['-','--atlas'],{maxBuffer:128<<20});
      let receiptError;
      if (checkpoint) child.child.stdout.on('data',chunk => {
        try { checkpoint.consume(chunk); }
        catch (error) { receiptError=error; child.child.kill(); }
      });
      try {
        [{stdout}]=await Promise.all([child,pipeline(stream(),child.child.stdin)]);
        if (receiptError) throw receiptError;
        checkpoint?.finish(sent);
      } catch (error) {
        child.child.kill();
        await child.catch(() => {});
        throw receiptError ?? error;
      }
    }
    const unique=stdout.split('-\n');
    assert.equal(unique.pop(),''); assert.equal(unique.length,sent);
    // Restore the original frame multiplicity, order and labels before
    // computing means, peaks, per-pair maxima and hand contacts.
    const frames=slots.map(slot => slot===-1 ? '' : unique[slot]);
    assert.equal(frames.length,sampleCount(id,returnSamplesWithHolds),'Unexpected pose count for #'+id);
    // scannedFrames is cumulative across an interrupted run and its resume.
    const resumed=checkpoint?.reused ?? 0;
    const row={paths:values.cases || values.precision ? 0 : paths.length,frames:frames.length,scannedFrames:unique.length+resumed};
    if (checkpoint) row.resumedFrames=resumed;
    if (measure) {
      assert.ok(worstFinger);
      row.fingerMinimum=worstFinger;
    }
    if (values.precision && id) {
      row.finger=resolution;
      if (values.fine) row.identicalRuns=identicalRuns;
      verifyPrecisionCounts(row, values.fine);
    }
    if (values.cases || values.precision) {
      row.labels=labels;
      row.observations=[];
    }
    if (values.returns && steps===100 && breath===0.5) {
      for (const label of cases[id] ?? []) assert.ok(labels.includes(label),id+' missing '+label);
    }
    if (returnSamplesWithHolds) row.returnSamplesWithHolds = returnSamplesWithHolds;
    const handPairs=new Map(), fingerContacts=new Map();
    const maps=contactTypes.map(()=>new Map());
    for (const type of contactTypes)
      row[type]={meanTriangles:0,peakTriangles:0,peakPairs:0,peakContourMM:0};
    for (const [f,frame] of frames.entries()) {
      const sums=contactTypes.map(()=>[0,0,0]);
      for (const line of frame.trim().split('\n')) {
        if (!line) continue;
        const [i,j,n,mm]=line.split(' ').map(Number), key=i*parts.length+j;
        assert.ok(Number.isInteger(i) && Number.isInteger(j) && i>=0 && i<=j && i<skin && j<=skin &&
          Number.isInteger(n) && n>0 && Number.isFinite(mm) && mm>0, 'Malformed BVH contact: '+line);
        if (i<nm && id===4 && parts[i].hand && parts[j].hand && parts[i].hand!==parts[j].hand &&
            (fingerContacts.get(key)?.mm??0)<mm)
          fingerContacts.set(key,{a:parts[i].name,b:parts[j].name,mm,at:labels[f]});
        if (i>=nm && j<skin && id===4) {
          const a=parts[i], b=parts[j];
          const opposite=a.hand && b.hand && a.hand!==b.hand;
          const wrists=a.segment==='wrist' && b.segment==='wrist' && a.name.includes('left')!==b.name.includes('left');
          if ((opposite || wrists) && (handPairs.get(key)?.mm??0)<mm)
            handPairs.set(key,{a:a.name,b:b.name,mm,at:labels[f]});
        }
        const kind=i===j ? (i<nm ? 5 : 6) : j===skin ? (i<nm ? 3 : 4) : (i>=nm ? 2 : Number(j>=nm));
        if (row.observations) row.observations.push({at:labels[f],type:contactTypes[kind],a:parts[i].name,b:parts[j].name,mm,n});
        const map=maps[kind];
        const sum=sums[kind];
        sum[0]+=n; sum[1]++; sum[2]+=mm;
        if (!id) reference.set(key,mm);
        const prior=map.get(key);
        if (!prior || mm>prior.mm) map.set(key,{a:parts[i].name,b:parts[j].name,mm,neutral:reference.get(key)??0,at:labels[f]});
      }
      for (const [i,type] of contactTypes.entries()) {
        const r=row[type], [n,pairs,mm]=sums[i];
        r.meanTriangles+=n; r.peakPairs=Math.max(r.peakPairs,pairs);
        r.peakTriangles=Math.max(r.peakTriangles,n); r.peakContourMM=Math.max(r.peakContourMM,Math.round(mm));
      }
    }
    for (const [k,type] of contactTypes.entries()) {
      const r=row[type], entries=[...maps[k].values()].sort((a,b)=>(b.mm-b.neutral)-(a.mm-a.neutral));
      r.meanTriangles=Math.round(r.meanTriangles/frames.length);
      r.distinctPairs=entries.length;
      r.newPairs=entries.filter(e=>!e.neutral).length;
      r.largestIncreases=entries.slice(0,values.detail?undefined:3);
    }
    if (id===4) {
      row.crossHandBones=[...handPairs.values()];
      row.crossHandTissues=[...fingerContacts.values()];
    }
    if (device) parentPort.postMessage({id, lod:mobile?'mobile':'desktop', frames:labels.length, scanned:unique.length, stats:device.stats()});
    else console.log(mobile?'mobile':'desktop',id,labels.length,'scanned',unique.length,'resumed',resumed,...contactTypes.map(t=>row[t].peakTriangles));
    return row;
  }
  const neutral=await check(0), queue=ids.slice(), results={};
  const workers=await Promise.allSettled(Array.from({length:jobs},async () => {
    while(queue.length) {
      const id=queue.shift();
      try { results[id]=await check(id); }
      catch (error) { queue.length=0; throw error; }
    }
  }));
  for (const worker of workers) if(worker.status==='rejected') throw worker.reason;
  atlas.dispose();
  return {muscles:nm,bones:skin-nm,skinTriangles:faces.length/3-offsets[skin],hashes,neutral,exercises:results};
}
const report={steps,breath};
if (values.cases) report.focusedRegression=true;
if (values.precision) report.precisionRegression=values.fine ? 'dense' : 'focused';
if (values.jointGrid) report.jointGrid={ids:jointGrid.filter(id=>ids.includes(id)),steps:200};
if (values.pectoral) {
  assert.ok(ids.includes(7) && ids.includes(8), 'Include both pectoral stretches');
  report.pectoral={ids:[7,8],steps:100};
}
if (values.extraFold) {
  assert.ok(ids.includes(27), 'The additional fold samples require exercise 27');
  report.extraFold={id:27, path:'setup-mistake', percent:[52,53,54,55,56,57,58], historicalAdaptiveFrames:7};
}
if (values.plan) printPlan();
else await runSurvey();

async function runSurvey() {
  const release = metalModule ? null : await reserveScan();
  try {
    if (!metalModule) {
      dir=mkdtempSync(tmpdir()+'/stretch-tissue-');
      scan=dir+'/scan';
      const source=values.indexed ? ['-ffp-contract=off','scripts/anatomy/indexedScan.cpp'] :
        ['scripts/anatomy/intersections.cpp'];
      execFileSync(process.env.CXX || 'c++',['-std=c++17','-O3',...source,'-o',scan]);
    }
    for (const lod of ['desktop','mobile']) if (values.lod==='both' || values.lod===lod)
      report[lod]=await survey(lod==='mobile');
    if (!metalModule && (!values.precision || values.output))
      writeFileSync(values.output ?? 'atlas-survey.json',JSON.stringify(report,null,2)+'\n');
  } finally {
    try { if (dir) rmSync(dir,{recursive:true,force:true}); }
    finally { await release?.(); }
  }

  for (const lod of ['desktop','mobile']) {
    const hands=report[lod]?.exercises[4];
    if (!hands) continue;
    assert.deepEqual(hands.crossHandBones,[],lod+' opposite hand bones intersect');
    assert.deepEqual(hands.crossHandTissues,[],lod+' opposite hand tissues intersect');
  }
  const baseline=values.baseline && JSON.parse(readFileSync(values.baseline));
  if (baseline) assert.equal(baseline.steps,steps);
  if (baseline || values.strict) {
    const errors=[];
    const checks=values.strict ? [0,...ids] : ids;
    for (const lod of ['desktop','mobile']) if (report[lod]) for (const id of checks) {
      const ref=id ? baseline?.[lod]?.exercises[id] : baseline?.[lod]?.neutral;
      const row=id ? report[lod].exercises[id] : report[lod].neutral;
      if (values.strict && row.fingerMinimum.minGridUnits < 1) {
        const sample=row.fingerMinimum;
        errors.push(lod+' #'+id+' '+sample.at+' finger altitude below one grid unit: '+sample.minGridUnits);
      }
      if (baseline) assert.equal(ref?.frames,row.frames);
      for (const type of contactTypes) for (const stat of ['peakTriangles','peakPairs','peakContourMM']) {
        const limit=values.strict ? 0 : (ref[type]?.[stat] ?? 0);
        if (row[type][stat]>limit) {
          const witness = row[type].largestIncreases[0];
          const detail = witness ? ' at '+witness.at+' ('+witness.a+' / '+witness.b+', '+witness.mm+' mm)' : '';
          errors.push([lod,id||'neutral',type,stat,row[type][stat],limit].join(' ')+detail);
        }
      }
    }
    assert.equal(errors.length,0,errors.join('\n'));
  }
  if (metalModule) parentPort.postMessage({report});
}
