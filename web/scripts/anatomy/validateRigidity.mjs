// Bundle like validate.mjs. No shared output or temporary files. The optional
// --output report is written before the process returns the acceptance status.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Vector3 } from 'three';
import { AnatomyAtlas } from '../../src/engine/AnatomyAtlas.ts';
import { HumanRig, sampleTransition } from '../../src/engine/HumanRig.ts';
import { loadHumanSurface } from '../../src/engine/HumanSurface.ts';
import { ALL_STRETCH_3D_LIST as exercises } from '../../src/data/stretches/index.ts';
import { posePaths } from '../../src/scripts/posePaths.mjs';
import { reserveScan, scanJobs } from './scanBudget.mjs';

const { values } = parseArgs({ options: {
  steps: { type: 'string', default: '10' }, output: { type: 'string', default: process.env.VALIDATION_REPORT_DIR && process.env.VALIDATION_REPORT_DIR + '/rigid.json' }, 'self-test': { type: 'boolean' },
  ids: { type: 'string' }, lod: { type: 'string' }, mode: { type: 'string' },
  'atlas-dir': { type: 'string', default: 'public/anatomy' },
  jobs: { type: 'string', default: '1' },
  strict: {type: 'boolean'},
} });
const steps = Number(values.steps);
assert.ok(Number.isSafeInteger(steps) && steps >= 1, 'Expected positive integer --steps');
const ids=values.ids?.split(',').map(Number) ?? exercises.map((_,i)=>i+1);
assert.ok(ids.length && ids.every(id=>Number.isInteger(id) && id>=1 && id<=exercises.length)
  && new Set(ids).size===ids.length,'Invalid --ids exercise list');
function select(name,choices) {
  if (values[name]===undefined) return choices;
  assert.ok(choices.includes(values[name]),'Invalid --'+name);
  return [values[name]];
}
const lods=select('lod',['desktop','mobile']);
const modes=select('mode',['skeleton','muscle']);
assert.match(values.jobs,/^[1-4]$/);
const jobs=scanJobs(Math.min(Number(values.jobs),lods.length*modes.length));
// Reduced scans help tune individual cases. The release scan always includes
// #37 at 70% of resist-deepen, all 211 paths, both LODs and both modes.
const complete=ids.length===40 && lods.length===2 && modes.length===2 && steps%10===0;

if (values.strict) {
  assert.ok(complete && !values['self-test'] && values['atlas-dir']==='public/anatomy',
    'Strict rigidity acceptance needs both published detail levels, all 40 actions, both modes and 10-step grids');
}

const sides = ['right', 'left'];
const bones = ['humerus', 'ulna', 'radius', 'femur', 'tibia', 'fibula'];
const groups = {
  biceps: ['long head of biceps brachii', 'short head of biceps brachii'],
  triceps: ['long head of triceps brachii', 'medial head of triceps brachii', 'lateral head of triceps brachii'],
  deltoid: ['acromial part of deltoid muscle', 'clavicular part of deltoid muscle',
    'scapular spinal part of deltoid muscle'],
};
const bands = [5, 10, 20];
// Skeletal view: float32 tolerances on independent rigid bones.
// Muscle view: both sides of a contact surface share coordinates. Keep
// measuring non-rigidity there, but gate the common mesh on volume.
const limits = {
  skeleton:{maxBoneRmsMM:.01, maxBoneAbsPct:.1, maxJointGapMM:5, scapulaRibsWarningMM:10},
  muscle:{boneAbsPctBelow:20, deltoidLossPctBelow:20, upperLossPctBelow:20, componentAbsPctBelow:20},
  combinedLossPct:20,
};
function failsRigid(rms, pct) {
  return rms > limits.skeleton.maxBoneRmsMM || Math.abs(pct) > limits.skeleton.maxBoneAbsPct;
}
function failsBone(mode,rms,pct) {
  return mode==='skeleton' ? failsRigid(rms,pct) : Math.abs(pct)>=limits.muscle.boneAbsPctBelow;
}
function failsGroup(name, pct) {
  return (name.endsWith(' deltoid') && pct<=-limits.muscle.deltoidLossPctBelow)
    || (name.endsWith(' upper') && pct<=-limits.muscle.upperLossPctBelow);
}
function combinedLoss(humerusPct, upperPct) {
  return humerusPct <= -limits.combinedLossPct && upperPct <= -limits.combinedLossPct;
}

