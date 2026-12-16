// Before trusting a local accelerated run, compare a complete stream against
// the portable reference. Include shared bindings, repeated labels, skin,
// signed near-plane inputs and a moving fold sharing only one vertex.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const buffer=x=>Buffer.from(x.buffer,x.byteOffset,x.byteLength);
function canonical(text) {
  const frames=text.split('-\n');
  assert.equal(frames.pop(),'');
  return frames.map(s=>s.trim().split('\n').sort());
}

export function testNative(directory, modulePath) {
  const reference=join(directory,'reference');
  execFileSync(process.env.CXX || 'c++',['-O3','-std=c++17','scripts/anatomy/intersections.cpp','-o',reference],{timeout:60000});
  const native=createRequire(import.meta.url)(modulePath);
  const program=readFileSync('scripts/anatomy/metal/candidates.metal','utf8');

  function compare(offsets,indices,poses,keys=[],muscles=1) {
    const header=Uint32Array.of(poses[0].length/3,indices.length/3,muscles,offsets.length-1,0);
    const data=[header,Uint32Array.from(offsets),Uint32Array.from(indices)];
    const bindings=Uint32Array.from(keys.flatMap(i=>[i,0,0,0,0,0]));
    const input=Buffer.concat([...data,...poses].map(buffer));
    const expected=execFileSync(reference,['-',muscles?'--atlas':'--bones'],{input,encoding:'utf8',timeout:10000});
    const handle=native.create(program,...data,bindings);
    let actual='';
    for (const p of poses) actual+=native.submit(handle,p);
    actual+=native.finish(handle);
    assert.equal(native.stats(handle).frames,poses.length);
    assert.deepEqual(canonical(actual),canonical(expected));
    assert.ok(expected.includes(' '),'Fixture must include a real collision');
    return {handle,actual};
  }

  const base=[0,0,0, 1,0,0, 0,1,0];
  const poses=[-1,1,1,-1].map(x=>Float32Array.from([
    ...base, x,x,-1, 0,0,1, ...base, .25,0,-1, .25,0,1, .25,1,0,
  ]));
  const {handle,actual}=compare([0,2,3,4],[0,1,2, 3,0,4, 5,6,7, 8,9,10],poses,[0,1,2,3,4,0,1,2]);
  assert.match(actual,/0 0 1 /);
  assert.match(actual,/0 1 1 /);
  assert.match(actual,/1 2 1 /);
  assert.throws(()=>native.submit(handle,poses[0].subarray(1)),/length/);
  assert.throws(()=>native.submit(handle,new Float32Array(33).fill(NaN)),/position/);
  const torn=poses[0].slice();
  torn[15]=0.001;
  native.submit(handle,torn);
  assert.throws(()=>native.finish(handle),/inconsistent/);
  assert.throws(()=>native.create(program,Uint32Array.of(3,3,1,3,0),Uint32Array.of(0,1,2,3),
    Uint32Array.of(0,1,2,0,1,2,1,2,3),new Uint32Array()),/index/);

  let seed=193;
  function rnd() {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed>>>10)/2097152-1;
  }
  const indices=[];
  for (let i=0;i<83;i++) indices.push(i%4===0 ? 0 : 3*i,3*i+1,3*i+2);
  const frames=Array.from({length:17},(_,k)=>{
    const scale=k%3===0 ? 2**-18 : k%3===1 ? 1 : 2**-6;
    return Float32Array.from({length:83*9},(_,i)=>rnd()*(i%3===2 ? scale : 1));
  });
  compare([0,17,33,65,83],indices,frames,[],2);
  // Standalone bones must retain even sub-nanometre contact lengths.
  const tiny=2**-34;
  const small=compare([0,1,2],[0,1,2, 3,4,5],[
    Float32Array.from([...base,tiny,tiny,-tiny,0,0,0,tiny,tiny,tiny]),
  ],[],0);
  assert.match(small.actual,/0 1 1 /);
  console.log('Metal/CPU differential passed including aliases, folds and tiny contacts.');
}
