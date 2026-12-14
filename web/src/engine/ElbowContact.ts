import { Bone, MathUtils, Matrix4, SkinnedMesh, Vector3 } from 'three';

const { smoothstep, degToRad } = MathUtils;
const START = Math.cos(degToRad(45));
const FULL = Math.cos(degToRad(36));

/** Separate upper-arm and forearm tissue in deep elbow flexion. Both patches use the same plane. No joint is moved. */
export class ElbowContact {
  private readonly last = new Matrix4();
  private readonly normal = new Vector3();
  private readonly axis = new Vector3();
  private readonly center = new Vector3();
  private readonly point = new Vector3();
  private engaged = false;

  constructor(private readonly elbow: Bone) {}

  private get pressure() {
    const { x, z } = this.elbow.quaternion;
    // A folded elbow presses the forearm against the upper arm in front
    // of the torso, behind it and overhead. Measure only the hinge angle.
    return smoothstep(2 * (x * x + z * z) - 1, START, FULL);
  }

  // The shoulder patch usually has no elbow weights. In a tight bend its
  // contact surface also depends on the distal joint.
  changed() {
    return (this.engaged || this.pressure > 0) && !this.last.equals(this.elbow.matrixWorld);
  }

  fit(mesh: SkinnedMesh, ids: number[], active: number, points: Float64Array) {
    const amount = this.pressure;
    this.engaged = amount > 0;
    if (!amount) return;
    const { elbow, center, axis, normal, point } = this;
    this.last.copy(elbow.matrixWorld);
    center.setFromMatrixPosition(elbow.matrixWorld);
    const upper = normal.set(0, 1, 0).transformDirection(elbow.parent!.matrixWorld);
    const lower = point.set(0, -1, 0).transformDirection(elbow.matrixWorld);
    axis.addVectors(upper, lower).normalize();
    normal.sub(lower).normalize();

    const { bones, boneInverses } = mesh.skeleton;
    const bindHeight = -boneInverses[bones.indexOf(elbow)].elements[13];
    const { position, skinWeight, skinIndex } = mesh.geometry.attributes;
    for (let i = 0; i < active; ++i) {
      const id = ids[i],
        distance = position.getY(id) - bindHeight;
      if (Math.abs(distance) > 0.215) continue;
      let slot = 0;
      for (let k = 1; k < 4; k++) {
        if (skinWeight.getComponent(id, k) > skinWeight.getComponent(id, slot)) slot = k;
      }
      const bone = bones[skinIndex.getComponent(id, slot)];
      if (
        bone !== elbow &&
        bone !== elbow.parent &&
        !bone.name.startsWith('elbowFold') &&
        !bone.name.startsWith('ulna')
      )
        continue;
      point.fromArray(points, 3 * i).sub(center);
      const h = point.dot(axis);
      const side = distance > 0 ? 1 : -1;
      // The upper arm is thicker. Offset the bisector by 5 mm and leave
      // a 2 mm compliant margin on each side. Preserve the crease itself.
      const depth = 0.002 - side * (point.dot(normal) + 0.005);
      // A hard max(depth, 0) produces a ridge where the forearm meets
      // the lateral upper arm. Ease into contact away from the elbow crease
      // with a quadratic transition, preserving at least the original clearance.
      const radius = .012 * smoothstep(distance, .075, .126);
      if (depth <= -radius) continue;
      const compression = depth >= radius ? depth : (depth + radius) ** 2 / (4 * radius);
      const fade =
        smoothstep(h, 0.022, 0.064) * (1 - smoothstep(h, 0.172, 0.208)) * smoothstep(Math.abs(distance), 0.018, 0.068);
      point
        .addScaledVector(normal, side * amount * fade * compression)
        .add(center)
        .toArray(points, 3 * i);
    }
  }
}