// A compressed head and an enlarged neighbour can cancel in group volume.
// Measure every head/part separately in every pose, relative to its own
// neutral volume. Never use an older distorted pose as an acceptance limit.
const componentNames = sides.flatMap(side =>
  Object.values(groups).flat().map(name => name + '.' + side[0]));
const components=new Set(componentNames);
function failsComponent(pct) {
  return !Number.isFinite(pct) || Math.abs(pct)>=limits.muscle.componentAbsPctBelow;
}

function center(p) {
  let x=0, y=0, z=0;
  for (let i=0; i<p.length; i+=3) { x+=p[i]; y+=p[i+1]; z+=p[i+2]; }
  const n=p.length/3;
  for (let i=0; i<p.length; i+=3) { p[i]-=x/n; p[i+1]-=y/n; p[i+2]-=z/n; }
  return p;
}

// Horn's unit-quaternion fit. The largest eigenvalue gives the maximal
// correlation under proper rotations. Do not fit scale or reflections.
function rigidRms(a, b) {
  let xx=0,xy=0,xz=0,yx=0,yy=0,yz=0,zx=0,zy=0,zz=0, energy=0;
  for (let i=0; i<a.length; i+=3) {
    const x=a[i], y=a[i+1], z=a[i+2], u=b[i], v=b[i+1], w=b[i+2];
    xx+=x*u; xy+=x*v; xz+=x*w; yx+=y*u; yy+=y*v; yz+=y*w; zx+=z*u; zy+=z*v; zz+=z*w;
    energy+=x*x+y*y+z*z+u*u+v*v+w*w;
  }
  const m=[
    [xx+yy+zz, yz-zy, zx-xz, xy-yx],
    [yz-zy, xx-yy-zz, xy+yx, zx+xz],
    [zx-xz, xy+yx, -xx+yy-zz, yz+zy],
    [xy-yx, zx+xz, yz+zy, -xx-yy+zz],
  ];
  for (let sweep=0; sweep<12; sweep++) {
    let rotated=false;
    for (let i=0; i<3; i++) for (let j=i+1; j<4; j++) {
      const d=m[i][i], f=m[j][j], e=m[i][j];
      if (Math.abs(e)<=Number.EPSILON*energy) continue;
      rotated=true;
      const angle=.5*Math.atan2(2*e,f-d), c=Math.cos(angle), s=Math.sin(angle);
      for (let k=0; k<4; k++) if (k!==i && k!==j) {
        const x=m[i][k], y=m[j][k];
        m[i][k]=m[k][i]=c*x-s*y;
        m[j][k]=m[k][j]=s*x+c*y;
      }
      m[i][i]=c*c*d+s*s*f-2*c*s*e;
      m[j][j]=s*s*d+c*c*f+2*c*s*e;
      m[i][j]=m[j][i]=0;
    }
    if (!rotated) break;
  }
  const best=Math.max(m[0][0],m[1][1],m[2][2],m[3][3]);
  return Math.sqrt(Math.max(0,energy-2*best)/(a.length/3));
}

// The faces are oriented. Signed volume catches inversion as well as loss.
// Positions are expressed in mm, the reported volumes are in cm³.
function volume(p, t) {
  let sum=0;
  for (let k=0; k<t.length; k+=3) {
    const i=3*t[k], j=3*t[k+1], l=3*t[k+2];
    sum+=p[i]*(p[j+1]*p[l+2]-p[j+2]*p[l+1])
      +p[i+1]*(p[j+2]*p[l]-p[j]*p[l+2])+p[i+2]*(p[j]*p[l+1]-p[j+1]*p[l]);
  }
  return sum/6000;
}

function checkClosed(faces, n, name) {
  assert.ok(faces.length>0 && faces.length%3===0, name+' missing faces');
  const edges=new Map();
  for (let i=0; i<faces.length; i+=3) for (let j=0; j<3; j++) {
    const a=faces[i+j], b=faces[i+(j+1)%3];
    const key=Math.min(a,b)*n+Math.max(a,b);
    edges.set(key,(edges.get(key)??0)+(a<b ? 1 : -1));
  }
  for (const balance of edges.values()) assert.equal(balance,0,name+' open boundary');
}

