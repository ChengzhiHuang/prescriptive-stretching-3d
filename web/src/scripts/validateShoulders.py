"""Offline IPC Toolkit regression. Run from web/ with a Python environment containing
ipctk 1.6.1 and numpy, e.g. PYTHON=.venv/bin/python npm run validate:shoulders.
The collision domain is the complete skinned mesh, including the legs and hands.
"""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import scan_budget

scan_budget.limit_native_threads()

import ipctk as ipc
import numpy as np


STEPS = 100
EXERCISES = ('9', '13', '14')
PATHS = {'setup-stretch', 'stretch-resist', 'resist-deepen', 'deepen-setup', 'setup-mistake'}


def export_samples(path):
    # Isolate both the bundle and the ~414 MiB motion buffer from other runs.
    script = path / 'export.mjs'
    subprocess.run(['node_modules/.bin/esbuild', 'src/scripts/surfaceSamples.mjs',
                    '--bundle', '--platform=node', '--format=esm', '--outfile=' + str(script)], check=True)
    subprocess.run(['node', script, path, ','.join(EXERCISES), str(STEPS)], check=True)


def posterior_ridges(bind, faces):
    # Bind-space region of the posterior acromion up to the lateral cap.
    # The previous five hand-selected edges are within this bilateral band.
    edges = np.sort(faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    x, y, z = bind[edges].mean(axis=1).T
    keep = (abs(x) > .15) & (abs(x) < .23) & (y > 1.42) & (z > -.05) & (z < .025)
    groups = defaultdict(list)
    for i in np.flatnonzero(keep):
        groups[tuple(edges[i])].append(i // 3)
    if not groups or any(len(indices) != 2 for indices in groups.values()):
        raise ValueError('Open shoulder surface or missing ridge coverage')
    right = np.array([bind[a, 0] < 0 for a, _ in groups])
    if min(right.sum(), (~right).sum()) < 5:
        raise ValueError('Insufficient posterior shoulder coverage')
    triangles = faces[np.array(list(groups.values()))]

    def angles(position):
        points = position[triangles]
        a, b, c = (points[:, :, k] for k in range(3))
        normals = np.cross(b - a, c - a)
        area = np.linalg.norm(normals, axis=2)
        if (area <= 1e-14).any():
            raise ValueError('Collapsed posterior shoulder triangle')
        normals /= area[:, :, None]
        cos = (normals[:, 0] * normals[:, 1]).sum(axis=1)
        degrees = np.degrees(np.arccos(np.clip(cos, -1., 1.)))
        return np.array([degrees[right].max(), degrees[~right].max()])

    print('Bilateral posterior shoulder edges (R/L)', right.sum(), (~right).sum(), flush=True)
    return angles


def validate(path):
    metadata = json.loads((path / 'index.json').read_text())
    labels = metadata['frames']
    faces = np.fromfile(path / 'faces.u32', '<u4').reshape(-1, 3).astype(np.int32)
    bind = np.fromfile(path / 'bind.f32', '<f4').reshape(-1, 3).astype(float)
    poses = np.memmap(path / 'poses.f64', mode='r', dtype='<f8', shape=(len(labels), *bind.shape))
    angles = posterior_ridges(bind, faces)

    # Every triangle participates, including tiny faces and opposing sides
    # of each crease. IPC filters pairs with shared endpoints by topology.
    edges = np.sort(faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    mesh = ipc.CollisionMesh(bind, np.unique(edges, axis=0), faces)
    errors = []
    for number in ('neutral', *EXERCISES):
        previous = None
        swept = 0
        paths = defaultdict(list)
        peak = np.zeros(2)
        static_hits, swept_hits = [], []
        for label, pose in zip(labels, poses):
            if label.split('/')[0] != number:
                continue
            if not np.isfinite(pose).all():
                raise ValueError('Invalid vertex coordinates in ' + label)
            path_name, step = ('neutral', 0) if number == 'neutral' else label.split('/')[1:]
            step = int(step)
            if step != len(paths[path_name]) or (step and previous != path_name):
                raise ValueError('Invalid sample order in ' + label)
            paths[path_name].append(step)
            peak = np.maximum(peak, angles(pose))
            current = np.asfortranarray(pose)
            # Static intersections and swept contacts are separate tests.
            # IPC uses linear vertex trajectories on each adjacent interval,
            # never an artificial jump between unrelated paths.
            if ipc.has_intersections(mesh, current):
                static_hits.append(label)
            if step:
                swept += 1
                if not ipc.is_step_collision_free(mesh, last, current):
                    swept_hits.append(label)
            previous, last = path_name, current
        if number == 'neutral':
            if len(paths['neutral']) != 1:
                raise ValueError('Missing neutral frame')
        elif not PATHS.issubset(paths) or any(len(steps) != STEPS + 1 for steps in paths.values()):
            raise ValueError('Incomplete path coverage for #' + number)
        print(f'#{number} whole body ({len(faces)} faces) | static hits {len(static_hits)}/{sum(map(len, paths.values()))}'
              f' | CCD hits {len(swept_hits)}/{swept} | peak dihedral R/L {peak[0]:.2f}°/{peak[1]:.2f}°', flush=True)
        if static_hits or swept_hits:
            errors.append(f'#{number} intersections {static_hits[:3]}, swept contacts {swept_hits[:3]}')
        if peak.max() >= 60:
            errors.append(f'#{number} posterior shoulder crease exceeds 60°')
    if errors:
        raise SystemExit('\n'.join(errors))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--samples', type=Path, help='Reuse a 100-step surfaceSamples export')
    args = parser.parse_args()
    scan_budget.reserve()
    ipc.set_num_threads(scan_budget.MAX_WORKERS)
    if args.samples:
        validate(args.samples)
    else:
        with TemporaryDirectory(prefix='stretch-shoulders-') as tmp:
            export_samples(Path(tmp))
            validate(Path(tmp))
