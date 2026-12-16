"""Offline geometry operations shared by fitting and exact reconstruction."""

import ctypes as ct
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from threading import BoundedSemaphore
from typing import NamedTuple

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import scan_budget

scan_budget.limit_native_threads()
_scan_slots = BoundedSemaphore(scan_budget.MAX_WORKERS)

import igl
import numpy as np


class Pieces(NamedTuple):
    cells: np.ndarray  # [N] index into t
    weights: np.ndarray  # [N,4] weights for cage vertices t[cells]
    origin: np.ndarray  # [N] one source triangle per split vertex
    uv: np.ndarray  # [N,2] barycentric weights u,v for that triangle (1-u-v,u,v)
    f: np.ndarray  # [M,3] faces referencing these vertices
    source: np.ndarray  # [M] source triangle per face
    fraction: np.ndarray  # [input faces] fraction of triangle area covered

    def pose(self, t, y):
        return np.einsum("ij,ijk->ik", self.weights, y[t[self.cells]])

    def rest(self, v, f):
        a, b, c = v[f[self.origin]].transpose(1, 0, 2)
        return a + (b - a) * self.uv[:, 0:1] + (c - a) * self.uv[:, 1:2]


def cut(v, f, nodes, t, exe=None):
    """Intersect each triangle of (v,f) with all tetrahedra in (nodes,t).
    Per-face labels are mapped with ids[result.source]. Outside portions
    are recorded in result.fraction and must be checked by the caller."""
    with tempfile.TemporaryDirectory() as d:
        inp = Path(d) / "in"
        out = Path(d) / "out"
        with open(inp, "wb") as q:
            np.asarray([len(v), len(f), len(nodes), len(t)], "<i4").tofile(q)
            for a, kind in [(v, "<f8"), (f, "<i4"), (nodes, "<f8"), (t, "<i4")]:
                np.ascontiguousarray(a, dtype=kind).tofile(q)
        subprocess.run([exe or CUTTER, inp, out], check=True)
        with open(out, "rb") as q:

            def read(dtype, *shape):
                return np.fromfile(q, dtype, np.prod(shape, dtype=np.int64)).reshape(shape)

            n, m = read("<i4", 2)
            return Pieces(
                read("<i4", n),
                read("<f8", n, 4),
                read("<i4", n),
                read("<f8", n, 2),
                read("<i4", m, 3),
                read("<i4", m),
                read("<f8", len(f)),
            )


# The pressure node is used only by the compressed hip crease. Its ordinary
# position is the midpoint of this edge. Clip on both sides of that midpoint
# in rest space so either deformation is affine on every recorded piece.
A, B = 7418, 24064


class SubCage:
    def __init__(self, c):
        self.v = np.vstack([c.v, 0.5 * (c.v[A] + c.v[B])])
        self.t = c.t.copy()
        self.bind = c.bind
        mask = (self.t == A).any(1) & (self.t == B).any(1)
        sub = self.t[mask]
        self.t[mask] = np.where(sub == A, len(c.v), sub)
        self.t = np.vstack([self.t, np.where(sub == B, len(c.v), sub)])


def pack(nodes, weights):
    """Substitute half the virtual node's weight at each original endpoint.

    The runtime only needs four indices. During compression it applies the
    additional offset using the smaller endpoint weight.
    """
    nodes = nodes.copy()
    weights = weights.copy()
    row, col = np.where(nodes == 26291)
    if len(row):
        a = (nodes[row] == A).any(1)
        kk = np.where(a, A, B)
        common = np.argmax(nodes[row] == kk[:, None], axis=1)
        nodes[row, col] = np.where(a, B, A)
        weights[row, col] *= 0.5
        weights[row, common] += weights[row, col]
    return quantize(nodes, weights)


def quantize(nodes, weights):
    """Store the largest component implicitly so 24-bit rounding stays nonnegative."""
    order = np.arange(len(weights))
    j = np.argmax(weights, axis=1)
    nodes[order, j], nodes[:, 3] = nodes[:, 3], nodes[order, j].copy()
    weights[order, j], weights[:, 3] = weights[:, 3], weights[order, j].copy()
    weights[:, :3] = np.floor(np.maximum(weights[:, :3], 0) * 16777216 + 0.5) / 16777216
    weights[:, 3] = 1 - weights[:, :3].sum(1)
    return nodes, weights


