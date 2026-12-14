import { Matrix4, Vector3, type Bone, type BufferAttribute, type BufferGeometry, type Skeleton } from 'three';

type Part = [number, number, string, string];
type Patch = {
  first: number;
  local: Float32Array;
  samples?: Uint32Array;
  faces?: Uint32Array;
  sums?: Float32Array;
};
type Girdle = {
  sign: number;
  shoulder: Bone;
  blade: Patch;
  head: Patch;
  clavicle: Patch;
  ribs: Patch;
  weight: Float32Array;
  seat: Float32Array;
  thumb: Patch;
  mix: Float32Array;
};

// Thoracic contact coordinates in mm: outwards, obliquely up and
// forwards, and the orthogonal tangent. Shifting along the second axis
// lets the clavicle glide over the ribs rather than into the sternum.
const up=4/Math.sqrt(17), front=1/Math.sqrt(17);

function smooth(a: number, b: number, x: number) {
  const u=Math.max(0,Math.min(1,(x-a)/(b-a)));
  return u*u*(3-2*u);
}

function read(patch: Patch, xyz: Float32Array, sign: number, m: number[]) {
  const {local,samples,first}=patch;
  for (let i=0;i<local.length;i+=3) {
    const k=samples?samples[i/3]:first+i;
    const x=xyz[k], y=xyz[k+1], z=xyz[k+2];
    const v=m[1]*x+m[5]*y+m[9]*z+m[13];
    const w=m[2]*x+m[6]*y+m[10]*z+m[14];
    local[i]=1000*sign*(m[0]*x+m[4]*y+m[8]*z+m[12]);
    local[i+1]=1000*(up*v+front*w);
    local[i+2]=1000*(up*w-front*v);
  }
}

// A sampled support surface formed by overlapping paraboloids. The
// maximum blends competing contacts without switching normals. At projected
// separation d the required axial gap is r - d²/(2r), the tangent
// quadratic bounding the spherical cap from above. Look up the local
// contacts in adjacent bins. Work buffers are reused across poses.
class Support {
  private readonly bins=new Int32Array(64*64);
  private readonly highest=new Float32Array(64*64);
  private readonly next: Int32Array;
  constructor(maxPoints: number) {
    this.next=new Int32Array(maxPoints);
  }
  lift(base: Float32Array, moving: Float32Array, axis: 0 | 1, radius: number,
    low: number, high: number, floor: number) {
    const u=1-axis, bins=this.bins, next=this.next;
    const scale=.5/radius;
    let result=floor;
    bins.fill(-1);
    const hi=this.highest;
    hi.fill(-Infinity);
    for (let j=0;j<base.length;j+=3) {
      if (base[j]<low-14 || base[j]>high+14) continue;
      const ix=Math.floor(base[j+u]/11)+32;
      const iy=Math.floor(base[j+2]/11)+32;
      const key=ix+64*iy;
      hi[key]=Math.max(hi[key],base[j+axis]);
      next[j/3]=bins[key];
      bins[key]=j;
    }
    for (let i=0;i<moving.length;i+=3) {
      if (moving[i]<low || moving[i]>high) continue;
      const a=moving[i+u], b=moving[i+2], c=moving[i+axis]-radius;
      const ix=Math.floor(a/11), iy=Math.floor(b/11);
      const cell=ix+32+64*(iy+32);
      for (let t=cell-64;t<=cell+64;t+=64) for (let col=t-1;col<=t+1;col++) {
        if (hi[col]<=result+c) continue;
        // Prune a bin by its best possible axial displacement, accounting
        // for the two projected distances to the nearest edge of the bin.
        const du=col===t ? 0 : a-11*(ix+(col>t ? 1 : 0));
        const dv=t===cell ? 0 : b-11*(iy+(t>cell ? 1 : 0));
        if (hi[col]-scale*(du*du+dv*dv)<=result+c) continue;
        for (let j=bins[col];j>=0;j=next[j/3]) {
          const delta=base[j+axis]-c;
          if (delta<=result) continue;
          const da=base[j+u]-a, db=base[j+2]-b;
          const gap=delta-scale*(da*da+db*db);
          if (gap>result) result=gap;
        }
      }
    }
    return result;
  }
}

/** The shoulder girdle only affects the independent skeleton. Use the
 * rendered, already-posed humeral head, sternum and chest as guides. */
export class ShoulderJoints {
  private readonly sides: Girdle[]=[];
  private readonly thorax=new Matrix4();
  private readonly inverse=new Matrix4();
  private readonly pivot=new Vector3();
  private readonly clavicularJoint: Patch;
  private readonly support: Support;
  private readonly normal: BufferAttribute;
  private readonly frame: BufferAttribute;
  private readonly chest: Bone;

