// Exercise the bytes the browser actually receives. A valid source GLB alone
// does not rule out stale binding tables or a different production code path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Vector3 } from 'three';
import { ALL_STRETCH_3D_LIST as exercises } from '../src/data/stretches/index';
import { SkinRings } from '../src/engine/AnatomicalWindow';
import { HumanRig, sampleTransition } from '../src/engine/HumanRig';
import { loadHumanSurface } from '../src/engine/HumanSurface';
import { parseSurface, surfaceTransfers } from '../src/engine/SurfaceData';
import { preparedSurfaces } from '../src/engine/modelBytes';
import { PhasePlayback } from '../src/engine/PhasePlayback';
import { buildShoulderBinding, shoulderCache, shoulderFields } from '../src/engine/ShoulderBinding';
import { headerWords, lengthsStart, tableOffset, unpackSurface } from '../src/engine/SurfacePack';
import { compressSurface, packSurface } from '../src/scripts/packSurface';
import { posePaths } from '../src/scripts/posePaths.mjs';
import { returnSamples } from '../src/scripts/returnSamples.mjs';

const { values } = parseArgs({
  options: { dist: { type: 'string' }, dense: { type: 'boolean' }, hashes: { type: 'string' } },
});
if (values.hashes) assert.ok(values.dense, '--hashes requires --dense');
const original = await readFile('src/assets/human.glb');
const raw = new Uint8Array(original).buffer;
const prepared = await packSurface(original);
// Exercise both native results seen at 53° even on a single-architecture CI
// runner. A one-ULP drift used to invalidate the measured asset's SHA-256.
const nativeCos = Math.cos;
try {
  for (const at53 of [0.6018150231520483, 0.6018150231520484]) {
    Math.cos = (radians) => radians === 53 * (Math.PI / 180) ? at53 : nativeCos(radians);
    assert.ok(
      Buffer.from(await packSurface(original)).equals(Buffer.from(prepared)),
      'Shoulder bindings depend on the platform cosine'
    );
  }
} finally {
  Math.cos = nativeCos;
}
let packed = prepared.slice(0);
if (values.dist) {
  const dir = join(values.dist, 'assets');
  const files = (await readdir(dir)).filter((name) => /^human\.glb-[\w-]+\.bin$/.test(name));
  assert.equal(files.length, 1, 'Expected one packed human surface');
  const downloaded = await readFile(join(dir, files[0]));
  assert.ok(
    downloaded.length <= gzipSync(original, { level: 9 }).length,
    'Surface download grew beyond the GLB budget'
  );
  packed = new Uint8Array(gunzipSync(downloaded)).buffer;
  assert.ok(Buffer.from(packed).equals(Buffer.from(prepared)), 'Stale production shoulder bindings');
  assert.ok(downloaded.equals(compressSurface(prepared)), 'Non-reproducible surface compression');
}
assert.ok(Buffer.from(unpackSurface(packed).glb).equals(original), 'GLB did not round-trip exactly');
const decode = (data) => loadHumanSurface(Promise.resolve(data));
for (const length of [4, headerWords * 4 - 1, packed.byteLength - 8]) {
  await assert.rejects(decode(packed.slice(0, length)), /packed surface/);
}
for (const word of [1, 2, 3, 4, 5, 6, 7, lengthsStart, headerWords + 3]) {
  const badHeader = packed.slice(0);
  new Uint32Array(badHeader)[word]++;
  await assert.rejects(decode(badHeader), /packed surface/);
}
const badRows = packed.slice(0);
const header = new Uint32Array(badRows);
let row = 0;
for (let i = 0; i < shoulderFields.indexOf('cap'); i++) row += header[lengthsStart + i];
const planes = new Uint8Array(badRows, tableOffset(original.length));
const invalid = new Uint8Array(new Float64Array([-4]).buffer);
for (let i = 0; i < 8; ++i) planes[i * (planes.length / 8) + row + 1] = invalid[i];
await assert.rejects(decode(badRows), /shoulder neighborhood/);

