import { Bone, BufferAttribute, BufferGeometry, MathUtils, Matrix4, Quaternion, Vector3 } from 'three';

const { smoothstep } = MathUtils;

/**
 * Atlas-only guide. Both layers use the same scapular rotation, pivoting
 * about the solved glenohumeral centre. Correct the inferior angle instead
 * of adding the entire rotation of the blade to clavicle elevation.
 */
export function atlasShoulder(
  side: 'L' | 'R', bones: Bone[], inverses: Matrix4[], geometry: BufferGeometry,
  latissimus?: [number, number][], parts?: AtlasPart[],
) {
  const sign = side === 'R' ? -1 : 1;
  const bladeIndex = bones.findIndex(b => b.name === 'scapula' + side);
  const armIndex = bones.findIndex(b => b.name === 'shoulder' + side);
  const trunkIndex = bones.findIndex(b => b.name === 'thoracic');
  const blade = bones[bladeIndex], arm = bones[armIndex], trunk = bones[trunkIndex];
  const guide = new Bone();
  guide.name = 'atlasScapula' + side;
  bones[bladeIndex] = guide;
  const centre = new Vector3(), inferior = new Vector3(), contact = new Vector3();
  const arc = new Quaternion(), rotation = new Quaternion(), identity = new Quaternion();
  const local = new Matrix4();
  // LOD simplification need not give the two sides the same vertex count.
  const ranges = parts?.filter(part => part[3] === 'latissimus dorsi muscle.' + side.toLowerCase())
    .map(([start, count]): [number, number] => [start, count]);
  const fold = latissimus && posteriorFold(sign, ranges?.length ? ranges : latissimus,
    trunkIndex, armIndex, bones, inverses, geometry);
  const cuff = latissimus && bladeMuscles(sign, bladeIndex, bones, inverses, geometry, parts);

  return () => {
    const { x, y, z, w } = arm.quaternion;
    const elevation = smoothstep(2 * (x * x + z * z) - 1, -.15, .90);
    if (!elevation) guide.matrixWorld.copy(blade.matrixWorld);
    else {
      local.copy(trunk.matrixWorld).invert().multiply(blade.matrixWorld);
      centre.setFromMatrixPosition(local);
      rotation.setFromRotationMatrix(local);
      // Inferior angle relative to the glenoid in the registered bind pose.
      // The rib contact changes its direction while preserving blade length.
      inferior.set(-sign * .084, -.121, -.091).applyQuaternion(rotation).normalize();
      contact.set(sign * .132, .125, -.046).sub(centre).normalize();
      arc.setFromUnitVectors(inferior, contact).slerp(identity, 1 - elevation);
      local.makeRotationFromQuaternion(rotation.premultiply(arc)).setPosition(centre);
      guide.matrixWorld.multiplyMatrices(trunk.matrixWorld, local);
    }
    // Forward component of the upper arm in its shoulder-girdle frame.
    // A hand reaching the head and an overhead reach can have the same lift.
    const forward = smoothstep(-2 * (x * w + y * z), .40, .54);
    fold?.(elevation, centre, forward);
    cuff?.(elevation);
  };
}

type AtlasPart = [number, number, string, string];

// Scapular gliding differs on each face of the blade. The subscapularis
// follows the costal face, infraspinatus and teres minor the posterior face.
// Split the scapular weight only, leaving the humeral tendon on the arm.
// Local offsets are measured in the registered atlas, not joint angles.
function bladeMuscles(sign: number, blade: number, bones: Bone[], inverses: Matrix4[],
                      geometry: BufferGeometry, parts?: AtlasPart[]) {
  if (!parts) return;
  const { position, skinIndex, skinWeight } = geometry.attributes;
  const suffix = sign < 0 ? '.r' : '.l';
  const guides = [
    ['subscapularis', .023, -.003, .014],
    ['teres minor', .007, .001, -.003],
    ['teres major', .013, -.004, .003],
    ['infraspinatus', .005, .003, -.007],
    ['trapezius', .005, .008, -.009],
    ['deltoid', .006, .009, -.006],
  ] as const;
  const wraps = guides.map(([key, x, y, z]) => {
    const helper = new Bone(), id = bones.length;
    helper.name = key + suffix;
    bones.push(helper);
    inverses.push(inverses[blade].clone());
    for (const [first, count, , name] of parts) {
      if (!name.endsWith(suffix) || !name.includes(key)) continue;
      for (let i = first; i < first + count; i++) {
        const slot = skinIndex.getX(i) === blade ? 0 : 1;
        if (skinIndex.getComponent(i, slot) !== blade) continue;
        if (key === 'deltoid') {
          // deltoidWrap already updates this slot as the arm lifts.
          skinIndex.setComponent(i, slot, id);
          continue;
        }
        const next = skinWeight.getZ(i) ? 3 : 2;
        if (skinWeight.getComponent(i, next)) continue;
        const lateral = position.getX(i) * sign;
        const factor = key === 'subscapularis' ? smoothstep(lateral, .080, .125)
          : key === 'trapezius' ? smoothstep(lateral, .075, .154) * smoothstep(position.getY(i), 1.37, 1.405)
          : smoothstep(lateral, .075, .118);
        const split = Math.round(skinWeight.array[i*4 + slot] * factor);
        if (!split) continue;
        skinIndex.setComponent(i, next, id);
        skinWeight.array[i*4 + slot] -= split;
        skinWeight.array[i*4 + next] = split;
      }
    }
    return (lift: number) => {
      helper.matrix.makeTranslation(sign * x * lift, y * lift, z * lift);
      helper.matrixWorld.multiplyMatrices(bones[blade].matrixWorld, helper.matrix);
    };
  });
  return (lift: number) => {
    for (const update of wraps) update(lift);
  };
}

