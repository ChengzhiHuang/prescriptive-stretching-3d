"""Map BP3D millimetres to Z-Anatomy's posture, then fit both to HumanRig."""
import re

import numpy as np

# Anatomical right is -X. Rest rotations in HumanRig are identities.
REST = dict(pelvis=(0, 940, 0), lumbar=(0, 990, -20), thoracic=(0, 1165, -20),
            neck=(0, 1440, -15), head=(0, 1535, -7))
for side, sign in (('R', -1), ('L', 1)):
    for name, x, y, z in (
        ('clavicle', 22, 1407, 92), ('scapula', 190, 1401, 0), ('shoulder', 190, 1401, 0),
        ('elbow', 190, 1116, 0), ('ulna', 190, 1116, 0), ('elbowFold', 190, 1116, 0),
        ('wrist', 190, 861, 0), ('hip', 96, 895, 0), ('hipFold', 96, 895, 0),
        ('knee', 96, 465, 0), ('kneeFold', 96, 465, 0), ('ankle', 96, 50, 0)
    ):
        REST[name + side] = (sign*x, y, z)


def reference(name):
    """Crosswalk between the two source naming conventions."""
    labels = 'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth'.split()
    if 'intervertebral disk' in name:
        return None
    if name.endswith('vertebra'):
        level, segment, _ = name.split()
        return 'vertebra ' + segment[0] + str(labels.index(level) + 1)
    name = {'atlas': 'atlas (c1)', 'axis': 'axis (c2)', 'manubrium': 'manubrium of sternum'}.get(name, name)
    suffix = '.r' if 'right ' in name else '.l' if 'left ' in name else ''
    name = re.sub('right |left ', '', name)
    if name.endswith('costal cartilage'):
        name = 'costal cartilage of ' + name.split()[0] + ' rib'
    if 'phalanx' in name:
        part, digit = name.split(' of ')
        if 'toe' in digit:
            index = digit.split()[0]
            digit = {'big': 'first', 'little': 'fifth'}.get(index, index) + ' finger of foot'
        else:
            index = ['thumb', 'index', 'middle', 'ring', 'little'].index(digit.split()[0])
            digit = labels[index] + ' finger of hand'
        name = part + ' of ' + digit
    if name in 'capitate hamate pisiform scaphoid trapezium trapezoid triquetral lunate'.split():
        name = name.replace('triquetral', 'triquetrum') + ' bone'
    return name.replace('navicular bone of foot', 'navicular bone') + suffix


def align_bone(name, vertices, refs):
    """Fit independent anatomical bounds, since the two atlases have different poses."""
    key = reference(name)
    if key is None:
        # Disks are a separate dataset in BP3D. Interpolate the adjacent vertebra offsets.
        h = vertices[:, 2]
        levels = [925, 980, 1030, 1150, 1300, 1380, 1460]
        result = vertices * 1.034
        result[:, 0] += .7
        result[:, 1] += np.interp(h, levels, [89, 98, 101, 101, 101, 98, 89])
        result[:, 2] += np.interp(h, levels, [21, 21, 25, 32, 32, 26, 24])
        return result
    lo, hi = refs['reference|' + key]
    return (vertices - vertices.min(0)) / np.ptp(vertices, axis=0) * (hi - lo) + lo


def smooth(a, b, v):
    t = np.clip((v-a)/(b-a), 0, 1)
    return t*t*(3-2*t)


def mix(a, b, weight):
    return a + (b-a) * np.asarray(weight).reshape(-1, 1)


def fit(p, segment):
    """Match segment lengths, neutral wrist twist and body proportions in millimetres."""
    x, back, h = p.T
    width = np.abs(x)
    sign = np.sign(x)
    y = np.interp(h, [-10, 8, 82, 432, 860, 980, 1135, 1380, 1448, 1545, 1600],
                  [0, 7, 50, 465, 895, 1004, 1165, 1401, 1442, 1535, 1585])
    lateral = x * np.interp(h, [860, 1050, 1350, 1450, 1550], [1.116, 1.02, 1.09, 1.07, .94])
    depth = np.interp(h, [832, 1030, 1230, 1380, 1445, 1545], [23, 7, 8, 24, 16, 0]) - back
    # The smooth teaching head has no projecting occipital or mastoid features.
    # Pull their attachments into its contour, keeping the free neck unchanged.
    tuck = smooth(1500, 1565, h)
    lateral *= 1 - .24*tuck
    depth *= 1 - .29*tuck
    if segment in ('neck', 'infrahyoid'):
        # Keep the hyoid and its attachments together, just below the jaw.
        throat = smooth(1410, 1492, h)
        depth -= 7*throat
        y -= 13*throat
    if segment == 'thoracic':
        # Reserve soft-tissue thickness at the costal margin. Preserve posterior
        # vertebral attachments where the ribs meet the spine.
        margin = smooth(32, 115, width) * smooth(1420, 1330, h)
        lateral *= 1 - .056*margin
        depth -= np.maximum(depth, 0) * (.041 + .028*margin)
    torso = np.column_stack((lateral, y, depth))
    if segment in ('leg', 'hip', 'knee', 'ankle', 'patella', 'pelvis'):
        midline = np.interp(h, [82, 432, 860], [76, 77, 86])
        sagittal = np.interp(h, [82, 432, 860], [38, 30, 23])
        # The original feet point outward. Bring the third ray closer to the leg axis.
        foot = smooth(160, 65, h)
        center = midline + np.maximum(0, sagittal-back)*.18*foot
        leg = np.column_stack((sign*(96 + (width-center)*.96), y, (sagittal-back)*(1-.08*foot)))
        return mix(torso, leg, smooth(930, 730, h))
    if segment in ('trunk', 'arm', 'shoulder', 'elbow', 'ulna', 'wrist', 'scapula', 'clavicle'):
        # The humeral head, elbow and wrist have three distinct coronal offsets.
        # Correct the thumb-to-little-finger axis toward +Z before applying pronation.
        heights = [650, 700, 770, 855, 1100, 1380, 1435]
        u = width - np.interp(h, heights, [293, 285, 275, 263, 217, 171, 171])
        v = np.interp(h, heights, [-108, -89, -46, -14, 34, 24, 24]) - back
        angle = smooth(1105, 860, h) * np.pi/2
        length = np.interp(h, heights, [687, 727, 788, 861, 1116, 1401, 1456])
        hand = smooth(940, 825, h)
        arm = np.column_stack((sign*(190 + 11*hand + .96 * (u*np.cos(angle)-v*np.sin(angle))), length,
                               (.96 - .1*hand) * (u*np.sin(angle)+v*np.cos(angle))))
        if segment in ('shoulder', 'elbow', 'ulna', 'wrist'):
            return arm
        # Shoulder muscles fan out over the trunk and the arm. Preserve the common
        # anchor on the rib cage while following the humerus at the distal end.
        into_arm = smooth(120, 181, width)
        if segment == 'trunk':
            into_arm *= smooth(1210, 1330, h)
        return mix(torso, arm, into_arm)
    return torso


