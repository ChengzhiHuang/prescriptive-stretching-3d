"""Rebuild the shared tissue cage.

From web/ with node_modules installed, install the pinned requirements into a
CPython 3.12 environment and run python scripts/anatomy/cage/build.py.
The ordered tetrahedra must match the tissue bindings. Stop on topology drift.
"""
import argparse
import gzip
import hashlib
import json
import os
import struct
import subprocess
import tempfile
from itertools import combinations
from pathlib import Path

import igl
import numpy as np
import pymetis
import tetgen
import ziglang
from scipy.sparse import tril
from scipy.sparse.linalg import splu

HERE = Path(__file__).resolve().parent
WEB = HERE.parents[2]
N = 11901
TOPOLOGY = '92f1af324ac2382faca7de68418b2219c783e645d9995ad260c7f38db196ab7d'


def extract_surface(directory):
    """The skin is the boundary, but the tissue binding is in material space.

    Import faces from the production GLB. Its topology and the reference
    coordinates together must reproduce the original tetrahedralization.
    The new shoulder shape is a prescribed displacement, including at rest.
    """
    script = directory / 'sample.mjs'
    subprocess.run([WEB / 'node_modules/.bin/esbuild', 'src/scripts/surfaceSamples.mjs',
                    '--platform=node', '--format=esm', '--bundle', '--outfile=' + str(script)],
                   cwd=WEB, check=True)
    # An empty ID set is interpreted as all IDs, so specify an out-of-range ID.
    subprocess.run(['node', script, directory, '0'], cwd=WEB, check=True,
                   env=dict(os.environ, STRETCH_BREATH='0', JOINT_MODEL='src/assets/human.glb'))
    with np.load(HERE / 'bind.npz') as binding:
        surface = binding['surface']
    surface.astype('<f8').tofile(directory / 'poses.f64')
    faces = np.fromfile(directory / 'faces.u32', dtype='<u4').reshape(-1, 3)
    return surface, faces.astype(np.int32)


def mesh(points, faces):
    """Keep every skin triangle. Bisect interior chords with two fixed ends.

    Without this step a cell with four prescribed vertices can invert with no
    remaining degrees of freedom to correct the inversion.
    """
    v, t = tetgen.TetGen(points, faces).tetrahedralize(switches='pYq1.24a0.000002Q')[:2]
    if not np.array_equal(v[:N], points[:N]):
        raise ValueError('Skin vertex order changed')
    skin = {e for f in np.sort(faces, axis=1).tolist() for e in combinations(f, 2)}
    v, t = list(v), t.tolist()
    incident = {}

    def fixed_edges(cell):
        return combinations(sorted(i for i in cell if i < N), 2)

    for i, cell in enumerate(t):
        for edge in fixed_edges(cell):
            if edge not in skin:
                incident.setdefault(edge, set()).add(i)
    for edge in sorted(incident, key=lambda p: -np.linalg.norm(v[p[0]] - v[p[1]])):
        cells = incident.pop(edge)
        if not cells:
            continue
        mid = len(v)
        v.append((v[edge[0]] + v[edge[1]]) * .5)
        for i in cells:
            parent = t[i]
            for e in fixed_edges(parent):
                if e in incident:
                    incident[e].discard(i)
            for j, vertex in enumerate(edge):
                cell = parent.copy()
                cell[cell.index(vertex)] = mid
                index = len(t) if j else i
                if j:
                    t.append(cell)
                else:
                    t[i] = cell
                for e in fixed_edges(cell):
                    if e in incident:
                        incident[e].add(index)
    return np.asarray(v), np.asarray(t, dtype=np.int64)


