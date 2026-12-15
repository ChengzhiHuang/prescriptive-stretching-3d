// Exercise both atlas detail levels in the same order as the viewer.
// Run from web/ after bundling with esbuild, like validateRigidity.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { loadHumanSurface } from '../../src/engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';
import { posePaths } from '../../src/scripts/posePaths.mjs';

const { values } = parseArgs({ options: { output: { type: 'string', default: process.env.VALIDATION_REPORT_DIR && process.env.VALIDATION_REPORT_DIR + '/modes.json' } } });
const cases = [
  ...exercises.map((_, i) => [i + 1, 'setup', 'stretch', .1]),
  // Thumb support, clavicular arch, glenoid and rib contact, overhead reach,
  // cross-body support and the original short-head compression regression.
  [2, 'setup', 'mistake', .5], [7, 'resist', 'deepen', .9], [8, 'resist', 'deepen', .3],
  [13, 'setup', 'stretch', .9], [14, 'resist', 'deepen', 1], [17, 'deepen', 'setup', .4],
  [25, 'setup', 'mistake', .4], [37, 'resist', 'deepen', .7], [38, 'setup', 'stretch', 0],
];
assert.equal(exercises.length, 40);
const limits = { minDirectionCosine: .9999, maxLengthDeviation: .0001 };

function signature(geometry) {
  const hash = createHash('sha256');
  for (const name of ['position', 'normal', 'frame']) hash.update(geometry.attributes[name].array);
  return hash.digest('hex');
}

function shoulderPatches({ mesh, parts }) {
  const patches = [];
  const index = mesh.geometry.index.array;
  for (const side of ['left', 'right']) for (const bone of ['scapula', 'clavicle']) {
    const name = side + ' ' + bone;
    const matches = parts.filter(entry => entry[3] === name);
    assert.equal(matches.length, 1, 'Missing or duplicate ' + name);
    const [start, count] = matches[0];
    const faces = [];
    for (let i = 0; i < index.length; i += 3) {
      if (index[i] < start || index[i] >= start + count) continue;
      for (let j = i; j < i + 3; ++j) {
        assert.ok(index[j] >= start && index[j] < start + count, 'Mixed face at ' + name);
        faces.push(index[j]);
      }
    }
    assert.ok(count > 0 && faces.length, 'Empty ' + name);
    patches.push({ name, start, faces, sums: Array.from({ length: count }, () => new Vector3()) });
  }
  return patches;
}

// Reconstruct the normal seen by the shader using the current node texture.
// Compare it with area-weighted face normals from the final skeleton mesh,
// independently of the solver's transforms and bind-space vertex numbering.
function verifyNormals(atlas, patches, result) {
  const { position, normal, frame } = atlas.layers.get('skeleton').mesh.geometry.attributes;
  const texture = atlas.nodes.image.data;
  const origin = new Vector3(), a = new Vector3(), b = new Vector3(), c = new Vector3();
  const v = new Vector3(), cross = new Vector3();
  for (const { name, start, faces, sums } of patches) {
    for (const sum of sums) sum.set(0, 0, 0);
    for (let i = 0; i < faces.length; i += 3) {
      origin.fromBufferAttribute(position, faces[i]);
      a.fromBufferAttribute(position, faces[i+1]).sub(origin);
      b.fromBufferAttribute(position, faces[i+2]).sub(origin);
      cross.crossVectors(a, b);
      for (let j = i; j < i + 3; ++j) sums[faces[j] - start].add(cross);
    }
    for (let j = 0; j < sums.length; ++j) {
      const i = start + j;
      origin.fromArray(texture, 4 * frame.getX(i));
      a.fromArray(texture, 4 * frame.getY(i)).sub(origin);
      b.fromArray(texture, 4 * frame.getZ(i)).sub(origin);
      c.fromArray(texture, 4 * frame.getW(i)).sub(origin);
      v.crossVectors(b, c).multiplyScalar(normal.getX(i))
        .addScaledVector(cross.crossVectors(c, a), normal.getY(i))
        .addScaledVector(cross.crossVectors(a, b), normal.getZ(i));
      const lengthDeviation = Math.abs(v.length() - 1);
      const cosine = v.normalize().dot(sums[j].normalize());
      assert.ok(lengthDeviation <= limits.maxLengthDeviation, 'Invalid normal length on ' + name);
      assert.ok(cosine >= limits.minDirectionCosine, 'Stale or reversed normal on ' + name);
      result.maxLengthDeviation = Math.max(result.maxLengthDeviation, lengthDeviation);
      result.minDirectionCosine = Math.min(result.minDirectionCosine, cosine);
      result.vertexChecks++;
    }
  }
}