function selfTest() {
  const p=center(Float64Array.of(0,0,0, 95,0,0, 0,200,0, 0,0,40));
  const t=[0,2,1, 0,1,3, 0,3,2, 1,2,3];
  checkClosed(t,4,'tetrahedron');
  assert.throws(()=>checkClosed(t.slice(3),4,'open tetrahedron'),/open boundary/);
  const v=volume(p,t);
  assert.ok(Math.abs(v-95*200*40/6000)<1e-9);
  function test(sx,sy) {
    const q=p.slice();
    for (let k=0; k<p.length; k+=3) {
      q[k]=1200-p[k+1]*sy;
      q[k+1]=155+p[k+2];
      q[k+2]=72-p[k]*sx;
    }
    center(q);
    const rms=rigidRms(p,q), pct=(volume(q,t)/v-1)*100;
    return {rms,pct,failed:failsRigid(rms,pct)};
  }
  assert.ok(!test(1,1).failed,'rejected rigid rotation + translation');
  const compressed=test(.65,1), squeeze=test(.8,1.25);
  assert.ok(compressed.failed && Math.abs(compressed.pct+35)<1e-8,'missed compression');
  assert.ok(squeeze.failed && Math.abs(squeeze.pct)<1e-8 && squeeze.rms>1,'missed volume-preserving distortion');
  assert.ok(test(-1,1).rms>1,'reflection passed as a rotation');
  assert.ok(failsBone('skeleton',0,-1) && failsBone('skeleton',0,1));
  assert.ok(failsBone('skeleton',1,0) && !failsBone('muscle',1,0));
  assert.ok(failsBone('muscle',0,20) && failsBone('muscle',0,-20) && !failsBone('muscle',0,-19.99));
  assert.ok(failsGroup('left upper',-20) && failsGroup('right deltoid',-20));
  assert.ok(!failsGroup('left biceps',-30) && !failsGroup('left upper',20) && !failsGroup('left deltoid',-19.99));
  assert.ok(combinedLoss(-20,-20) && !combinedLoss(-20,-19) && !combinedLoss(-19,-20));
  const row=exerciseRow(1,'test');
  const rest={'right humerus':v,'right upper':100};
  record(row,rest,{'right humerus':{cm3:v,rms:0},'right upper':{cm3:75}},'muscle','a');
  record(row,rest,{'right humerus':{cm3:v*.65,rms:compressed.rms},'right upper':{cm3:100}},'muscle','b');
  assert.equal(row.failedBoneSamples,1);
  assert.equal(row.failedMuscleSamples,1);
  assert.ok(!row.combinedLoss.right,'combined two different samples');
  record(row,rest,{'right humerus':{cm3:v*.65,rms:compressed.rms},'right upper':{cm3:74}},'muscle','c');
  assert.equal(row.combinedLoss.right.first,'c');
  const samples=[0,0,0, .01,0,0, .001,.03,0, .014,0,0];
  assert.ok(Math.abs(nearestMM(samples,[0,3],[6,9])-4)<1e-10);
  assert.ok(nearestMM(samples,[0],[9])>limits.skeleton.maxJointGapMM);
  assert.equal(components.size,16);
  assert.ok(failsComponent(-20) && failsComponent(20) && !failsComponent(19.999) && !failsComponent(-19.999) && failsComponent(NaN));
  // Keep the same aggregate volume and a larger positive peak in another
  // frame. Neither cancellation nor absolute-peak reporting may hide a loss.
  for (const name of componentNames) {
    const fixture=exerciseRow(37,'component');
    const group=name.endsWith('.r')?'right upper':'left upper';
    const base={[name]:100,[group]:200};
    record(fixture,base,{[name]:{cm3:130},[group]:{cm3:200}},'muscle','first');
    record(fixture,base,{[name]:{cm3:80},[group]:{cm3:200}},'muscle','second');
    assert.equal(fixture.failedComponentSamples,2);
    assert.deepEqual(fixture.losses[name],{at:'second',pct:-20});
    assert.equal(fixture.parts[name].at,'first');
    assert.equal(fixture.parts[name].minAt,'second');
    assert.deepEqual(summarize([fixture]).failedMuscles,[37]);
  }
  console.log('Rigidity self-test passed');
}

