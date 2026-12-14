"""Register anatomical tissue boundaries to the neutral, posed MakeHuman surface.

Usage from web/: python scripts/anatomy/tissues.py <work-dir> [5.1|6.7]
The work directory contains assets/{muscle,skeleton}.bin from build_atlas.py,
the cage's final.npz and the surfaceSamples.mjs scan/ directory.
"""

import gzip
import json
import sys
import time
from pathlib import Path

import igl
import numpy as np
from scipy import sparse
from scipy.spatial import cKDTree


def load(work, layer):
    """Read the registered source before extracting shared contact faces."""
    b = gzip.decompress((work / "assets" / (layer + ".bin")).read_bytes())
    start = int.from_bytes(b[:4], "little") + 4
    header = json.loads(b[4:start])
    if header["version"] != 1:
        raise ValueError("Expected intermediate anatomical atlas v1")
    n = header["vertices"]

    def get(c, t, num):
        return np.frombuffer(b, t, count=n * num, offset=start + c * n).reshape(n, num)

    return (
        header,
        get(0, "<i2", 3).astype(float) * (1000 / 16384),
        get(6, "B", 4),
        get(10, "B", 4),
        get(14, "B", 4),
        get(18, "<i2", 1),
        np.frombuffer(b, "<u4" if n > 65535 else "<u2", offset=start + n * 20)
        .astype("i")
        .reshape(-1, 3),
    )


def step(t, a, b):
    q = np.clip((t - a) / (b - a), 0, 1)
    return q * q * (3 - 2 * q)


def register(s, part, name):
    x, y, z = s.T
    r = abs(x)
    sign = np.sign(x)
    lateral = step(r, 105, 205) * step(y, 1180, 1390)
    torso = 1 - step(r, 117, 176)
    front = 1 - step(z, -12, 67)
    dy = (
        -65 * lateral
        - step(y, 1190, 1390)
        * (1 - step(y, 1400, 1530))
        * (1 - step(r, 120, 205))
        * step(r, 30, 110)
        * 26
    )
    dx = -16 * lateral + step(y, 1010, 1120) * (1 - step(y, 1200, 1300)) * step(r, 55, 133) * (
        1 - step(r, 135, 177)
    ) * (-13)
    dz = (
        np.interp(
            y, [800, 920, 990, 1100, 1160, 1230, 1320, 1450, 1550], [0, 5, 5, 28, 50, 51, 37, 28, 0]
        )
        * front
        * (0.63 + 0.37 * torso)
    )
    dz -= np.maximum(0, z) * step(y, 1070, 1230) * (1 - step(y, 1300, 1440)) * 0.10
    if part in ["arm", "wrist", "ulna", "elbow", "shoulder"]:
        hand = 1 - step(y, 850, 914)
        fore = step(y, 832, 920) * (1 - step(y, 1120, 1190))
        dx += fore * (4 - 0.19 * (r - 194))
        dz = dz * step(y, 1120, 1200) + fore * (7 - 0.035 * z)
        dig = 1 - step(y, 785, 842)
        dy += dig * 10
        dx += hand * (0.24 * (200 - r) - 1)
        dz += hand * (5 + 0.06 * z)
    if part in ["leg", "ankle", "hip", "knee", "pelvis", "patella"]:
        dz += np.interp(y, [0, 100, 300, 475, 710, 870, 950], [-2, -10, -20, -10, 1, 0, 0])
        dz -= np.maximum(z, 0) * 0.09 * (1 - step(y, 75, 120))
        dx += (4 - 0.08 * (r - 96)) * (1 - step(y, 370, 700))
    if part == "wrist" and ("phalanx" in name or "metacarpal" in name):
        rays = [
            [[25, -13, 10], [72, -19, 19], [104, -22, 25], [116, -15, 29], [128, -9, 30]],
            [[25, -17, 0], [72, -18, 0], [106, -17, 0], [125, -13, 0], [136, -5, 1]],
            [[25, -16, -9], [68, -16, -16], [101, -15, -20], [118, -8, -21], [125, -1, -21]],
            [[25, -11, -17], [62, -11, -31], [89, -10, -39], [103, -8, -43], [115, -4, -45]],
            [[25, 2, 30], [36, 6, 38], [58, 10, 45], [76, 12, 49]],
        ]
        k = next(
            k
            for k, (dig, ord) in enumerate(
                zip(
                    ["index", "middle", "ring", "little", "thumb"],
                    ["second", "third", "fourth", "fifth", "first"],
                )
            )
            if dig in name or ord + " metacarpal" in name
        )
        u = 861 - y
        ray = np.array(rays[k])
        b = 190 - r
        d = np.interp(u, [25, ray[-1, 0]], [25, [116, 122, 113, 101, 66][k]])
        d = np.minimum(d, u)
        a = np.maximum(0, d - 74)
        X = -17 + 0.003 * a * a
        T = [
            32.8 + np.minimum(11, 0.3 * a),
            np.full(len(d), 7.0),
            -13 - np.minimum(0.25 * a, 10),
            -34 - np.minimum(0.37 * a, 9),
            32 + 0.52 * (d - 25) + 0.47 * np.maximum(0, d - 43),
        ][k]
        if k == 4:
            X = 0.39 * (0.69 * d + 0.724 * T) - 12
        X += 0.78 * (b - np.interp(u, ray[:, 0], ray[:, 1]))
        T += 0.82 * (z - np.interp(u, ray[:, 0], ray[:, 2]))
        w = step(u, 21, 57)
        dx += w * (190 - X - r - dx)
        dz += w * (T - z - dz)
        dy += w * (861 - d - y - dy)
    return np.column_stack([x + sign * dx, y + dy, z + dz])


