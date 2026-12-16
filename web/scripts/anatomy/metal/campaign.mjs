// All jobs call the production survey. The pilot deliberately uses a
// different denominator: at 10/21, 12/21 and 13/21 the older 1% and 0.5%
// release grids missed folds in #13 and #40.
import assert from 'node:assert/strict';
import { jointGrid } from '../../../src/scripts/contourGrid.mjs';

export const lods = ['desktop','mobile'];
export const levels = [0.5,0,1];
export const pilotIds = [4,7,8,13,14,18,27,37,39,40];
export const budgetMS = 30*60*1000;
export const grids = levels.flatMap(breath => lods.map(lod => ({ breath,lod })));
export const pilot = grids.map(grid => ({ ...grid, kind:'pilot', ids:pilotIds }));
const blocks = Array.from({length:8}, (_,i) => Array.from({length:5}, (_,j) => 5*i+j+1));
const dense = grids.map(grid => ({ ...grid, kind:'dense' }));
const standard = blocks.flatMap(ids => grids.map(grid => ({ ...grid, kind:'atlas', ids })));
export const full = [
  ...dense,
  ...standard,
  ...lods.map(lod => ({ lod, breath:0.5, kind:'cases' })),
];

export function args({ kind,lod,breath,ids }) {
  const list = ['--strict','--lod',lod,'--breath',String(breath)];
  if (kind==='dense') return [...list,'--precision','--fine','--steps','10000'];
  if (kind==='cases') return [...list,'--cases','--steps','100'];
  list.push('--ids',ids.join(','));
  if (breath===0.5) list.push('--returns');
  if (kind==='pilot') return [...list,'--steps','21'];
  assert.equal(kind,'atlas');
  if (ids.includes(7)) list.push('--pectoral');
  if (ids.includes(27)) list.push('--extraFold');
  return [...list,'--jointGrid','--steps','100'];
}

export const name = ({kind,lod,breath,ids}) => [kind,lod,breath,ids?.[0]].filter(x => x!==undefined).join('-');
export const gridFile = ({ lod,breath }) => lod+(breath===0.5 ? '-mid' : breath)+'.json';

export function verifyJob(job, report, total) {
  const {lod,kind,breath,ids} = job;
  const layer = report[lod];
  assert.equal(report.breath,breath);
  assert.ok(layer && !report[lods.find(other=>other!==lod)]);
  assert.equal(layer.neutral.frames,1);
  assert.equal(layer.neutral.scannedFrames,1);
  let scanned=1;
  for (const row of Object.values(layer.exercises)) {
    assert.ok(row.scannedFrames>0 && row.scannedFrames<=row.frames && !Object.hasOwn(row,'resumedFrames'));
    scanned+=row.scannedFrames;
  }
  assert.equal(scanned,total,'Incomplete submission');
  if (kind==='dense') {
    assert.equal(report.precisionRegression,'dense');
    assert.equal(report.steps,10000);
    assert.deepEqual(Object.keys(layer.exercises),['39']);
    assert.equal(layer.exercises[39].frames,6364);
  } else if (kind==='cases') {
    assert.equal(report.focusedRegression,true);
  } else {
    assert.deepEqual(Object.keys(layer.exercises).map(Number),ids);
    if (kind==='pilot') {
      assert.equal(report.steps,21);
      for (const row of Object.values(layer.exercises))
        assert.equal(row.frames,row.paths*22+(row.returnSamplesWithHolds??0));
    } else {
      assert.equal(report.steps,100);
      assert.deepEqual(report.jointGrid,{ids:jointGrid.filter(id=>ids.includes(id)),steps:200});
      assert.equal(!!report.extraFold,ids.includes(27));
      assert.equal(!!report.pectoral,ids.includes(7));
    }
  }
}

// Require identical neutral measurements, label counts and asset digests on
// every shard. The independent atlasReport check also verifies all path counts,
// the playback clock, historical samples and zero-contact metrics.
export function mergeGrid({lod,breath}, reports) {
  const result={steps:100,breath,jointGrid:{ids:[],steps:200}};
  const exercises={};
  for (const ids of blocks) {
    const key=name({kind:'atlas',lod,breath,ids});
    const report=reports.get(key);
    assert.ok(report,'Missing '+key);
    const {exercises:rows,...meta}=report[lod];
    assert.deepEqual(Object.keys(rows).map(Number),ids);
    if (!result[lod]) result[lod]=meta;
    else assert.deepEqual(result[lod],meta,'Mixed neutral poses or assets');
    Object.assign(exercises,rows);
    result.jointGrid.ids.push(...report.jointGrid.ids);
    for (const key of ['extraFold','pectoral']) if (report[key]) result[key]=report[key];
  }
  assert.deepEqual(result.jointGrid.ids,jointGrid);
  assert.equal(Object.keys(exercises).length,40);
  result[lod].exercises=exercises;
  return result;
}