// Select anatomical labels on the loaded mesh. Do not depend on the order
// of triangles, a vertex number, or the resolution of either asset.
function parts(layer, names, bone) {
  const {mesh}=layer, index=mesh.geometry.index.array;
  const owner=new Array(mesh.geometry.attributes.position.count);
  const selected=[];
  for (const name of names) {
    const matches=layer.parts.filter(row=>row[3]===name);
    assert.equal(matches.length,1,'missing or duplicate '+name);
    const [first,count]=matches[0];
    assert.ok(first>=0 && count>0 && first+count<=owner.length);
    const part={name,mesh,first,count,bone,faces:[],points:new Float64Array(count*3)};
    for (let i=first; i<first+count; i++) {
      assert.ok(!owner[i],'overlapping ranges '+name);
      owner[i]=part;
    }
    selected.push(part);
  }
  for (let k=0; k<index.length; k+=3) {
    const a=index[k], b=index[k+1], c=index[k+2], part=owner[a];
    if (owner[b]!==part || owner[c]!==part) throw Error('Triangle crosses label boundary');
    if (part) part.faces.push(a-part.first,b-part.first,c-part.first);
  }
  for (const part of selected) {
    checkClosed(part.faces,part.count,part.name);
    part.faces=Uint32Array.from(part.faces);
  }
  return selected;
}

const point=new Vector3();
function measure(part) {
  const {mesh,first,count,points,faces,name}=part;
  for (let i=0; i<count; ++i) {
    mesh.getVertexPosition(first+i,point).applyMatrix4(mesh.matrixWorld).multiplyScalar(1000).toArray(points,3*i);
  }
  center(points);
  const cm3=volume(points,faces);
  if (part.bone && !part.rest) part.rest=points.slice();
  const rms=part.bone ? rigidRms(part.rest,points) : undefined;
  assert.ok(Number.isFinite(cm3) && (!part.bone || Number.isFinite(rms)),name+' nonfinite mesh');
  return {cm3,rms};
}

function readPose(selected, mode) {
  const metrics={};
  for (const part of selected) metrics[part.name]=measure(part);
  if (mode==='muscle') for (const side of sides) {
    for (const [group,names] of Object.entries(groups)) {
      const cm3=names.reduce((sum,name)=>sum+metrics[name+'.'+side[0]].cm3,0);
      metrics[side+' '+group]={cm3};
    }
    metrics[side+' upper']={cm3:metrics[side+' biceps'].cm3+metrics[side+' triceps'].cm3};
  }
  return metrics;
}

function extremes() {
  return {maxAbsPct:0,at:null,changePct:0};
}
function track(stat, change, rms, at) {
  if (stat.minPct===undefined || change<stat.minPct) {
    stat.minPct=change;
    stat.minAt=at;
  }
  if (stat.maxPct===undefined || change>stat.maxPct) {
    stat.maxPct=change;
    stat.maxAt=at;
  }
  if (stat.at===null || Math.abs(change)>stat.maxAbsPct) {
    stat.maxAbsPct=Math.abs(change);
    stat.changePct=change;
    stat.at=at;
  }
  if (rms!==undefined && (stat.maxRmsMM===undefined || rms>stat.maxRmsMM)) {
    stat.maxRmsMM=rms;
    stat.rmsAt=at;
  }
}

function exerciseRow(id,name) {
  return {id,name,samples:0,failedBoneSamples:0,failedMuscleSamples:0,
    componentSamples:0,failedComponentSamples:0,outsideRigidLimit:0,losses:{},combinedLoss:{},parts:{}};
}

function record(row, rest, pose, mode, at) {
  const changes={};
  row.samples++;
  for (const [name,{cm3,rms}] of Object.entries(pose)) {
    // Difference before division also classifies 80 of 100 as exactly -20%.
    const pct=100*(cm3-rest[name])/rest[name];
    assert.ok(Number.isFinite(pct),name+' invalid volume change');
    changes[name]=pct;
    const stat=row.parts[name]??=extremes();
    track(stat,pct,rms,at);
    if (rms!==undefined) {
      if (failsRigid(rms,pct)) row.outsideRigidLimit++;
      if (failsBone(mode,rms,pct)) row.failedBoneSamples++;
    } else {
      const component=components.has(name);
      if (component) row.componentSamples++;
      if (component ? failsComponent(pct) : failsGroup(name,pct)) {
        row.failedMuscleSamples++;
        if (component) row.failedComponentSamples++;
        if (!row.losses[name] || pct<row.losses[name].pct) row.losses[name]={at,pct};
      }
    }
  }
  for (const side of sides) {
    const bone=changes[side+' humerus'], upper=changes[side+' upper'];
    if (upper===undefined || !combinedLoss(bone,upper)) continue;
    const hit=row.combinedLoss[side]??={count:0,first:at,humerusPct:bone,upperPct:upper};
    hit.count++;
  }
}

