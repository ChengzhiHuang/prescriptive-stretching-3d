import { ElbowArticulation } from './ElbowArticulation';
import { DistalJoints } from './DistalJoints';
import { ShoulderJoints } from './ShoulderJoints';
import { Bone, BufferAttribute, BufferGeometry, MathUtils, Matrix3, Matrix4, Quaternion, Skeleton, Vector3 } from 'three';

// Distance from the centre of the femoral condyles to the plateau in
// this atlas. Align it once in the bind pose instead of letting a large
// rolling radius push the knee out of the body at maximum flexion.
const condyleHeight=.028;
// Sagittal rolling track, in mm, measured at 5° intervals on the
// plateau. The posterior condyles roll back in deep flexion.
const tibialTrack = [42,42,42,42,42,42,42,36,28,24,21,18,16,14,12,10,8.6,6.6,5.5,3.8,3,1.5,.5,-.3,-1,-2,-1.2,2,8,16,26];
const patellarTrackR = [6.2,4.5,3.1,2.7,2.6,2.7,2.8,2.9,3,3,3,3,3,3,2.9,2.8,2.7,2.6,2.4,2.2,2,1.7,1.4,1,.7,.3,-.2,-.6,-1,-1.5,-2];
const patellarTrackL = [6.8,6.3,4.8,3.3,2.6,2.1,1.8,1.6,1.5,1.4,1.3,1.2,1,.9,.7,.6,.5,.4,.3,.1,-.1,-.3,-.5,-.7,-1,-1.3,-1.6,-1.9,-2.2,-2.5,-2.8];
// IK may output either representative of the same unit quaternion.
function hingeAngle(q:Quaternion) {
  return Math.atan2(2*q.x*q.w, q.w*q.w-q.x*q.x);
}
function glideTrack(track:number[],degrees:number) {
  const x=MathUtils.clamp(degrees*.2,0,track.length-1);
  const i=Math.min(track.length-2,Math.floor(x));
  return MathUtils.lerp(track[i],track[i+1],x-i)*.001;
}
const drivers: Record<string, string> = {
  humerus: 'shoulder', radius: 'elbow', ulna: 'ulna',
  femur: 'hip', tibia: 'knee', fibula: 'knee',
  clavicle: 'clavicle', scapula: 'scapula', patella: 'kneeFold',
};

// Each rigid frame uses the origin and three basis vectors in the existing
// normal texture. The original shader evaluates their cofactor as usual.
export const limbFrameNodes = 4 * (2 * Object.keys(drivers).length + 2); // both ilia

interface Segment {
  bone: Bone;
  first: number;
  local: Float32Array;
  frameBase: number;
  contactFrame: Uint16Array;
  contactNormal: Int16Array;
  localNormal: Int16Array;
  arm?: Matrix4;
  clavicle?: { blade: Bone; acromion: Vector3; rest: Vector3; centre: Vector3; sternum: number[] };
  patella: boolean;
  sign: number;
  pelvic?: Float32Array;
  blade?: { weight: Float32Array };
  roll?: Matrix4;
}

// The soft-tissue atlas was fitted with the deltoid lowered over the arm.
// Its humeral head sits about 45 mm below the rotation centre. Align the
// head once in the bind pose, keeping the elbow plane fixed. Use the end
// cap measured in this LOD rather than a vertex ID or a posed-skin offset.
function fitHumerus(local: Float32Array, length: number): Matrix4 {
  let top=-Infinity;
  for (let j=1; j<local.length; j+=3) top=Math.max(top,local[j]);
  let x=0, y=0, z=0, count=0;
  for (let j=0; j<local.length; j+=3) if (local[j+1]>top-.030) {
    x+=local[j]; y+=local[j+1]; z+=local[j+2]; count++;
  }
  const d=y+length*count;
  return new Matrix4().set(
    1, -x/d, 0, -x*length/d,
    0, 1-y/d, 0, -y*length/d,
    0, -z/d, 1, -z*length/d,
    0, 0, 0, 1,
  );
}

/** A separate display transform for the bone view. The shared contact mesh
 * and its bindings must stay intact for the muscle view. */
