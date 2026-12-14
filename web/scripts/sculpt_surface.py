"""Sculpt an unbroken athletic body on the fitted hm08 mesh.

The lofted head intentionally has no eyes, lips, ears, hair or facial relief.
Only the transition below the chin is sculpted here. Distances in metres.
"""
from math import exp

from fit_joint_weights import surface_graph
from fit_torso import smoothstep as fade, fitted_normals
from human_glb import edit_skin
from limb_weights import joint_blends, contact_clusters


def sculpt_head(point):
    x, y, z = point
    taper = exp(-((y - 1.476) / .019)**2) * fade(1.443, 1.466, y)
    return x * (1 - .072 * taper), y, z - .016 * taper * fade(.004, .059, z)


def landmarks(point, normal, bone):
    x, y, z = point
    a = abs(x)

    def oval(cx, cy, width, height):
        return exp(-((a - cx) / width)**2 - ((y - cy) / height)**2)

    offset = 0
    if bone in ('thoracic', 'lumbar', 'clavicleR', 'clavicleL'):
        if z > 0:
            # Sternum, pectoral border, paired rectus and external obliques.
            offset = (.006 * oval(.070, 1.289, .066, .056)
                      - .004 * oval(0, 1.26, .014, .15)
                      - .004 * oval(.065, 1.221, .071, .016)
                      + .005 * oval(.105, 1.14, .034, .095)
                      + .004 * oval(.068, 1.385 - .08 * a, .073, .013))
            for height in (1.18, 1.125, 1.068):
                offset += .0055 * oval(.036, height, .033, .029)
            offset *= fade(.05, .10, z)
        else:
            offset = (.003 * oval(.074, 1.327, .044, .061)
                      + .003 * oval(.032, 1.17, .024, .155)
                      - .004 * oval(0, 1.26, .013, .165)) * fade(.03, .07, -z)
    elif bone.startswith('shoulder'):
        offset = (.005 * oval(.229, 1.339, .034, .058)
                  + .004 * oval(.208, 1.236, .036, .055) * fade(.015, .044, z))
    elif bone.startswith('hip'):
        offset = (.005 * oval(.091, .66, .047, .119) * fade(.025, .065, z)
                  + .004 * oval(.057, .54, .024, .042) * fade(.012, .036, z))
    elif bone.startswith('knee'):
        offset = .004 * oval(.076, .32, .04, .075) * fade(.025, .055, -z)
    return tuple(p + n * offset for p, n in zip(point, normal))


def fair_contours(points, indices, owners):
    # The previous chest fitting folded the lateral costal border back onto
    # itself. Fair its connected edge loops, never the adjacent hanging arm.
    rings, _ = surface_graph(points, indices)
    targets = []
    for i, ((x, y, z), owner) in enumerate(zip(points, owners)):
        if owner in ("lumbar", "thoracic"):
            w = fade(.071, .122, abs(x)) * fade(1.115, 1.189, y) * (1 - fade(1.247, 1.30, y))
            w *= fade(-.015, .042, z)
        elif owner.startswith(('hip','pelvis')):
            # Relax the folded seam between the two thighs, retaining the
            # buttocks and the outer silhouette used by the seat constraints.
            w = (1-fade(.018, .056, abs(x))) * (1-fade(.025,.077,abs(y-.785)))
        elif owner in ('neck', 'head'):
            w = .66 * fade(1.423, 1.459, y) * (1 - fade(1.472, 1.503, y))
            w += .28 * fade(.022, .045, z) * (1 - fade(.046, .075, z)) * fade(1.490, 1.510, y) * (1 - fade(1.54, 1.593, y))
        else:
            continue
        if w:
            weights = {j: 1 / max(.005, d) for j, d in rings[i].items()}
            total = sum(weights.values())
            targets.append((i, .63 * w, [(j, v / total) for j, v in weights.items()]))
    for _ in range(14):
        before = points.copy()
        for i, t, ring in targets:
            points[i] = tuple(x + t * (sum(w * before[j][k] for j, w in ring) - x)
                              for k, x in enumerate(before[i]))


def sculpt(path):
    with edit_skin(path) as (primitive, joints, read, write, _):
        attr = primitive['attributes']
        points = read(attr['POSITION'])
        normals = read(attr['NORMAL'])
        fitted = []
        for p, n, bones in zip(points, normals, read(attr['JOINTS_0'])):
            height = p[1]
            if height > 1.454:
                fitted.append(sculpt_head(p))
            else:
                fitted.append(landmarks(p, n, joints[bones[0]]))
        indices = [i for i, in read(primitive['indices'])]
        faces = list(zip(indices[::3], indices[1::3], indices[2::3]))
        owners = [joints[row[0]] for row in read(attr["JOINTS_0"])]
        fair_contours(fitted, indices, owners)
        primitive.setdefault("extras", {})["folds"] = fold_masks(fitted, owners)
        primitive["extras"]["contacts"] = contact_clusters(fitted, owners)
        primitive["extras"]["assistWeights"] = joint_blends(
            fitted, owners, joints, read(attr['JOINTS_0']), read(attr['WEIGHTS_0']))
        write(attr['POSITION'], fitted)
        write(attr['NORMAL'], fitted_normals(points, fitted, normals, faces))


def fold_masks(points, owners):
    # Select in bind space, never by spatial proximity after posing. Keep
    # contact surfaces at the seat, patella and olecranon outside the fold.
    patches = []
    # One connected patch across the center line; independent halves pull
    # the same fold in opposite directions during crossed-leg movements.
    hips = []
    for i, ((x, y, z), owner) in enumerate(zip(points, owners)):
        if owner not in ('pelvis','lumbar','hipR','hipL'):
            continue
        front = (1-fade(.05,.17,abs(y-.89))) * fade(-.042,.05,z)
        center = (1-fade(.025,.09,abs(x))) * (1-fade(.039,.112,abs(y-.798)))
        amount = max(front, center) * fade(.685,.775,y)
        if round(255*amount) or (.70 < y < 1.1 and abs(x) > .008):
            hips.extend((i, round(255*amount)))
    patches.append({'joint':'pelvis', 'vertices':hips})
    for side, sign in [('R', -1), ('L', 1)]:
        elbow, knee = [], []
        for i, ((x, y, z), owner) in enumerate(zip(points, owners)):
            x *= sign
            if x <= 0:
                continue
            if owner in ('shoulder' + side, 'elbow' + side):
                amount = (1 - fade(.04, .12, abs(y - 1.116))) * fade(-.023, .022, z)
                patch = elbow
            elif y < .65 and owner in ('hip' + side, 'knee' + side):
                amount = (1 - fade(.048, .134, abs(y - .465))) * fade(-.020, .034, -z)
                patch = knee
            else:
                continue
            value = round(255 * amount)
            if value:
                patch.extend((i, value))
        for name, vertices in [('elbow', elbow), ('knee', knee)]:
            patches.append({'joint': name + side, 'vertices': vertices})
    return patches