function deviationBands(rows, include) {
  const peak=extremes(), ids=Object.fromEntries(bands.map(x=>[x,[]]));
  for (const row of rows) {
    let max=-1;
    for (const [name,part] of Object.entries(row.parts)) {
      if (!include(name,part)) continue;
      max=Math.max(max,part.maxAbsPct);
      const prefix=row.id+'/'+name+'/';
      track(peak,part.minPct,undefined,prefix+part.minAt);
      track(peak,part.maxPct,undefined,prefix+part.maxAt);
      if (part.maxRmsMM!==undefined && (peak.maxRmsMM===undefined || part.maxRmsMM>peak.maxRmsMM)) {
        peak.maxRmsMM=part.maxRmsMM;
        peak.rmsAt=prefix+part.rmsAt;
      }
    }
    for (const band of bands) if (max>=band) ids[band].push(row.id);
  }
  if (peak.at!==null) return {peak,absoluteVolumePctAtLeast:ids};
}

function summarize(rows) {
  const summary={
    failedBones:rows.filter(row=>row.failedBoneSamples).map(row=>row.id),
    failedMuscles:rows.filter(row=>row.failedMuscleSamples).map(row=>row.id),
    failedComponents:rows.filter(row=>row.failedComponentSamples).map(row=>row.id),
    componentSamples:rows.reduce((n,row)=>n+row.componentSamples,0),
    components:deviationBands(rows,name=>components.has(name)),
    outsideRigidLimit:rows.filter(row=>row.outsideRigidLimit).map(row=>row.id),
    combinedLoss:rows.filter(row=>Object.keys(row.combinedLoss).length).map(row=>row.id),
    bones:deviationBands(rows,(_,part)=>part.maxRmsMM!==undefined),
    muscles:deviationBands(rows,(_,part)=>part.maxRmsMM===undefined),
    byTissue:{},
  };
  for (const name of [...bones,...Object.keys(groups),'upper']) {
    summary.byTissue[name]=deviationBands(rows,label=>label==='right '+name || label==='left '+name);
  }
  if (summary.components) for (const name of componentNames) {
    summary.byTissue[name]=deviationBands(rows,label=>label===name);
  }
  return summary;
}

// Minimum distance between two labelled vertex sets, each sorted on X.
// Gives an upper bound on surface separation. It cannot detect penetration.
function nearestMM(p,a,b) {
  let best=Infinity, lo=0;
  for (const i of a) {
    while (lo<b.length && p[b[lo]]<p[i]-best) lo++;
    for (let n=lo; n<b.length; n++) {
      const j=b[n], dx=p[j]-p[i];
      if (dx>=best) break;
      const dy=p[j+1]-p[i+1], dz=p[j+2]-p[i+2];
      const d2=dx*dx+dy*dy+dz*dz;
      if (d2<best*best) best=Math.sqrt(d2);
    }
  }
  assert.ok(Number.isFinite(best),'Empty or nonfinite joint region');
  return best*1000;
}