export class RigidLimbs {
  private readonly segments: Segment[] = [];
  private readonly normal: BufferAttribute;
  private readonly frame: BufferAttribute;
  private readonly pose = new Matrix4();
  private readonly twist = new Quaternion();
  private readonly turn = new Matrix4();
  private readonly offset = new Vector3();
  private readonly direction = new Vector3();
  private readonly axis = new Vector3();
  private readonly elbows = new Map<string,ElbowArticulation>();
  private readonly blades = new Map<Bone, {
    medial: number[]; local: Vector3; rotation: Quaternion; clavicle: Bone;
  }>();
  private readonly knees = new Map<Bone, {hip: Bone; ankle: Bone; thigh: Matrix4; shin: Matrix4}>();
  private enabled = false;
  private readonly distal: DistalJoints;
  private readonly shoulders: ShoulderJoints;

  constructor(geometry: BufferGeometry, parts: [number, number, string, string][],
    rest: Float32Array, cageRest: Float64Array, skeleton: Skeleton, joints: Record<string, Bone>) {
    this.distal = new DistalJoints(geometry, parts, rest);
    this.shoulders = new ShoulderJoints(geometry, parts, rest, cageRest, skeleton, joints);
    this.normal = geometry.getAttribute('normal') as BufferAttribute;
    this.frame = geometry.getAttribute('frame') as BufferAttribute;
    for (const side of ['R','L']) {
      this.elbows.set(side,new ElbowArticulation(side==='R'?-1:1,joints['elbow'+side],joints['wrist'+side].position.length()));
      this.knees.set(joints['knee'+side],{hip:joints['hip'+side], ankle:joints['ankle'+side],
        thigh:new Matrix4(), shin:new Matrix4()});
    }
    const p=new Vector3(), a=new Vector3(), b=new Vector3(), c=new Vector3(), cross=new Vector3();
    for (const [first,count,region,name] of parts) {
      const [side,kind]=name.split(' ');
      // The sacrum and talus stay in the rendered cage, sharing their
      // original contacts with L5, the iliac margins and the foot.
      if (name==='sacrum') continue;
      if (region!=='pelvis' && (!(kind in drivers) || (side!=='right' && side!=='left'))) continue;
      const suffix=side==='right' ? 'R' : 'L';
      const sign=suffix==='R' ? -1 : 1;
      const bone=region==='pelvis' ? joints.pelvis : joints[drivers[kind]+suffix];
      // The auxiliary blade and shoulder share the glenoid pivot at bind.
      const bind=kind==='scapula' ? joints['shoulder'+suffix] : bone;
      const inverse=skeleton.boneInverses[skeleton.bones.indexOf(bind)];
      if (!inverse) throw Error('No bind transform for '+name);
      const local=rest.slice(3*first,3*(first+count));
      for (let j=0; j<local.length; j+=3) p.fromArray(local,j).applyMatrix4(inverse).toArray(local,j);
      const fit=kind==='humerus' ? fitHumerus(local,joints['elbow'+suffix].position.length()) : new Matrix4();
      // Undo the matching depression of the blade and acromial end of the
      // clavicle. Leave the medial clavicular joint at its bind position.
      if (kind==='scapula') fit.makeScale(1.1,1.43,1.1).setPosition(0,.055,0);
      if (kind==='clavicle') fit.elements[1]=sign*.29;
      // Centre the condyles on the elbow hinge. The two sides share this
      // offset at the elbow, tapering out at the shoulder and wrist.
      if (kind==='humerus') {
        const align=new Matrix4();
        align.elements[6]=.0075/joints['elbow'+suffix].position.length();
        fit.premultiply(align);
      } else if (kind==='radius' || kind==='ulna') {
        fit.elements[6]=-.0075/joints['wrist'+suffix].position.length();
        fit.elements[14]=-.0075;
      }
      const thigh=kind==='femur';
      const shank=kind==='tibia' || kind==='fibula';
      const length=thigh ? joints['knee'+suffix].position.length() : joints['ankle'+suffix].position.length();
      const normalTransform=new Matrix3().getNormalMatrix(new Matrix4().multiplyMatrices(fit,inverse));
      const contactNormal=(this.normal.array as Int16Array).slice(3*first,3*(first+count));
      const contactFrame=(this.frame.array as Uint16Array).slice(4*first,4*(first+count));
      const localNormal=new Int16Array(3*count);
      for (let i=0; i<count; i++) {
        const j=3*i, k=4*i;
        p.fromArray(local,j).applyMatrix4(fit).toArray(local,j);
        // Register the articular caps once. The longitudinal correction
        // blends across the shaft, and its slope corrects the bind normal.
        let slope=1;
        if (thigh && p.y>-.235) {
          // Reconstruct the ball around the actual pivot and follow the
          // neck to the trochanter. This is a one-time bind-space fit.
          const r=p.length();
          const w=(1-MathUtils.smoothstep(sign*p.x,.022,.042))*(1-MathUtils.smoothstep(-p.y,.032,.052));
          p.multiplyScalar(1+w*((.0224+.22*(r-.023))/r-1));
          p.x+=.008*sign*MathUtils.smoothstep(-p.y,.018,.054)*(1-MathUtils.smoothstep(-p.y,.065,.235));
          p.z+=.009*MathUtils.smoothstep(sign*p.x,.020,.040)*MathUtils.smoothstep(-p.z,.006,.03)*(1-MathUtils.smoothstep(-p.y,.012,.06));
          p.toArray(local,j);
        } else if (region==='pelvis') {
          // The acetabular socket is centred on the femoral pivot.
          const hip=joints['hip'+suffix].position;
          p.sub(hip);
          const r=p.length();
          const notch=Math.hypot(p.x+.013*sign,p.y+.015,p.z+.017);
          // Preserve radial thickness and flare the inferior rim so that
          // the thin posterior wall cannot turn back on itself.
          p.multiplyScalar(Math.max(1,(.0272+.39*(r-.023))/r));
          const lip=MathUtils.smoothstep(sign*p.x,-.04,.024)*MathUtils.smoothstep(p.y,.020,.094)*MathUtils.smoothstep(p.z,-.032,.04);
          p.x-=sign*(.015*lip+.004*MathUtils.smoothstep(p.z,.008,.040)*MathUtils.smoothstep(sign*p.x,-.040,0));
          p.z-=.023*lip;
          p.x-=sign*.006*MathUtils.smoothstep(-p.y,.020,.037)*MathUtils.smoothstep(sign*p.x,-.045,-.014);
          p.x+=sign*.0035*(1-MathUtils.smoothstep(notch,.001,.008));
          p.add(hip).toArray(local,j);
        }
        if (kind==='ulna' || kind==='radius') {
          const u=MathUtils.clamp(-p.y/.255,0,1);
          local[j+1]+=.003*u*u*(3-2*u);
          slope-=.003*6*u*(1-u)/.255;
        }
        if (thigh || shank) {
          const u=MathUtils.clamp((-p.y/length-.2)/.6,0,1);
          const t=u*u*(3-2*u);
          const proximal=condyleHeight+.0035;
          local[j+1]+=thigh ? -condyleHeight*t : .002*t-proximal*(1-t);
          slope+=(thigh ? condyleHeight : -.002-proximal)*6*u*(1-u)/(.6*length);
          if (kind==='fibula') {
            local[j]+=.0015*sign;
            local[j+1]-=.002*(1-t);
            local[j+2]-=.0015;
          }
          // Ease the inferior edge of the malleolus into the ankle mortise.
          if (kind==='tibia' && local[j+1]<-.414) local[j+1]=-.414+.18*(local[j+1]+.414);
          if (kind==='tibia' && sign<0) {
            local[j+1]-=.0021*(1-MathUtils.smoothstep(-local[j+1],.040,.070))*MathUtils.smoothstep(p.x,0,.012);
          }
        }
        // Unpack the smooth normal from the dual basis of the rest cell.
        p.fromArray(cageRest,3*contactFrame[k]);
        a.fromArray(cageRest,3*contactFrame[k+1]).sub(p);
        b.fromArray(cageRest,3*contactFrame[k+2]).sub(p);
        c.fromArray(cageRest,3*contactFrame[k+3]).sub(p);
        p.crossVectors(b,c).multiplyScalar(contactNormal[j])
          .addScaledVector(cross.crossVectors(c,a),contactNormal[j+1])
          .addScaledVector(cross.crossVectors(a,b),contactNormal[j+2])
          .applyNormalMatrix(normalTransform);
        p.y/=slope;
        p.normalize().multiplyScalar(32767);
        localNormal[j]=Math.round(p.x);
        localNormal[j+1]=Math.round(p.y);
        localNormal[j+2]=Math.round(p.z);
      }
      const frameBase=cageRest.length/3+4*this.segments.length;
      const segment: Segment={bone,first,local,contactFrame,contactNormal,localNormal,frameBase,sign,patella:kind==='patella'};
      const roll=this.knees.get(joints['knee'+suffix])!;
      if (region==='pelvis') {
        // The sacroiliac interface shares the original cage boundary with
        // the sacrum. Ramp towards the fitted socket on the iliac wing.
        segment.pelvic=new Float32Array(count);
        for (let i=0; i<count; ++i) {
          p.fromArray(local,3*i);
          const medial=(1-MathUtils.smoothstep(Math.abs(p.x),.073,.100))
            *(1-MathUtils.smoothstep(p.z,.008,.038))*MathUtils.smoothstep(p.y,-.010,.008);
          segment.pelvic[i]=1-medial;
        }
      }
      if (kind==='femur' || kind==='patella') segment.roll=roll.thigh;
      if (kind==='tibia' || kind==='fibula') segment.roll=roll.shin;
      if (kind==='radius' || kind==='ulna' || kind==='humerus') {
        const elbow=this.elbows.get(suffix)!;
        elbow.calibrate(kind,local);
        segment.arm=elbow[kind];
      } else if (kind==='clavicle') {
        const blade=joints['scapula'+suffix];
        const acromion=new Vector3(-sign*.0368,.022,.0033);
        const sternum:number[]=[];
        const centre=new Vector3();
        for (let i=0; i<count; i++) if (Math.abs(rest[3*(first+i)])<.033) {
          sternum.push(3*(first+i));
          centre.add(p.fromArray(local,3*i));
        }
        if (!sternum.length) throw Error('Missing medial end of '+name);
        centre.multiplyScalar(1/sternum.length);
        const direction=acromion.clone().add(blade.position).sub(centre);
        segment.clavicle={blade,acromion,rest:direction,centre,sternum};
      } else if (kind==='scapula') {
        const medial:number[]=[];
        const centre=new Vector3();
        const weight=new Float32Array(count);
        for (let i=0; i<count; i++) {
          const x=Math.abs(rest[3*(first+i)]);
          if (x<.098) {
            medial.push(3*(first+i));
            centre.add(p.fromArray(local,3*i));
          }
          // Retain the exact rib-facing material boundary. Only the lateral
          // end of the blade needs to follow the elevated articular socket.
          weight[i]=MathUtils.smoothstep(x,.130,.155);
        }
        segment.blade={weight};
        if (!medial.length) throw Error('Missing medial border of '+name);
        this.blades.set(bone,{medial,local:centre.normalize(),rotation:new Quaternion(),clavicle:joints['clavicle'+suffix]});
      }
      this.segments.push(segment);
    }
    if (this.segments.length*4!==limbFrameNodes) throw Error('Missing long bones in atlas');
  }

