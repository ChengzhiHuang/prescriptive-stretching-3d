"""Build independent, gzip-framed WebGL assets from two offline extractors."""
from collections import defaultdict
import gzip
import json
from pathlib import Path
import re
import struct
import sys

from fast_simplification import simplify
import numpy as np
from scipy.spatial import cKDTree

from registration import REST, align_bone, fit, weights_for

PUBLIC = Path(__file__).resolve().parents[2] / 'public'

# A teaching exercise typically targets several heads. Do not infer sides from
# chapter numbers. Only three of these demonstrations show targets on both sides.
BILATERAL = {'suboccipitals', 'pectoralis-major-2', 'pectoralis-minor-seated'}
TARGETS = {
    # In this source file "Ascending" is the cranial mesh (Z=1415..1575 mm).
    # "Descending" is the lower mesh (1120..1414 mm). Select by attachment.
    'upper-trapezius': 'ascending part of trapezius',
    'sternocleidomastoid': 'sternocleidomastoid',
    'scalenes': 'scalenus',
    'suboccipitals': 'obliquus .*capitis|rectus posterior .*capitis',
    'levator-scapulae': 'levator scapulae',
    'pectoralis-major': 'pectoralis major',
    'pectoralis-minor': 'pectoralis minor',
    'middle-trapezius-rhomboids': 'transverse part of trapezius|rhomboid',
    'latissimus-dorsi': 'latissimus dorsi',
    'infraspinatus': 'infraspinatus',
    'teres-major': 'teres major',
    'supraspinatus': 'supraspinatus',
    'gluteus-maximus': 'gluteus maximus',
    'gluteus-medius-minimus': 'gluteus medius|gluteus minimus',
    'piriformis': 'piriformis',
    'quadratus-lumborum': 'quadratus lumborum',
    'psoas-iliacus': 'psoas major|iliacus',
    'rectus-femoris': 'rectus femoris',
    'tensor-fasciae-latae': 'tensor fasciae latae|iliotibial tract',
    'hamstrings': 'biceps femoris|semitendinosus|semimembranosus',
    'short-adductors': 'adductor brevis|adductor longus|pectineus',
    'gracilis': 'gracilis',
    'gastrocnemius': 'gastrocnemius',
    'soleus': 'soleus',
    'tibialis-anterior': 'tibialis anterior',
    'biceps-brachii': 'biceps brachii',
    'triceps-brachii': 'triceps brachii',
    'forearm-flexors': 'flexor carpi|flexor digitorum superficialis|flexor digitorum profundus|palmaris longus',
    'forearm-extensors': 'extensor digitorum$|extensor digiti minimi|extensor carpi ulnaris',
    'extensor-carpi-radialis': 'extensor carpi radialis',
}


def target_parts(slugs, name):
    for slug in slugs:
        base = re.sub('-(1|2|standing|seated|lying|supine|kneeling)$', '', slug)
        if name.endswith('.l') and slug not in BILATERAL:
            continue
        if re.search(TARGETS[base], name[:-2]):
            yield slug


def weld_bone(v, f):
    # OBJ uses separate normal islands across the same vertex position. Without a
    # weld QEM pulls those coincident edges apart, particularly in the phalanges.
    _, unique, inverse = np.unique(v.round(4), axis=0, return_index=True, return_inverse=True)
    v, f = v[unique], inverse[f].astype(np.int32)
    a, b, c = f.T
    f = f[(a != b) & (a != c) & (b != c)]
    return v, f


def decimate(v, f, layer, mobile, is_target):
    if layer == 'skeleton':
        desired = min(2300, 80 + .28*len(f))
        minimum = 62
    else:
        # Preserve thin heads in proportion to length, reserving more detail for
        # the movements covered by this book. Do not let the intercostals dominate.
        desired = min(2500, 88 + len(f)*.133) * (1.26 if is_target else 1)
        minimum = 52
    count = max(minimum, round(desired * (.39 if mobile else 1.0)))
    if count < len(f):
        v, f = simplify(v, f, target_count=count, agg=7)
        # A restrained two-pass smooth reduces angular QEM ridges on large bones.
        i = f.ravel()
        degree = np.maximum(1, np.bincount(i, minlength=len(v)))
        next_i = np.roll(f, 1, axis=1).ravel()
        prev_i = np.roll(f, -1, axis=1).ravel()
        for scale in (.36, -.22):
            for axis in range(3):
                column = v[:, axis]
                total = np.bincount(i, column[next_i] + column[prev_i], minlength=len(v))
                column += scale * (total / (degree * 2) - column)
    return v, f


