"""Bake secondary four-weight skinning streams without changing the GLB armature.

Only add secondary influences in the browser where the swing/twist drivers
exist. The original 20-bone bind remains editable in an ordinary glTF viewer.
"""
from fit_torso import smoothstep as ramp

def joint_blends(points, owners, names, bones, weights):
    result = {}
    for i, ((x,y,z), owner, ids, factors) in enumerate(zip(points, owners, bones, weights)):
        side = 'R' if x < 0 else 'L'
        layer, strength = '', 0
        w = {names[j]:v for j,v in zip(ids,factors) if v}
        if owner.startswith(('shoulder', 'elbow')) and abs(y-1.116) < .065:
            # Keep the olecranon and forearm/table support surface pinned.
            strength = (.24*ramp(-.026,.008,z) + .69*ramp(0,.022,-z)*ramp(1.1,1.14,y)) * (1-ramp(.012,.065,abs(y-1.116)))
            layer = 'elbowFold'
        elif owner == 'elbow'+side and .86 < y < 1.05:
            strength = .255 * ramp(.86,.943,y)*(1-ramp(.985,1.05,y))
            layer = 'ulna'
        elif owner.startswith(('hip', 'knee')) and abs(y-.465)<.068:
            strength = .25 * ramp(-.03,.005,-z)*(1-ramp(.016,.068,abs(y-.465)))
            layer = 'kneeFold'
        elif owner.startswith(('hip','pelvis')) and abs(y-.895)<.17:
            blend = min(1,4*w.get('hip'+side,0)*w.get('pelvis',0))
            strength = .33*blend*ramp(.008,.085,abs(x))*(1-ramp(.046,.17,abs(y-.895)))
            layer = 'hipFold'
        if round(strength*255) and factors[3] < .02:
            result.setdefault(layer+side,[]).extend((i, round(255*strength)))
    return result


def contact_clusters(points, owners):
    """Bone-local broad phase. Store contiguous vertex runs, not per-pose
    indices. Nearby hands can contain thousands of vertices on this mesh."""
    groups = {}
    for i, ((x, y, z), owner) in enumerate(zip(points, owners)):
        if owner.startswith(('shoulder','elbow','wrist')) and y < 1.32:
            pass
        elif owner.startswith('hip') and .52 < y < .775:
            pass
        else:
            continue
        runs = groups.setdefault(owner, [])
        if runs and runs[-1] == i:
            runs[-1] += 1
        else:
            runs.extend([i, i+1])
    return groups
