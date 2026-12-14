import { Bone, MathUtils, Matrix4, Quaternion, Vector3 } from 'three';
const clamp=(x:number)=>MathUtils.clamp(x,0,1);
const degrees=180/Math.PI;
const Y=new Vector3(0,1,0);

/**
 * Fit the hinge in arm space, then turn the radius about the line from
 * the capitulum to the distal ulna. All calibration is done at bind.
 * During motion only rigid transforms are written to the display atlas.
 */
export class ElbowArticulation {
  readonly humerus=new Matrix4();
  readonly radius=new Matrix4();
  readonly ulna=new Matrix4();
  private readonly pivot: Vector3;
  private readonly distal: Vector3;
  private readonly axis:Vector3;
  private readonly forearm=new Quaternion();
  private readonly alignment=new Quaternion();
  private readonly orientation=new Quaternion();
  private readonly tmp=new Quaternion();
  private readonly root=new Matrix4();
  private readonly u=new Vector3();
  private readonly v=new Vector3();
  private readonly pivotArm=new Vector3();
  private readonly offset=new Vector3();
  private readonly correction=new Vector3();
  private shallow=false;

  constructor(private sign:number, private elbow: Bone, private length:number) {
    this.pivot=new Vector3(sign*.020,0,0);
    this.distal=new Vector3(sign*.001,-length,-.006);
    this.axis=this.pivot.clone().sub(this.distal).normalize();
  }

  calibrate(kind:string, p:Float32Array) {
    let peak=-Infinity;
    if (kind==='radius') {
      for (let j=1;j<p.length;j+=3) peak=Math.max(peak,p[j]);
      // The two atlas samplings retain different amounts of the articular
      // rim. Detect this directly in joint space, independent of topology.
      this.shallow=peak<-.005;
      peak-=.007*clamp(1+peak/this.length);
    }
    for (let j=0;j<p.length;j+=3) {
      let x=p[j]*this.sign, y=p[j+1], z=p[j+2];
      const t=clamp(1+y/this.length);
      if (kind==='humerus') {
        const length=-this.elbow.position.y;
        y+=length;
        z+=.006*clamp((.080-y)/.055);
        // Re-centre the trochlear arc on the pivot. Leave the shaft and
        // the proximal head unchanged.
        const r=Math.hypot(y,z);
        const scale=1-.85*Math.max(1-.0115/Math.max(r,1e-9),0)*clamp((.028-y)/.017);
        y=y*scale-length;
        z*=scale;
      } else if (kind==='ulna') {
        x-=.005*t+.003;
        y-=.005*t;
        z-=.005*t+.001;
        const r=Math.hypot(y,z);
        const scale=1+.95*Math.max(.014/Math.max(r,1e-9)-1,0)*clamp((y+.040)/.018);
        y*=scale; z*=scale;
      } else {
        y-=.007*t;
        const cap=clamp((y+.055)/.029);
        x+=.010*t*(1-t)+.0007+.004*cap*(1-cap);
        x+=.002*clamp((-y-.028)/.017)*clamp((y+.096)/.028);
        y-=(.011+peak)*cap;
        z+=.002-.006*cap;
        // Bow the interosseous edge away from the opposing crest.
        const ridge=clamp((-y-.025)/.034)*clamp((y+.165)/.05);
        z+=.00135*ridge+(this.sign>0 ? .00065 : 0)*clamp((-y-.200)/.032)*clamp((.009-z)/.005);
      }
      p[j]=x*this.sign; p[j+1]=y; p[j+2]=z;
    }
  }

