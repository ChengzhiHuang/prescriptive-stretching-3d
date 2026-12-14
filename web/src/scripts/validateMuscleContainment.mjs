// Check the closed, animated body before any anatomical window is drawn.
// Transform into the thoracic frame so the same ray grid works in side bends.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Vector3, Ray, Matrix4 } from 'three';
import { loadHumanSurface } from '../engine/HumanSurface';
import { HumanRig, sampleTransition } from '../engine/HumanRig';
import { MuscleSystem } from '../engine/MuscleSystem';
import { FascicleSurface } from '../engine/FascicleSurface';
import { STRETCH_3D_SPECS } from '../data/stretches/index';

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
const tests = ['setup-stretch','stretch-resist','resist-deepen','deepen-setup','setup-mistake'];
const misses = [];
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
for (const slug of ['latissimus-dorsi-standing','latissimus-dorsi-seated']) {
  const spec=STRETCH_3D_SPECS[slug];
  rig.applyPose(spec.poses.setup);
  surfaces.loadFascicles(spec.fascicles,rig);
  const bundles=surfaces.group.children.filter(b=>b.geometry instanceof FascicleSurface);
  assert.equal(bundles.length,spec.fascicles.length);
  for(const path of tests) {
    const [from,to]=path.split('-');
    const failures=new Map();
    for(let k=0; k<=100;k++) {
      rig.applyPose(sampleTransition(spec,from,to,k/100));
      surfaces.update(rig,'stretch',false,0);
      updateGrid();
      frames++;
      for(const [j,bundle] of bundles.entries()) {
        const {ringStride,attributes:{position,normal,fiber}}=bundle.geometry;
        for(let i=0;i<position.count;i++) {
          v.fromBufferAttribute(position,i);
          if (from==='resist'||to==='resist') v.addScaledVector(n.fromBufferAttribute(normal,i),fiber.getW(i));
          if(inside(v.applyMatrix4(inv))) continue;
          const key=spec.fascicles[j].id+' ring '+Math.floor(i/ringStride);
          if(!failures.has(key)) failures.set(key,new Set());
          failures.get(key).add(k);
        }
      }
    }
    for(const [key,steps] of failures) misses.push([slug,path,key,[...steps]]);
  }
}
console.log('Latissimus envelope',frames,'poses,',probes,'surface and attachment samples');
assert.deepEqual(misses, [],'Muscle protrusion '+JSON.stringify(misses));
