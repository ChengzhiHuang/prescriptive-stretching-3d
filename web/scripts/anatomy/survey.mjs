// Exercise the production atlas decoder, bind corrections and grip/IK code.
// No scanner or runtime readback is shipped with the web viewer.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readSync, writeSync, openSync, closeSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseArgs, promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { loadHumanSurface } from '../../src/engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';
import { posePaths } from '../../src/scripts/posePaths.mjs';

const {values} = parseArgs({options: {
  ids:{type:'string'}, steps:{type:'string', default:'10'}, jobs:{type:'string', default:'3'},
  output:{type:'string', default:'atlas-survey.json'}, lod:{type:'string', default:'both'},
  extraFold:{type:'boolean'}, pectoral:{type:'boolean'}, detail:{type:'boolean'}, strict:{type:'boolean'}, baseline:{type:'string'},
}});
const steps = Number(values.steps), jobs = Number(values.jobs);
const ids = values.ids ? values.ids.split(',').map(Number) : exercises.map((_, i) => i+1);
assert.ok(Number.isInteger(steps) && steps > 0 && Number.isInteger(jobs) && jobs > 0 && jobs <= 16);
assert.ok(ids.every(id => Number.isInteger(id) && exercises[id-1]) && ids.length === new Set(ids).size);
assert.ok(['both','mobile','desktop'].includes(values.lod));
const dir = mkdtempSync(tmpdir()+'/stretch-tissue-');
const scan = dir+'/scan';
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

function topology(layers) {
  const parts=[], offsets=[0];
  const faces=new Uint32Array(layers.reduce((size,[mesh]) => size+mesh.geometry.index.count,0));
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
  assert.equal(cursor,faces.length);
  return {parts, nv, faces, offsets:Uint32Array.from(offsets)};
}