// The latissimus fans out from the thoracolumbar fascia. Its upper fibres
// pass behind teres major before turning toward the front of the humerus.
// A single linear blend from ribs to humerus cuts through this arc.
function posteriorFold(
  sign: number, ranges: [number, number][], trunk: number, arm: number,
  bones: Bone[], inverses: Matrix4[], geometry: BufferGeometry,
) {
  const { position } = geometry.attributes;
  const indices = geometry.getAttribute('skinIndex') as BufferAttribute;
  const weights = geometry.getAttribute('skinWeight') as BufferAttribute;
  const ribs = bones[trunk];
  const lower = new Bone(), upper = new Bone();
  lower.name = sign < 0 ? 'latissimusLowerR' : 'latissimusLowerL';
  upper.name = sign < 0 ? 'latissimusUpperR' : 'latissimusUpperL';
  const base = bones.length;
  bones.push(lower, upper);
  inverses.push(inverses[trunk].clone(), inverses[trunk].clone());
  const samples: [number, number, number, number][] = [];
  let start = Infinity, end = 0;
  for (const [first, count] of ranges) {
    for (let i = first; i < first + count; i++) {
      const x = position.getX(i) * sign, y = position.getY(i);
      if (x <= .105 || y <= 1.196 || y >= 1.365 || weights.getZ(i)) continue;
      const j = indices.getX(i), k = indices.getY(i);
      if ((j !== trunk && j !== arm) || (k && k !== trunk && k !== arm)) continue;
      const w = j === arm ? weights.getX(i) : k === arm ? weights.getY(i) : 0;
      const influence = smoothstep(x, .105, .14) * smoothstep(y, 1.196, 1.274) * (1 - smoothstep(w, .54, .99));
      if (!influence) continue;
      indices.setZ(i, base);
      indices.setW(i, base + 1);
      const turn = smoothstep(x + .15 * (y - 1.298), .145, .181);
      samples.push([4 * i, weights.array[4 * i], influence, turn]);
      start = Math.min(start, 4 * i);
      end = Math.max(end, 4 * i + 4);
    }
  }
  let previous = -1;
  return (lift: number, centre: Vector3, forward: number) => {
    // The lower fold slides along the ribs. The upper fold travels with
    // the shoulder centre while the final tendon keeps its original bind.
    // In forward reach the posterior fold stays on the rib cage longer
    // and travels around, rather than through, the costal scapular surface.
    lift *= 1 - forward * (1 - lift);
    lower.matrix.makeTranslation(sign * (.015 * forward - .011) * lift,
      (.044 - .008 * forward) * lift, -(.020 + .010 * forward) * lift);
    upper.matrix.makeTranslation((centre.x - sign * (.177 - .014 * forward)) * lift,
      (centre.y - .15) * lift, (centre.z - .054 - .011 * forward) * lift);
    lower.matrixWorld.multiplyMatrices(ribs.matrixWorld, lower.matrix);
    upper.matrixWorld.multiplyMatrices(ribs.matrixWorld, upper.matrix);
    if (lift === previous) return;
    previous = lift;
    for (const [i, first, amount, turn] of samples) {
      const arc = Math.round(255 * lift * amount);
      const keep = Math.round(first * (255 - arc) / 255);
      const top = Math.round(turn * arc);
      weights.array[i] = keep;
      weights.array[i + 1] = 255 - arc - keep;
      weights.array[i + 2] = arc - top;
      weights.array[i + 3] = top;
    }
    if (end > start) {
      weights.addUpdateRange(start, end - start);
      weights.needsUpdate = true;
    }
  };
}