def makegrid(h):
    xs = np.r_[
        np.arange(h / 2, 173, h), np.arange(173, 226, min(2.1, h * 0.405)), np.arange(228, 253, h)
    ]
    xs = np.delete(xs, np.where(np.diff(xs, prepend=-1000) < min(2.04, 0.4 * h)))
    ys = np.r_[
        np.arange(-4 * h, 723, h), np.arange(723, 849, min(2.3, h * 0.39)), np.arange(849, 1599, h)
    ]
    ys = np.delete(ys, np.where(np.diff(ys, prepend=-1000) < min(1.836, 0.36 * h)))
    spacing = [np.r_[-xs[::-1], xs], ys, np.arange(-132, 185, h * 0.776)]
    return spacing


def classify(h, work, skin, fac, cage):
    tt = time.time()
    axes = makegrid(h)
    shape = tuple(map(len, axes))
    vs = np.stack(np.meshgrid(*axes, indexing="ij"), -1)

    t = cage["t"].astype(np.int64)
    tree = igl.AABB()
    tree.init(cage["v"], t)
    cell = igl.in_element(cage["v"], t, np.ascontiguousarray(vs.reshape(-1, 3) / 1000), tree)
    ids = np.flatnonzero(cell >= 0)
    X = vs.reshape(-1, 3)[ids]
    sd = np.sqrt(igl.point_mesh_squared_distance(X, skin, fac)[0])
    occ = sd > np.minimum(h * 0.57, np.where((abs(X[:, 0]) > 168) & (X[:, 1] < 844), 0.65, 3))
    sd = sd[occ]
    ids = ids[occ]
    X = X[occ]
    print(shape, len(X), "sampling", time.time() - tt, flush=True)
    rev = np.full(vs.shape[:-1], -1, np.int32)
    rev.flat[ids] = np.arange(len(ids))
    labels = np.zeros(len(ids), np.int32)
    best = np.full(len(ids), -1000.0)
    muscle = np.zeros(len(ids), np.int32)
    scores = np.full(len(ids), -1000.0)
    prior = []
    parts = []
    for layer in ["muscle", "skeleton"]:
        m, v, _ji, _jw, _c, _p, f = load(work, layer)
        for i, n, g, name in m["parts"]:
            k = len(parts) + 1
            parts.append(name)
            s = register(v[i : i + n], g, name)
            t = f[(f[:, 0] >= i) & (f[:, 0] < i + n)] - i
            ext = 10 if layer == "muscle" else 4
            span = tuple(
                slice(max(0, np.searchsorted(ax, l - ext)), np.searchsorted(ax, u + ext))
                for ax, l, u in zip(axes, s.min(0), s.max(0))
            )
            I = rev[span].ravel()
            I = I[I >= 0]
            a, b, cc = s[t].transpose(1, 0, 2) - s.mean(0)
            if np.einsum("ij,ij->i", a, np.cross(b, cc)).sum() < 0:
                t = t[:, ::-1].copy()
            d = (
                -igl.signed_distance(X[I], s, t, igl.SIGNED_DISTANCE_TYPE_PSEUDONORMAL)[0]
                if len(I)
                else np.array([])
            )
            d = np.nan_to_num(d, nan=-100)
            # Interpolated pseudo normals on the source's open edges can
            # misclassify a distant point. Bound their effect by the local section.
            xx, yy, zz = X[I].T
            width = np.abs(xx)
            superficial = 1 - step(sd[I], 5, 20)
            if layer == "muscle":
                if "deltoid muscle" in name:
                    d += superficial * 6
                if "biceps brachii" in name or "triceps brachii" in name:
                    d += superficial * 3
                if "pectoralis major" in name:
                    d += superficial * 5
                if "trapezius" in name:
                    d += superficial * 4
                if "latissimus dorsi" in name:
                    d += step(width, 23, 100) * (1 - step(zz, -45, 16)) * superficial * 8
                if "serratus anterior" in name:
                    d += superficial * 3
            else:
                if g in [
                    "shoulder",
                    "clavicle",
                    "scapula",
                    "thoracic",
                    "ulna",
                    "elbow",
                    "spine",
                    "hip",
                    "pelvis",
                    "knee",
                ]:
                    d = np.minimum(d, sd[I] - np.where((yy > 1080) & (width > 42), 9, 5))
                if g == "wrist" and ("phalanx" in name or "metacarpal" in name):
                    d += 0.35
                    if "phalanx" in name:
                        # Keep distal and middle phalanges joined through coarse digital slices.
                        center = s.mean(0)
                        line = np.linalg.svd(s - center, full_matrices=False)[2][0]
                        if line[1] > 0:
                            line = -line
                        coords = (s - center) @ line
                        ds = (X[I] - center) @ line
                        axis = ds[:, None] * line
                        spread = np.linalg.norm(X[I] - center - axis, axis=1)
                        d = np.maximum(
                            d,
                            np.minimum(
                                np.minimum(ds - coords.min() + 1.35, coords.max() + 1.35 - ds),
                                (2.6 if "little" in name else 3.4) - spread,
                            ),
                        )
            if layer == "muscle":
                # Thin fasciae are represented as the substrate between adjacent volumes.
                d = np.where(d > 10, np.minimum(d, 12), d)
                J = d > scores[I]
                scores[I[J]] = d[J]
                muscle[I[J]] = k
                value = d
            else:
                value = d + 18
            prior.append((I, d, s.mean(0)))
            j = (d >= (-0.75 if layer == "skeleton" else -1.45)) & (value > best[I])
            labels[I[j]] = k
            best[I[j]] = value[j]
            if k % 100 == 0:
                print("classified", k, round(time.time() - tt, 1), flush=True)
    # Extend soft tissue only into nearby unoccupied voxels on the superficial side of the fascia.
    x, y, z = X.T
    shell = (sd < np.where(y < 870, 9, 15)) & (y < 1435) & (y > 95) & (scores > -11)
    shell |= (sd < 18) & (y > 1080) & (y < 1390) & (abs(x) > 36) & (scores > -21)
    # Do not transfer arm labels onto the thigh or vice versa.
    use = (labels == 0) & (shell | (scores > -2.6))
    labels[use] = muscle[use]
    body = (abs(x) > 62) & (y > 1160) & (y < 1400)
    use = (labels == 0) & body & (sd < 12)
    labels[use] = labels[labels > 0][cKDTree(X[labels > 0]).query(X[use])[1]]
    # Reward contiguous tissue in the surface layer.
    # Refine the superficial posterior wall and redistribute the common fascia
    # along the registered latissimus, between the iliac crest and upper arm.
    r = np.abs(x)
    pmap = {name: i + 1 for i, name in enumerate(parts)}

    def bilateral(stem, mask):
        left, right = (pmap[stem + "." + suffix] for suffix in ["l", "r"])
        labels[mask] = np.where(x[mask] > 0, left, right)

    lateral = r / np.interp(y, [930, 1100, 1190, 1295, 1370], [150, 141, 131, 147, 150])
    mid = np.interp(y, [905, 1010, 1120, 1180, 1260, 1300, 1360], [0, 9, 29, 37, 30, 28, 15])
    inner = np.interp(y, [910, 967, 1035, 1110, 1190, 1240, 1290, 1310], [30, 8, 6, 8, 34, 73, 121, 148])
    frontLimit = mid + np.interp(
        y, [905, 990, 1070, 1140, 1210, 1270, 1310], [-105, -61, -38, -21, -6, 8, 3]
    )
    rear = (lateral < 1.055) & (z < frontLimit) & (y > 930) & (y < 1310) & (r > inner)
    # The lower fan broadens in the direction of the iliac crest.
    rear &= r < np.interp(y, [930, 985, 1080, 1215, 1290, 1310], [40, 84, 123, 140, 154, 155])
    near = (sd < 12) & (labels <= 378) & (labels > 0)
    bilateral("latissimus dorsi muscle", near & rear)
    bilateral(
        "teres major muscle",
        near & (y > 1240) & (y < 1317) & (r > 93) & (r < 158) & (z < -18) & (r < inner),
    )
    bilateral(
        "infraspinatus muscle",
        near & (r > 67) & (r < 141) & (y > 1267) & (y < 1350) & (z < -24) & (r < inner - 20),
    )
    # The anterior humeral head remains beneath the three deltoid origins.
    cap = (
        (sd < 11)
        & (r > 153)
        & (r + 1.45 * (y - 1270) > 193)
        & (y > 1250)
        & (y < 1393)
        & (labels > 0)
        & (labels <= 378)
    )
    bilateral("acromial part of deltoid muscle", cap & (z > -19) & (z < 30))
    bilateral("clavicular part of deltoid muscle", cap & (z >= 30))
    bilateral("scapular spinal part of deltoid muscle", cap & (z <= -19))
    # Register individual phalanges to the curled digital rays of the neutral
    # hand. Use a continuous centreline on each side of each joint, including
    # the distal tendon sheets and the fifth finger's shorter arc.
    rays = [
        ("index finger", [747, 758, 771, 795], [198, 200, 204, 208], [42, 42, 38, 30]),
        ("middle finger", [738, 751, 768, 795], [202, 204, 208, 208], [7, 7, 7, 7]),
        ("ring finger", [746, 757, 772, 800], [204, 206, 209, 208], [-24, -21, -17, -13]),
        ("little finger", [766, 775, 786, 808], [198, 201, 205, 207], [-41, -38, -34, -29]),
        ("thumb", [798, 812, 829], [171, 177, 187], [64, 54, 44]),
    ]
    area = (r > 156) & (y < 840) & (y > 722)
    phalanx = np.isin(labels, [k for name, k in pmap.items() if "phalanx" in name and "toe" not in name])
    labels[phalanx] = 0
    for dig, Y, Xc, Zc in rays:
        u = r - np.interp(y, Y, Xc)
        w = z - np.interp(y, Y, Zc)
        rho = np.hypot(u, w)
        thumb = dig == "thumb"
        radius = 3.45 if dig == "little finger" else 4.4
        ray = area & (y >= Y[0] - 2) & (y < Y[-1] + 1) & (rho < radius + 2.2)
        shell = ray & (labels == 0)
        bilateral("extensor pollicis longus" if thumb else "extensor digitorum", shell & (u >= 0))
        bilateral("flexor pollicis longus" if thumb else "flexor digitorum profundus", shell & (u < 0))
        for seg, start, end in zip(
            ["distal", "proximal"] if thumb else ["distal", "middle", "proximal"], Y, Y[1:]
        ):
            bone = ray & (y >= start) & (y < end) & (rho < radius)
            labels[bone] = np.where(
                x[bone] > 0,
                pmap[seg + " phalanx of left " + dig],
                pmap[seg + " phalanx of right " + dig],
            )
    grid = np.zeros(shape, np.int32)
    grid.flat[ids] = labels
    for iteration in range(3):
        win = np.zeros(len(ids))
        sort = labels.copy()
        for ax, stepx in enumerate([shape[1] * shape[2], shape[2], 1]):
            for u in [-1, 1]:
                t = grid.ravel()[ids + u * stepx]
                ok = (t > 0) & (labels > 0) & (labels <= 378) & (t <= 378)
                score = (
                    sum(
                        (t == grid.ravel()[ids + v * delta]).astype(float)
                        for v in [1, -1]
                        for delta in [shape[1] * shape[2], shape[2], 1]
                    )
                    + (t == labels) * 1.49
                )
                use = (score > win) & ok
                win[use] = score[use]
                sort[use] = t[use]
        labels = sort
        grid.flat[ids] = labels
    count = np.bincount(labels, minlength=len(parts) + 1)
    # A thin tendon can fall between samples. Resolve those labels first
    # using the source signed distance. Do not take the last cells of a
    # different small bone or tendon. This is a resolution approximation.
    for k in np.argsort(count):
        if k == 0 or count[k] >= 7:
            continue
        I, d, centre = prior[k - 1]
        idsLocal = cKDTree(X).query(centre, k=90)[1] if len(I) < 32 else np.empty(0, int)
        I = np.r_[I, idsLocal]
        d = np.r_[d, -np.linalg.norm(X[idsLocal] - centre, axis=1)]
        order = np.argsort(-d)
        for j in I[order]:
            o = labels[j]
            if o == k or count[o] <= 7:
                continue
            labels[j] = k
            count[o] -= 1
            count[k] += 1
            if count[k] >= 7:
                break
        if count[k] < 3:
            print("not enough voxels", k, parts[k - 1], count[k])
    grid = np.zeros(shape, np.int32)
    grid.flat[ids] = labels
    assert np.all(np.bincount(labels, minlength=len(parts) + 1)[1:] > 0)
    # The deltoid and rotator cuff share the superficial shoulder envelope.
    # A coarse grid sometimes allocates the entire last cell to cortex.
    # Move that interface one cell inward only where a muscle already
    # abuts the cortex. Keep an intact continuous interior of the same bone.
    from scipy.ndimage import binary_dilation, binary_fill_holes

    exposed = binary_dilation(~binary_fill_holes(grid > 0))
    for side, suffix in [("left", "l"), ("right", "r")]:
        for part, soft in [
            ("humerus", ["clavicular part of deltoid muscle", "acromial part of deltoid muscle"]),
            (
                "scapula",
                ["teres minor muscle", "subscapularis muscle", "clavicular part of deltoid muscle"],
            ),
        ]:
            bone = pmap[side + " " + part]
            for stem in soft:
                k = pmap[stem + "." + suffix]
                cells = (grid == bone) & exposed & binary_dilation(grid == k)
                grid[cells] = k
    return grid