class Selection:
    def __init__(self, c, v, f, ids, r=None):
        self.v = v
        self.f = f
        self.ids = ids
        self.c = c
        self.nodes, self.w = c.bind(v)
        self.r = r or cut(v, f, c.v, c.t)
        if np.any(np.abs(self.r.fraction - 1) > 1.0e-8):
            raise ValueError("Source faces extend beyond the deformable body")
        self.split = np.zeros(len(f), bool)
        self.ekeys = (np.minimum(self.f, np.roll(self.f, -1, 1)).astype(np.int64) << 32) + np.maximum(
            self.f, np.roll(self.f, -1, 1)
        )

    def assemble(self):
        f = self.f
        v = self.v
        r = self.r
        c = self.c
        pure = np.flatnonzero(self.split[r.source])
        part = r.f[pure]
        base = len(v)
        idx = np.unique(part)
        k = r.uv[idx]
        bar = np.column_stack((1 - k.sum(1), k))
        corn = f[r.origin[idx]]
        nz = bar > 1.0e-11
        typ = nz.sum(1)
        new = idx[typ > 1]
        mp = np.empty(len(r.cells), np.int32)
        mp[idx] = corn[np.arange(len(idx)), bar.argmax(1)]
        mp[new] = base + np.arange(len(new))
        # Collect all cage-plane cuts on a common edge, shared by every incident material.
        cutedges = {}
        for z in np.flatnonzero(typ == 2):
            a, b = corn[z, nz[z]]
            x, y = bar[z, nz[z]]
            if a > b:
                a, b, x, y = b, a, y, x
            key = (int(a) << 32) + int(b)
            cutedges.setdefault(key, []).append((y, mp[idx[z]]))
        for key, e in cutedges.items():
            e.sort()
        adj = np.zeros(len(f), bool)
        if cutedges:
            adj = np.isin(self.ekeys, np.array(list(cutedges), np.int64)).any(1) & ~self.split
        around = np.flatnonzero(adj)
        ff = []
        src = []
        for center_offset, s in enumerate(around):
            a, b, d = map(int, f[s])
            poly = []
            for u, w in ((a, b), (b, d), (d, a)):
                poly.append(u)
                seq = cutedges.get((min(u, w) << 32) + max(u, w), [])
                poly.extend(int(k) for y, k in (seq if u < w else reversed(seq)))
            # Reuse original corners; choose a fan with no collinear boundary triangles.
            # A single interior vertex is sufficient even when several edges were split.
            for k in range(len(poly)):
                ff.append((poly[k - 1], poly[k], len(v) + len(new) + center_offset))
                src.append(s)
        add = f[around]
        mid = v[add].mean(1)
        nd, wt = c.bind(mid) if len(mid) else (np.empty((0, 4), np.int32), np.empty((0, 4)))
        nodes = np.vstack([self.nodes, c.t[r.cells[new]], nd])
        weights = np.vstack([self.w, r.weights[new], wt])
        vv = np.vstack([v, np.einsum("ij,ijk->ik", r.weights[new], c.v[c.t[r.cells[new]]]), mid])
        unchanged = np.flatnonzero(~(self.split | adj))

        source = np.hstack([unchanged, r.source[pure], np.asarray(src, int)])
        out = np.vstack([f[unchanged], mp[part], np.asarray(ff, np.int32).reshape(-1, 3)])
        # Quantize in the split cell first, then convert any midpoint to the
        # four original nodes and quantize the resulting packing once more.
        nodes, weights = quantize(nodes, weights)
        nodes, weights = pack(nodes, weights)
        return {
            "v": vv,
            "f": out,
            "ids": self.ids[source],
            "nodes": nodes,
            "weights": weights,
            "source": source,
            "split": self.split,
        }


def initialize(path):
    global lib
    scan_budget.reserve()
    lib = ct.CDLL(str(path))
    i, p = ct.c_int, ct.c_void_p
    lib.buildSearch.argtypes = [i, i, i, i, i, p, p, p, p]
    lib.buildSearch.restype = p
    lib.execute.argtypes = [p, p, ct.c_double, i, p, i]
    lib.execute.restype = i
    lib.release.argtypes = [p]
    lib.release.restype = None


