import { Bone, BufferAttribute, BufferGeometry, MathUtils, Matrix4, Skeleton, Vector3 } from 'three';

type Cluster = { bone: Bone; runs: number[]; reach: number; offset: number; thigh: boolean; palm: boolean };
const ramp = MathUtils.smoothstep;

/** Sparse posed-space skin contacts. These share the fold attribute so that
 * rendering, picking and offline mesh tests see the same constrained surface. */
export class SkinContacts {
  private readonly undo: number[] = [];
  private readonly clusters: Cluster[] = [];
  private readonly kneeZones = new Map<Bone, number[]>();
  private readonly center = new Vector3();
  private readonly point = new Vector3();
  private readonly base = new Vector3();
  private readonly temp = new Vector3();
  private readonly skull = new Matrix4();
  private readonly chest = new Matrix4();
  private readonly belly = new Matrix4();

  constructor(private readonly geometry: BufferGeometry, private readonly joints: Record<string, Bone>) {
    const contacts: Record<string, number[]> = geometry.userData.contacts ?? {};
    for (const [name,runs] of Object.entries(contacts)) {
      const thigh = name.startsWith('hip'), palm = name.startsWith('wrist');
      const offset = thigh ? -.243 : palm ? -.064 : name.startsWith('elbow') ? -.13 : -.18;
      this.clusters.push({ bone:joints[name], runs, thigh, palm, offset, reach:thigh ? .183 : palm ? .1 : .18 });
    }
  }

  // Restore the cached result of stationary folds before solving new contacts.
  reset(delta: BufferAttribute): boolean {
    const { undo } = this;
    if (!undo.length) return false;
    // Adjacent contacts can share vertices. Unwind in reverse order.
    for (let k = undo.length - 4; k >= 0; k -= 4) {
      delta.setXYZ(undo[k], undo[k+1], undo[k+2], undo[k+3]);
      delta.addUpdateRange(3*undo[k], 3);
    }
    undo.length = 0;
    return true;
  }