  update(rootInverse:Matrix4) {
    const {sign,elbow,forearm,tmp,orientation,offset,u,v}=this;
    const {y,w}=elbow.quaternion;
    // Split the signed axial twist. The residual limb rotation and the
    // rotation around the oblique radioulnar axis use the full excursion.
    const spin=.57*Math.atan2(2*y*w,w*w-y*y);
    forearm.copy(elbow.quaternion).multiply(tmp.setFromAxisAngle(Y,-spin));
    const {x,y:qy,z,w:qw}=forearm;
    // Decompose the moving frame in YZX order. The humeral epicondyles
    // follow the elbow plane even for cross-body, off-axis reaches.
    const yaw=Math.atan2(2*(qy*qw-x*z), 1-2*(qy*qy+z*z));
    const tilt=sign*degrees*Math.asin(MathUtils.clamp(2*(x*qy+z*qw),-1,1));
    const bend=degrees*Math.atan2(2*(qy*z-x*qw),1-2*(x*x+z*z));
    const turn=spin*sign*degrees;
    this.root.multiplyMatrices(rootInverse,elbow.parent!.matrixWorld);
    this.humerus.makeRotationY(yaw).premultiply(this.root);
    this.pivotArm.copy(this.pivot).applyAxisAngle(Y,yaw);

    // Posterior glide at full flexion and lateral tracking of the notch.
    // Both are expressed in the moving forearm reference, in millimetres.
    const fold=clamp((bend-115)/35), lean=clamp((-tilt-12)/22);
    const supination=clamp((-turn-30)/22), pronation=clamp((turn-20)/24);
    const extend=clamp(-bend/23);
    const slide=6.6*fold**1.4+.09*Math.max(0,-tilt-7)-extend*2.5;
    offset.set(sign*(2*fold+3*lean*(1-pronation)-1.3*supination-.8*pronation),
      -.45*slide-3.6*clamp((tilt-26)/11)*clamp((50-bend)/20),-.89*slide-supination).multiplyScalar(.001).applyQuaternion(forearm).add(elbow.position);
    this.ulna.makeRotationFromQuaternion(forearm).setPosition(offset).premultiply(this.root);

    // With the radial head seated on its new axial bearing, aim the
    // styloid back towards the original wrist axis.
    u.copy(this.distal).sub(this.pivot).applyQuaternion(forearm).normalize();
    v.copy(this.distal).applyQuaternion(forearm).sub(this.pivotArm).normalize();
    this.alignment.setFromUnitVectors(u,v);
    orientation.copy(this.alignment).multiply(forearm).multiply(tmp.setFromAxisAngle(this.axis,spin));
    const ramp=clamp((bend-50)/76);
    const mid=clamp((bend+1)/26)*clamp((110-bend)/40);
    const approach=clamp((115-bend)/28);
    // The asymmetric capitulum and radial rim need different clearance
    // in extension and when crossing under the humerus. Use continuous
    // weights in joint space, independent of playback and exercise ID.
    let gap=this.shallow ? (sign<0 ? .65 : 1.65) : (sign<0 ? 2.3 : 2.9);
    if (this.shallow) {
      gap+=3.5*clamp((-tilt-8)/14)*clamp((bend+5)/20)+.8*mid;
      if (sign>0) gap+=1.6*clamp((-tilt-8)/8)*clamp((25-bend)/12);
      if (sign<0) gap+=1.25*clamp((-tilt-3)/5)*clamp((turn-30)/10)*clamp((28-bend)/10);
      gap-=1.45*clamp((tilt+2)/6)*clamp((50-bend)/18);
    } else gap+=.75*mid-2.5*extend-.8*clamp((16-bend)/16)
      -1.05*pronation*clamp((26-bend)/14);
    const travel=ramp*4.2+fold*4.6-1.5+gap*approach;
    this.correction.set(sign*(1.4*supination+.6*pronation),-.85*travel,.6*supination-.52*travel)
      .multiplyScalar(.001).applyQuaternion(forearm);
    offset.copy(this.pivot).applyQuaternion(orientation).negate().add(this.pivotArm).add(elbow.position).add(this.correction);
    this.radius.makeRotationFromQuaternion(orientation).setPosition(offset).premultiply(this.root);
  }
}