  constructor(geometry: BufferGeometry, parts: Part[], rest: Float32Array,
    _cageRest: Float64Array, _skeleton: Skeleton, joints: Record<string, Bone>) {
    this.normal=geometry.getAttribute('normal') as BufferAttribute;
    this.frame=geometry.getAttribute('frame') as BufferAttribute;
    this.chest=joints.thoracic;
    let capacity=0;
    function patch(name: string, movable=false): Patch {
      const part=parts.find(row=>row[3]===name);
      if (!part) throw Error('Missing shoulder landmark '+name);
      const [first,count]=part;
      capacity=Math.max(capacity,count);
      const local=new Float32Array(3*count);
      if (!movable) return {first:3*first,local};
      const index=geometry.index!.array, offsets:number[]=[];
      for (let i=0;i<index.length;i+=3) if (index[i]>=first && index[i]<first+count) {
        offsets.push(3*(index[i]-first),3*(index[i+1]-first),3*(index[i+2]-first));
      }
      return {first:3*first,local,faces:Uint32Array.from(offsets),sums:new Float32Array(3*count)};
    }
    function subset(names: string[], height: number): Patch {
      const offsets:number[]=[];
      for (const name of names) {
        const [start,count]=parts.find(row=>row[3]===name)!;
        for (let i=start;i<start+count;i++) if (rest[3*i+1]>height) offsets.push(3*i);
      }
      if (!offsets.length) throw Error('Missing bone support '+names.join(','));
      capacity=Math.max(capacity,offsets.length);
      return {first:0,local:new Float32Array(3*offsets.length),samples:Uint32Array.from(offsets)};
    }
    this.clavicularJoint=patch('manubrium');
    for (const side of ['right','left']) {
      const key=side==='right'?'R':'L';
      const blade=patch(side+' scapula',true);
      // Anchor the medial border exactly to the common rib surface.
      // Shape weights are attached to material points in the bind pose.
      const weight=new Float32Array(blade.local.length/3);
      for (let i=0;i<weight.length;i++) weight[i]=smooth(.130,.155,Math.abs(rest[blade.first+3*i]));
      const clavicle=patch(side+' clavicle',true);
      const mix=new Float32Array(clavicle.local.length/3);
      for (let i=0;i<mix.length;i++) {
        const x=Math.abs(rest[clavicle.first+3*i]);
        mix[i]=1-smooth(.038,.065,x)*(1-smooth(.096,.145,x));
      }
      this.sides.push({
        sign:side==='right'?-1:1, shoulder:joints['shoulder'+key],
        head:subset([side+' humerus'],1.245),
        blade,weight,
        clavicle,mix,seat:new Float32Array(clavicle.local.length),thumb:patch('distal phalanx of '+side+' thumb'),
        ribs:subset(['first rib','second rib','third rib','first costal cartilage'].map(s=>side+' '+s),1.335),
      });
    }
    this.support=new Support(capacity);
  }

  capture(positions: Float32Array) {
    // Before the rigid pass overwrites the shared contact mesh, keep a
    // pressure guide for the clavicular shaft. No frame-to-frame state.
    for (const {seat,clavicle} of this.sides) {
      for (let i=0;i<seat.length;i++) seat[i]=positions[clavicle.first+i];
    }
  }