  setEnabled(enabled: boolean) {
    if (this.enabled===enabled) return;
    this.enabled=enabled;
    for (const {first,localNormal,contactNormal,contactFrame,frameBase} of this.segments) {
      this.normal.array.set(enabled ? localNormal : contactNormal,3*first);
      if (enabled) {
        const data=this.frame.array;
        for (let k=4*first, end=k+contactFrame.length; k<end; k+=4) {
          data[k]=frameBase;
          data[k+1]=frameBase+1;
          data[k+2]=frameBase+2;
          data[k+3]=frameBase+3;
        }
      } else this.frame.array.set(contactFrame,4*first);
    }
    this.normal.needsUpdate=true;
    this.normal.clearUpdateRanges();
    this.normal.addUpdateRange(0,this.normal.array.length);
    this.frame.needsUpdate=true;
  }

  update(rootInverse: Matrix4, positions: Float32Array, texture: Float32Array) {
    this.shoulders.capture(positions);
    for (const elbow of this.elbows.values()) elbow.update(rootInverse);
    // A point hinge at the tibial plateau drives the tibia through the
    // femoral condyles. Fit a rolling axis to the mesh in the flexion plane.
    // Close the two-link triangle again with hip and ankle centres fixed.
    for (const [knee,{hip,ankle,thigh,shin}] of this.knees) {
      const angle=hingeAngle(knee.quaternion);
      const degrees=Math.min(150,Math.abs(angle)*180/Math.PI);
      const roll=glideTrack(tibialTrack,degrees);
      const l=knee.position.length(), r=ankle.position.length();
      const upper=l-roll, lower=r+roll;
      const flex=Math.sign(angle)*Math.acos(MathUtils.clamp(1-l*r*(1-Math.cos(angle))/(upper*lower),-1,1));
      const delta=Math.atan2(r*Math.sin(angle),l+r*Math.cos(angle))-
        Math.atan2(lower*Math.sin(flex),upper+lower*Math.cos(flex));
      this.turn.multiplyMatrices(rootInverse,hip.matrixWorld);
      thigh.copy(this.turn).multiply(this.pose.makeRotationX(delta)).multiply(this.turn.invert());
      this.turn.multiplyMatrices(rootInverse,knee.matrixWorld).setPosition(
        this.offset.setFromMatrixPosition(ankle.matrixWorld).applyMatrix4(rootInverse));
      shin.copy(this.turn).multiply(this.pose.makeRotationX(delta+flex-angle)).multiply(this.turn.invert());
    }
    // Use the cage only as a sliding guide for the medial border. Fit a
    // rotation about the glenoid, preserving both the blade and arm length.
    // Read the guide before replacing any shared positions in this buffer.
    for (const [blade,{medial,local,rotation,clavicle}] of this.blades) {
      this.offset.set(0,0,0);
      for (const i of medial) this.offset.add(this.direction.fromArray(positions,i));
      this.turn.multiplyMatrices(rootInverse,clavicle.matrixWorld).invert();
      this.offset.multiplyScalar(1/medial.length).applyMatrix4(this.turn).sub(blade.position).normalize();
      this.direction.copy(local).applyQuaternion(blade.quaternion);
      rotation.setFromUnitVectors(this.direction,this.offset).multiply(blade.quaternion);
    }
    if (this.normal.updateRanges[0]?.count!==this.normal.array.length) this.normal.clearUpdateRanges();
    for (const {bone,first,local,frameBase,arm,clavicle,patella,blade,roll,pelvic,sign} of this.segments) {
      if (arm) this.pose.copy(arm);
      else this.pose.multiplyMatrices(rootInverse,bone.matrixWorld);
      if (clavicle) {
        const {blade,acromion,rest,centre,sternum}=clavicle;
        this.offset.set(0,0,0);
        for (const i of sternum) this.offset.add(this.direction.fromArray(positions,i));
        this.turn.copy(this.pose).invert();
        this.offset.multiplyScalar(1/sternum.length).applyMatrix4(this.turn);
        this.direction.copy(acromion).applyQuaternion(this.blades.get(blade)!.rotation).add(blade.position).sub(this.offset);
        this.offset.addScaledVector(this.direction,.63);
        this.direction.normalize();
        this.twist.setFromUnitVectors(this.axis.copy(rest).normalize(),this.direction);
        this.axis.copy(centre).addScaledVector(rest,.63).applyQuaternion(this.twist);
        this.pose.multiply(this.turn.makeRotationFromQuaternion(this.twist).setPosition(this.offset.sub(this.axis)));
      } else if (patella) {
        // Glide along the femoral groove as the knee-fold driver turns.
        const glide=Math.abs(2*bone.quaternion.x*bone.quaternion.w);
        this.offset.set(0,-condyleHeight,0).applyQuaternion(this.twist.copy(bone.quaternion).invert());
        const angle=Math.abs(2*hingeAngle(bone.quaternion))*180/Math.PI;
        const gap=glideTrack(sign>0 ? patellarTrackL : patellarTrackR,angle);
        this.pose.multiply(this.turn.makeTranslation(0,this.offset.y+.011*glide,this.offset.z-.010*glide+gap));
      } else if (this.blades.has(bone)) {
        const {rotation,clavicle:parent}=this.blades.get(bone)!;
        this.pose.multiplyMatrices(rootInverse,parent.matrixWorld);
        this.pose.multiply(this.turn.makeRotationFromQuaternion(rotation).setPosition(bone.position));
      }
      if (roll) this.pose.premultiply(roll);
      const m=this.pose.elements;
      // The texture is zero-initialized. Frame origins stay at zero and
      // only the three rotation columns change, independent of translation.
      for (let k=0; k<12; k++) texture[4*frameBase+4+k]=m[k];
      for (let i=0,j=3*first; i<local.length; i+=3,j+=3) {
        const x=local[i], y=local[i+1], z=local[i+2];
        const u=m[0]*x+m[4]*y+m[8]*z+m[12], v=m[1]*x+m[5]*y+m[9]*z+m[13], w=m[2]*x+m[6]*y+m[10]*z+m[14];
        if (blade || pelvic) {
          const gain=(blade?.weight ?? pelvic!)[i/3];
          positions[j]+=(u-positions[j])*gain;
          positions[j+1]+=(v-positions[j+1])*gain;
          positions[j+2]+=(w-positions[j+2])*gain;
        } else {
          positions[j]=u; positions[j+1]=v; positions[j+2]=w;
        }
      }
    }
    this.normal.needsUpdate=true;
    this.shoulders.update(rootInverse, positions, texture);
    this.distal.update(positions);
  }
}
