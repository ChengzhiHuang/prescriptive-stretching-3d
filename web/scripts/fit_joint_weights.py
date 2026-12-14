"""Redistribute skin weights on the connected surface, in metres at bind pose."""
import heapq
import math

from fit_torso import smoothstep
from human_glb import edit_skin


def joint_patch(point, owner):
    x, y, z = point
    side = abs(x)
    # Taper through the deltoid cap and the upper ribs on both sides of the axilla.
    if 1.18 < y < 1.48 and side > .055 and owner.startswith(('shoulder', 'clavicle', 'thoracic', 'neck')):
        blend = smoothstep(.055, .105, side) * smoothstep(1.18, 1.265, y)
        # The superior deltoid rolls into view from behind when the arm rises.
        cap = smoothstep(1.36, 1.425, y) * smoothstep(.095, .15, side)
        return .046 + .013 * cap, blend * (1 - smoothstep(1.45, 1.48, y))
    # Blend the flexion creases into the neighbouring limb segments.
    if owner.startswith(('shoulder', 'elbow')) and abs(y - 1.116) < .115:
        return .034, (1 - smoothstep(.065, .115, abs(y - 1.116))) * smoothstep(.005, .034, z)
    if owner.startswith(('pelvis', 'hip', 'lumbar')) and abs(y - .885) < .13:
        return .043, (1 - smoothstep(.067, .13, abs(y - .885))) * smoothstep(.012, .05, side) * smoothstep(.02, .075, z)
    if owner.startswith(('hip', 'knee')) and abs(y - .465) < .11:
        return .036, (1 - smoothstep(.060, .11, abs(y - .465))) * (1 - smoothstep(-.025, .025, z))
    return 0, 0


def surface_graph(points, indices):
    neighbors = [{} for _ in points]
    areas = [0.] * len(points)
    for a, b, c in zip(indices[::3], indices[1::3], indices[2::3]):
        lengths = []
        for i, j in ((a,b), (b,c), (c,a)):
            length = math.dist(points[i], points[j])
            neighbors[i][j] = neighbors[j][i] = length
            lengths.append(length)
        semiperimeter = sum(lengths) / 2
        area = math.sqrt(max(0, semiperimeter * math.prod(semiperimeter - v for v in lengths)))
        for i in (a,b,c):
            areas[i] += area / 3
    return neighbors, areas


def smooth_weights(start, sigma, neighbors, areas, original):
    # Area weighting avoids a bias toward densely tessellated folds. Distances
    # follow triangle edges so an adjacent limb cannot leak into the stencil.
    distances = {start: 0.}
    queue = [(0., start)]
    weights = {}
    total = 0.
    while queue:
        dist, i = heapq.heappop(queue)
        if dist != distances[i]:
            continue
        mass = areas[i] * math.exp(-.5 * (dist / sigma) ** 2)
        total += mass
        for joint, influence in original[i].items():
            weights[joint] = weights.get(joint, 0.) + mass * influence
        for j, length in neighbors[i].items():
            candidate = dist + length
            if candidate <= 3 * sigma and candidate < distances.get(j, math.inf):
                distances[j] = candidate
                heapq.heappush(queue, (candidate, j))
    return {joint: value / total for joint, value in weights.items()}


def fit_joint_weights(path):
    with edit_skin(path) as (primitive, names, read, write, _):
        attr = primitive['attributes']
        points = read(attr['POSITION'])
        joint_ids = read(attr['JOINTS_0'])
        values = read(attr['WEIGHTS_0'])
        original = [{j:w for j,w in zip(js,ws) if w} for js,ws in zip(joint_ids,values)]
        neighbors, areas = surface_graph(points, [i for i, in read(primitive['indices'])])
        for i, point in enumerate(points):
            source = original[i]
            sigma, blend = joint_patch(point, names[max(source, key=source.get)])
            x, y, z = point
            side = 'R' if x < 0 else 'L'
            # A tiny influence from the opposite foot in the source can
            # invert the toe web when the legs separate. Never transfer
            # across the midline below the ankle. Broaden the transition
            # behind the malleoli for strong plantar flexion.
            if y < .14 and abs(x) > .02:
                ankle = names.index('ankle' + side)
                shin = names.index('knee' + side)
                heel = (1-smoothstep(-.018,.018,z)) * (1-smoothstep(.034,.067,abs(y-.063)))
                foot = 1-smoothstep(.012,.123,y)
                influence = source.get(ankle,0)
                if y < .045 and z > .085:
                    influence = 1
                elif not heel:
                    continue
                weight = heel*foot+(1-heel)*influence
                joint_ids[i] = [ankle,shin,0,0] if weight >= .5 else [shin,ankle,0,0]
                values[i] = [max(weight,1-weight), min(weight,1-weight),0.,0.]
                continue
            hip = names.index('hip' + side)
            # Give the flexing thigh some ownership of the anterior inguinal
            # crease. Fade across the midline and into the seated support area.
            crease = (.20 * smoothstep(.005, .065, abs(x)) * smoothstep(-.015, .08, z)
                      * (1 - smoothstep(.055, .18, abs(y - .865))))
            if not blend and not (crease and hip in source):
                continue
            merged = dict(source)
            if blend:
                mean = smooth_weights(i, sigma, neighbors, areas, original)
                merged = {j: (1-blend)*source.get(j,0) + blend*mean.get(j,0) for j in source.keys() | mean.keys()}
                for j in merged:
                    if names[j].endswith(('L','R')) and not names[j].endswith(side):
                        merged[j] = source.get(j,0)
            if crease and hip in merged:
                share = crease * merged[hip]
                merged = {j: value * (1-share) for j, value in merged.items()}
                merged[hip] += share
            top = sorted(merged, key=merged.get, reverse=True)[:4]
            total = sum(merged[j] for j in top)
            joint_ids[i] = top + [0] * (4-len(top))
            values[i] = [merged[j]/total for j in top] + [0.] * (4-len(top))
        write(attr['JOINTS_0'], joint_ids)
        write(attr['WEIGHTS_0'], values)
