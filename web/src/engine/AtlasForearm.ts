import { Bone, Quaternion, Vector3 } from 'three';

export function atlasForearm(side: 'R'|'L', bones: Bone[]) {
  const head = bones.findIndex(b=>b.name==='elbow'+side);
  const fixed = bones.findIndex(b=>b.name==='ulna'+side);
  const radius=bones[head], ulna=bones[fixed];
  const guide=new Bone();
  guide.name='atlasRadius'+side;
  const sign=side==='R'?-1:1;
  bones[head]=guide;
  const pivot=new Vector3(sign*.019,-.004,.001);
  const end=new Vector3(sign*.005,-.246,.009);
  const a=new Vector3(), b=new Vector3(), direction=new Vector3();
  const turn=new Quaternion(), rotation=new Quaternion();
  const base=new Vector3(), arc=new Quaternion();
  return ()=>{
    // Pronation carries the distal radius around the ulna. At the elbow the
    // radial head spins about itself, never about the centre of the whole limb.
    a.copy(pivot).applyMatrix4(ulna.matrixWorld);
    b.copy(end).applyMatrix4(radius.matrixWorld);
    rotation.setFromRotationMatrix(ulna.matrixWorld).slerp(turn.setFromRotationMatrix(radius.matrixWorld), .57);
    direction.copy(end).sub(pivot).normalize().applyQuaternion(rotation);
    arc.setFromUnitVectors(direction,b.sub(a).normalize());
    rotation.premultiply(arc);
    guide.matrixWorld.makeRotationFromQuaternion(rotation).setPosition(a.sub(base.copy(pivot).applyQuaternion(rotation)));
  };
}
