"""Pack conforming contact faces in per-tissue index ranges for both views.
Node bindings are shared within a layer. All coordinates are in metres.
"""

import gzip
import json
import sys
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix
from scipy.spatial import cKDTree
from tissues import load, register


def unit(a):
    return a / np.maximum(np.linalg.norm(a, axis=1)[:, None], 1e-20)


def normals(v, f, mask, rgb=None):
    # Average the outer normals across material boundaries, then reintroduce
    # a gentle bevel at each fascial seam. Never modify the surface locations.
    i = f[mask]
    a, b, c = v[i].transpose(1, 0, 2)
    area = np.cross(b - a, c - a)
    n = np.zeros_like(v)
    for t in i.T:
        np.add.at(n, t, area)
    e = np.column_stack((i.flatten(), i[:, [1, 2, 0]].flatten()))
    A = csr_matrix((np.ones(len(e)), e.T), shape=(len(n), len(n)))
    A += A.T
    A.data[:] = 1.0
    n = unit(n)
    for k in range(3):
        n = unit(n + unit(A @ n))
    if rgb is not None:
        # Source tendon colours can jump abruptly at label junctions and at the
        # boundary of the extensor hood. Diffuse along the actual outer surface
        # only. This never transfers a colour between a bone and a muscle.
        degree = np.asarray(A.sum(1))
        outside = degree[:, 0] > 0
        for _ in range(3):
            mean = (A @ rgb) / np.maximum(degree, 1)
            rgb[outside] += 0.61 * (mean[outside] - rgb[outside])
    return n


