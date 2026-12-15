// Shared with verify.mjs but stream all positions in memory, avoiding a 6 GB
// temporary pose file for the 100-step sweep. Run via verify.mjs --report FILE.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { Vector3 } from 'three';
import { posePaths } from '../../../src/scripts/posePaths.mjs';
import { jointGrid } from '../../../src/scripts/contourGrid.mjs';
import { HumanRig, sampleTransition } from '../../../src/engine/HumanRig';
import { loadHumanSurface } from '../../../src/engine/HumanSurface';
import { ALL_STRETCH_3D_LIST } from '../../../src/data/stretches/index';
import { check, jointVolumes, retryMargins, topology } from './checks.mjs';

const hash = b => createHash('sha256').update(b).digest('hex');
function summary(values) {
  values.sort((a, b) => a - b);
  const quantile = q => +values[Math.ceil(values.length * q) - 1].toFixed(4);
  return {
    mean: +(values.reduce((x,y) => x+y, 0) / values.length).toFixed(4),
    p50: quantile(.5), p95: quantile(.95), p99: quantile(.99), max: quantile(1),
  };
}

export async function stress(cage, root, asset, reference, priorAsset) {
  const file = readFileSync(join(root, 'src/assets/human.glb'));
  const surface = await loadHumanSurface(Promise.resolve(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)));
  const rig = new HumanRig();
  rig.attachSurface(surface);
  const mesh = rig.root.getObjectByName('HumanSurface'), point = new Vector3();
  const skin = new Float64Array(cage.surfaceCount * 3);
  const regular = topology(cage, false), split = topology(cage, true);
  const margins = retryMargins(regular, split);
  const fineMargins = retryMargins(regular, split);
  const volumes = jointVolumes(regular, split);
  const runs = [];

  function sweep(steps, breath, ids, segment) {
    // The optional A/B test includes all standard poses plus the two
    // high-compression sweeps. Alternate execution order to reduce cache bias.
    const compare = reference && (steps === 10 || steps >= 1000 || (ids?.length === 1 && ids[0] === 27));
    const times = [], previous = [];
    const measure = (kernel, elapsed) => {
      const start = performance.now();
      kernel.solve(skin);
      elapsed.push(performance.now() - start);
    };
    let adaptive = 0, minimum = Infinity, minFrame, cells = 0;
    const record = (pose, label) => {
      const amount = breath === 'wave' ? .5 + .5 * Math.sin(times.length * 2.513274) : breath;
      rig.setBreathing(amount);
      rig.applyPose(pose);
      for (let i = 0; i < cage.surfaceCount; i++) mesh.getVertexPosition(i, point).toArray(skin, 3 * i);
      const oldFirst = times.length % 2 === 0;
      if (compare && oldFirst) measure(reference, previous);
      measure(cage, times);
      if (compare && !oldFirst) measure(reference, previous);
      if (compare) {
        if (Boolean(cage.midpoint) !== Boolean(reference.midpoint)) throw Error(label + ' adaptive split mismatch');
        for (let i = 0; i < cage.positions.length; i++) {
          if (!Object.is(cage.positions[i], reference.positions[i])) throw Error(label + ' coordinate mismatch ' + i);
        }
        if (cage.midpoint && !cage.midpoint.every((v,k) => Object.is(v,reference.midpoint[k]))) {
          throw Error(label + ' midpoint mismatch');
        }
      }
      for (let i = 0; i < skin.length; i++) {
        if (cage.positions[i] !== skin[i]) throw Error(label + ' changed skin coordinate ' + i);
      }
      const shape = cage.midpoint ? split : regular;
      if (cage.midpoint) adaptive++;
      cells += shape.rest.length;
      const j = check(cage, shape, label);
      if (label !== 'neutral' && ((steps === 100 && !ids) || steps === 200)) {
        (steps === 100 ? margins : fineMargins).sample(shape, label);
        volumes.sample(shape, label, amount, steps);
      }
      if (j < minimum) {
        minimum = j;
        minFrame = label;
      }
    };
    record({}, 'neutral');
    for (const [i, spec] of ALL_STRETCH_3D_LIST.entries()) {
      if (ids && !ids.includes(i + 1)) continue;
      for (const [a, b] of posePaths(spec)) {
        if (segment && (a !== 'setup' || b !== 'mistake')) continue;
        const [first, last, increment] = segment || [0, steps, 1];
        for (let j = first; j <= last; j += increment) {
          record(sampleTransition(spec, a, b, j / steps), (i + 1) + '/' + a + '-' + b + '/' + j);
        }
      }
    }
    const result = {
      motions: ids ?? '1-40', steps, breath,
      ...(segment && { path: 'setup-mistake', from: segment[0], through: segment[1], increment: segment[2] }),
      framesIncludingNeutral: times.length, adaptiveFrames: adaptive,
      everyCellChecked: true, cellChecks: cells, nonPositiveOrInvalidCells: 0,
      boundaryCoordinatesChanged: 0, minJacobian: minimum, minFrame, solveMs: summary(times),
    };
    if (compare) result.comparison = {
      referenceSolveMs: summary(previous),
      differentFloat64Coordinates: 0,
      meanTimeReductionPercent: +(100 * (1 - result.solveMs.mean / summary(previous).mean)).toFixed(2),
    };
    console.log(result);
    runs.push(result);
  }

  sweep(10, 0);
  sweep(100, 0);
  sweep(10, 1);
  sweep(100, 1);
  for (const breath of [0, .5, 1]) sweep(200, breath, jointGrid);
  sweep(100, 1, [7]);
  sweep(100, 1, [8]);
  sweep(100, 1, [27]);
  sweep(1000, 0, [27], [450, 650, 1]);
  sweep(10000, 'wave', [27], [4500, 6500, 3]);
  return {
    recorded: new Date().toISOString(),
    commandFromWeb: 'node scripts/anatomy/cage/verify.mjs --report ../docs/九期-体积求解.json',
    platform: { node: process.version, os: process.platform, arch: process.arch, cpu: cpus()[0].model },
    ...(reference && {
      referenceSHA256: hash(readFileSync(priorAsset)),
      comparison: '使用 --reference 传入上一版 cage.bin。两版交错计时，比较相同体表输入下的所有双精度坐标，包括细分中点。百步全书组仅运行当前版。',
    }),
    hashes: { cageSHA256: hash(readFileSync(asset)), humanGLBSHA256: hash(file) },
    cage: { prescribedSkinVertices: cage.surfaceCount, nodes: cage.rest.length / 3,
      cells: regular.rest.length, adaptiveCells: split.rest.length, adaptiveEdge: [7418, 24064] },
    method: [
      '调用网页的 sampleTransition、HumanRig、最终体表顶点和 TissueCage.solve。各组都包含一帧中立位，动作过渡按有向路径取样并保留两端。',
      'minJacobian 为各四面体有向体积除以中立位对应体积后的全局最小值。自适应细分帧按子四面体逐格复算。',
      'jointVolumes 按绑定位置汇总两侧肩臂、腋下、髋和膝的分区体积，用各区单元有向体积之和除以中立位总量。maxChange 折算成每 1% 进度的变化，路径切换处重新计量。',
      'retryMargins 另统计两档呼吸下第 13、27、29 项的双手与双肩最小单元体积比。fineMargins 统计同一条件下每 0.5% 的三个呼吸档位。区域保护门槛用于拦截局部重试导致的远端挤压。',
      'solveMs 只计 Node 中的生产求解器运行时间，不含姿势采样、组织顶点映射、绘制和逐格检查。各组样本存在重合。',
      'wave 使用 0.5 + 0.5 × sin(组内从零起算的帧号 × 2.513274)，每帧在 applyPose 前设置。',
      '通过表示受测样本的体表坐标保持不变，内部单元无倒置。组织三角面相交与相邻采样之间的连续运动需要专门检查。'
    ],
    jointVolumes: volumes.report(), retryMargins: margins.report(), fineMargins: fineMargins.report(), runs,
  };
}
