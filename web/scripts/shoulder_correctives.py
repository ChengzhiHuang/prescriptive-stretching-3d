"""Bake sparse position and normal deltas for the highly elevated shoulder."""
import math
import numpy as np

from fit_joint_weights import surface_graph
from fit_torso import smoothstep
from human_glb import edit_skin


def rotation(axis, degrees):
    i, j = (axis + 1) % 3, (axis + 2) % 3
    c, s = math.cos(math.radians(degrees)), math.sin(math.radians(degrees))
    mat = np.eye(3)
    mat[i, i] = mat[j, j] = c
    mat[j, i], mat[i, j] = s, -s
    return mat


def unit(rows):
    return rows / np.maximum(np.linalg.norm(rows, axis=1, keepdims=True), 1e-12)


def bake_raised_shoulders(path):
    with edit_skin(path) as (primitive, names, read, _, add_target):
        attr = primitive['attributes']
        points = np.array(read(attr['POSITION']))
        normals = np.array(read(attr['NORMAL']))
        ids = np.array(read(attr['JOINTS_0']))
        weights = np.array(read(attr['WEIGHTS_0']))
        triangles = np.array(read(primitive['indices'])).reshape(-1, 3)
        graph, _ = surface_graph(points, triangles.ravel())
        drivers = []
        caps = []
        for side, sign in [('R', -1), ('L', 1)]:
            # Calibrate with the arm elevated, externally rotated and the clavicle raised.
            # Same local rotation order and bind pivots as the existing FK skeleton.
            socket = np.array([sign * .190, 1.401, 0])
            collar = np.array([sign * .022, 1.407, .092])
            clavicle = rotation(1, sign * 16) @ rotation(2, sign * 14)
            shoulder = rotation(2, sign * 136.9) @ rotation(0, 21) @ rotation(1, sign * 68.4)
            transforms = np.tile(np.eye(3), (len(names), 1, 1))
            shifts = np.zeros((len(names), 3))
            for i, name in enumerate(names):
                if name == 'clavicle' + side:
                    transforms[i] = clavicle
                    shifts[i] = collar - clavicle @ collar
                if name in [bone + side for bone in ('shoulder', 'elbow', 'wrist')]:
                    transforms[i] = clavicle @ shoulder
                    shifts[i] = collar + clavicle @ (socket - collar) - transforms[i] @ socket
            skin = np.einsum('nk,nkij->nij', weights, transforms[ids])
            posed = np.einsum('nij,nj->ni', skin, points) + np.einsum('nk,nkj->nj', weights, shifts[ids])
            mask = np.array([smoothstep(.075,.13,sign*x) * smoothstep(1.23,1.29,y) *
                             (1-smoothstep(1.405,1.47,y)) for x,y,z in points])
            active = np.flatnonzero(mask)
            # Relax the two converging folds in the posed surface. The falloff anchors
            # the chest, shoulder cap and shaft. Short edges contribute more strongly.
            fitted = posed.copy()
            stencils = []
            for i in active:
                neighbors = list(graph[i])
                weight = 1 / np.maximum([graph[i][k] for k in neighbors], .003)
                stencils.append((i, neighbors, weight / weight.sum()))
            for _ in range(22):
                previous = fitted.copy()
                for i, neighbors, weight in stencils:
                    fitted[i] += .62 * mask[i] * (weight @ previous[neighbors] - previous[i])
            # Rebuild the posed lighting normals at the fold. LBS-normal blending
            # alone omits the surface gradient of the strongly varying skin weights.
            a,b,c = triangles.T
            face = np.cross(fitted[b]-fitted[a], fitted[c]-fitted[a])
            geometric = np.zeros_like(normals)
            for corners in triangles.T:
                np.add.at(geometric, corners, face)
            geometric = unit(geometric)
            for _ in range(4):
                previous = geometric.copy()
                for i, neighbors, weight in stencils:
                    geometric[i] += .7 * mask[i] * (weight @ previous[neighbors] - previous[i])
                geometric = unit(geometric)
            # Damped inverse keeps a near-singular LBS transform from amplifying
            # the small sculpt correction when the arm moves away from calibration.
            transpose = skin[active].transpose(0, 2, 1)
            inverse = np.linalg.solve(transpose @ skin[active] + .045*np.eye(3), transpose)
            displacement = np.zeros_like(points)
            displacement[active] = np.einsum('nij,nj->ni', inverse, (fitted-posed)[active])
            for _ in range(10):
                previous = displacement.copy()
                for i, neighbors, weight in stencils:
                    displacement[i] = .35 * previous[i] + .65 * mask[i] * (weight @ previous[neighbors])
            normal_delta = np.zeros_like(points)
            corrected = unit(np.einsum('nij,nj->ni', inverse, unit(geometric[active])))
            normal_delta[active] = mask[active,None] * (corrected - normals[active])
            target = {'POSITION': add_target(displacement, active), 'NORMAL': add_target(normal_delta, active)}
            targets = primitive.setdefault('targets', [])
            drivers.append({'joint':'shoulder'+side, 'index':len(targets)})
            targets.append(target)
            # This ridge can fold through more than 140 degrees. Store its support
            # on the bind mesh; the relaxation must follow the actual posed surface.
            cap = []
            for vertex, ((x,y,z), js, ws) in enumerate(zip(points, ids, weights)):
                ownership = sum(w for j,w in zip(js,ws) if names[j] in
                                ('clavicle'+side, 'shoulder'+side, 'thoracic', 'neck'))
                amount = ownership * smoothstep(.075,.145,sign*x) * smoothstep(1.30,1.39,y)
                value = round(255 * amount)
                if value:
                    cap.extend((vertex, value))
            caps.append({'joint':'shoulder'+side, 'referenceZXY':[sign*136.9,21,sign*68.4], 'vertices':cap})

        extras = primitive.setdefault('extras', {})
        extras['raisedShoulders'] = drivers
        extras['posteriorCaps'] = caps
        # A small expansion of the rib wall can be animated without moving a
        # supporting limb or recalculating the skeleton and muscle paths.
        breath = np.zeros_like(points)
        for i, (x,y,z) in enumerate(points):
            torso = sum(w for j,w in zip(ids[i],weights[i]) if names[j] in ('lumbar','thoracic'))
            band = smoothstep(1.05,1.15,y) * (1-smoothstep(1.27,1.37,y)) * torso
            breath[i] = band * np.array([.013*x, .0006, .0024*smoothstep(-.05,.09,z)])
        ribs = np.flatnonzero(np.linalg.norm(breath, axis=1) > .000001)
        extras['breathTarget'] = len(targets)
        targets.append({'POSITION':add_target(breath, ribs), 'NORMAL':add_target(np.zeros_like(normals), ribs)})