  resolve(read: (i: number, out: Vector3) => Vector3, delta: BufferAttribute, skeleton: Skeleton, interlace: boolean) {
    const { center, base, point, temp, skull, chest, belly, joints, undo } = this;
    const pos = this.geometry.attributes.position;
    const head = joints.head.matrixWorld, thorax = joints.thoracic.matrixWorld, abdomen = joints.lumbar.matrixWorld;
    skull.copy(head).invert();
    chest.copy(thorax).invert();
    belly.copy(abdomen).invert();
    for (const {bone, runs, offset, reach, thigh, palm} of this.clusters) {
      center.set(0,offset,0).applyMatrix4(bone.matrixWorld);
      const scalp = !thigh && temp.copy(center).applyMatrix4(skull).distanceToSquared(
        point.set(0,.055,.01)) < (reach+.119)**2;
      const ribs = !palm && !thigh && temp.copy(center).applyMatrix4(chest)
        .distanceToSquared(point.set(0,.109,.05)) < (reach+.185)**2;
      const waist = !palm && temp.copy(center).applyMatrix4(belly)
        .distanceToSquared(point.set(0,.085,.059)) < (reach+.146)**2;
      if (!scalp && !ribs && !waist) continue;
      // A high lateral wrist supports the skull with the finger pads.
      // When the heel of the hand settles behind the neck, allow it to
      // follow the narrower occipital curve instead.
      const napeSupport = palm && scalp ? 1 - ramp(Math.abs(
        temp.setFromMatrixPosition(bone.matrixWorld).applyMatrix4(skull).x), .068, .092) : 0;
      // Retain a layer of compliant forearm tissue against the skull.
      // A near-rigid projection here can invert the distal forearm.
      const stiffness = bone.name.startsWith('elbow') ? .89 : .98;
      for (let k = 0; k < runs.length; k += 2) {
        for (let i = runs[k]; i < runs[k+1]; i++) {
          read(i,base);
          const x = delta.getX(i), y = delta.getY(i), z = delta.getZ(i);
          base.x += x; base.y += y; base.z += z;
          point.copy(base);
          if (scalp) {
            temp.copy(point).applyMatrix4(skull);
            // Crown and jaw have different radii. A round cap alone cuts
            // through the temples when the forearm wraps around the head.
            const h = Math.max(0, temp.y-.067);
            const jaw = 1-ramp(temp.y,-.068,.028);
            const dz = .008 + .012*jaw;
            // At the nape the skull narrows above the jaw. Taper the palm
            // contact gradually, preserving the occipital and temple support.
            const nape = napeSupport ? napeSupport * ramp(-temp.z,.018,.043) * ramp(temp.y,-.07,-.005)
              * (1-ramp(temp.y,.012,.061)) : 0;
            // Allow both palms to settle slightly against the occipital curve.
            const pad = interlace && palm ? .0024 : 0;
            const rx = .078 - .018*jaw - .005*nape - pad;
            const rz = .088 - .017*jaw - .005*nape - pad;
            const r = Math.sqrt((temp.x/rx)**2 + (h/.102)**2.26 + ((temp.z-dz)/rz)**2);
            if (r < 1 && r > 1e-4) {
              const gain = Math.min(.49, stiffness*(1/r-1)) * ramp(temp.y,-.105,-.052);
              temp.set(temp.x*(1+gain),temp.y+h*gain,temp.z+(temp.z-dz)*gain);
              point.copy(temp).applyMatrix4(head);
            }
          }
          if (ribs || waist) {
            const height = pos.getY(i);
            const fade = thigh ? ramp(height,.52,.595)*(1-ramp(height,.70,.775))
              : ramp(height,.865,.94)*(1-ramp(height,1.19,1.32));
            if (ribs) this.project(point, chest, thorax, .05,.127,.086,.0,.18,fade);
            if (waist) {
              const t = this.project(point, belly, abdomen, .06,.119,.08,.047,.119,fade);
              // The lower rib margin extends past the two rounded ends
              // of the chest and waist proxies. Carry the elbow pad over
              // this transition, allowing room for full inhalation.
              if (!thigh && height > 1.06 && height < 1.22) {
                const front = ramp(t.z, .05, .085) * ramp(t.y, .06, .115) * (1 - ramp(t.y, .165, .211));
                const pad = .7 * front * ramp(height, 1.06, 1.12) * (1 - ramp(height, 1.178, 1.22));
                if (pad) this.project(point, belly, abdomen, .06, .119 * 1.18, .08 * 1.18, .047, .119, pad);
              }
            }
          }
          if (point.equals(base)) continue;
          undo.push(i,x,y,z);
          point.sub(base);
          delta.setXYZ(i, x+point.x, y+point.y, z+point.z);
        }
      }
    }
    if (!interlace) this.supportingPalm(read, delta);
    for (const side of ['R','L']) {
      const joint = joints['knee'+side];
      const {x,z} = joint.quaternion;
      const pressure = ramp(2*(x*x + z*z)-1, .39, .57);
      if (pressure) this.kneeContact(joint, pressure, read, delta, skeleton);
    }
    for (let i=0; i<undo.length; i+=4) delta.addUpdateRange(3*undo[i],3);
    return undo.length > 0;
  }

  // When one hand guides the other, the little-finger edge rolls across
  // the opposite fingers. The rigid palm separator leaves a small gap
  // here as the nearest digit changes. Follow it with the compliant pad
  // only, leaving the wrist transforms and individual fingers intact.
  private supportingPalm(read: (i: number, out: Vector3) => Vector3, delta: BufferAttribute) {
    const { center, temp, point, joints, undo } = this;
    const runs: number[] | undefined = this.geometry.userData.contacts?.wristL;
    if (!runs) return;
    center.set(.006, -.096, -.046).applyMatrix4(joints.wristL.matrixWorld);
    temp.set(-.008, -.117, .003).applyMatrix4(joints.wristR.matrixWorld).sub(center);
    const d2 = temp.lengthSq();
    if (d2 <= .0035 ** 2 || d2 >= .008 ** 2) return;
    const d = Math.sqrt(d2);
    const load = ramp(d, .0035, .005) * (1 - ramp(d, .006, .008));
    temp.multiplyScalar(.0007 * load / d);
    for (let k = 0; k < runs.length; k += 2) {
      for (let i = runs[k]; i < runs[k + 1]; i++) {
        const x = delta.getX(i), y = delta.getY(i), z = delta.getZ(i);
        read(i, point);
        point.x += x; point.y += y; point.z += z;
        const w = 1 - ramp(point.distanceToSquared(center), .004 ** 2, .022 ** 2);
        if (!w) continue;
        undo.push(i, x, y, z);
        delta.setXYZ(i, x + w * temp.x, y + w * temp.y, z + w * temp.z);
      }
    }
  }

