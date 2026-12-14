// Exercise the production atlas decoder, bind corrections and grip/IK code.
// No scanner or runtime readback is shipped with the web viewer.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, writeSync, openSync, closeSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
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
  detail:{type:'boolean'}, strict:{type:'boolean'}, baseline:{type:'string'},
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
  mesh.skeleton.update();
  const M = mesh.skeleton.boneMatrices;
  const {position, skinIndex, skinWeight} = mesh.geometry.attributes;
  const p = position.array, w = skinWeight.array, j = skinIndex.array;
  for (let i=0; i<position.count; ++i) {
    const x=p[3*i], y=p[3*i+1], z=p[3*i+2];
    let a=0, b=0, c=0;
    for (let k=4*i; k<4*i+4; ++k) {
      if (!w[k]) continue;
      const o=16*j[k], t=w[k]/255;
      a+=t*(x*M[o]+y*M[o+4]+z*M[o+8]+M[o+12]);
      b+=t*(x*M[o+1]+y*M[o+5]+z*M[o+9]+M[o+13]);
      c+=t*(x*M[o+2]+y*M[o+6]+z*M[o+10]+M[o+14]);
    }
    out[base+3*i]=a; out[base+3*i+1]=b; out[base+3*i+2]=c;
  }
  // Cross-check the fast path against Three, varying the chosen vertices by frame.
  for (let i=sample%101; i<position.count; i+=1009) {
    assert.ok(mesh.getVertexPosition(i,point).distanceTo(other.fromArray(out,base+3*i)) < 1e-6);
  }
}

function topology(layers) {
  const parts=[], faces=[], offsets=[0];
  let nv=0;
  for (const [mesh, meta] of layers) {
    const idx=mesh.geometry.index.array;
    let pos=0, start=0;
    for (const [first, count, segment, name] of meta.parts) {
      assert.ok(name && segment && first===start && count>0);
      start+=count;
      // Classify opposing digital tissues by the actual bind influences,
      // including long multi-digit tendons that start in the forearm.
      const {skinIndex,skinWeight} = mesh.geometry.attributes;
      let hand;
      for (let i=first;i<start && !hand;i++) for (let j=0;j<4;j++) {
        if (!skinWeight.getComponent(i,j)) continue;
        const bone=mesh.skeleton.bones[skinIndex.getComponent(i,j)].name;
        if (bone==='wristL' || bone==='wristR') hand=bone;
      }
      parts.push({name,segment,hand});
      while (pos<idx.length && idx[pos]<start) {
        for (let j=0;j<3;++j) {
          const v=idx[pos++];
          assert.ok(v>=first && v<start, name+' has mixed faces');
          faces.push(nv+v);
        }
      }
      assert.ok(faces.length/3 > offsets.at(-1), name);
      offsets.push(faces.length/3);
    }
    assert.equal(start,meta.vertices); assert.equal(pos,idx.length);
    nv+=start;
  }
  return {parts, nv, faces:Uint32Array.from(faces), offsets:Uint32Array.from(offsets)};
}

async function survey(mobile) {
  const files = new Map();
  globalThis.fetch = async url => {
    const bytes=readFileSync('public'+url);
    const b=gunzipSync(bytes);
    const meta=JSON.parse(b.subarray(4,4+b.readUInt32LE()));
    files.set(meta.layer,meta);
    return new Response(bytes);
  };
  const rig = new HumanRig();
  const file = readFileSync('src/assets/human.glb');
  rig.attachSurface(await loadHumanSurface(Promise.resolve(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength))));
  const atlas=new AnatomyAtlas(rig,mobile);
  await atlas.show('muscle',exercises[0]);
  const layers = [['AtlasMuscles','muscle'],['AtlasSkeleton','skeleton']].map(([key,layer]) =>
    [rig.root.getObjectByName(key),files.get(layer)]);
  const {parts, nv, faces, offsets}=topology(layers);
  const nm=files.get('muscle').parts.length;
  const out=new Float32Array(nv*3);
  const reference = new Map();
  async function check(id) {
    const spec=exercises[id-1], labels=[];
    const paths=id ? posePaths(spec) : [];
    const file=dir+'/'+id;
    const fd=openSync(file,'w');
    function record(pose,tag) {
      rig.applyPose(pose);
      atlas.update();
      rig.root.updateMatrixWorld(true);
      let base=0;
      for (const [mesh,meta] of layers) {
        deform(mesh,out,base,labels.length);
        base+=3*meta.vertices;
      }
      writeFileSync(fd,out);
      labels.push(tag);
    }
    try {
      writeSync(fd,Uint32Array.of(nv,faces.length/3,nm,parts.length,id?paths.length*(steps+1):1));
      writeSync(fd,offsets); writeFileSync(fd,faces);
      if (!id) record({},'neutral');
      else for (const [a,b] of paths) for (let s=0;s<=steps;s++)
        record(sampleTransition(spec,a,b,s/steps),a+'-'+b+'/'+s);
    } finally {closeSync(fd);}
    const {stdout}=await run(scan,id===4 ? [file,'--bones'] : [file],{maxBuffer:128<<20});
    unlinkSync(file);
    const frames=stdout.split('-\n');
    assert.equal(frames.pop(),''); assert.equal(frames.length,labels.length);
    const row={paths:paths.length,frames:frames.length};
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
          if (a.segment==='wrist' && b.segment==='wrist' && a.name.includes('left')!==b.name.includes('left')
              && (handPairs.get(key)?.mm??0)<mm)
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
    console.log(mobile?'mobile':'desktop',id,labels.length,row.muscleMuscle.peakTriangles,row.muscleBone.peakTriangles);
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
  for (const lod of ['desktop','mobile']) if (report[lod]) for (const id of ids) {
    const ref=baseline?.[lod]?.exercises[id], row=report[lod].exercises[id];
    if (baseline) assert.equal(ref?.frames,row.frames);
    for (const type of ['muscleMuscle','muscleBone']) for (const stat of ['peakTriangles','peakPairs','peakContourMM']) {
      const limit=values.strict ? 0 : ref[type][stat];
      if (row[type][stat]>limit) errors.push([lod,id,type,stat,row[type][stat],limit].join(' '));
    }
  }
  assert.equal(errors.length,0,errors.join('\n'));
}
