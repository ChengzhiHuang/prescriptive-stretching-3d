/** Offline integration/asset checks. Bundle with esbuild as shown in docs/解剖资产.md. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { Matrix4, Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';

const request = globalThis.fetch;
const decompress = globalThis.DecompressionStream;
const check = new Vector3();
const matrix = new Matrix4();
const identity = new Matrix4();
const urls = [];

function validateMesh(mesh) {
  const { geometry, skeleton } = mesh;
  const { position, normal, skinIndex, skinWeight, color } = geometry.attributes;
  for (let i = 0; i < skeleton.bones.length; i++) {
    matrix.multiplyMatrices(skeleton.bones[i].matrixWorld, skeleton.boneInverses[i]);
    const error = Math.max(...matrix.elements.map((v, j) => Math.abs(v - identity.elements[j])));
    assert.ok(error < 1e-6, 'Bind mismatch: ' + skeleton.bones[i].name);
  }
  for (let i = 0; i < position.count; i++) {
    let sum = 0;
    for (let j = 0; j < 4; j++) {
      sum += skinWeight.getComponent(i, j);
      assert.ok(skinIndex.getComponent(i, j) < skeleton.bones.length);
    }
    assert.ok(Math.abs(sum - 1) < 1e-6);
    assert.ok(Number.isFinite(check.fromBufferAttribute(normal, i).lengthSq()));
    assert.equal(color.getW(i), 1);
  }
  for (const vertex of geometry.index.array) assert.ok(vertex < position.count);
  assert.ok(geometry.index.count % 3 === 0);
}

// Use labelled ranges rather than baked vertex IDs. Compare nearest sampled
// points on both articular surfaces, on the actual posed geometry.
function checkDigits(mesh,meta) {
  const hand=new Map();
  for (const [start,count,segment,name] of meta.parts) if (segment==='wrist') {
    const points=[];
    for (let i=start;i<start+count;i++) points.push(mesh.getVertexPosition(i,new Vector3()));
    hand.set(name,points);
  }
  let max=0;
  const ordinals=['first','second','third','fourth','fifth'];
  for (const side of ['left','right']) {
    for (const [k,digit] of ['thumb','index finger','middle finger','ring finger','little finger'].entries()) {
      let previous=hand.get(side+' '+ordinals[k]+' metacarpal bone');
      for (const part of k ? ['proximal','middle','distal'] : ['proximal','distal']) {
        const name=part+' phalanx of '+side+' '+digit, next=hand.get(name);
        let gap=Infinity;
        for (const a of previous) for (const b of next) gap=Math.min(gap,a.distanceToSquared(b));
        max=Math.max(max,Math.sqrt(gap));
        assert.ok(Math.sqrt(gap)<.005, name+' gap in mm '+Math.sqrt(gap)*1000);
        previous=next;
      }
    }
  }
  return max;
}

async function validate(mobile) {
  urls.length = 0;
  const suffix = mobile ? '-mobile.bin' : '.bin';
  const files = new Map();
  globalThis.fetch = async url => {
    urls.push(url);
    assert.ok(url.endsWith(suffix));
    const bytes = await readFile('public' + url);
    const buffer = gunzipSync(bytes);
    const meta = JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32LE(0)).toString());
    files.set(meta.layer, meta);
    return new Response(bytes);
  };
  // Run both browser decode paths, testing the fallback on the smaller set.
  if (mobile) globalThis.DecompressionStream = undefined;
  const rig = new HumanRig();
  const atlas = new AnatomyAtlas(rig, mobile);
  const group = rig.root.getObjectByName('AnatomyAtlas');
  assert.equal(group.visible, false);
  assert.equal(urls.length, 0);
  const stale = atlas.show('skeleton', exercises[0]);
  await atlas.show('skin', exercises[0]);
  await stale;
  assert.equal(group.visible, false);
  assert.deepEqual(urls, ['/anatomy/skeleton' + suffix]);
  await atlas.show('muscle', exercises[0]);
  const skeleton = group.getObjectByName('AtlasSkeleton');
  const muscle = group.getObjectByName('AtlasMuscles');
  assert.ok(group.visible && skeleton.visible && muscle.visible);
  for (const mesh of [skeleton, muscle]) validateMesh(mesh);
  assert.deepEqual(Object.keys(files.get('muscle').targets).sort(), exercises.map(e => e.slug).sort());

  const hand = skeleton.geometry.attributes.position;
  const open = hand.array.slice();
  rig.applyPose({ grip: [1, 1] });
  atlas.update();
  assert.ok(hand.array.some((p, i) => Math.abs(p - open[i]) > .005));
  rig.applyPose({});
  atlas.update();
  assert.ok(hand.array.every((p, i) => Math.abs(p - open[i]) < 1e-6));

  for (const [layer,meta] of files) {
    let cursor=0;
    for (const [start,n,group,name] of meta.parts) {
      assert.ok(start===cursor && n>0 && group && name,layer+' part range');
      cursor+=n;
    }
    assert.equal(cursor,meta.vertices);
  }
  const tissue = muscle.geometry.attributes.position.array.slice();
  rig.applyPose(exercises[3].poses.stretch);
  atlas.update();
  rig.root.updateMatrixWorld(true);
  assert.ok(rig.interlace);
  const gap = checkDigits(skeleton,files.get('skeleton'));
  assert.ok(muscle.geometry.attributes.position.array.some((x,i)=>Math.abs(x-tissue[i])>.005));
  await atlas.show('skeleton',exercises[3]);
  rig.applyPose({});
  atlas.update();
  await atlas.show('muscle',exercises[0]);
  assert.ok(hand.array.every((p,i)=>Math.abs(p-open[i])<1e-6));
  assert.ok(muscle.geometry.attributes.position.array.every((x,i)=>Math.abs(x-tissue[i])<1e-6));
  console.log(suffix,'interlaced finger joints, max gap (mm)',(1000*gap).toFixed(2));
  let poses = 0;
  for (const spec of exercises) {
    await atlas.show('muscle', spec);
    const hits = files.get('muscle').targets[spec.slug];
    assert.ok(hits.length, spec.slug);
    const { color, position } = muscle.geometry.attributes;
    for (const [start, count] of hits) {
      assert.ok(start >= 0 && count > 0 && start + count <= position.count);
      assert.ok(color.getX(start) >= .6, spec.slug + ' has no target color');
    }
    const transitions = [['setup', 'stretch'], ['stretch', 'resist'], ['resist', 'deepen'], ['deepen', 'setup']];
    const samples = [...Object.values(spec.poses), ...transitions.map(([a, b]) => sampleTransition(spec, a, b, .5))];
    for (const pose of samples) {
      rig.applyPose(pose);
      atlas.update();
      rig.root.updateMatrixWorld(true);
      for (const mesh of [skeleton, muscle]) {
        mesh.skeleton.update();
        assert.ok(mesh.skeleton.boneMatrices.every(Number.isFinite), spec.slug);
      }
      for (const [start, count] of hits) {
        for (let i = start; i < start + count; i++) {
          muscle.getVertexPosition(i, check);
          assert.ok(check.lengthSq() < 16, spec.slug + ' has an invalid vertex');
        }
      }
      poses++;
    }
  }
  await atlas.show('skeleton', exercises[1]);
  assert.ok(!muscle.visible && skeleton.visible);
  const hiding = atlas.show('skin', exercises[1]);
  assert.ok(!group.visible);
  await hiding;
  assert.deepEqual(urls, ['/anatomy/skeleton' + suffix, '/anatomy/muscle' + suffix]);
  atlas.dispose();
  assert.ok(!rig.root.getObjectByName('AnatomyAtlas'));

  const retry = new AnatomyAtlas(rig, mobile);
  const success = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  await assert.rejects(retry.show('skeleton', exercises[0]), /HTTP 503/);
  globalThis.fetch = success;
  await retry.show('skeleton', exercises[0]);
  assert.ok(rig.root.getObjectByName('AnatomyAtlas').visible);
  retry.dispose();
  console.log(mobile ? 'mobile' : 'desktop', exercises.length, 'targets,', poses,
    'poses/transitions, bind, grip, mode changes, caching, retry, disposal OK');
}

try {
  await validate(false);
  await validate(true);
} finally {
  globalThis.fetch = request;
  globalThis.DecompressionStream = decompress;
}
