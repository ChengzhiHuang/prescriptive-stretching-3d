import { BufferGeometry, Matrix4, MathUtils, Vector3 } from 'three';
import { interlaceFinger } from './InterlacedHands';

const ramp = MathUtils.smoothstep;
const lengths = [.027, .024, .025];
const turns = [1.12, 1.21, .77];

/** Integrate the three bending segments along the digit's neutral axis.
 * The radial offset maintains thickness on both sides of a knuckle. */
export function curlFinger(p: Vector3, amount: number, inward: number, n?: Vector3, freeRelease = false): Vector3 {
  if (amount <= 0 || p.y > -.025) return p;
  // At half grip the finger pads follow a small cylindrical support.
  // Keep the palm anchored while the distal joints wrap the leading edge.
  const close = inward > 0 && !freeRelease ? 1 - ramp(amount, .05, .55) * (1 - ramp(amount, .55, .72)) : 1;
  const before = close < 1 ? p.x * inward : 0, along = -p.y - .05;
  const thumb = ramp(p.z, .032, .052) * ramp(inward * p.x, -.008, .006);
  if (thumb > 0) {
    const t = (1.45 * close - .45) * amount * thumb * ramp(-p.y,.025,.065);
    p.x += inward * .010 * t;
    p.y += .007 * t;
    p.z -= .014 * t;
  }
  const distance = -p.y - .050;
  if (distance <= 0 || thumb === 1) return p;
  const scale = 1 - .17 * ramp(-p.z,.016,.041);
  const depth = p.x * inward + .016;
  const bend = amount * (1 - thumb);
  if (bend < 1e-5) return p;
  let d = distance, x = -.016, y = -.05, theta = 0;
  for (let i = 0; i < 3 && d > 0; i++) {
    const len = lengths[i] * scale;
    const k = turns[i] * bend / len;
    const next = theta + k * Math.min(d,len);
    x += (Math.cos(theta) - Math.cos(next)) / k;
    y += (Math.sin(theta) - Math.sin(next)) / k;
    theta = next;
    d -= len;
  }
  const a = Math.cos(theta), b = Math.sin(theta);
  if (n) n.set(n.x*a - inward*n.y*b, inward*n.x*b + n.y*a, n.z);
  x += depth*a + Math.max(d,0)*b;
  y += depth*b - Math.max(d,0)*a;
  if (close < 1) {
    const r = .022 - before, angle = along/.022;
    const wrap = (1-close) * (1-thumb);
    x += (before + amount*r*(1-Math.cos(angle)) - x)*wrap;
    y += (-(.05+along) + amount*(along-r*Math.sin(angle)) - y)*wrap;
  }
  return p.set(inward*x, y, p.z);
}

export class HandSurface {
  private amount = 0;
  private interlace = false;
  private freeRelease = false;
  private readonly samples: { index: number; open: Vector3; normal: Vector3 }[] = [];
  private readonly pos = new Vector3();
  private readonly dir = new Vector3();
  private readonly bind: Matrix4;
  private readonly spans: { start:number; count:number }[] = [];

  constructor(private geometry: BufferGeometry, joint: number, inverseBind: Matrix4, private inward: number,
              private readonly mapInterlace?: (p:Vector3, side:number, normal:Vector3, index:number) => Vector3) {
    const { position, normal, skinIndex, skinWeight } = geometry.attributes;
    this.bind = inverseBind.clone().invert();
    for (let i = 0; i < position.count; i++) {
      if (skinIndex.getX(i) !== joint || skinWeight.getX(i) < .75) continue;
      const open = new Vector3().fromBufferAttribute(position,i).applyMatrix4(inverseBind);
      if (open.y > -.025 && !mapInterlace) continue;
      this.samples.push({ index:i, open, normal:new Vector3().fromBufferAttribute(normal,i).transformDirection(inverseBind) });
      const span = this.spans.at(-1);
      if (span && 3*i < span.start + span.count + 72) span.count = 3*i+3-span.start;
      else this.spans.push({start:i*3,count:3});
    }
  }

  setAmount(amount: number, freeRelease = false, interlace = false): void {
    if (amount === this.amount && freeRelease === this.freeRelease && this.interlace === interlace) return;
    this.interlace = interlace;
    this.amount = amount;
    this.freeRelease = freeRelease;
    const { position, normal } = this.geometry.attributes;
    for (const v of this.samples) {
      const n = this.dir.copy(v.normal);
      const p = this.pos.copy(v.open);
      if (interlace) (this.mapInterlace ?? interlaceFinger)(p, this.inward, n, v.index);
      else curlFinger(p, amount, this.inward, n, freeRelease);
      p.applyMatrix4(this.bind);
      position.setXYZ(v.index, p.x, p.y, p.z);
      n.transformDirection(this.bind);
      normal.setXYZ(v.index, n.x, n.y, n.z);
    }
    for (const attr of [position,normal]) {
      if ('addUpdateRange' in attr) for (const span of this.spans) {
        if (!attr.updateRanges.some(r => r.start === span.start && r.count === span.count))
          attr.addUpdateRange(span.start,span.count);
      }
      attr.needsUpdate = true;
    }
  }
}