def refine(v, t, ordered_edges):
    """Conforming bisection. Split the whole star of each selected edge."""
    incident = {i: set() for e in ordered_edges for i in e}
    cells = t.tolist()
    for i, cell in enumerate(cells):
        for j in cell:
            if j in incident:
                incident[j].add(i)
    mid = v[ordered_edges].mean(axis=1)
    for k, (a, b) in enumerate(ordered_edges):
        star = sorted(incident[a] & incident[b])
        if not star or b < N:
            raise ValueError(f'Invalid refinement edge {(a,b)}')
        for i in star:
            child = cells[i].copy()
            cells[i][cells[i].index(a)] = len(v) + k
            child[child.index(b)] = len(v) + k
            incident[a].remove(i)
            for j in child:
                if j in incident:
                    incident[j].add(len(cells))
            cells.append(child)
    return np.vstack((v, mid)), np.asarray(cells, dtype=np.int64)


def topology(surface, faces):
    v, t = mesh(surface, faces)
    # Palmar tissue around the finger bases needs extra interior nodes
    # for large changes in contact and interlacing.
    border = np.sort(t[(t < N).sum(1) == 3], axis=1)
    centers = v[border[:, :3]].mean(1)
    selected = ((np.abs(np.abs(centers[:, 0]) - .195) < .024)
                & (np.abs(centers[:, 1] - .749) < .022)
                & (np.abs(centers[:, 2] - .045) < .019))
    centers = centers[selected]
    seeds = centers + .28 * (v[border[selected, 3]] - centers)
    v, t = mesh(np.vstack([surface, seeds]), faces)
    # Ordered longest-edge refinements of cells that remained inverted in
    # the pose sweep. Store the chosen edges so rebuilding needs no pose data.
    for group in json.loads((HERE / 'refinement.json').read_text()):
        v, t = refine(v, t, group)
    digest = hashlib.sha256(v.astype('<f8').tobytes() + t.astype('<u2').tobytes()).hexdigest()
    if digest != TOPOLOGY or len(v) >= 65536:
        raise ValueError(f'Incompatible cage {digest} ({len(v)} nodes, {len(t)} cells)')
    return v, t


def regions(v, t):
    """Material quadrature for solve.c. Accumulate soft tissue first, bones last.

    Each uint32 packs a cell index and how many of 128 deterministic
    samples lay inside this tissue at registration. Geometry and tissue
    indices belong to the same SHA256-checked reference as the cut lists.
    """
    data = bytearray()
    with np.load(HERE / 'bind.npz') as binding:
        regions = [(side + '_' + group, 1.)
                   for group in ('deltoid', 'upper', 'fibula', 'tibia', 'humerus', 'femur', 'ulna', 'radius')
                   for side in ('right', 'left')]
        # The angular neutral shoulder has more room than the original
        # registration. Calibrate the individual volumes in that neutral
        # envelope, symmetrically, before sampling any of the exercises.
        components = [
            ('acromial part of deltoid muscle', 1.74),
            ('clavicular part of deltoid muscle', 1.56),
            ('lateral head of triceps brachii', 1.08),
            ('long head of biceps brachii', 1.03),
            ('long head of triceps brachii', 1.03),
            ('medial head of triceps brachii', 1.03),
            ('scapular spinal part of deltoid muscle', 1.36),
            ('short head of biceps brachii', 1.03),
        ]
        regions.extend((name + '.' + side, ratio)
                       for name, ratio in components for side in ('l', 'r'))
        # Rebalance the humeri as the last two constraints of the arm pass.
        regions.extend((side + '_humerus', 1.03) for side in ('right', 'left'))
        active = np.zeros(len(v), bool)
        for i, (name, ratio) in enumerate(regions):
            entries = binding[name]
            count = entries & 255
            if not len(entries) or not np.all((count > 0) & (count <= 128)):
                raise ValueError('Invalid tissue volume weights')
            cells = t[entries >> 8].astype('<u2')
            free = np.unique(cells[cells >= N])
            if i >= 16:
                active[free] = True
            w = count.astype('<f4') / 128
            a, b, c, d = v[cells].transpose(1, 0, 2)
            volume6 = w @ np.einsum('ij,ij->i', b - a, np.cross(c - a, d - a))
            data += struct.pack('<IId', len(cells), len(free), volume6 * ratio)
            mass = np.empty(len(w), dtype=[('nodes', '<u2', 4), ('weight', '<f4')])
            mass['nodes'], mass['weight'] = cells, w
            data += mass.tobytes() + free.tobytes()
            data += bytes(-len(data) % 8)
        # Only incident cells need rechecking between the local arm passes.
        ring = np.flatnonzero(active[t].any(1)).astype('<u4')
        data += struct.pack('<I', len(ring)) + ring.tobytes()
        data += bytes(-len(data) % 8)
    return data


