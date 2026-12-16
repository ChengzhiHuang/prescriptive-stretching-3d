"""Fit a conforming tissue mesh to captured poses without changing the skin or poses.

Only neutral vertices and triangle subdivision are optimized. Every sheet keeps
its material pair. Every candidate is rescanned after weight quantization.
"""

from partition import Search, Selection, cut, pack, quantize, scan_budget
import igl
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree


def neutral_pairs(v, f):
    indices = np.repeat(np.arange(len(v), dtype=np.int32)[:, None], 4, axis=1)
    weights = np.zeros((len(v), 4))
    weights[:, 0] = 1
    return Search({"v": v, "f": f, "nodes": indices, "weights": weights}).scan(v)


def creases(v, f):
    """Find opposing surface sheets squeezed onto nearly the same side of an edge."""
    a, b = f.ravel(), np.roll(f, -1, axis=1).ravel()
    key = (np.minimum(a, b).astype(np.int64) << 32) + np.maximum(a, b)
    order = np.argsort(key, kind="stable")
    key = key[order]
    x, y, z = v[f].transpose(1, 0, 2)
    normal = np.cross(y - x, z - x)
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-12)
    sign = np.sign(a - b)
    marked = np.zeros(len(f), bool)
    for delta in range(1, len(key)):
        i = np.flatnonzero(key[delta:] == key[:-delta])
        if not len(i):
            break
        left, right = order[i], order[i + delta]
        cosine = np.einsum("ij,ij->i", normal[left // 3], normal[right // 3]) * sign[left] * sign[right]
        bad = cosine > np.cos(0.035)
        marked[left[bad] // 3] = True
        marked[right[bad] // 3] = True
    return np.unique(f[marked])


def prepare(cage, source, skin, surface):
    """Relax pinch points and pull chords spanning finger clefts into the skin."""
    v, f, v0 = source["v"].copy(), source["f"], source["v0"]
    selected = creases(v, f)
    v[selected] += 0.18 * (v0[selected] - v[selected])
    near = np.arange(len(f))
    for iteration in range(22):
        hits = neutral_pairs(v, f)
        outside = near[cut(v, f[near], cage.v, cage.t).fraction < 1 - 1e-9]
        if not len(hits) and not len(outside):
            return v
        pinched = np.unique(f[hits])
        v[pinched] += 0.18 * (v0[pinched] - v[pinched])
        active = np.union1d(pinched, f[outside])
        d, _, _, n = igl.signed_distance(v[active], skin, surface, igl.SIGNED_DISTANCE_TYPE_PSEUDONORMAL)
        margin = min(0.0034, 0.00019 * 1.5**iteration)
        shift = np.maximum(d + np.where(np.isin(active, f[outside]), margin, 0.00009), 0)
        v[active] -= shift[:, None] * n
        near = np.flatnonzero(np.isin(f, active).any(1))
    raise ValueError(f"Neutral registration unresolved: {len(outside)} outside, {len(hits)} crossing")


def grow(f, mask):
    return np.isin(f, np.unique(f[mask])).any(1)


def tissue_faces(contacts, size):
    # A packed vertex is bound to a valid tetrahedron, but a chord between
    # two different cells can cut across a concave fold. Subdivide the
    # offending tissue face; the boundary is prescribed and must not move.
    skin = contacts[:, 1] >= size
    assert np.all(contacts[:, 0] < size)
    contacts[skin, 1] = contacts[skin, 0]
    return contacts


def scan(mesh, frames, changed, pose_map, boundary):
    # Full pass on the first iteration. Reuse the geometric fact that two
    # unchanged, previously disjoint triangles remain disjoint.
    dirty = changed[mesh["source"]]
    order = np.r_[np.flatnonzero(~dirty), np.flatnonzero(dirty)]
    search = Search({**mesh, "f": mesh["f"][order]}, len(order) - int(dirty.sum()), boundary=boundary)
    pairs, counts = [], []
    for result in pose_map(search.scan, frames):
        counts.append(len(result))
        if len(result):
            pairs.append(result)
    hits = tissue_faces(np.vstack(pairs), len(order)) if pairs else np.empty((0, 2), dtype=np.int32)
    return mesh["source"][order[hits]], counts


def contact_witnesses(pairs, counts):
    """Keep a range of reproducing poses for every crossing source-face pair.

    This only selects the objective of the local search. The outer scan still
    covers every pose, as does the independent verification before saving.
    """
    poses = np.repeat(np.arange(len(counts)), counts)
    grouped = {}
    for (a, b), frame in zip(pairs, poses):
        ids = grouped.setdefault((min(a, b), max(a, b)), [])
        if not ids or ids[-1] != frame:
            ids.append(frame)
    return {
        ids[i]
        for ids in grouped.values()
        for i in np.linspace(0, len(ids) - 1, min(len(ids), 16), dtype=int)
    }


def improve(v, f, cage, split, source, poses, skin, surface, pose_map, iteration):
    """Improve finite-precision clearance at compressed cells in neutral space.

    Form independent neighbourhoods, then minimize transverse contacts under
    small bounded translations and vertex offsets. Reject any trial leaving
    the tetrahedral domain. The subsequent global scan checks patch borders.
    """
    centers = np.unique(f[source])
    pairs = cKDTree(v[centers]).query_pairs(0.010, output_type="ndarray")
    graph = coo_matrix((np.ones(len(pairs)), pairs.T), shape=(len(centers), len(centers)))
    groups, region = connected_components(graph, directed=False)
    ids = np.full(len(v), -1, int)
    ids[centers] = region
    labels = ids[f].max(1)
    local = np.flatnonzero((labels >= 0) & split)
    _, _, _, normal = igl.signed_distance(
        v[centers], skin, surface, igl.SIGNED_DISTANCE_TYPE_PSEUDONORMAL
    )
    # An enclosing BVH query saves most of the repeated offline clipping cost.
    lo, hi = cage.v[cage.t].min(1), cage.v[cage.t].max(1)
    possible = np.zeros(len(cage.t), bool)
    for zone in range(groups):
        pts = v[f[local[labels[local] == zone]]].reshape(-1, 3)
        if len(pts):
            possible |= ((lo <= pts.max(0) + 0.003) & (hi >= pts.min(0) - 0.003)).all(1)
    cells = cage.t[possible]
    trial, result = v.copy(), v.copy()
    # Local cuts only require vertices incident to the affected faces.
    patch, indices = np.unique(f[local], return_inverse=True)
    triangles = indices.reshape(-1, 3)
    best = np.full(groups, np.inf)
    rng = np.random.default_rng(9098377 + iteration)
    for i in range(128):
        if i:
            direction = rng.normal(size=(groups, 3))
            direction /= np.linalg.norm(direction, axis=1)[:, None]
            step = 10 ** rng.uniform(-5.8, -2.88)
            delta = direction[region] - 0.27 * normal
            if i % 3 == 1:
                delta = rng.normal(size=(len(centers), 3))
            elif i % 3 == 2:
                delta.fill(0)
                delta[i % len(centers)] = direction[0]
            trial[centers] = v[centers] + np.clip(step * delta, -0.0015, 0.0015)
        pieces = cut(trial[patch], triangles, cage.v, cells)
        nodes, weights = pack(*quantize(cells[pieces.cells], pieces.weights.copy()))
        query = Search(
            {"v": pieces.pose(cells, cage.v), "f": pieces.f, "nodes": nodes, "weights": weights},
            boundary=(skin, surface),
        )
        pairs = tissue_faces(np.vstack(list(pose_map(query.scan, poses))), len(pieces.f))
        zone = labels[local[pieces.source[pairs]]]
        score = np.bincount(zone.ravel(), minlength=groups).astype(float)
        score[labels[local[np.abs(pieces.fraction - 1) > 1.0e-9]]] = np.inf
        better = score < best
        select = centers[better[region]]
        result[select] = trial[select]
        best[better] = score[better]
        if not best.any():
            break
    return result, np.isin(f, centers).any(1)


def fit(cage, work, source, frames, jobs, initial=None):
    surface = np.fromfile(work / "scan/faces.u32", "<u4").reshape(-1, 3).astype(np.int64)
    skin = cage.v[: surface.max() + 1]
    f = source["f"]
    # Reuse prior cuts when only a pose correction has changed. The first
    # iteration and the final verification still test the entire mesh.
    v, split = initial if initial is not None else (
        prepare(cage, source, skin, surface), np.zeros(len(f), bool)
    )
    changed = np.ones(len(f), bool)
    active = set()
    poses = [p for _, p in frames]
    selection = Selection(cage, v, f, source["ids"])
    with scan_budget.pose_map(jobs) as pose_map:
        for iteration in range(48):
            selection.split[:] = split
            mesh = selection.assemble()
            pairs, counts = scan(mesh, poses, changed, pose_map, (skin, surface))
            print("Pass", iteration, "cuts", int(split.sum()), "crossings", len(pairs), flush=True)
            if not len(pairs):
                return mesh
            new_sources = np.zeros(len(f), bool)
            new_sources[pairs] = True
            new_sources &= ~split
            if new_sources.any():
                added = grow(f, new_sources) & ~split
                split |= added
                changed = grow(f, added)
                changed[pairs] = True
                continue
            # Frames that only required subdivision would otherwise be tested
            # in every random trial even after their contacts were resolved.
            active.update(contact_witnesses(pairs, counts))
            sample = [poses[i] for i in sorted(active)]
            print("Fitting local clearances on", len(sample), "poses", flush=True)
            v, moved = improve(v, f, cage, split, pairs, sample, skin, surface, pose_map, iteration)
            changed = grow(f, moved)
            selection = Selection(cage, v, f, source["ids"])
    raise ValueError("Adaptive refinement did not converge; no recipe was saved")