async function validate(mobile, glb) {
  const rig = new HumanRig();
  assert.ok(rig.attachSurface(await loadHumanSurface(Promise.resolve(glb.slice(0)))));
  const atlas = new AnatomyAtlas(rig, mobile);
  const result = { poses: 0, vertexChecks: 0, minDirectionCosine: 1, maxLengthDeviation: 0 };
  const suffix = mobile ? '-mobile.bin' : '.bin';
  const required = new Set(['cage.bin', 'muscle' + suffix, 'skeleton' + suffix]);
  globalThis.fetch = async url => {
    const { pathname } = new URL(url, 'https://localhost');
    assert.ok(pathname.startsWith('/anatomy/') && required.delete(pathname.slice('/anatomy/'.length)),
      'Incorrect or repeated atlas request ' + pathname);
    return new Response(await readFile('public' + pathname));
  };
  try {
    let patches;
    for (const [id, from, to, t] of cases) {
      const spec = exercises[id-1];
      assert.ok(posePaths(spec).some(([a,b]) => a === from && b === to), 'Missing path on #' + id);
      const pose = sampleTransition(spec, from, to, t);
      rig.setBreathing(0);
      rig.applyPose(pose);
      await atlas.show('muscle', spec);
      const skeleton = atlas.layers.get('skeleton');
      const muscle = atlas.layers.get('muscle').mesh;
      const geometry = skeleton.mesh.geometry;
      patches ??= shoulderPatches(skeleton);
      const shared = signature(geometry);
      assert.ok(atlas.group.visible && skeleton.mesh.visible && muscle.visible);
      const uploads = () => [atlas.nodes.version, geometry.attributes.position.version,
        muscle.geometry.attributes.position.version];
      const first = uploads();
      atlas.update();
      assert.deepEqual(uploads(), first, 'Redundant first muscle solve on #' + id);
      await atlas.show('skeleton', spec);
      assert.ok(atlas.group.visible && skeleton.mesh.visible && !muscle.visible);
      const independent = signature(geometry);
      assert.notEqual(independent, shared, 'No independent skeleton on #' + id);
      verifyNormals(atlas, patches, result);
      await atlas.show('skin', spec);
      assert.ok(!atlas.group.visible);
      await atlas.show('muscle', spec);
      assert.ok(atlas.group.visible && skeleton.mesh.visible && muscle.visible);
      assert.equal(signature(geometry), shared, 'Shared contact mesh changed on #' + id);
      // A change after show() and before the first draw must invalidate
      // the prepared mesh. Check it against an unconditional second solve.
      const prepared = uploads();
      const before = signature(muscle.geometry);
      if (id % 2) rig.setBreathing(.5);
      rig.applyPose(id % 2 ? pose : sampleTransition(spec, from, to, t > .5 ? .1 : .9));
      atlas.update();
      assert.deepEqual(uploads(), prepared.map(v => v + 1), 'Stale first muscle frame on #' + id);
      const moved = signature(muscle.geometry);
      assert.notEqual(moved, before, 'No muscle change after retarget on #' + id);
      const movedSkeleton = signature(geometry);
      atlas.update();
      assert.equal(signature(muscle.geometry), moved, 'Muscle replay mismatch on #' + id);
      assert.equal(signature(geometry), movedSkeleton, 'Skeleton replay mismatch on #' + id);
      rig.setBreathing(0);
      rig.applyPose(pose);
      await atlas.show('skeleton', spec);
      assert.ok(atlas.group.visible && skeleton.mesh.visible && !muscle.visible);
      assert.equal(signature(geometry), independent, 'Skeleton buffers changed on #' + id);
      verifyNormals(atlas, patches, result);
      result.poses++;
    }
    assert.equal(required.size, 0);
    assert.equal(result.poses, cases.length);
    assert.equal(result.vertexChecks, 2 * result.poses * patches.reduce((n,p) => n + p.sums.length, 0));
    return result;
  } finally {
    atlas.dispose();
  }
}

const file = await readFile('src/assets/human.glb');
const glb = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
const originalFetch = globalThis.fetch;
try {
  const report = { limits, cases };
  for (const lod of ['desktop','mobile']) {
    report[lod] = await validate(lod === 'mobile', glb);
    console.log(lod, 'mode switch and shoulder normals', report[lod]);
  }
  if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + '\n');
} finally {
  globalThis.fetch = originalFetch;
}
