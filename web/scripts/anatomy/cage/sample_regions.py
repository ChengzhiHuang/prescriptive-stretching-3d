"""Recreate bind.npz from the 653380d reference registration.

Pass the reference work directory (final.npz, refined-5.1.npz, assets/)
and an output filename. Supply the separately refined component reference
with --components. This is a one-off material registration, independent
of subsequent changes to the displayed neutral pose and contact face cuts.
"""
import argparse
import gzip
import hashlib
import json
from pathlib import Path

import igl
import numpy as np
from scipy.spatial import cKDTree
from scipy.stats.qmc import Sobol

from build import N, TOPOLOGY


def regions(work):
    for layer, first, groups in (
        ('skeleton', 379, ['radius', 'ulna', 'femur', 'humerus', 'tibia', 'fibula']),
        ('muscle', 1, ['upper', 'deltoid']),
    ):
        data = gzip.decompress((work / 'assets' / (layer + '.bin')).read_bytes())
        names = [part[3] for part in json.loads(data[4:4+int.from_bytes(data[:4], 'little')])['parts']]
        for group in groups:
            for side in ('left', 'right'):
                def belongs(name):
                    if layer == 'skeleton':
                        return name == f'{side} {group}'
                    if not name.endswith('.' + side[0]):
                        return False
                    if group == 'upper':
                        return 'biceps brachii' in name or 'triceps brachii' in name
                    return group in name
                labels = [i for i, name in enumerate(names, first) if belongs(name)]
                if not labels:
                    raise ValueError(f'Missing {side} {group}')
                yield side + '_' + group, labels
        if layer == 'muscle':
            for label, name in enumerate(names, first):
                if any(k in name for k in ('biceps brachii', 'triceps brachii', 'deltoid muscle')):
                    yield name, [label]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--components', type=Path, required=True,
                        help='Rebuild this input from component-cuts.npz with refine.py')
    args = parser.parse_args()
    ref = np.load(args.work / 'final.npz')
    v, t = ref['v'], ref['t']
    if hashlib.sha256(v.astype('<f8').tobytes() + t.astype('<u2').tobytes()).hexdigest() != TOPOLOGY:
        raise ValueError('Different tissue cage')
    tissue = np.load(args.work / 'refined-5.1.npz')
    f, ids, nodes, xyz = (tissue[key] for key in ('f', 'ids', 'nodes', 'v'))
    # Sorted spacings give uniform tetrahedral barycentric samples.
    samples = np.sort(Sobol(d=3, seed=100).random_base2(7), axis=1)
    bary = np.diff(np.c_[np.zeros(len(samples)), samples, np.ones(len(samples))], axis=1)
    centers = v[t].mean(1)
    result = {'surface': v[:N]}
    component_mesh = False
    for name, labels in regions(args.work):
        if name.endswith(('.l', '.r')) != component_mesh:
            tissue = np.load(args.components)
            f, ids, nodes, xyz = (tissue[key] for key in ('f', 'ids', 'nodes', 'v'))
            component_mesh = True
        inside = np.isin(ids, labels)
        outward = np.vstack((f[inside[:,0] & ~inside[:,1]], f[~inside[:,0] & inside[:,1]][:, [0,2,1]]))
        used = np.unique(outward)
        vertices = xyz[used]
        nearby = cKDTree(vertices).query(centers)[0] < .055
        cells = np.flatnonzero(nearby & np.isin(t, np.unique(nodes[used])).any(1))
        query = (bary @ v[t[cells]]).reshape(-1, 3)
        winding = igl.fast_winding_number(vertices, np.searchsorted(used, outward).astype('i'), query)
        count = (winding.reshape(len(cells), -1) > .5).sum(1)
        result[name] = (cells * 256 + count)[count > 0].astype('<u4')
    np.savez_compressed(args.out, **result)


if __name__ == '__main__':
    main()