async function survey(mobile) {
  const files = new Map();
  globalThis.fetch = async url => {
    const requestURL = new URL(url,'https://localhost');
    assert.equal(requestURL.searchParams.get('atlas'),'5');
    url = requestURL.pathname;
    const bytes=readFileSync('public'+url);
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
  rig.attachSurface(await loadHumanSurface(Promise.resolve(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength))));
  const atlas=new AnatomyAtlas(rig,mobile);
  await atlas.show('muscle',exercises[0]);
  const layers = ['muscle','skeleton'].map(key => [atlas.layers.get(key).mesh,files.get(key)]);
  const {parts, nv, faces, offsets}=topology(layers);
  const nm=files.get('muscle').parts.length;
  const out=new Float32Array(nv*3);
  const bytes=Buffer.from(out.buffer), prior=Buffer.allocUnsafe(bytes.length);
  const reference = new Map();
  async function check(id) {
    const spec=exercises[id-1], labels=[];
    const paths=id ? posePaths(spec) : [];
    const file=dir+'/'+id;
    const fd=openSync(file,'w+');
    const header=Uint32Array.of(nv,faces.length/3,nm,parts.length,0);
    const start=header.byteLength+offsets.byteLength+faces.byteLength;
    const lookup=new Map(), slots=[];
    // Every authored sample still runs through the real rig. Reuse a scan
    // only after a byte comparison of both fully posed meshes. Offsets
    // point into this exercise's file to keep memory bounded on long paths.
    function sameFrame(slot) {
      let pos=0;
      while (pos<prior.length) {
        const n=readSync(fd,prior,pos,prior.length-pos,start+slot*prior.length+pos);
        assert.ok(n>0);
        pos+=n;
      }
      return bytes.equals(prior);
    }
    function record(pose,tag) {
      rig.applyPose(pose);
      atlas.update();
      rig.root.updateMatrixWorld(true);
      assert.ok(layers[0][0].matrixWorld.equals(layers[1][0].matrixWorld), 'Different atlas coordinate frames');
      let base=0;
      for (const [mesh,meta] of layers) {
        deform(mesh,out,base,labels.length);
        base+=3*meta.vertices;
      }
      const digest=createHash('sha256').update(bytes).digest('hex');
      let slot=lookup.get(digest);
      if (slot===undefined || !sameFrame(slot)) {
        slot=header[4]++;
        writeFileSync(fd,bytes);
        lookup.set(digest,slot);
      }
      slots.push(slot);
      labels.push(tag);
    }
    try {
      writeFileSync(fd,header);
      writeFileSync(fd,offsets);
      writeFileSync(fd,faces);
      if (!id) record({},'neutral');
      else for (const [a,b] of paths) for (let s=0;s<=steps;s++)
        record(sampleTransition(spec,a,b,s/steps),a+'-'+b+'/'+s);
      assert.equal(labels.length,id?paths.length*(steps+1):1);
      // Keep the normal samples in their original order, then add every
      // missing 1% posture for the unilateral and bilateral chest stretches.
      if (values.pectoral && (id===7 || id===8)) {
        for (const [a,b] of paths) for (let i=1;i<100;i++) {
          if ((i*steps)%100) record(sampleTransition(spec,a,b,i/100),a+'-'+b+'/'+i+'%');
        }
        assert.ok(labels.length >= paths.length*101);
      }
      if (id===27 && values.extraFold) {
        // At 52–58% of the compensated fold a local cell needs a free
        // midpoint. Exercise the alternate solve on the packaged geometry.
        for (let i=52;i<=58;i++) {
          record(sampleTransition(spec,'setup','mistake',i/100),'setup-mistake/'+i+'%');
          assert.ok(atlas.cage.midpoint, 'Adaptive cell was not exercised');
        }
      }
      assert.equal(writeSync(fd,header,0,header.byteLength,0),header.byteLength);
    } finally {closeSync(fd);}
    const {stdout}=await run(scan,id===4 ? [file,'--bones'] : [file],{maxBuffer:128<<20});
    unlinkSync(file);
    const unique=stdout.split('-\n');
    assert.equal(unique.pop(),''); assert.equal(unique.length,header[4]);
    // Restore the original frame multiplicity, order and labels before
    // computing means, peaks, per-pair maxima and hand contacts.
    const frames=slots.map(slot => unique[slot]);
    const row={paths:paths.length,frames:frames.length,scannedFrames:unique.length};
    const handPairs=new Map(), fingerContacts=new Map();
    const maps=[new Map(),new Map()];
    for (const [k,type] of ['muscleMuscle','muscleBone'].entries())
      row[type]={meanTriangles:0,peakTriangles:0,peakPairs:0,peakContourMM:0};
    for (const [f,frame] of frames.entries()) {
      const sums=[[0,0,0],[0,0,0]];
      for (const line of frame.trim().split('\n')) {
        if (!line) continue;
        const [i,j,n,mm]=line.split(' ').map(Number), key=i*parts.length+j;
        if (i<nm && id===4 && parts[i].hand && parts[j].hand && parts[i].hand!==parts[j].hand &&
            (fingerContacts.get(key)?.mm??0)<mm)
          fingerContacts.set(key,{a:parts[i].name,b:parts[j].name,mm,at:labels[f]});
        if (i>=nm) {
          const a=parts[i], b=parts[j];
          const opposite=a.hand && b.hand && a.hand!==b.hand;
          const wrists=a.segment==='wrist' && b.segment==='wrist' && a.name.includes('left')!==b.name.includes('left');
          if ((opposite || wrists) && (handPairs.get(key)?.mm??0)<mm)
            handPairs.set(key,{a:a.name,b:b.name,mm,at:labels[f]});
          continue;
        }
        const kind=Number(j>=nm), map=maps[kind];
        const sum=sums[kind];
        sum[0]+=n; sum[1]++; sum[2]+=mm;
        if (!id) reference.set(key,mm);
        const prior=map.get(key);
        if (!prior || mm>prior.mm) map.set(key,{a:parts[i].name,b:parts[j].name,mm,neutral:reference.get(key)??0,at:labels[f]});
      }
      for (const [i,type] of ['muscleMuscle','muscleBone'].entries()) {
        const r=row[type], [n,pairs,mm]=sums[i];
        r.meanTriangles+=n; r.peakPairs=Math.max(r.peakPairs,pairs);
        r.peakTriangles=Math.max(r.peakTriangles,n); r.peakContourMM=Math.max(r.peakContourMM,Math.round(mm));
      }
    }
    for (const [k,type] of ['muscleMuscle','muscleBone'].entries()) {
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
    console.log(mobile?'mobile':'desktop',id,labels.length,'scanned',unique.length,row.muscleMuscle.peakTriangles,row.muscleBone.peakTriangles);
    return row;
  }
  const neutral=await check(0), queue=ids.slice(), results={};
  const workers=await Promise.allSettled(Array.from({length:jobs},async () => {
    while(queue.length) {
      const id=queue.shift();
      results[id]=await check(id);
    }
  }));
  for (const worker of workers) if(worker.status==='rejected') throw worker.reason;
  atlas.dispose();
  return {muscles:nm,bones:parts.length-nm,neutral,exercises:results};
}
const report={steps};
if (values.pectoral) {
  assert.ok(ids.includes(7) && ids.includes(8), 'Include both pectoral stretches');
  report.pectoral={ids:[7,8],steps:100};
}
if (values.extraFold) {
  assert.ok(ids.includes(27), 'The additional fold samples require exercise 27');
  report.extraFold={id:27, path:'setup-mistake', percent:[52,53,54,55,56,57,58]};
}
try {
  execFileSync(process.env.CXX || 'c++',['-std=c++17','-O3','scripts/anatomy/intersections.cpp','-o',scan]);
  for (const lod of ['desktop','mobile']) if (values.lod==='both' || values.lod===lod)
    report[lod]=await survey(lod==='mobile');
  writeFileSync(values.output,JSON.stringify(report,null,2)+'\n');
} finally {rmSync(dir,{recursive:true,force:true});}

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
    if (baseline) assert.equal(ref?.frames,row.frames);
    for (const type of ['muscleMuscle','muscleBone']) for (const stat of ['peakTriangles','peakPairs','peakContourMM']) {
      const limit=values.strict ? 0 : ref[type][stat];
      if (row[type][stat]>limit) errors.push([lod,id||'neutral',type,stat,row[type][stat],limit].join(' '));
    }
  }
  assert.equal(errors.length,0,errors.join('\n'));
}
