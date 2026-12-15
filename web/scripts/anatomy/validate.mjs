/** Offline integration/asset checks. Bundle with esbuild as shown in docs/解剖资产.md. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { TissueCage } from '../../src/engine/TissueCage.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';

import { loadHumanSurface } from '../../src/engine/HumanSurface.ts';
import { replayFold } from './cage/foldRegression.mjs';

const request = globalThis.fetch;
const decompress = globalThis.DecompressionStream;
const check = new Vector3();
const urls = [];

async function checkCageTransport() {
  const bytes = gunzipSync(await readFile('public/anatomy/cage.bin'));
  const start = bytes.readUInt32LE(12);
  assert.equal(bytes.readUInt32LE(4), 2);
  const packed = Uint8Array.from(bytes).buffer;
  await assert.rejects(TissueCage.decode(packed.slice(0, -1)), /Unrecognized tissue cage/);
  const cage = await TissueCage.decode(packed);
  // Reconstruct the pre-pack file a byte at a time, independently of the
  // word-level decoder. Include the solver's sparse factors and region tables.
  const legacy = Uint8Array.from(bytes);
  legacy[4] = 1;
  const first = start + 32;
  const count = (bytes.length - first) / 4;
  for (let b = 0; b < 4; b++) {
    for (let i = 0; i < count; i++) legacy[first + 4 * i + b] = bytes[first + b * count + i];
  }
  const reference = await TissueCage.decode(legacy.buffer);
  const length = bytes.length - start - 288; // 32-byte header and 256 bytes of live pointers
  const tables = model => Buffer.from(model.rest.buffer, model.rest.byteOffset, length);
  assert.ok(tables(cage).equals(tables(reference)), 'Cage table bytes changed in transport');
  assert.ok(tables(cage).equals(legacy.subarray(start + 288)), 'Cage tables differ from the build output');
}

function validateMesh(layer, cage) {
  const {mesh, weights, nodes, link, rest} = layer;
  const {geometry} = mesh;
  const {position, normal, frame, color} = geometry.attributes;
  const cells = new Set();
  const key = (a,b,c,d) => [a,b,c,d].sort((x,y)=>x-y).join(',');
  const t = cage.tetrahedra;
  for (let j=0;j<t.length;j+=4) cells.add(key(t[j],t[j+1],t[j+2],t[j+3]));
  for (let i=0;i<weights.length;i+=4) {
    assert.ok(cells.has(key(nodes[i],nodes[i+1],nodes[i+2],nodes[i+3])), 'binding outside cage');
    let sum=0;
    for (let j=0; j<4; j++) {
      assert.ok(weights[i+j]>=0 && weights[i+j]<=1 && nodes[i+j]*3<cage.positions.length);
      sum+=weights[i+j];
    }
    assert.equal(sum,1);
  }
  assert.equal(link.length,position.count);
  let nextBinding = 0;
  for (let i=0;i<position.count;i++) {
    assert.ok(link[i] <= nextBinding, 'Binding table is not in first-use order');
    if (link[i] === nextBinding) nextBinding++;
    const b=link[i]*4;
    for (let k=0;k<4;k++) assert.equal(frame.getComponent(i,k),nodes[b+k]);
    for (let d=0;d<3;d++) {
      let value=0;
      for (let k=0;k<4;k++) value+=weights[b+k]*cage.rest[nodes[b+k]*3+d];
      assert.ok(Math.abs(rest[3*i+d]-value)<2e-7, 'rest mismatch');
    }
    assert.ok(Math.abs(check.fromBufferAttribute(normal,i).lengthSq()-1)<1e-4);
    assert.ok(color.getX(i)>0 && color.getY(i)>0 && color.getZ(i)>0);
  }
  assert.equal(nextBinding * 4, nodes.length, 'Unused bindings');
  assert.equal(mesh.material.transparent,false);
  assert.equal(mesh.material.opacity,1);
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
    const requestURL = new URL(url,'https://localhost');
    assert.equal(requestURL.searchParams.get('atlas'),'6');
    url = requestURL.pathname;
    urls.push(url);
    if (url === '/anatomy/cage.bin') return new Response(await readFile('public' + url));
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
  const file = await readFile('src/assets/human.glb');
  assert.ok(rig.attachSurface(await loadHumanSurface(Promise.resolve(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength)))));
  rig.applyPose({});
  const atlas = new AnatomyAtlas(rig, mobile);
  const group = rig.root.getObjectByName('AnatomyAtlas');
  assert.equal(group.visible, false);
  assert.equal(urls.length, 0);
  const stale = atlas.show('skeleton', exercises[0]);
  await atlas.show('skin', exercises[0]);
  await stale;
  assert.equal(group.visible, false);
  assert.deepEqual(urls, ['/anatomy/skeleton' + suffix, '/anatomy/cage.bin']);
  await atlas.show('muscle', exercises[0]);
  const skeleton = group.getObjectByName('AtlasSkeleton');
  const muscle = group.getObjectByName('AtlasMuscles');
  assert.ok(group.visible && skeleton.visible && muscle.visible);
  for (const layer of atlas.layers.values()) validateMesh(layer,atlas.cage);
  assert.deepEqual(Object.keys(files.get('muscle').targets).sort(), exercises.map(e => e.slug).sort());

  // A separate JS array always invokes the scalar path. Compare against
  // the actual rounded positions in the Wasm-backed WebGL production path.
  const compareMapping = () => {
    for (const {nodes, weights, points} of atlas.layers.values()) {
      // A larger cut set must still fit the reserved fast path. Otherwise
      // this comparison would silently exercise the scalar mapper twice.
      for (const array of [nodes, weights, points]) {
        assert.ok(array.buffer === atlas.cage.positions.buffer, 'Atlas binding exceeded the Wasm allocation');
      }
      const expected = new Float32Array(points.length);
      atlas.cage.map(nodes, weights, expected);
      for (let i=0; i<points.length; ++i) {
        if (expected[i]!==points[i]) assert.fail('Tissue mapping mismatch at component '+i);
      }
    }
  };
  compareMapping();
  rig.applyPose(sampleTransition(exercises[36],'resist','deepen',.7));
  atlas.update();
  compareMapping();
  rig.applyPose({});
  atlas.update();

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
  // A first seek into the compensated fold used to prime the support cache
  // in the middle of the IK solve. Compare all production positions with
  // continuous playback through the same instant, including both wrists.
  const fold = t => {
    rig.applyPose(sampleTransition(exercises[26],'setup','mistake',t));
    atlas.update();
  };
  fold(.52);
  const firstSeek = atlas.cage.positions.slice();
  const firstSplit = atlas.cage.midpoint?.slice();
  fold(.51);
  fold(.52);
  assert.deepEqual(atlas.cage.midpoint, firstSplit);
  assert.deepEqual(atlas.cage.positions, firstSeek, 'First seek changed the posed boundary');
  for (const sample of replayFold(atlas.cage)) {
    atlas.updateLayers(atlas.cage, atlas.nodes, atlas.surface);
    assert.ok(muscle.geometry.attributes.position.array.every(Number.isFinite), sample.name);
  }
  fold(.52);
  assert.deepEqual(atlas.cage.positions, firstSeek, 'Adaptive replay changed the live fold');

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
      const skin=rig.root.getObjectByName('HumanSurface');
      // Cross-check production boundary batching against Three's scalar path.
      for (let i=poses%31;i<atlas.cage.surfaceCount;i+=31) {
        const point=skin.getVertexPosition(i,check);
        assert.equal(atlas.cage.positions[3*i],point.x);
        assert.equal(atlas.cage.positions[3*i+1],point.y);
        assert.equal(atlas.cage.positions[3*i+2],point.z);
      }
      for (const mesh of [skeleton, muscle]) {
        const xyz=mesh.geometry.attributes.position.array;
        for (let i=0; i<xyz.length; i++) {
          if (!Number.isFinite(xyz[i]) || Math.abs(xyz[i])>4) assert.fail(spec.slug + ' has an invalid vertex');
        }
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
  assert.deepEqual(urls, ['/anatomy/skeleton' + suffix, '/anatomy/cage.bin', '/anatomy/muscle' + suffix]);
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
  await checkCageTransport();
  await validate(false);
  await validate(true);
} finally {
  globalThis.fetch = request;
  globalThis.DecompressionStream = decompress;
}
