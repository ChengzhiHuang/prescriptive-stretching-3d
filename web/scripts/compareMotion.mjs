/** Bundle via esbuild stdin from web/. Compare two builds with the same Node and Three.js. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Box3, PerspectiveCamera, REVISION } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { HumanRig, sampleTransition } from './src/engine/HumanRig.ts';
import { loadHumanSurface } from './src/engine/HumanSurface.ts';
import { PropSystem } from './src/engine/PropSystem.ts';
import { MuscleSystem } from './src/engine/MuscleSystem.ts';
import { Stage3D } from './src/engine/Stage3D.ts';
import { ALL_STRETCH_3D_LIST as exercises } from './src/data/stretches/index.ts';
import { posePaths } from './src/scripts/posePaths.mjs';
import { supraspinatusReturn } from 'comparison-return-clock';

const { values } = parseArgs({ options: {
  output:{type:'string'}, reference:{type:'string'}, save:{type:'string'}, baseline:{type:'string'},
} });
assert(values.save || (values.output && values.reference));
const digest = () => createHash('sha256');
const encode = item => JSON.stringify(item, (_, value) => {
  if (typeof value === 'number') assert(Number.isFinite(value));
  return value;
});
const hash = x => digest().update(encode(x)).digest('hex');
const glb = readFileSync('src/assets/human.glb');
const surface = await loadHumanSurface(Promise.resolve(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)));
const rig = new HumanRig();
assert(surface && rig.attachSurface(surface));
const props = new PropSystem();
const muscles = new MuscleSystem();
const names = Object.keys(rig.joints).sort();
const joints = names.map(k => rig.joints[k]);
assert(joints.length >= 20 && joints.every(bone => bone.isBone));
const rigBuffer = new Float64Array(16 * joints.length);
const rigBytes = Buffer.from(rigBuffer.buffer);
const sizes = [[1280,694,false],[390,460,true],[844,300,true]];
const snapshots = [];
const globals = {
  node:process.version, three:REVISION, matrixFormat:'Float64LE',
  joints:names, viewports:sizes, steps:100,
};
const totals = {
  exercises: exercises.length, paths:0, frames:0,
  returnSamples:0, returnMatrices:0,
  jointMatrices:0, propSpecs:0, propNodeMatrices:0, propInstances:0, cameraPresets:0, framedCameraChecks:0,
};
const stage = Object.assign(Object.create(Stage3D.prototype), {
  rig, muscles, actionBodyBox:new Box3(), actionBodySamples:[], actionSampleCount:0,
  invalidate(){}, // no renderer, DOM or RAF in the geometry test
});
const geometry = new WeakMap();
function fingerprint(g) {
  if(!g) return null;
  if(!geometry.has(g)) {
    const h = digest();
    for (const a of [g.index, g.attributes.position, g.attributes.normal]) if (a) h.update(a.array);
    geometry.set(g, h.digest('hex'));
  }
  return geometry.get(g);
}
function applyView(spec, width, height, mobile) {
  const camera = new PerspectiveCamera(36, width/height, .08, 28);
  camera.position.set(.95,1.25,2.25);
  const controls = new OrbitControls(camera);
  controls.enableDamping=true;
  controls.dampingFactor=.08;
  controls.minDistance=.65;
  controls.maxDistance=mobile?10:6.5;
  controls.target.set(0,.9,0);
  Object.assign(stage,{camera,controls,viewportWidth:width,viewportHeight:height,mobile});
  return spec.cameras.map(preset=>{
    stage.setCameraPreset(preset,true);
    camera.updateMatrixWorld(true);
    totals.framedCameraChecks++;
    return [preset.id, ...camera.matrixWorld.elements, ...camera.projectionMatrix.elements, ...controls.target.toArray()];
  });
}
for (const spec of exercises) {
  const {slug,poses,approach,approachAt,elbowLift,returnBend,planted,supportBone,elbowOnJamb,supportArc,phases}=spec;
  const paths=posePaths(spec);
  const authoredMotion={slug,poses,approach,approachAt,elbowLift,returnBend,planted,supportBone,elbowOnJamb,supportArc,
    contacts:spec.technique.contacts,resistance:spec.technique.resistance,phases,paths};
  rig.setTargetMuscles(spec.fascicles);
  props.setProps(spec.props);
  muscles.loadFascicles(spec.fascicles,rig);
  stage.currentSpec=spec;
  stage.sampleAction(spec);
  const framed=sizes.map(size=>applyView(spec,...size));
  // The first desktop preset drives the position-dependent prop panel pass.
  const camera = new PerspectiveCamera(36, sizes[0][0]/sizes[0][1], .08, 28);
  camera.position.fromArray(framed[0][0],13);
  const nodes=[];
  props.group.traverse(o=>{if(o!==props.group)nodes.push(o)});
  const description = nodes.map(o=>[o.type,o.name,o.count ?? 0,fingerprint(o.geometry)]);
  const jointHash=digest(), propHash=digest(), returnHash=digest();
  const propBuffer=new Float64Array(nodes.length*19);
  const propBytes=Buffer.from(propBuffer.buffer);
  totals.paths+=paths.length;
  totals.propSpecs+=spec.props.length;
  totals.cameraPresets+=spec.cameras.length;
  // Preserve the complete original 1% spatial grid on both sides. Also
  // compare the real timed return against the reference rig at matching
  // progress, including all of the new poses close to full arm extension.
  if (spec.returnPace) assert.equal(slug, 'supraspinatus-1');
  const spatial = spec.returnPace ? {...spec,returnPace:undefined} : spec;
  if (slug === 'supraspinatus-1') {
    if (!values.save) assert.deepEqual(spec.returnPace, supraspinatusReturn);
    assert.equal(spec.props.length,0);
    let next = 1, last = -1;
    for (let k=0; k<=1000; ++k) {
      const t = k / 1000;
      while (next < supraspinatusReturn.length-1 && t >= supraspinatusReturn[next][0]) next++;
      const [x,a]=supraspinatusReturn[next-1], [y,b]=supraspinatusReturn[next];
      const progress = t===1 ? 1 : a + (b-a) * ((t-x)/(y-x));
      assert(progress>last && progress<=1);
      last=progress;
      rig.applyPose(values.save
        ? sampleTransition(spatial,'deepen','setup',progress)
        : sampleTransition(spec,'deepen','setup',t));
      rig.updateFolds();
      rig.root.updateMatrixWorld(true);
      for (const [i,joint] of joints.entries()) joint.matrixWorld.toArray(rigBuffer,16*i);
      assert(rigBuffer.every(Number.isFinite));
      returnHash.update(rigBytes);
      totals.returnSamples++;
      totals.returnMatrices+=joints.length;
    }
  }
  for (const [from,to] of paths) for (let k=0;k<=100;k++) {
    rig.applyPose(sampleTransition(spatial,from,to,k/100));
    rig.updateFolds();
    rig.root.updateMatrixWorld(true);
    const body=rig.root.getObjectByName('HumanSurface');
    assert(body.visible && body.material.visible && body.material.opacity>0);
    props.updateDynamicProps(rig,camera,true);
    props.group.updateMatrixWorld(true);
    totals.frames++;
    for (let i=0;i<joints.length;i++) joints[i].matrixWorld.toArray(rigBuffer,16*i);
    assert(rigBuffer.every(Number.isFinite));
    jointHash.update(rigBytes);
    totals.jointMatrices+=joints.length;
    for (let i=0;i<nodes.length;i++) {
      const n=nodes[i],offset=19*i;
      n.matrixWorld.toArray(propBuffer,offset);
      propBuffer[offset+16]=Number(n.visible);
      propBuffer[offset+17]=n.material?.opacity ?? 1;
      propBuffer[offset+18]=n.renderOrder;
      if (n.isInstancedMesh) {
        assert(n.instanceMatrix.array.every(Number.isFinite));
        propHash.update(n.instanceMatrix.array);
        totals.propInstances+=n.count;
      }
    }
    totals.propNodeMatrices+=nodes.length;
    assert(propBuffer.every(Number.isFinite));
    propHash.update(propBytes);
  }
  snapshots.push({slug,authoredMotion:hash(authoredMotion),jointMatrices:jointHash.digest('hex'),
    pacedReturnMatrices:returnHash.digest('hex'),
    fascicles:hash(spec.fascicles.map(({id, role, radius, tendonRatio, window}) =>
      ({id, role, radius, tendonRatio, window}))),
    propSettings:hash(spec.props),propGeometry:hash(description),propTransforms:propHash.digest('hex'),
    cameraSettings:hash(spec.cameras),framedCameras:hash(framed)});
}
props.dispose(); muscles.clear();
assert.equal(totals.exercises,40);assert.equal(totals.paths,211);assert.equal(totals.frames,21311);
assert.equal(totals.returnSamples,1001);
const files=['src/engine/Stage3D.ts','src/engine/PropSystem.ts','src/engine/PhasePlayback.ts','src/scripts/posePaths.mjs','src/assets/human.glb'];
const sourceDigests=Object.fromEntries(files.map(path=>[path,digest().update(readFileSync(path)).digest('hex')]));
const snapshot={globals,totals,sourceDigests,snapshots};
const save=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n');
if(values.save)save(values.save,snapshot);
console.log(globals,totals);
if(values.reference){
  const old=JSON.parse(readFileSync(values.reference));
  const checks={};
  for(const key of Object.keys(snapshots[0])){
    const baseline=hash(old.snapshots.map(r=>r[key])),current=hash(snapshots.map(r=>r[key]));
    const changed=snapshots.map((r,i)=>r[key]!==old.snapshots[i]?.[key] ? i+1:null).filter(Boolean);
    checks[key]={baseline,current,changed};
  }
  const changedFiles=files.filter(path=>old.sourceDigests[path]!==sourceDigests[path]);
  const pass=hash(old.globals)===hash(globals)&&hash(old.totals)===hash(totals)&&
    !changedFiles.length&&Object.values(checks).every(r=>!r.changed.length&&r.baseline===r.current);
  const report={
    baseline:values.baseline,
    method:[
      '保留全书原空间路径的 1% 网格。第 18 项额外按时间 0.1% 取样，比较新版实际回程和旧版沿原路径到达对应进度时的关节矩阵。复测脚本用顺序查找独立核对播放时的二分查找。时长和起终姿态不变。',
      '两版使用相同的 Node、Three.js 和人体 GLB。按网页的 sampleTransition 逐路径以 1% 间隔取样，含正误示范和回程。每段包含两个端点。',
      '调用 HumanRig.applyPose、updateFolds、updateMatrixWorld 后，按关节名排序，对全部运动关节及辅助骨的世界矩阵按原始浮点字节逐姿态计算 SHA-256。肌束附着点属于显示标记，不属于运动关节。',
      '比较教学肌束的名称、角色、半径、肌腱比例和所属区域。独立比对控制姿势、支撑与时长、道具参数与几何、各姿态下道具的世界矩阵、显示状态、透明度、绘制顺序和辅助带实例矩阵。道具按桌面首选镜头计算。',
      '镜头逐项比对所有预设和三个画布尺寸下实际 Stage3D.sampleAction、setCameraPreset 与 OrbitControls 求得的矩阵、投影和焦点。未使用浏览器渲染器。',
      '各项摘要为各动作记录的 SHA-256 二次汇总。changed 列出差异动作编号。另核对镜头、道具、播放与采样代码及 GLB 的原始文件散列。'
    ],...globals,totals,sourceDigests,changedFiles,checks,pass,
  };
  save(values.output,report);
  console.log('Motion regression',pass?'passed':'failed',changedFiles);
  if(!pass)process.exitCode=1;
}