// The scapulothoracic interface includes a soft-tissue layer. Track a
// separate warning there instead of requiring direct bone articulation.
const joints=[
  ['clavicle','manubrium'], ['clavicle','scapula'], ['scapula','humerus'], ['scapula','ribs'],
  ['humerus','ulna'], ['humerus','radius'], ['radius','ulna'], ['radius','carpus'],
  ['hip bone','femur'], ['femur','patella'], ['femur','tibia'], ['tibia','fibula'],
  ['tibia','talus'], ['fibula','talus'], ['talus','calcaneus'],
];
function jointCheck(layer) {
  const sets=new Map(), pairs=[];
  for (const side of sides) {
    for (const label of new Set(joints.flat())) {
      const vertices=[];
      for (const [start,count,,name] of layer.parts) {
        const match=label==='ribs' ? name.startsWith(side+' ') && name.endsWith(' rib')
          : label==='carpus' ? ['scaphoid','lunate'].some(x=>name===side+' '+x)
          : name===(label==='manubrium' ? label : side+' '+label);
        if (match) for (let i=start; i<start+count; i++) vertices.push(3*i);
      }
      assert.ok(vertices.length,'Empty joint landmark '+side+' '+label);
      sets.set(side+label,Uint32Array.from(vertices));
    }
    for (const [a,b] of joints) {
      pairs.push({side,name:a+' / '+b,a:sets.get(side+a),b:sets.get(side+b),warning:b==='ribs'});
    }
  }
  const result={poses:0,peaks:{},failures:[],warnings:[]};
  const mesh=layer.mesh;
  const xyz=new Float64Array(mesh.geometry.attributes.position.count*3);
  const sort=(i,j)=>xyz[i]-xyz[j];
  return {result, sample(id,phase) {
    result.poses++;
    for (const offsets of sets.values()) {
      for (const i of offsets) mesh.getVertexPosition(i/3,point).applyMatrix4(mesh.matrixWorld).toArray(xyz,i);
      offsets.sort(sort);
    }
    for (const {name,side,a,b,warning} of pairs) {
      const mm=nearestMM(xyz,a,b);
      const at={id,phase,side,mm};
      if (!(name in result.peaks) || mm>result.peaks[name].mm) result.peaks[name]=at;
      if (warning) {
        if (mm>limits.skeleton.scapulaRibsWarningMM) result.warnings.push({name,...at});
      } else if (mm>limits.skeleton.maxJointGapMM) result.failures.push({name,...at});
    }
  }};
}

async function validate(mobile, mode, surfaceFile) {
  const rig=new HumanRig();
  assert.ok(rig.attachSurface(await loadHumanSurface(Promise.resolve(surfaceFile.slice(0)))));
  rig.applyPose({});
  const atlas=new AnatomyAtlas(rig,mobile);
  try {
    await atlas.show(mode,exercises[0]);
    rig.root.updateMatrixWorld(true);
    const layers=[atlas.layers.get('skeleton')];
    const selected=parts(layers[0],sides.flatMap(s=>bones.map(b=>s+' '+b)),true);
    if (mode==='muscle') {
      const layer=atlas.layers.get('muscle');
      layers.push(layer);
      selected.push(...parts(layer,componentNames,false));
    }
    const neutral=readPose(selected,mode);
    const rest=Object.fromEntries(Object.entries(neutral).map(([name,{cm3}])=>{
      assert.ok(cm3>0,name+' invalid neutral volume');
      return [name,cm3];
    }));
    const rows=[];
    const check=mode==='skeleton'?jointCheck(layers[0]):undefined;
    let pathCount=0;
    for (const [i,spec] of exercises.entries()) {
      if (!ids.includes(i+1)) continue;
      await atlas.show(mode,spec);
      const row=exerciseRow(i+1,spec.nameZh);
      rows.push(row);
      const sampledPhases=new Set();
      for (const [a,b] of posePaths(spec)) {
        pathCount++;
        for (let k=0; k<=steps; k++) {
          const at=a+'-'+b+'/'+k;
          rig.applyPose(sampleTransition(spec,a,b,k/steps));
          atlas.update();
          rig.root.updateMatrixWorld(true);
          for (const {mesh} of layers) {
            assert.ok(mesh.material.visible && mesh.material.opacity>0,'hidden material '+mesh.name);
            for (let p=mesh; p!==rig.root; p=p.parent) {
              assert.ok(p?.visible,'detached or hidden atlas geometry '+mesh.name);
            }
          }
          record(row,rest,readPose(selected,mode),mode,at);
          // Always use the final endpoint, including hold resistance for
          // which t=0 may already yield the second pose.
          if (check && k===steps && !sampledPhases.has(b)) {
            sampledPhases.add(b);
            check.sample(i+1,b);
          }
        }
      }
    }
    const samples=rows.reduce((n,r)=>n+r.samples,0);
    assert.equal(rows.length,ids.length);
    if (ids.length===40) assert.equal(pathCount,211);
    assert.equal(samples,pathCount*(steps+1));
    const summary=summarize(rows);
    if (mode==='muscle') {
      assert.equal(summary.componentSamples,samples*16);
      for (const name of componentNames) assert.ok(summary.byTissue[name],name+' missing summary');
      console.log(mobile?'mobile':'desktop','component failures',summary.failedComponents,
        'worst loss',summary.components.peak.minPct,'at',summary.components.peak.minAt,
        'peak increase',summary.components.peak.maxPct,'at',summary.components.peak.maxAt);
    }
    if (check) {
      assert.equal(check.result.poses,ids.length*5);
      summary.joints=check.result;
      console.log('Joint gap failures',summary.joints.failures.length,'rib warnings',summary.joints.warnings.length);
    }
    console.log(mobile?'mobile':'desktop',mode,samples,'poses, bone failures',summary.failedBones.length,
      'muscle failures',summary.failedMuscles.length,'combined loss',summary.combinedLoss.length,'peak',summary.bones.peak);
    return {pathCount,samples,neutralCm3:rest,summary,exercises:rows};
  } finally { atlas.dispose(); }
}