  // Deep flexion brings the calf and distal hamstrings together well
  // outside the knee crease. Work in the plane halfway between the two
  // shafts. Preserve the bony front, the foot support and the joint angles.
  private kneeContact(knee: Bone, pressure: number, read: (i: number, out: Vector3) => Vector3, delta: BufferAttribute, skeleton: Skeleton) {
    const { center, point, temp, base, undo } = this;
    const hip = knee.parent!;
    let zone = this.kneeZones.get(knee);
    if (!zone) {
      zone = [];
      const { position: pos, skinIndex, skinWeight } = this.geometry.attributes;
      const { bones, boneInverses } = skeleton;
      const height = -boneInverses[bones.indexOf(knee)].elements[13];
      for (let i=0; i<pos.count; i++) {
        const d = pos.getY(i)-height;
        if (pos.getX(i)*hip.position.x > 0 && Math.abs(d)<.35 && pos.getZ(i)<.008) {
          let slot = 0;
          for (let s=1; s<4; s++) if (skinWeight.getComponent(i,s)>skinWeight.getComponent(i,slot)) slot=s;
          const owner = bones[skinIndex.getComponent(i,slot)];
          if (owner === knee || owner === hip || owner.name.startsWith('kneeFold')) zone.push(i,d);
        }
      }
      this.kneeZones.set(knee,zone);
    }
    center.setFromMatrixPosition(knee.matrixWorld);
    const normal = temp.set(0,1,0).transformDirection(hip.matrixWorld);
    const lower = point.set(0,-1,0).transformDirection(knee.matrixWorld);
    const axis = base.addVectors(normal,lower).normalize();
    normal.sub(lower).normalize();
    for (let k=0; k<zone.length; k+=2) {
      const id = zone[k], d = zone[k+1];
      const x = delta.getX(id), y = delta.getY(id), z = delta.getZ(id);
      read(id,point).sub(center);
      point.x+=x; point.y+=y; point.z+=z;
      const h = point.dot(axis);
      const s = Math.sign(d);
      // Allow the thigh 4 mm more space. Interpolate monotonically
      // across the centre so the contact plane never welds the crease.
      const u = point.dot(normal)+.004;
      const depth = .002 + .012*Math.max(0,.2-Math.abs(d)) - s*u;
      const near = 1-ramp(Math.abs(d),.034,.091);
      const goal = near*(.13*d-u) + (1-near)*s*Math.max(0,depth);
      const fade = ramp(h,-.012,.024) * (1-ramp(Math.abs(d),.27,.35));
      if (!fade || !goal) continue;
      const shift = pressure*fade*goal;
      undo.push(id,x,y,z);
      delta.setXYZ(id, x+shift*normal.x,y+shift*normal.y,z+shift*normal.z);
    }
  }

  private project(p: Vector3, inv: Matrix4, frame: Matrix4, z: number, rx: number, rz: number,
    low: number, high: number, fade: number) {
    const t = this.temp.copy(p).applyMatrix4(inv);
    const dy = t.y - MathUtils.clamp(t.y,low,high);
    const r = Math.sqrt((t.x/rx)**2 + (dy/.085)**2 + ((t.z-z)/rz)**2);
    if (r >= 1 || r < 1e-4) return t;
    // Preserve a small compliant layer at contact. A bounded displacement
    // avoids a hard crease if the authored pose pushes past the proxy.
    const gain = fade*.25*Math.tanh(3.6*(1-r));
    t.set(t.x*(1+gain),t.y+dy*gain,t.z+(t.z-z)*gain);
    p.copy(t).applyMatrix4(frame);
    return t;
  }
}
