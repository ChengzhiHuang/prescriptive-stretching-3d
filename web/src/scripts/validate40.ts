import { ALL_STRETCH_3D_LIST, STRETCH_3D_SPECS } from '../data/stretches';
import { HumanRig } from '../engine/HumanRig';
import { MuscleSystem } from '../engine/MuscleSystem';
import { PropSystem } from '../engine/PropSystem';
import bookIndex from '../../public/data/book_index.json';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`Validation failed: ${msg}`);
  }
}

function main(): void {
  const rig = new HumanRig();
  const muscles = new MuscleSystem();
  const props = new PropSystem();

  const validNodes = new Set<string>([
    ...Object.keys(rig.sockets),
    ...Object.keys(rig.joints),
  ]);

  assert(ALL_STRETCH_3D_LIST.length === 40, `Expected 40 Stretch3DSpec entries, got ${ALL_STRETCH_3D_LIST.length}`);
  assert(Object.keys(STRETCH_3D_SPECS).length === 40, `Expected 40 unique slugs, got ${Object.keys(STRETCH_3D_SPECS).length}`);

  for (const bookEntry of bookIndex.stretches) {
    const spec = STRETCH_3D_SPECS[bookEntry.slug];
    assert(Boolean(spec), `Missing Stretch3DSpec for book slug "${bookEntry.slug}"`);
    assert(spec.sourcePage === bookEntry.sourcePageStart, `Source page mismatch for ${spec.slug}: ${spec.sourcePage} vs ${bookEntry.sourcePageStart}`);
    assert(String(spec.printedPage) === bookEntry.printedPage, `Printed page mismatch for ${spec.slug}: ${spec.printedPage} vs ${bookEntry.printedPage}`);
  }

  for (const spec of ALL_STRETCH_3D_LIST) {
    assert(spec.fascicles.length >= 1, `${spec.slug}: must define at least 1 fascicle`);
    assert(spec.phases.length === 4, `${spec.slug}: must define 4 PNF phases`);
    assert(spec.cameras.length >= 3, `${spec.slug}: must define at least 3 camera presets`);

    assert(/^\d+(?:–\d+)?$/.test(spec.technique.pages), `${spec.slug}: technique page reference`);
    for (const { at, on } of spec.technique.contacts) {
      assert(validNodes.has(at), `${spec.slug}: unknown contact landmark ${at}`);
      assert(on === 'floor' || validNodes.has(on) || spec.props.some(prop => prop.type === on),
        `${spec.slug}: unknown contact target ${on}`);
    }
    for (const joint of Object.values(spec.supportBone ?? {})) assert(!!rig.joints[joint], `${spec.slug}: unknown support frame ${joint}`);
    const stationary = JSON.stringify(spec.poses.stretch) === JSON.stringify(spec.poses.resist);
    assert(stationary === (spec.technique.resistance === 'hold'), `${spec.slug}: resistance motion contradicts technique`);
    for (const step of spec.phases) {
      if (step.relaxCue) assert((step.relaxSec ?? 0) > 0, `${spec.slug}: relaxation cue without relaxation`);
      if (step.relaxSec && (step.id === 'setup' || (step.id === 'resist' && !stationary))) {
        assert(!!step.relaxCue, `${spec.slug}: missing setup or active return cue`);
      }
    }

    // Check all socket references
    for (const f of spec.fascicles) {
      for (const s of [f.origin, ...(f.via ?? []), f.insertion]) {
        assert(validNodes.has(s), `${spec.slug} fascicle "${f.id}" references unknown socket "${s}"`);
      }
    }
    for (const c of [...spec.callouts, ...(spec.mistakeCallouts ?? [])]) {
      assert(validNodes.has(c.socket), `${spec.slug} callout references unknown socket "${c.socket}"`);
    }
    assert(validNodes.has(spec.mistakeInfo.overloadSocket), `${spec.slug} mistakeInfo references unknown socket "${spec.mistakeInfo.overloadSocket}"`);
    for (const fa of spec.forceArrows) {
      assert(validNodes.has(fa.socket), `${spec.slug} forceArrow references unknown socket "${fa.socket}"`);
    }
    assert(validNodes.has(spec.angleGauge.vertexSocket), `${spec.slug} angleGauge unknown vertexSocket "${spec.angleGauge.vertexSocket}"`);
    assert(validNodes.has(spec.angleGauge.toSocket), `${spec.slug} angleGauge unknown toSocket "${spec.angleGauge.toSocket}"`);
    for (const p of spec.props) {
      for (const s of p.attachSockets ?? []) {
        assert(validNodes.has(s), `${spec.slug} dynamic prop references unknown socket "${s}"`);
      }
    }

    // Exercise FK & MuscleSystem strain physics across all 5 poses!
    props.setProps(spec.props);
    muscles.loadFascicles(spec.fascicles, rig);

    rig.applyPose(spec.poses.setup);
    props.updateDynamicProps(rig);
    const setupLens = muscles.measureAll(rig);

    rig.applyPose(spec.poses.stretch);
    const stretchLens = muscles.measureAll(rig);

    rig.applyPose(spec.poses.deepen);
    const deepenLens = muscles.measureAll(rig);
    muscles.calibrateLengths(rig, setupLens, deepenLens);

    const primaryFascicles = spec.fascicles.filter((f) => f.role !== 'nerve' && f.role !== 'synergist');
    const average = (lengths: Record<string, number>) =>
      primaryFascicles.reduce((acc, f) => acc + lengths[f.id], 0) / primaryFascicles.length;
    const avgSetup = average(setupLens);
    const avgStretch = average(stretchLens);
    const avgDeepen = average(deepenLens);

    assert(avgStretch > avgSetup, `${spec.slug}: primary bundles shortened during the initial stretch`);
    assert(
      avgDeepen > avgSetup + 0.002,
      `${spec.slug}: deepen fascicle length (${avgDeepen.toFixed(4)}m) must exceed setup (${avgSetup.toFixed(4)}m)`
    );
    assert(
      avgDeepen > avgStretch,
      `${spec.slug}: deepen length (${avgDeepen.toFixed(4)}m) must exceed stretch (${avgStretch.toFixed(4)}m)`
    );

    // A mistake can shorten OR lengthen the target path. Its readout must
    // follow the mesh rather than a preset reduction factor.
    rig.applyPose(spec.poses.mistake);
    const expected = 100 * (average(muscles.measureAll(rig)) / avgSetup - 1);
    const res = muscles.update(rig, 'stretch', true, 1.0);
    assert(Math.abs(res.elongationPct - expected) < 1e-6, spec.slug + ': incorrect model length display');
    assert(!Number.isNaN(res.strainRatio) && !Number.isNaN(res.elongationPct), `${spec.slug}: NaN telemetry`);
  }

  console.log(`✓ Checked sockets, poses, props and model length changes for ${ALL_STRETCH_3D_LIST.length}/40 exercises.`);
}

main();