async function measureLayer(lod,mode) {
  const file=await readFile('src/assets/human.glb');
  const surface=file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength);
  const originalFetch=globalThis.fetch;
  try {
    globalThis.fetch=async url=>{
      const {pathname}=new URL(url,'https://localhost');
      assert.ok(pathname.startsWith('/anatomy/'));
      return new Response(await readFile(join(values['atlas-dir'],pathname.slice('/anatomy/'.length))));
    };
    return await validate(lod==='mobile',mode,surface);
  } finally { globalThis.fetch=originalFetch; }
}

// Keep each whole animation in one isolate. The rig, decoder, pose order and
// per-transition statistics stay identical to those of the serial pass.
function inWorker(lod,mode) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{argv:process.argv.slice(2),workerData:{lod,mode}});
    let result;
    worker.once('message',value=>{ result=value; });
    worker.once('error',reject);
    worker.once('exit',code=>{
      if (code || !result) reject(Error('Incomplete rigidity pass '+lod+' '+mode));
      else resolve(result);
    });
  });
}

async function main() {
  if (!complete) console.log('Diagnostic subset only. Run without filters for release acceptance.');
  const report={steps,limits,complete,pass:true,
    reference:'Same LOD and visible mode at rig.applyPose({}). Poses use path/k with t=k/steps.',
    criteria:{
      skeleton:'Fail on either rigid-fit RMS or absolute volume tolerance for any long bone.',
      joints:'Check the five authored endpoints on both sides. Minimum vertex distance bounds separation from above. Scapula-rib separation has a distinct warning threshold.',
      muscle:'Fail on excessive absolute long-bone volume change, deltoid loss or upper loss (biceps + triceps). Bones here share tissue contact boundaries. Rigid-fit deviations are still reported.',
      components:'For each side and pose, test both biceps heads, all three triceps heads and all three deltoid parts independently. Any absolute volume change of 20% or more fails, regardless of group volume.',
      diagnostics:'combinedLoss identifies simultaneous same-side humerus and upper loss. Record minimum, maximum and largest absolute volume change separately.',
    }};
  const release=await reserveScan();
  try {
    const queue=lods.flatMap(lod=>modes.map(mode=>({lod,mode})));
    const results=new Map();
    const runs=await Promise.allSettled(Array.from({length:jobs},async()=>{
      while (queue.length) {
        const {lod,mode}=queue.shift();
        try { results.set(lod+mode,await (jobs===1 ? measureLayer : inWorker)(lod,mode)); }
        catch (error) { queue.length=0; throw error; }
      }
    }));
    for (const run of runs) if (run.status==='rejected') throw run.reason;
    for (const lod of lods) {
      report[lod]={};
      for (const mode of modes) {
        const result=results.get(lod+mode);
        report[lod][mode]=result;
        if (result.summary.failedBones.length || result.summary.failedMuscles.length ||
            result.summary.failedComponents.length || result.summary.joints?.failures.length) report.pass=false;
      }
    }
  } finally { await release(); }
  if (values.output) await writeFile(values.output,JSON.stringify(report,(_,v)=>
    typeof v==='number'?Number(v.toFixed(8)):v,2)+'\n');
  if (!report.pass) {
    console.error('Skeletal rigidity, joint proximity or shared tissue volume limits failed.');
    process.exitCode=1;
  }
}

if (isMainThread) {
  selfTest();
  if (!values['self-test']) await main();
} else {
  assert.ok(lods.includes(workerData.lod) && modes.includes(workerData.mode));
  parentPort.postMessage(await measureLayer(workerData.lod,workerData.mode));
}
