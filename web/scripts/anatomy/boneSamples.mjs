// Internal sampler for measureBoneContact.py. Use the final positions of the
// entire visible skeleton, after rigid-limb fitting and joint contact.
import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { Matrix4, Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { loadHumanSurface } from '../../src/engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';
import { posePaths } from '../../src/scripts/posePaths.mjs';
import { scanner } from './metal/backend.mjs';

const [directory, lod, arg, metalModule] = process.argv.slice(2);
const steps = Number(arg);
assert.ok(directory && ['desktop','mobile'].includes(lod));
assert.ok(Number.isSafeInteger(steps) && steps >= 0);
assert.equal(exercises.length, 40);
const surface = readFileSync('src/assets/human.glb');
globalThis.fetch = async url => {
  const { pathname } = new URL(url, 'https://localhost');
  assert.ok(pathname.startsWith('/anatomy/'));
  return new Response(readFileSync('public' + pathname));
};

const rig = new HumanRig();
const glb = surface.buffer.slice(surface.byteOffset, surface.byteOffset + surface.byteLength);
assert.ok(rig.attachSurface(await loadHumanSurface(Promise.resolve(glb))));
const atlas = new AnatomyAtlas(rig, lod === 'mobile');
const base = directory + '/' + lod;
const fd = openSync(base + '.bin', 'w');
try {
  rig.applyPose({});
  await atlas.show('skeleton', exercises[0]);
  const { mesh, parts } = atlas.layers.get('skeleton');
  assert.equal(parts.length,222,'Incomplete skeleton atlas');
  const index = mesh.geometry.index.array;
  const xyz = mesh.geometry.attributes.position.array;
  assert.ok(xyz instanceof Float32Array && !mesh.isSkinnedMesh);
  const selected = {};
  const offsets = [0];
  let total = 0, cursor = 0;
  for (const [start,count,,name] of parts) {
    assert.equal(start,total);
    assert.ok(count > 0 && name && !selected[name]);
    const first = cursor;
    while (cursor < index.length && index[cursor] < start + count) {
      for (let j=0; j<3; ++j) {
        assert.ok(index[cursor] >= start && index[cursor] < start + count);
        ++cursor;
      }
    }
    assert.ok(cursor>first, 'Empty bone ' + name);
    offsets.push(cursor/3);
    selected[name] = {start, count, first, end:cursor};
    total += count;
  }
  assert.equal(total*3,xyz.length);
  assert.equal(cursor,index.length);
  const records = [], endpoints = [];
  // Measure the *rendered* centroid in its driver's moving frame. Large
  // arm swings and planted-foot paths can cover a long distance in world
  // space, yet the bone should not suddenly jump relative to its own joint.
  const drivers = {
    humerus:'shoulder', ulna:'ulna', radius:'elbow', scaphoid:'wrist',
    femur:'hip', tibia:'knee', fibula:'knee', patella:'kneeFold', talus:'ankle',
  };
  const tracked = ['right','left'].flatMap(side =>
    Object.entries(drivers).map(([kind, driver]) => {
      const name=side+' '+kind;
      const {start,count}=selected[name];
      const joint=rig.joints[driver+side[0].toUpperCase()];
      assert.ok(joint && count>0,name+' requires joint and rendered vertices');
      return {name,start,count,joint,previous:new Vector3(),tenth:new Vector3()};
    }));
  const motion={bones:tracked.length, intervals:0, maxStepMM:0, at:null,
    tenthIntervals:0, maxTenthMM:0, tenthAt:null, limitMM:30};
  const point=new Vector3(), relative=new Matrix4();
  function track(tag) {
    if (tag.k>0) motion.intervals++;
    const atTenth = tag.k % (steps / 10) === 0;
    if (tag.k>0 && atTenth) motion.tenthIntervals++;
    for (const {name,start,count,joint,previous,tenth} of tracked) {
      let x=0, y=0, z=0;
      for (let i=3*start,end=i+3*count;i<end;i+=3) {
        x+=xyz[i]; y+=xyz[i+1]; z+=xyz[i+2];
      }
      relative.copy(joint.matrixWorld).invert().multiply(mesh.matrixWorld);
      point.set(x/count,y/count,z/count).applyMatrix4(relative);
      if (tag.k>0) {
        const mm=point.distanceTo(previous)*1000;
        assert.ok(Number.isFinite(mm),name+' invalid centroid movement');
        if (mm>motion.maxStepMM) {
          motion.maxStepMM=mm;
          motion.at={name,...tag};
        }
      }
      // Preserve the original 10% guard when sampling finer grids. An
      // apparent jump cannot become acceptable just by subdividing it.
      if (atTenth) {
        const mm=tag.k>0?point.distanceTo(tenth)*1000:0;
        if (mm>motion.maxTenthMM) {
          motion.maxTenthMM=mm;
          motion.tenthAt={name,...tag};
        }
        tenth.copy(point);
      }
      previous.copy(point);
    }
  }
  const paths = exercises.map(posePaths);
  const pathCount = paths.reduce((n,p) => n+p.length,0);
  assert.equal(pathCount,211);
  const frames = steps ? pathCount*(steps+1)+1 : 201;
  // Same packed format as intersections.cpp. In --bones mode the scanner
  // visits ALL labels. There is no muscle label partition in this stream.
  const header=Uint32Array.of(total,index.length/3,0,parts.length,0);
  const faceOffsets=Uint32Array.from(offsets), faces=Uint32Array.from(index);
  const device=metalModule && scanner(metalModule,header,faceOffsets,faces);
  // Stream every frame into the GPU. Keep only the neutral pose and 200
  // endpoints on disk for the independent CPU BVH and winding-number checks.
  // Reuse only byte-identical consecutive rendered skeletons. Reconstruct
  // the full contact stream before the independent endpoint comparisons.
  const bytes = Buffer.from(xyz.buffer, xyz.byteOffset, xyz.byteLength);
  const prior = device && Buffer.allocUnsafe(bytes.length);
  const contacts = [], slots = [];
  let seeded = false, submitted = 0;
  function result(text) {
    if (text) {
      assert.ok(text.endsWith('-\n'));
      contacts.push(text);
    }
  }
  function flush() {
    if (!device) return;
    result(device.finish());
    assert.equal(contacts.length,submitted);
    seeded=false;
  }
  header[4]=device ? 201 : frames;
  writeFileSync(fd,header);
  writeFileSync(fd,faceOffsets);
  writeFileSync(fd,faces);
  function capture(pose,tag,endpoint) {
    rig.applyPose(pose);
    atlas.update();
    rig.root.updateMatrixWorld(true);
    assert.ok(mesh.material.visible && mesh.material.opacity>0);
    for (let p=mesh;p!==rig.root;p=p.parent) assert.ok(p?.visible);
    assert.equal(mesh.geometry.attributes.position.array,xyz);
    if (steps) track(tag);
    if (endpoint) endpoints.push(records.length);
    records.push(tag);
    if (device) {
      if (!seeded || !bytes.equals(prior)) {
        result(device.submit(xyz));
        bytes.copy(prior);
        submitted++;
        seeded = true;
      }
      slots.push(submitted - 1);
    }
    if (!device || endpoint) writeFileSync(fd,xyz);
  }
  capture({}, {id:0, phase:'neutral'},true);
  flush();
  // A calibrated socket can fold back on itself without intersecting a
  // different bone. Store the fitted surfaces before applying pose matrices.
  const fitted = new Float32Array(xyz.length);
  for (const {first,local} of atlas.limbs.segments) fitted.set(local, 3*first);
  writeFileSync(base+'.bind', fitted);
  for (const [i,spec] of exercises.entries()) {
    await atlas.show('skeleton',spec);
    const seen = new Set();
    for (const [from,phase] of paths[i]) {
      if (!steps && seen.has(phase)) continue;
      for (let k=0;k<=steps;++k) {
        const pose = sampleTransition(spec,from,phase,steps ? k/steps : 1);
        capture(pose,{id:i+1,from,phase,k},k===steps && !seen.has(phase));
      }
      seen.add(phase);
    }
    assert.deepEqual([...seen].sort(),['deepen','mistake','resist','setup','stretch']);
    flush();
  }
  assert.equal(records.length,frames);
  assert.equal(endpoints.length,201);
  assert.equal(motion.intervals,pathCount*steps);
  if (device) {
    assert.equal(device.stats().frames,submitted);
    assert.equal(slots.length,frames);
    assert.equal(contacts.length,submitted);
    console.log(lod, 'skeleton samples',frames, 'scanned',submitted);
    writeFileSync(base+'.contacts',slots.map(index=>contacts[index]).join(''));
  }
  writeFileSync(base+'.json',JSON.stringify({records,endpoints,selected,total,steps,pathCount,motion}));
} finally {
  closeSync(fd);
  atlas.dispose();
}
