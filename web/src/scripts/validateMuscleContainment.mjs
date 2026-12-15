// Check the closed, animated body before any anatomical window is drawn.
// Transform into the thoracic frame so the same ray grid works in side bends.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Vector3, Ray, Matrix4 } from 'three';
import { loadHumanSurface } from '../engine/HumanSurface';
import { HumanRig, sampleTransition } from '../engine/HumanRig';
import { MuscleSystem } from '../engine/MuscleSystem';
import { FascicleSurface } from '../engine/FascicleSurface';
import { STRETCH_3D_SPECS } from '../data/stretches/index';
import { posePaths } from './posePaths.mjs';

const rig = new HumanRig();
const bytes = await readFile('src/assets/human.glb');
const asset = await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)));
assert(rig.attachSurface(asset));
const mesh = rig.root.getObjectByName('HumanSurface');
const { geometry } = mesh;
const surfaces = new MuscleSystem();
const points = Array.from({length:geometry.attributes.position.count},()=>new Vector3());
const grid = new Map(), hit = new Vector3();
const ray = new Ray(new Vector3(),new Vector3(0,0,-1));
const cell = x=>Math.floor(x*70);
const faces = geometry.index.array;
const inv = new Matrix4();
function updateGrid() {
  inv.copy(rig.joints.thoracic.matrixWorld).invert();
  points.forEach((p,i)=>mesh.getVertexPosition(i,p).applyMatrix4(inv));
  for(const bin of grid.values()) bin.length=0;
  for(let i=0;i<faces.length;i+=3) {
    const a=points[faces[i]], b=points[faces[i+1]], c=points[faces[i+2]];
    const lastX=cell(Math.max(a.x,b.x,c.x)), lastY=cell(Math.max(a.y,b.y,c.y));
    if (lastY < -26) continue;
    for(let y=cell(Math.min(a.y,b.y,c.y));y<=lastY;y++) {
      for(let x=cell(Math.min(a.x,b.x,c.x));x<=lastX;x++) {
        const id=y*512+x;
        let bucket=grid.get(id);
        if(!bucket) grid.set(id,bucket=[]);
        bucket.push(i);
      }
    }
  }
}
let probes=0, frames=0;
const chest = ['pectoralis-major-1','pectoralis-major-2'];
const exercises = ['latissimus-dorsi-standing','latissimus-dorsi-seated', ...chest];
const misses = [];
const results = [];
const v = new Vector3(), n = new Vector3();
function inside(p) {
  probes++;
  assert(p.y>-.35);
  ray.origin.copy(p);
  let count=0;
  for(const i of grid.get(cell(p.y)*512+cell(p.x))??[]) {
    if(ray.intersectTriangle(points[faces[i]],points[faces[i+1]],points[faces[i+2]],false,hit)) count++;
  }
  return count % 2 === 1;
}
function checkEnvelope(slug, breath) {
  const initialFrames = frames, initialProbes = probes;
  const elongationPercent = {};
  rig.setBreathing(breath);
  const spec=STRETCH_3D_SPECS[slug];
  rig.applyPose(spec.poses.setup);
  surfaces.loadFascicles(spec.fascicles,rig);
  const bundles=surfaces.group.children.filter(b=>b.geometry instanceof FascicleSurface);
  assert.equal(bundles.length,spec.fascicles.length);
  assert(bundles.length > 0 && bundles.every(b => b.visible && b.material.visible));
  // Cache the combinatorics. A crossing can occur in the middle of a
  // triangle even with both ends of every muscle fibre under the skin.
  const checks = bundles.map(({geometry}) => {
    const {position} = geometry.attributes;
    const faces = geometry.index.array, edges = new Set();
    for (let i=0; i<faces.length; i+=3) for (let j=0; j<3; j++) {
      const a=faces[i+j], b=faces[i+(j+1)%3];
      edges.add(Math.min(a,b)*position.count + Math.max(a,b));
    }
    return {
      vertices: Array.from({length:position.count},()=>new Vector3()),
      edges: Array.from(edges, key => [Math.floor(key / position.count), key % position.count]),
      faces,
    };
  });
  for(const [from,to] of posePaths(spec)) {
    const path = from+'-'+to;
    const lengthening = chest.includes(slug) && (to==='stretch' || to==='deepen');
    let previous = -Infinity;
    const failures=new Map();
    const efforts = from==='resist'||to==='resist' ? [0,1] : [0];
    for(let k=0; k<=100;k++) {
      rig.applyPose(sampleTransition(spec,from,to,k/100));
      const { elongationPct } = surfaces.update(rig,'stretch',false,0);
      if (lengthening) {
        assert(elongationPct > previous, slug+' '+path+' non-increasing primary path at '+k+'%');
        previous = elongationPct;
        if (k===100) {
          elongationPercent[to] = elongationPct;
          if (!breath) console.log(slug, to, elongationPct.toFixed(2)+'%');
        }
      }
      updateGrid();
      frames++;
      for(const [j,bundle] of bundles.entries()) {
        const {ringStride,attributes:{position,normal,fiber}}=bundle.geometry;
        const {vertices,edges,faces} = checks[j];
        for (const effort of efforts) {
          function miss(kind, index) {
            const key=spec.fascicles[j].id+' '+kind+' ring '+Math.floor(index/ringStride)+' effort '+effort;
            if(!failures.has(key)) failures.set(key,new Set());
            failures.get(key).add(k);
          }
          for(let i=0;i<position.count;i++) {
            const p = vertices[i].fromBufferAttribute(position,i);
            if (effort) p.addScaledVector(n.fromBufferAttribute(normal,i),fiber.getW(i));
            if (!inside(p.applyMatrix4(inv))) miss('vertex',i);
          }
          for (const [a,b] of edges) {
            if (!inside(v.lerpVectors(vertices[a],vertices[b],.5))) miss('edge',a);
          }
          for (let i=0;i<faces.length;i+=3) {
            v.copy(vertices[faces[i]]).add(vertices[faces[i+1]]).add(vertices[faces[i+2]]);
            if (!inside(v.multiplyScalar(1/3))) miss('face',faces[i]);
          }
        }
      }
    }
    for(const [key,steps] of failures) misses.push([slug,breath,path,key,[...steps]]);
  }
  results.push({ slug, breath, bundles: bundles.length, poses: frames - initialFrames,
    samples: probes - initialProbes, elongationPercent });
}
for (const slug of exercises) {
  for (const breath of [0, 1]) checkEnvelope(slug, breath);
}
assert.equal(frames, exercises.length * 2 * 5 * 101);
console.log('Latissimus and pectoral envelopes',frames,'poses,',probes,'surface and attachment samples');
if (process.env.VALIDATION_REPORT_DIR) {
  const report = { steps: 100, frames, probes, results, misses };
  await writeFile(process.env.VALIDATION_REPORT_DIR + '/containment.json', JSON.stringify(report, null, 2)+'\n');
}
assert.deepEqual(misses, [],'Muscle protrusion '+JSON.stringify(misses));