/** Project the actual curled hand surfaces onto a common plane. Advance the
 * supporting hand along the contact normal just far enough to clear the
 * working hand. Bins restrict the sweep to neighbouring projections. */
export class PalmContact {
  private readonly p = new Vector3();
  private readonly axis = new Vector3();
  private readonly v = new Vector3();
  private readonly u = new Vector3();
  private readonly transform = new Matrix4();
  private readonly bins = new Int32Array(64 * 64);
  private samples = new Float32Array(0);
  private links = new Int32Array(0);

  /** Nearest-point sweep over the patella / olecranon. The support
   * normal comes from the authored approach, so the off hand can slide. */
  brace(wrist: Matrix4, joint: Matrix4, geometry: BufferGeometry, inv: Matrix4, right: boolean, knee: boolean) {
    const {axis,p,u,transform} = this;
    u.setFromMatrixPosition(joint);
    axis.set(0,-.065,.005).applyMatrix4(wrist).sub(u);
    const distance = axis.length();
    if (distance > .097 || distance < .006) return;
    const runs = geometry.userData.contacts?.[right?'wristR':'wristL'];
    if (!runs) return;
    axis.divideScalar(distance);
    transform.multiplyMatrices(wrist,inv);
    const radius = knee ? .066 : .042;
    let push=0;
    for (let k=0; k<runs.length; k+=2) {
      for (let i=runs[k]; i<runs[k+1]; i++) {
        p.fromBufferAttribute(geometry.attributes.position,i).applyMatrix4(transform).sub(u);
        const d = axis.dot(p);
        const side = p.lengthSq()-d*d;
        if (side < radius*radius) {
          const depth=Math.sqrt(radius*radius-side)-d;
          push=Math.max(push,depth*(1-ramp(side,.87*radius*radius,radius*radius)));
        }
      }
    }
    if (push < .0001) return;
    return axis.multiplyScalar(Math.min(push,.055)*(1-ramp(distance,.073,.097)));
  }

  resolve(r: Matrix4, l: Matrix4, geometry: BufferGeometry, right: Matrix4, left: Matrix4): Vector3 | undefined {
    const {axis, u, v, p, bins, transform} = this;
    const center = v.set(0,-.065,.005).applyMatrix4(r);
    axis.set(0,-.065,.005).applyMatrix4(l).sub(center);
    const distance = axis.length();
    if (distance >= .144 || distance < .001) return;
    axis.divideScalar(distance);
    const zero = center.clone();
    u.set(0,1,0);
    if (Math.abs(axis.y) > .9) u.set(1,0,0);
    v.crossVectors(axis,u).normalize();
    u.crossVectors(v,axis);
    const { wristR, wristL } = geometry.userData.contacts ?? {};
    if (!wristR || !wristL) return;
    const pos = geometry.attributes.position;
    if (!this.links.length) {
      let size = 0;
      for (let j=0;j<wristR.length;j+=2) size+=wristR[j+1]-wristR[j];
      this.links = new Int32Array(size);
      this.samples = new Float32Array(3*size);
    }
    const {samples,links} = this;
    bins.fill(-1);
    let count=0, push=0;
    for (const runs of [wristR,wristL]) {
      transform.multiplyMatrices(runs===wristR?r:l, runs===wristR?right:left);
      for (let k=0;k<runs.length;k+=2) {
        for(let i=runs[k];i<runs[k+1];i++) {
          p.fromBufferAttribute(pos,i).applyMatrix4(transform).sub(zero);
          const x=u.dot(p), y=v.dot(p), d=axis.dot(p);
          const cell = Math.floor(x/.008)+32 + 64*(Math.floor(y/.008)+32);
          if (runs===wristR) {
            samples[3*count]=x; samples[3*count+1]=y; samples[3*count+2]=d;
            links[count]=bins[cell]; bins[cell]=count++;
          } else {
            for(let j=cell-64;j<=cell+64;j+=64) for (let b=j-1;b<=j+1;b++) {
              for(let h=bins[b];h>=0;h=links[h]) {
                const gap=samples[3*h+2]-d+.002;
                if (gap <= push) continue;
                const r2=(x-samples[3*h])**2+(y-samples[3*h+1])**2;
                if (r2 < 64e-6) push=Math.max(push,gap*(1-ramp(r2,12e-6,64e-6)));
              }
            }
          }
        }
      }
    }
    if (push <= .0001) return;
    return axis.multiplyScalar(Math.min(push,.060)*(1-ramp(distance,.108,.144)));
  }
}