def appearance(v, original, faces, tendon, name, layer):
    color = np.full((len(v), 4), 255, dtype=np.uint8)
    fiber = np.zeros(len(v), dtype='<i2')
    if layer == 'skeleton':
        color[:, :3] = [158, 176, 177] if 'cartilage' in name or 'disk' in name else [208, 184, 149]
        return color, fiber

    i = faces.ravel()
    proportion = np.bincount(i, np.repeat(tendon, 3), minlength=len(original))
    proportion /= np.maximum(1, np.bincount(i, minlength=len(original)))
    fraction = proportion[cKDTree(original).query(v)[1]]
    if 'iliotibial tract' in name:
        fraction[:] = .73
    tint = (sum(map(ord, name[:-2])) % 16) - 8
    # Linear RGB. Preserve tendon transitions from the original Blender face slots.
    dark = np.array([70+tint, 19+.5*tint, 17+.5*tint])
    color[:, :3] = np.rint(dark + fraction[:, None] * (np.array([154, 115, 90]) - dark))

    # Local phase varies across, not along, the principal axis of each muscle.
    center = v - v.mean(0)
    _, axes = np.linalg.eigh(center.T @ center)
    transverse = axes[:, 1]
    if transverse[np.argmax(np.abs(transverse))] < 0:
        transverse = -transverse
    fiber[:] = np.rint(center @ transverse * 27).clip(-32767, 32767)
    return color, fiber


def build(layer, src, refs, slugs, mobile):
    streams = [[] for _ in range(6)]
    targets = defaultdict(list)
    deltoids = defaultdict(list)
    count = 0
    parts = []
    names = [k[:-2] for k in src.files if k.endswith('@v') and not k.endswith('|za@v')]
    if layer == 'skeleton':
        names.extend(k[:-2] for k in refs.files if k.endswith('|za@v'))
    for key in sorted(names):
        segment, name, *_ = key.split('|')
        side = 'R' if 'right ' in name or name.endswith('.r') else 'L'
        source = refs if key.endswith('|za') else src
        v, f = source[key+'@v'].astype(np.float64), source[key+'@f'].astype(np.int32)
        flagged = src[key+'@t'] if layer == 'muscle' else None
        hits = list(target_parts(slugs, name)) if layer == 'muscle' else []
        if layer == 'skeleton':
            # FJ3345 includes a stray opposite-side island. Exclude it before
            # computing the reference bounds so the actual cartilage stays aligned.
            if name == 'right seventh costal cartilage':
                f = f[np.all(v[f, 0] < 0, axis=1)]
                valid, remap = np.unique(f, return_inverse=True)
                v, f = v[valid], remap.astype(np.int32).reshape(-1, 3)
            if not key.endswith('|za'):
                v, f = weld_bone(v, f)
                v = align_bone(name, v, refs)

        reduced, indices = decimate(v, f, layer, mobile, bool(hits))
        p = fit(reduced, segment)
        if not np.isfinite(p).all() or not len(indices) or np.abs(p).max() > 1990:
            raise ValueError('Unusable geometry: ' + key)
        joints, weights = weights_for(segment, name, side, reduced, p)
        color, phase = appearance(reduced, v, f, flagged, name, layer)
        for slug in hits:
            targets[slug].append([count, len(p)])
        if layer == 'muscle' and 'deltoid muscle' in name:
            deltoids[side].append([count, len(p)])
        values = (np.rint(p * 16.384).astype('<i2'), joints, weights, color, phase, indices + count)
        for stream, values_for_part in zip(streams, values):
            stream.append(values_for_part)
        parts.append([count, len(p), segment, name])
        count += len(p)

    if layer == 'muscle' and set(slugs) != set(targets):
        raise ValueError('Unmapped exercises: ' + str(set(slugs) - set(targets)))
    data = [np.concatenate(stream) for stream in streams]
    assert data[-1].min() >= 0 and data[-1].max() < count and np.all(data[2].sum(1) == 255)
    data[-1] = data[-1].astype('<u2' if count <= 65535 else '<u4')
    header = dict(version=1, layer=layer, vertices=count, indices=data[-1].size, parts=parts,
                  joints=[[name, *(n/1000 for n in xyz)] for name, xyz in REST.items()], targets=targets)
    if deltoids:
        header['deltoids'] = deltoids
    meta = json.dumps(header, separators=(',', ':')).encode()
    meta += b' ' * (-len(meta) % 4)
    raw = struct.pack('<I', len(meta)) + meta + b''.join(a.tobytes() for a in data)
    output = PUBLIC / 'anatomy' / (layer + ('-mobile' if mobile else '') + '.bin')
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(gzip.compress(raw, compresslevel=8, mtime=0))
    print(output.name, 'parts', len(streams[0]), 'vertices', count, 'triangles', data[-1].size//3,
          'targets', len(targets), 'bytes', output.stat().st_size, flush=True)


if __name__ == '__main__':
    book = json.loads((PUBLIC/'data/book_index.json').read_text())
    slugs = [slug for region in book['regions'] for slug in region['stretches']]
    with np.load(sys.argv[1]) as bones, np.load(sys.argv[2]) as muscles:
        for mobile in (False, True):
            build('skeleton', bones, muscles, slugs, mobile)
            build('muscle', muscles, muscles, slugs, mobile)