async function subject(data, cached) {
  // The worker transfers ownership. Raw GLB and main-thread fallback
  // still use the direct decoding path.
  const parsed = cached ? parseSurface(data) : null;
  const transferred = parsed && structuredClone(parsed, { transfer: surfaceTransfers(parsed) });
  if (transferred) preparedSurfaces.set(data, transferred);
  const surface = await decode(data);
  assert.ok(!preparedSurfaces.has(data));
  if (parsed) {
    assert.equal(surface.geometry.attributes.position.array, transferred.position);
    const second = await decode(data);
    assert.notEqual(second.geometry.attributes.position.array, transferred.position);
    assert.deepEqual(second.geometry.attributes.position.array, transferred.position);
    second.geometry.dispose();
    assert.equal(parsed.indices.byteLength, 0);
    assert.equal(parsed.bindings[1].vertices.byteLength, 0);
    assert.equal(parsed.rings.ids.byteLength, 0);
  }
  assert.equal(shoulderCache.has(surface.geometry), cached);
  const { geometry } = surface;
  if (cached) {
    const rings = new SkinRings(geometry.attributes.position.count, geometry.index.array);
    assert.deepEqual(surface.rings.ids, rings.ids);
    assert.deepEqual(surface.rings.offsets, rings.offsets);
    const bindings = shoulderCache.get(geometry);
    for (const [side, sign] of [-1, 1].entries()) {
      const expected = buildShoulderBinding(geometry, rings, sign);
      for (const key of shoulderFields) {
        assert.deepEqual(bindings[side][key], expected[key], 'Invalid shoulder table ' + side + '/' + key);
      }
    }
  }
  const rig = new HumanRig();
  assert.ok(rig.attachSurface(surface));
  const skin = rig.root.getObjectByName('HumanSurface');
  const boundary = new Float64Array(surface.geometry.attributes.position.count * 3);
  const asBuffer = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  const streams = [
    boundary,
    skin.normalPatch.array,
    skin.delta.array,
    skin.geometry.attributes.muscleWindow.array,
  ].map(asBuffer);
  return { rig, skin, boundary, streams, point: new Vector3() };
}
const source = await subject(raw, false);
const web = await subject(packed, true);
const initialBindings = structuredClone(shoulderCache.get(web.skin.geometry));
// Replay only the writes that would reach the GPU. A correct CPU mesh can
// still leave stale vertices in a draw if a range omits a released contact.
const uploads = ['position', 'normal', 'foldDelta', 'foldNormal', 'muscleWindow'].map((name) => {
  const attribute = web.skin.geometry.attributes[name];
  const data = attribute.array;
  const current = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const device = Buffer.alloc(data.byteLength);
  let version;
  return (label) => {
    if (version !== attribute.version) {
      const spans = attribute.updateRanges;
      if (version === undefined || !spans.length) current.copy(device);
      else
        for (const { start, count } of spans) {
          assert.ok(start >= 0 && count > 0 && start + count <= data.length, label + ' invalid range ' + name);
          const first = start * data.BYTES_PER_ELEMENT;
          current.copy(device, first, first, first + count * data.BYTES_PER_ELEMENT);
        }
      attribute.clearUpdateRanges();
      version = attribute.version;
    }
    assert.ok(current.equals(device), label + ' incomplete upload ' + name);
  };
});
const steps = values.dense ? 200 : 2;
const records = [];
let poses = 0,
  paths = 0,
  returns = 0,
  playback = 0;
function compare(pose, breath, label, hash) {
  for (const s of [source, web]) {
    s.rig.setBreathing(breath);
    if (pose) s.rig.applyPose(pose);
    s.skin.writeBoundary(s.boundary, s.point);
  }
  for (let i = 0; i < source.streams.length; i++) {
    assert.ok(
      source.streams[i].equals(web.streams[i]),
      label + ' ' + ['boundary', 'normal', 'displacement', 'window'][i]
    );
    hash?.update(web.streams[i]);
  }
  for (const verify of uploads) verify(label);
}
assert.equal(exercises.length, 40);
for (const [index, spec] of exercises.entries()) {
  source.rig.setTargetMuscles(spec.fascicles);
  web.rig.setTargetMuscles(spec.fascicles);
  const hash = values.hashes ? createHash('sha256') : null;
  const start = poses;
  const legs = [...posePaths(spec)];
  paths += legs.length;
  for (const breath of [0, 1, 0.5]) {
    for (const [from, to] of legs) {
      for (let j = 0; j <= steps; ++j) {
        compare(
          sampleTransition(spec, from, to, j / steps),
          breath,
          [spec.slug, from, to, breath, j].join('/'),
          hash
        );
        poses++;
      }
    }
  }
  if (values.dense) {
    // Match the viewer's dirty-pose rule on holds. Breathing still changes
    // the skin, so compare every frame through the first hold of the next loop.
    const timeline = new PhasePlayback(spec, 'setup', true);
    let previous,
      deepened = false,
      returnFrames = 0;
    for (let tick = 0; ; tick++, timeline.advance(1 / 60)) {
      assert.ok(tick < 240 * 60, spec.slug + ' did not finish');
      const path = timeline.cursor;
      const changed = !previous || previous.from !== path.from || previous.to !== path.to || previous.t !== path.t;
      compare(changed ? timeline.sample(path) : null, timeline.breath, spec.slug + '/cycle/' + tick, hash);
      playback++;
      previous = path;
      if (timeline.phase === 'deepen') deepened = true;
      if (!deepened || timeline.phase !== 'setup') continue;
      if (timeline.part !== '保持') {
        returnFrames++;
        continue;
      }
      assert.ok(returnFrames > 0);
      if (hash) {
        const grid = poses - start;
        records.push({
          id: index + 1,
          frames: grid + tick + 1,
          grid,
          playback: tick + 1,
          returnFrames,
          sha256: hash.digest('hex'),
        });
      }
      break;
    }
    returns += 2 + returnFrames;
    continue;
  }
  for (const { pose, breath, tick } of returnSamples(spec)) {
    compare(pose, breath, spec.slug + '/return/' + tick);
    returns++;
  }
}
assert.equal(paths, 211);
assert.equal(poses, paths * (steps + 1) * 3);
assert.ok(returns > exercises.length * 2);
assert.ok(Buffer.from(packed).equals(Buffer.from(prepared)), 'Playback changed the packed model');
assert.deepEqual(shoulderCache.get(web.skin.geometry), initialBindings, 'Playback mutated a shared shoulder table');
if (values.hashes) await writeFile(values.hashes, JSON.stringify(records, null, 2) + '\n');
console.log('Packed surface matched the GLB on', paths, 'paths,', poses, 'poses and', returns, 'return samples.');
if (values.dense) console.log('Compared every frame of the 40 viewer cycles at 60 Hz:', playback);