def nets(grid, h, skin, fac, it=7):
    """Every change of label creates one oriented quadrilateral. The dual
    vertices are constrained to their cells while smoothing the interfaces.
    At triple junctions, preferentially smooth along the shared contact line.
    """
    axes = makegrid(h)
    shape = grid.shape
    quads = []
    ids = []
    for a in range(3):
        left = grid.take(np.arange(shape[a] - 1), a)
        right = grid.take(np.arange(1, shape[a]), a)
        x = np.argwhere(left != right)
        y = x.copy()
        y[:, a] += 1
        vals = np.column_stack([grid[tuple(t.T)] for t in [x, y]])
        b, c = np.eye(3, dtype=int)[[(a + 1) % 3, (a + 2) % 3]]
        quads.append(
            np.stack([np.ravel_multi_index(tuple(t.T), shape) for t in [x - b - c, x - c, x, x - b]], 1)
        )
        ids.append(vals)
    ids = np.vstack(ids)
    idx, q = np.unique(np.vstack(quads), return_inverse=True)
    q = q.reshape(-1, 4)
    mid = [np.r_[0.5 * (ax[1:] + ax[:-1]), ax[-1]] for ax in axes]
    v0 = np.stack(np.meshgrid(*mid, indexing="ij"), -1).reshape(-1, 3)[idx]
    v = v0.copy()
    edges = np.stack([q, np.roll(q, 1, axis=1)], -1).reshape(-1, 2)
    A = sparse.csr_matrix((np.ones(len(edges)), edges.T), shape=(len(v), len(v)))
    A += A.T
    A.data[:] = 1
    A = sparse.diags(1 / np.asarray(A.sum(1)).ravel()) @ A
    data = np.stack(
        [
            grid.ravel()[idx + i * shape[1] * shape[2] + j * shape[2] + k]
            for i in [0, 1]
            for j in [0, 1]
            for k in [0, 1]
        ],
        1,
    ).astype(int)
    size = 1 + np.count_nonzero(np.diff(np.sort(data, axis=1)), axis=1)
    iu = A.tocoo()
    a, b = iu.row, iu.col
    valid = (size[a] < 3) | (size[b] >= 3)
    H = sparse.csr_matrix((np.ones(valid.sum()), (a[valid], b[valid])), shape=A.shape)
    H = sparse.diags(1 / np.maximum(np.asarray(H.sum(1)).ravel(), 1)) @ H
    good = np.asarray(H.sum(1)).ravel() > 0.99

    for step in range(it):
        dv = A @ v - v
        line = good & (size >= 3)
        dv[line] = 0.25 * dv[line] + 0.75 * ((H @ v)[line] - v[line])
        v += 0.48 * dv
        delta = v - v0
        room = np.stack(
            [
                np.minimum(np.diff(ax, append=ax[-1] + h)[ii], h * 1.12)
                for ax, ii in zip(axes, np.unravel_index(idx, shape))
            ],
            1,
        )
        v = v0 + np.clip(delta, -0.464 * room, 0.464 * room)

    f = np.vstack([q[:, [0, 1, 2]], q[:, [2, 3, 0]]])
    ids = np.vstack([ids, ids])
    # Project occasional cut-cell points near the tips inward.
    d, _ind, proj, norm = igl.signed_distance(v, skin, fac, igl.SIGNED_DISTANCE_TYPE_PSEUDONORMAL)
    outside = d > -0.08
    v[outside] = proj[outside] - 0.09 * norm[outside]
    return v, f, ids, v0


def lift(v, l=16):
    X = v.copy() * 1e3
    x, y, z = X.T
    r = abs(x)
    # analytic spare space for the folded axillary fascia
    cy = 1326 - 0.003 * (z + 7) ** 2
    cx = 158 + 0.1 * (z + 10)
    h = cy - y
    w = (1 - step(abs(z + 6), 21, 55)) * (1 - step(-h, 0, 48))
    w *= 1 - step(h, 0, 43)
    w *= 1 - step(abs(r - cx), 4, 22)
    X[:, 1] += l * w
    return X / 1e3


if __name__ == "__main__":
    work = Path(sys.argv[1])
    cage = np.load(work / "final.npz")
    fac = np.fromfile(work / "scan/faces.u32", "<u4").reshape(-1, 3).astype("i")
    skin = cage["v"][: fac.max() + 1] * 1000
    for h in [float(sys.argv[2])] if len(sys.argv) > 2 else [5.1, 6.7]:
        grid = classify(h, work, skin, fac, cage)
        v, f, ids, v0 = nets(grid, h, skin, fac)
        np.savez(
            work / f"tissues-{h}.npz", v=lift(v / 1000), v0=lift(v0 / 1000), ids=ids, f=f.astype("i")
        )
