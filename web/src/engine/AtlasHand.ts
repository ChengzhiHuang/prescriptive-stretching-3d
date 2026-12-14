import { MathUtils, Matrix4, Quaternion, Vector3, type BufferGeometry } from 'three';
import { interlaceFinger } from './InterlacedHands';

// Wrist-space landmarks in mm, from the atlas metacarpals and phalanges.
// Corresponding rays on the teaching hand have a shorter palm and a wider
// thumb. Register the neutral axes before asking for the interlaced pose.
const rays = [
  [[25,-13,10],[72,-19,19],[104,-22,25],[116,-15,29],[128,-9,30]],
  [[25,-17,0],[72,-18,0],[106,-17,0],[125,-13,0],[136,-5,1]],
  [[25,-16,-9],[68,-16,-16],[101,-15,-20],[118,-8,-21],[125,-1,-21]],
  [[25,-11,-17],[62,-11,-31],[89,-10,-39],[103,-8,-43],[115,-4,-45]],
  [[25,2,30],[36,6,38],[58,10,45],[76,12,49]],
];
const ends = [116,122,113,101,65];
const digitNames = ['index','middle','ring','little','thumb'];
const ordinals = ['second','third','fourth','fifth','first'];
const { clamp, smoothstep, lerp } = MathUtils;
function axis(k:number, s:number, p:Vector3) {
  const ray = rays[k];
  let j=1;
  while (j+1<ray.length && s>ray[j][0]) j++;
  const [a,x,z]=ray[j-1], [b,u,v]=ray[j];
  const t=clamp((s-a)/(b-a),0,1);
  return p.set(lerp(x,u,t),s,lerp(z,v,t));
}
function target(k:number, s:number, side:number, p:Vector3) {
  // Spread opposition over both thumb joints instead of concentrating
  // the length change in its proximal phalanx.
  const travel = k===4 ? s+5*smoothstep(s,25,36)-7*smoothstep(s,36,58)+2*smoothstep(s,58,76) : s;
  const d=lerp(25,ends[k],(travel-25)/(rays[k].at(-1)![0]-25));
  const a=Math.max(0,d-74);
  let x=-17+.003*a*a;
  let z=k===0?32.8+Math.min(11,.30*a):k===1?7:k===2?-13-Math.min(.25*a,10):-34-Math.min(.37*a,9);
  if (k===4) {
    z=32+.52*(d-25)+.32*Math.max(0,d-43);
    x=.39*(.69*d+.724*z)-12;
  }
  const point=interlaceFinger(p.set(.001*x*side,-.001*d,.001*z),side);
  const [start,u,v]=rays[k][0];
  return point.lerp(new Vector3(.001*u*side,-.001*start,.001*v),1-smoothstep(s,25,53));
}

// Bone endpoints define a single frame for an entire phalanx. A continuous
// interpolation between the same rays carries the flexor and extensor tendons.
export function atlasInterlace(geometry:BufferGeometry, inverse:Matrix4, side:number,
                               parts?: [number,number,string,string][]) {
  const pos=geometry.getAttribute('position');
  const bones:{start:number;end:number;from:Vector3;to:Vector3;rotation:Quaternion;axis:Vector3;length:number;width:number}[]=[];
  const point=new Vector3();
  const local=(i:number)=>point.fromBufferAttribute(pos,i).applyMatrix4(inverse);
  for(const [start,count,segment,name] of parts??[]) {
    if (segment!=='wrist' || !name.includes(side>0?'right':'left')) continue;
    const k=name.includes('metacarpal') ? ordinals.findIndex(n=>name.includes(n)) :
      name.includes('phalanx') ? digitNames.findIndex(n=>name.endsWith(n+' finger') || name.endsWith(n)) : -1;
    if (k<0) continue;
    let lo=Infinity, hi=-Infinity;
    for(let i=start;i<start+count;i++) {
      const d=-1000*local(i).y;
      lo=Math.min(lo,d); hi=Math.max(hi,d);
    }
    const a=new Vector3(),b=new Vector3();
    let na=0,nb=0;
    for(let i=start;i<start+count;i++) {
      const d=-1000*local(i).y;
      if (d<lo+3) {a.add(point);na++;}
      if (d>hi-3) {b.add(point);nb++;}
    }
    a.divideScalar(na); b.divideScalar(nb);
    const ray = rays[k];
    const joint = name.includes('metacarpal') ? 0 : name.startsWith('proximal') ? 1
      : name.startsWith('middle') ? 2 : ray.length-2;
    const l = !joint ? a.clone() : target(k,ray[joint][0],side,new Vector3());
    const r = target(k,ray[joint+1][0],side,new Vector3());
    const along = b.clone().sub(a).normalize();
    const dir = r.clone().sub(l).normalize();
    const rotation = new Quaternion().setFromUnitVectors(along,dir);
    // Measure the entire end cap. Both neighbouring bones use the same
    // knuckle centre, leaving space for the articular cartilage.
    let low=Infinity, high=-Infinity;
    for (let i=start;i<start+count;i++) {
      const d=local(i).sub(a).dot(along);
      low=Math.min(low,d); high=Math.max(high,d);
    }
    const width = !joint ? .91 : k===4 ? .93 : .82;
    const from = a.addScaledVector(along,(low+high)/2);
    if (!joint) l.addScaledVector(dir,low);
    const length = (l.distanceTo(r)-.00085)/(high-low);
    bones.push({start,end:start+count,from,to:l.lerp(r,.5),rotation,axis:along,length,width});
  }
  const sample=new Vector3(), best=new Vector3(), dir=new Vector3();
  const rot=new Quaternion(), down=new Vector3(0,-1,0);
  return (p:Vector3, inward:number, normal:Vector3, index:number) => {
    const bone=bones.find(b=>index>=b.start && index<b.end);
    if (bone) {
      const {axis:along,width,length,rotation} = bone;
      normal.addScaledVector(along,normal.dot(along)*(width/length-1)).applyQuaternion(rotation).normalize();
      p.sub(bone.from);
      const dist=p.dot(along);
      return p.multiplyScalar(width).addScaledVector(along,dist*(length-width)).applyQuaternion(rotation).add(bone.to);
    }
    if (p.y>=-.025) return p;
    const s=-p.y*1000;
    let nearest=Infinity, key=0;
    for (let k=0;k<5;k++) {
      axis(k,s,sample);
      const d=(sample.x-p.x*1000*inward)**2+(sample.z-p.z*1000)**2;
      if (d<nearest) {key=k;nearest=d;best.copy(sample);}
    }
    best.set(best.x*inward,-s,best.z).multiplyScalar(.001);
    target(key,s,inward,sample);
    target(key,s+1,inward,dir).sub(sample).normalize();
    rot.setFromUnitVectors(down,dir);
    normal.applyQuaternion(rot);
    return p.sub(best).applyQuaternion(rot).multiplyScalar(1-.19*smoothstep(s,40,75)).add(sample);
  };
}