class Search:
    def __init__(self, m, dirty=0, q=23, boundary=None):
        attrs = [
            np.ascontiguousarray(m[k], dtype=t)
            for k, t in [("v", "f8"), ("f", "i4"), ("nodes", "i4"), ("weights", "f8")]
        ]
        xyz, faces, nodes, weights = attrs
        if (
            not len(faces)
            or faces.min() < 0
            or faces.max() >= len(xyz)
            or nodes.shape != (len(xyz), 4)
            or weights.shape != nodes.shape
            or nodes.min() < 0
            or not np.isfinite(xyz).all()
            or not np.isfinite(weights).all()
        ):
            raise ValueError("Invalid positions, triangle indices or bindings")
        nv, nf = len(xyz), len(faces)
        if not 0 <= dirty <= nf:
            raise ValueError("Invalid changed face range")
        self.count = nodes.max()
        if boundary is not None:
            skin, surface = boundary
            if not len(surface) or surface.min() < 0 or surface.max() >= len(skin):
                raise ValueError("Invalid skin topology")
            # Both streams use the same pose. Skin nodes are its leading
            # coordinates, independent of the four-weight tissue binding.
            attrs[0] = np.ascontiguousarray(np.vstack((xyz, skin)), dtype="f8")
            attrs[1] = np.ascontiguousarray(np.vstack((faces, surface + nv)), dtype="i4")
            self.count = max(self.count, len(skin) - 1)
        self.s = lib.buildSearch(len(attrs[0]), len(attrs[1]), dirty, nv, nf, *(a.ctypes.data for a in attrs))
        self.scale = 2**q

    def __del__(self):
        if hasattr(self, "s"):
            lib.release(self.s)

    def scan(self, y):
        y = np.ascontiguousarray(y, dtype="f8")
        if y.shape[0] <= self.count or y.shape[1] != 3 or not np.all(np.isfinite(y)):
            raise ValueError("Invalid cage positions")
        dst = np.empty((25000, 2), "i4")
        # Also cover callers with their own ThreadPoolExecutor.
        with _scan_slots:
            n = lib.execute(self.s, y.ctypes.data, self.scale, len(dst), dst.ctypes.data, len(y))
        if n > len(dst):
            raise ValueError(n)
        return dst[:n].copy()


class Cage:
    def __init__(self, filename):
        arrays = np.load(filename)
        self.v = np.ascontiguousarray(arrays["v"], np.float64)
        self.t = np.ascontiguousarray(arrays["t"], np.int32)
        if self.v.shape != (26291, 3) or self.t.ndim != 2 or self.t.shape[1] != 4:
            raise ValueError("Unexpected cage dimensions")
        if self.t.min() < 0 or self.t.max() >= len(self.v) or not np.isfinite(self.v).all():
            raise ValueError("Invalid cage coordinates or cell indices")
        self.t64 = self.t.astype(np.int64)
        self.tree = igl.AABB()
        self.tree.init(self.v, self.t64)

    def bind(self, points):
        x = np.ascontiguousarray(points, np.float64)
        cells = igl.in_element(self.v, self.t64, x, self.tree)
        if (cells < 0).any():
            raise ValueError("Points outside neutral cage")
        idx = self.t[cells].copy()
        return idx, igl.barycentric_coordinates(x, *self.v[idx].transpose(1, 0, 2))


def build_tools(folder):
    global CUTTER
    scan_budget.reserve()
    here = Path(__file__).parent
    CUTTER = folder / "tetcut"
    flags = [os.environ.get("CXX", "c++"), "-std=c++17", "-O3"]
    subprocess.run([*flags, here / "tetcut.cpp", "-o", CUTTER], check=True)
    # Scan coordinates must match the WASM path's double-precision summation
    # and subsequent 23-bit position rounding, with no fused multiply-add.
    flags.extend(["-fno-fast-math", "-ffp-contract=off"])
    check = folder / "check.so"
    subprocess.run([*flags, "-shared", "-fPIC", here / "check.cpp", "-o", check], check=True)
    initialize(check)