def model(v, t):
    """Precompute a nested-dissection LDLᵀ solve for the free vertices."""
    stiffness = -igl.cotmatrix(v, t).tocsc()
    interior = stiffness[N:, N:].tocsr()
    graph = interior.copy()
    graph.setdiag(0)
    graph.eliminate_zeros()
    csr = pymetis.CSRAdjacency(graph.indptr.astype(np.int64), graph.indices.astype(np.int64))
    order, _ = pymetis.nested_dissection(adjacency=csr, options=pymetis.Options(seed=42))
    order = np.asarray(order)
    raw = interior[order][:, order].tocsc()
    lu = splu(raw, permc_spec='NATURAL', diag_pivot_thresh=0,
              options=dict(SymmetricMode=True, Equil=False))
    if not np.array_equal(lu.perm_r, np.arange(len(order))) or lu.U.diagonal().min() <= 0:
        raise ValueError('Interior stiffness is not positive definite')
    lower = tril(lu.L, k=-1, format='csc')
    rhs = -stiffness[N:, :N][order].tocsr()
    for sparse in (lower, rhs):
        sparse.sort_indices()
        sparse.eliminate_zeros()
    # Keep this order in sync with initialize() in solve.c.
    out = bytearray(struct.pack('<8I', N, len(v), len(t), lower.nnz, rhs.nnz,
                                24 * 1024 * 1024, 0, 0) + bytes(256))
    for arr, dtype in [(v, '<f8'), (t, '<u2'), (order, '<u2'),
                       (lower.indptr, '<u4'), (lower.indices, '<u2'), (lower.data, '<f4'),
                       (rhs.indptr, '<u4'), (rhs.indices, '<u2'), (rhs.data, '<f4'),
                       (1 / lu.U.diagonal(), '<f8')]:
        out.extend(arr.astype(dtype).tobytes())
        out.extend(bytes(-len(out) % 8))
    extra = regions(v, t)
    struct.pack_into('<I', out, 24, len(extra))
    return out + extra


def compile_wasm(directory):
    zig = Path(ziglang.__file__).parent / 'zig'
    out = directory / 'solve.wasm'
    subprocess.run([zig, 'cc', '-target', 'wasm32-freestanding', '-O3', '-ffp-contract=off',
                    '-fno-builtin', '-nostdlib', '-Wl,--no-entry', '-Wl,--strip-all',
                    '-Wl,--export=initialize', '-Wl,--export=solve', '-Wl,--export=deform', '-Wl,--export=base',
                    '-Wl,--export-memory', HERE / 'solve.c', '-o', out], check=True,
                   env=dict(os.environ, ZIG_LOCAL_CACHE_DIR=str(directory / 'local'),
                            ZIG_GLOBAL_CACHE_DIR=str(directory / 'global')))
    return out.read_bytes()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=WEB / 'public/anatomy/cage.bin')
    parser.add_argument('--work', type=Path,
                        help='Export final.npz (v, t) plus scan/faces.u32 and neutral skin')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        sample = (args.work.resolve() / 'scan') if args.work else directory
        v, t = topology(*extract_surface(sample))
        if args.work:
            np.savez(args.work / 'final.npz', v=v, t=t)
        wasm = compile_wasm(directory)
        body = struct.pack('<4sIII', b'CAGE', 1, len(wasm), 16 + len(wasm)) + wasm + model(v, t)
        asset = gzip.compress(body, compresslevel=6, mtime=0)
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_bytes(asset)
    print(f'{args.out} — {len(v)} nodes, {len(t)} cells, {len(asset)} bytes')


if __name__ == '__main__':
    main()