def weights_for(segment, name, side, source, p):
    """Blend girdles and multiarticular tissue while keeping shaft geometry rigid."""
    n = len(p)
    indexes = list(REST)
    weights = np.zeros((n, len(indexes)))
    width, back, h = source.T
    width = np.abs(width)
    y = p[:, 1]

    def paint(key, amount=1):
        if key not in REST:
            key += side
        weights[:] *= 1 - np.asarray(amount).reshape(-1, 1)
        weights[:, indexes.index(key)] += amount

    def trunk(height):
        paint('pelvis')
        paint('lumbar', smooth(944, 1040, height))
        paint('thoracic', smooth(1070, 1195, height))
        paint('neck', smooth(1390, 1490, height))
        paint('head', smooth(1495, 1555, height))

    if segment == 'spine':
        # Each vertebra receives a common rotation. Disks bridge adjacent vertebrae.
        trunk(y if 'disk' in name else np.mean(y))
    elif segment == 'patella':
        paint('kneeFold')
    elif segment == 'leg':
        trunk(y)
        if any(k in name for k in ('gemellus', 'piriformis', 'quadratus femoris', 'obturator')):
            paint('hip', smooth(47, 127, width))
        elif 'gluteus' in name:
            paint('hip', smooth(946, 771, h) * smooth(22, 116, width))
        elif 'adductor' in name or 'gracilis' in name or 'pectineus' in name:
            paint('hip', np.maximum(smooth(850, 675, h), smooth(42, 112, width)))
        else:
            paint('hip', smooth(960, 768, h))
        # A separate half-angle pivot retains thickness on the outer side of the fold.
        paint('knee', smooth(510, 350, h))
        paint('kneeFold', .83 * smooth(502, 443, h) * smooth(368, 426, h))
        paint('ankle', smooth(135, 36, h))
    elif segment == 'arm':
        paint('shoulder')
        if 'deltoid' in name:
            paint('clavicle' if 'clavicular' in name else 'scapula',
                  np.maximum(smooth(1294, 1414, h), smooth(183, 104, width)))
        elif any(k in name for k in ('spinatus', 'teres major', 'teres minor', 'subscapularis')):
            paint('scapula', smooth(184, 132, width))
        elif any(k in name for k in ('biceps brachii', 'long head of triceps', 'coracobrachialis')):
            paint('scapula', smooth(1290, 1406, h))
        paint('elbow', smooth(1160, 1040, h))
        # The distal radius travels with the palm. The ulna is less affected by twist.
        paint('ulna', .87 * smooth(1135, 1070, h) * smooth(875, 1095, h))
        paint('elbowFold', .60 * smooth(1150, 1100, h) * smooth(1050, 1100, h))
        paint('wrist', smooth(900, 822, h))
    elif segment in ('trunk', 'infrahyoid'):
        trunk(y)
        if 'pectoralis major' in name or 'latissimus' in name:
            paint('shoulder', smooth(119, 185, width) * smooth(1180, 1320, h))
        elif 'pectoralis minor' in name:
            paint('scapula', smooth(1290, 1398, h))
        elif 'rhomboid' in name:
            paint('scapula', smooth(12, 66, width))
        elif 'trapezius' in name:
            paint('scapula', smooth(20, 114, width))
        elif 'levator scapulae' in name:
            paint('scapula', smooth(1505, 1390, h))
        elif 'serratus anterior' in name:
            paint('scapula', smooth(42, 100, back))
        elif 'subclavius' in name:
            paint('clavicle', smooth(15, 84, width))
        elif 'omohyoid' in name:
            paint('scapula', smooth(45, 100, width))
    else:
        paint(segment)
    top = np.argsort(-weights, axis=1, kind='stable')[:, :4]
    ws = np.take_along_axis(weights, top, axis=1)
    ws = np.rint(255 * ws / ws.sum(axis=1, keepdims=True)).astype(np.int32)
    ws[:, 0] += 255 - ws.sum(axis=1)
    top[ws == 0] = 0
    return top.astype(np.uint8), ws.astype(np.uint8)