  private write(patch: Patch, sign: number, p: Float32Array, texture: Float32Array,
    mask: Float32Array, seat?: Float32Array, press=0) {
    const {first,local}=patch, m=this.thorax.elements;
    for (let i=0;i<local.length;i+=3) {
      // The medial border shares vertices with the ribs. Even a local
      // round trip through float32 would break the common contact surface.
      if (!seat && mask[i/3]===0) continue;
      const x=sign*local[i]*.001, y=(up*local[i+1]-front*local[i+2])*.001, z=(up*local[i+2]+front*local[i+1])*.001;
      const j=first+i;
      p[j]=m[0]*x+m[4]*y+m[8]*z+m[12];
      p[j+1]=m[1]*x+m[5]*y+m[9]*z+m[13];
      p[j+2]=m[2]*x+m[6]*y+m[10]*z+m[14];
      if (press && seat && mask[i/3]<1) for (let k=0;k<3;k++) {
        p[j+k]+=(1-mask[i/3])*press*(seat[i+k]-p[j+k]);
      }
    }
    // Express posed face normals in the rigid basis already in the
    // shader, leaving the shared-contact normals intact on mode switch.
    const faces=patch.faces!, sums=patch.sums!;
    sums.fill(0);
    for (let k=0;k<faces.length;k+=3) {
      const a=first+faces[k], b=first+faces[k+1], c=first+faces[k+2];
      const u=p[b]-p[a], v=p[b+1]-p[a+1], w=p[b+2]-p[a+2];
      const r=p[c]-p[a], s=p[c+1]-p[a+1], t=p[c+2]-p[a+2];
      const x=v*t-w*s, y=w*r-u*t, z=u*s-v*r;
      for (let d=0;d<3;d++) {
        const j=faces[k+d];
        sums[j]+=x; sums[j+1]+=y; sums[j+2]+=z;
      }
    }
    const n=this.normal.array;
    const t=4*this.frame.array[4*(first/3)]+4;
    for (let i=0;i<sums.length;i+=3) {
      const x=sums[i], y=sums[i+1], z=sums[i+2];
      const len=Math.sqrt(x*x+y*y+z*z);
      if (!len) continue;
      const scale=32767/len;
      for (let k=0;k<3;k++) {
        const l=t+4*k;
        n[first+i+k]=Math.round((texture[l]*x+texture[l+1]*y+texture[l+2]*z)*scale);
      }
    }
    if (this.normal.updateRanges[0]?.count!==this.normal.array.length) this.normal.addUpdateRange(first,sums.length);
  }

  update(rootInverse: Matrix4, positions: Float32Array, texture: Float32Array) {
    this.thorax.multiplyMatrices(rootInverse,this.chest.matrixWorld);
    const inv=this.inverse.copy(this.thorax).invert().elements;
    for (const {sign,shoulder,blade,head,clavicle,ribs,weight,mix,seat,thumb} of this.sides) {
      read(blade,positions,sign,inv);
      read(head,positions,sign,inv);
      read(clavicle,positions,sign,inv);
      read(this.clavicularJoint,positions,sign,inv);
      read(ribs,positions,sign,inv);
      const c=clavicle.local, sc=blade.local;
      // Glide the glenoid towards the spine while the medial blade stays
      // on the ribs. Never move or scale the humerus to clear the joint.
      this.pivot.copy(shoulder.position).applyMatrix4(shoulder.parent!.matrix);
      const x=1000*sign*this.pivot.x;
      const glide=this.support.lift(sc,head.local,0,2.5,x-60,x+15,-3);
      for (let i=0;i<sc.length;i+=3) sc[i]-=glide*Math.min(weight[i/3],smooth(x-57,x-31,sc[i]));

      // Seat the sternoclavicular end over the manubrium, adjusting both
      // ends independently to avoid levering the acromion into the ribs.
      let medial=Infinity;
      for (let i=0;i<c.length;i+=3) medial=Math.min(medial,c[i]);
      const settle=Math.min(11,Math.max(5,medial))-medial;
      for (let i=0;i<c.length;i+=3) c[i]+=settle-(settle+3)*smooth(23,130,c[i]);
      const inner=this.support.lift(this.clavicularJoint.local,c,1,2.8,-5,62,0);
      const outer=this.support.lift(sc,c,1,2.1,83,300,0);
      for (let i=0;i<c.length;i+=3) c[i+1]+=inner+(outer-inner)*smooth(38,103,c[i]);
      const height=1000*this.pivot.y;
      const arch=Math.max(6*smooth(244,275,height),this.support.lift(ribs.local,c,1,2.5,20,119,0));
      if (arch>0) for (let i=0;i<c.length;i+=3) {
        c[i+1]+=arch*smooth(23,51,c[i])*(1-smooth(85,110,c[i]));
      }
      this.write(blade,sign,positions,texture,weight);

      // As a hand presses against the clavicular shaft, blend the central
      // span towards the conforming chest surface. The two articular ends
      // remain seated and the hand keeps the authored support position.
      read(thumb,positions,sign,inv);
      const q=thumb.local;
      let a=0,b=0,u=0;
      for (let i=0;i<q.length;i+=3) {a+=q[i];b+=q[i+1];u+=q[i+2];}
      const f=3/q.length;
      a*=f;b*=f;u*=f;
      let near=Infinity;
      for (let i=0;i<c.length;i+=3) {
        const da=c[i]-a,db=c[i+1]-b,du=c[i+2]-u;
        near=Math.min(near,da*da+db*db+du*du);
      }
      const pressure=.81*(1-smooth(25,68,Math.sqrt(near)));
      this.write(clavicle,sign,positions,texture,mix,seat,pressure);
    }
    this.normal.needsUpdate=true;
  }
}
