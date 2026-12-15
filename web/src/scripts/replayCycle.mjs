// Supplement the independent path grids with the viewer's own playback
// clock. Do not reset the collision history at a phase or breathing change.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openSync, writeSync, writeFileSync, closeSync } from 'node:fs';
import { Box3, Vector3 } from 'three';
import { ALL_STRETCH_3D_LIST as exercises } from '../data/stretches/index';
import { loadHumanSurface } from '../engine/HumanSurface';
import { HumanRig } from '../engine/HumanRig';
import { PhasePlayback } from '../engine/PhasePlayback';
import { FascicleSurface } from '../engine/FascicleSurface';
import { MuscleSystem } from '../engine/MuscleSystem';
import { ClosedSkin, project } from './closedSkin.mjs';

const [dir, ids] = process.argv.slice(2);
const rate = 60;
const bytes = await readFile('src/assets/human.glb');
const rig = new HumanRig();
assert(
  rig.attachSurface(
    await loadHumanSurface(
      Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    )
  )
);
const mesh = rig.root.getObjectByName('HumanSurface');
const skin = new ClosedSkin(mesh.geometry);
const system = new MuscleSystem();
const bounds = new Box3(),
  prior = new Box3(),
  normal = new Vector3();
const triangle = [],
  lastTriangle = [];

function tracker(geometry, id) {
  const { position, normal: normals, fiber } = geometry.attributes;
  const faces = geometry.index.array;
  const vertices = () => Array.from({ length: position.count }, () => new Vector3());
  let current = vertices(),
    previous = vertices();
  assert(position.count > 0 && faces.length > 0);
  return {
    prepare(effort) {
      [previous, current] = [current, previous];
      for (let i = 0; i < current.length; i++) {
        const point = current[i].fromBufferAttribute(position, i);
        // Same contraction displacement as the vertex shader.
        if (fiber && effort) point.addScaledVector(normal.fromBufferAttribute(normals, i), fiber.getW(i) * effort);
        bounds.expandByPoint(project(point));
      }
    },
    check(label, moving) {
      for (const point of current) if (!skin.inside(point)) throw Error(label + ' outside vertex in ' + id);
      for (let i = 0; i < faces.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          triangle[k] = current[faces[i + k]];
          lastTriangle[k] = previous[faces[i + k]];
        }
        if (skin.intersects(triangle) || (moving && skin.intersects(triangle, lastTriangle))) {
          throw Error(label + ' crossed skin in ' + id + ' triangle ' + i / 3);
        }
      }
      return faces.length / 3;
    },
  };
}

const frames = [],
  cycles = {};
writeFileSync(dir + '/bind.f32', mesh.geometry.attributes.position.array);
writeFileSync(dir + '/faces.u32', Uint32Array.from(mesh.geometry.index.array));
const fd = openSync(dir + '/poses.f64', 'w');
try {
  for (const id of ids.split(',').map(Number)) {
    const spec = exercises[id - 1];
    const timeline = new PhasePlayback(spec, 'setup', true);
    rig.setBreathing(0);
    rig.applyPose(spec.poses.setup);
    rig.setTargetMuscles(spec.fascicles);
    system.loadFascicles(spec.fascicles, rig);
    system.setAnatomyDetail(true);
    const setup = system.measureAll(rig);
    rig.applyPose(spec.poses.deepen);
    system.calibrateLengths(rig, setup, system.measureAll(rig));
    const meshes = system.group.children.filter((m) => m.geometry instanceof FascicleSurface);
    assert(meshes.length === spec.fascicles.length && meshes.length > 0);
    assert(system.group.visible && meshes.every((m) => m.visible && m.material.visible));
    const checks = meshes.map((m, i) => tracker(m.geometry, spec.fascicles[i].id));
    const result = (cycles[id] = {
      slug: spec.slug,
      bundles: checks.length,
      frames: 0,
      returnFrames: 0,
      phaseFrames: {},
      peakBreath: 0,
      peakEffort: 0,
      triangles: 0,
      sweptTriangles: 0,
    });
    let last;
    for (let tick = 0; ; tick++, timeline.advance(1 / rate)) {
      assert(tick < rate * 240, spec.slug + ' cycle did not finish');
      const { cursor: path, phase, part, breath, effort, time } = timeline;
      const changed = !last || last.from !== path.from || last.to !== path.to || last.t !== path.t;
      const returning = phase === 'setup' && !!result.phaseFrames.deepen;
      rig.setBreathing(breath);
      if (changed) rig.applyPose(timeline.sample(path));
      system.update(rig, part === '放松' ? 'stretch' : phase, false, time, changed, effort);
      const weight = system.contraction.value;
      assert(weight >= 0 && weight <= 1 && breath >= 0 && breath <= 1);
      bounds.makeEmpty();
      for (const check of checks) check.prepare(weight);
      assert(
        Number.isFinite(bounds.min.lengthSq() + bounds.max.lengthSq()),
        spec.slug + ' invalid playback bounds'
      );
      const envelope = bounds.clone();
      if (last) envelope.union(prior);
      skin.update(mesh, envelope.min, envelope.max, !!last);
      prior.copy(bounds);
      const label = id + '/playback/' + tick;
      for (const check of checks) {
        const faces = check.check(label, !!last);
        result.triangles += faces;
        if (last) result.sweptTriangles += faces;
      }
      // Feed the same unprojected surface into the independent IPC pass.
      assert.equal(writeSync(fd, skin.xyz), skin.xyz.byteLength);
      frames.push(label);
      result.frames++;
      result.phaseFrames[phase] = (result.phaseFrames[phase] ?? 0) + 1;
      result.peakBreath = Math.max(result.peakBreath, breath);
      result.peakEffort = Math.max(result.peakEffort, weight);
      if (returning) {
        if (part === '保持') break;
        result.returnFrames++;
      }
      last = path;
    }
    assert.deepEqual(Object.keys(result.phaseFrames), ['setup', 'stretch', 'resist', 'deepen']);
    assert(
      result.peakBreath > 0.99 && result.peakEffort > 0.99 && result.returnFrames > 0,
      spec.slug + ' incomplete cycle'
    );
    console.log('#' + id, spec.slug, result.frames, 'playback samples including', result.returnFrames, 'on return');
  }
} finally {
  closeSync(fd);
}
writeFileSync(dir + '/index.json', JSON.stringify({ rate, frames, cycles }));