def pack(src, layer, dest, work):
    m, s, j, w, col, phase, _ = load(work, layer)
    v, faces, ids, nodes, weights = [src[k] for k in ("v", "f", "ids", "nodes", "weights")]
    skeleton = layer == "skeleton"
    offset = 378 if skeleton else 0
    assert len(m["parts"]) == (222 if skeleton else 378)
    # Material on the positive side gets the reverse winding of exactly the same triangle.
    ff = np.vstack([faces, faces[:, [0, 2, 1]]])
    lbl = ids.T.flatten()
    o = np.argsort(lbl, kind="stable")
    o = o[(lbl[o] > offset) & (lbl[o] <= offset + len(m["parts"]))]
    opp = ids.T[::-1].flatten()[o]
    f = ff[o]
    end = np.cumsum(np.bincount(lbl[o] - offset))
    parts = []
    hands = {}
    verts = []
    colors = []
    fiber = []
    index = []
    targets = {}
    nv = 0
    for k, (i, n, g, name) in enumerate(m["parts"]):
        u, local = np.unique(f[end[k] : end[k + 1]].flatten(), return_inverse=True)
        assert len(u) > 0, name
        index.append(local.flatten() + nv)
        parts.append([nv, len(u), g, name])
        if any(m["joints"][l][0].startswith("wrist") for l in np.unique(j[i : i + n][w[i : i + n] > 0])):
            hands[name] = "wristL" if np.mean(s[i : i + n, 0]) > 0 else "wristR"
        verts.append(u)
        p = register(s[i : i + n], g, name)
        dst = v[u] * 1000
        dist, neighbor = cKDTree(p).query(dst, k=4)
        blend = 1.0 / (1 + dist * dist)
        blend /= blend.sum(1, keepdims=True)
        c = np.einsum("ij,ijk->ik", blend, col[i + neighbor])
        if not skeleton:
            # Preserve tendon colour and use a continuous per-part fibre field.
            if name in hands:
                # Long tendons flatten and branch towards the fingertips. Keep
                # some muscle shading in the palm with a gradual transition.
                t = np.clip((850 - dst[:, 1]) / 65, 0, 1)
                dorsal = np.clip((abs(dst[:, 0]) - 187) / 19, 0, 1)
                tint = t[:, None] * (0.45 + 0.4 * dorsal[:, None])
                c[:, :3] += tint * (np.array([136, 92, 74]) - c[:, :3])
            direction = np.linalg.lstsq(
                p - p.mean(0), phase[i : i + n, 0] - phase[i : i + n, 0].mean(), rcond=None
            )[0]
            ph = (dst - p.mean(0)) @ direction
            fiber.append(np.round(ph).clip(-32767, 32767).astype("<i2"))
        colors.append(c[:, :3])
        nv += len(u)
    remap = {row[0]: part[:2] for row, part in zip(m["parts"], parts)}
    targets = {slug: [remap[i] for i, _ in ranges] for slug, ranges in m["targets"].items()}
    vtx = np.concatenate(verts)
    unique, link = np.unique(vtx, return_inverse=True)
    index = np.concatenate(index).reshape(-1, 3)
    color = np.vstack(colors)
    # Use the exterior triangle samples to compute one shared colour per seam.
    rgb = np.zeros_like(v)
    np.add.at(rgb, vtx, color)
    rgb /= np.maximum(1, np.bincount(vtx, minlength=len(v))[:, None])
    ext = normals(v, f, opp <= 378 if skeleton else opp == 0, None if skeleton else rgb)
    if not skeleton:
        alpha = np.where((v[vtx, 1] < 0.87) & (np.abs(v[vtx, 0]) > 0.16), 0.75, 0.43)
        color += alpha[:, None] * (rgb[vtx] - color)
    own = normals(v[vtx], index, np.ones(len(index), bool))
    normal = unit(ext[vtx] + 0.24 * own)
    normal[~normal.any(axis=1)] = [0, 1, 0]
    # A rest normal in the dual basis maps with the cofactor of the current
    # tetrahedron. Correct for reordering the nodes for weight compression.
    rest = np.load(work / "final.npz")["v"]
    e = rest[nodes[vtx, 1:]] - rest[nodes[vtx, :1]]
    det = np.einsum("ij,ij->i", e[:, 0], np.cross(e[:, 1], e[:, 2]))
    assert np.all(det != 0)
    cov = unit(np.einsum("ijk,ik->ij", e, normal)) * np.sign(det)[:, None]
    weights = weights[unique]
    q = np.rint(weights[:, :3] * 2**24).astype("<u4")
    assert (
        np.all(q < 2**24) and np.array_equal(q / 2**24, weights[:, :3]) and np.all(weights.sum(1) == 1)
    )
    meta = {
        "version": 2,
        "layer": layer,
        "vertices": nv,
        "indices": index.size,
        "bindings": len(unique),
        "parts": parts,
        "hands": hands,
        "targets": targets,
    }
    header = json.dumps(meta, separators=(",", ":")).encode()
    header += b" " * (-len(header) % 4)
    data = [np.array([len(header)], "<u4").tobytes(), header]

    def write(x):
        data.append(np.ascontiguousarray(x).tobytes())

    # Differencing makes the consecutive vertex IDs cheap to compress.
    write(np.diff(index.flatten().astype("<u4"), prepend=np.uint32(0)).astype("<u4"))
    write(np.diff(link.astype("<u4"), prepend=np.uint32(0)).astype("<u4"))

    # Index the existing cell once (18 bits), then encode the ordering
    # of its first three nodes in six bits. The fourth is determined.
    def key(a):
        return np.sort(a, axis=1).astype("<u2").view("<u8").flatten()

    tet = np.load(work / "final.npz")["t"]
    keys = key(tet)
    order = np.argsort(keys)
    selected = nodes[unique]
    ids = order[np.searchsorted(keys[order], key(selected))]
    assert len(keys) < 2**18 and np.array_equal(keys[ids], key(selected))
    slots = np.argmax(selected[:, :, None] == tet[ids, None, :], axis=2)
    cell = (ids << 6) + (slots[:, 0] << 4) + (slots[:, 1] << 2) + slots[:, 2]
    # Octahedral normals. Only these shading coefficients are quantized.
    uv = cov[:, :2] / np.sum(np.abs(cov), axis=1)[:, None]
    fold = cov[:, 2] < 0
    uv[fold] = (1 - np.abs(uv[fold, ::-1])) * np.where(uv[fold] >= 0, 1.0, -1.0)
    uv = np.rint((uv + 1) * 2047.5).astype("<u4")
    normal = uv[:, 0] * 4096 + uv[:, 1]
    if not skeleton:
        write(np.concatenate(fiber))
    for stream in [cell, normal]:
        write(stream.astype("<u4").view("u1").reshape(-1, 4)[:, :3])
    write(q.view("u1").reshape(-1, 3, 4)[:, :, :3])
    write(np.rint(color).astype("u1"))
    raw = b"".join(data)
    dest.write_bytes(gzip.compress(raw, compresslevel=5, mtime=0))
    print(dest, len(unique), nv, index.shape, len(raw), dest.stat().st_size, flush=True)


if __name__ == "__main__":
    work = Path(sys.argv[1])
    for lod, suffix in [("5.1", ""), ("6.7", "-mobile")]:
        src = np.load(work / f"refined-{lod}.npz")
        for layer in ["skeleton", "muscle"]:
            pack(src, layer, Path("public/anatomy") / (layer + suffix + ".bin"), work)
