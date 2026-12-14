"""Extract the postcranial subset of BodyParts3D 4.0 PART-OF OBJ files."""
import hashlib
from pathlib import Path
import re
import sys
import zipfile

import numpy as np

SHA = "1fba9424c85fafa28ccebf939fd4a6b36cce216f51ae5936f790b0419cccee11"


def bone_class(name):
    if 'intervertebral disk' in name or name.endswith('vertebra') or name in ('atlas', 'axis'):
        return 'spine'
    if name.endswith(('rib', 'costal cartilage', 'sternum')) or name in ('manubrium', 'xiphoid process'):
        return 'thoracic'
    if name.endswith('hip bone') or name == 'sacrum':
        return 'pelvis'
    if name == 'hyoid bone':
        return 'neck'
    for bone, joint in [('scapula', 'scapula'), ('clavicle', 'clavicle'), ('humerus', 'shoulder'),
                        ('ulna', 'ulna'), ('radius', 'elbow'), ('femur', 'hip'), ('patella', 'patella'),
                        ('tibia', 'knee'), ('fibula', 'knee')]:
        if name in ('right ' + bone, 'left ' + bone):
            return joint
    if 'phalanx' in name:
        return 'ankle' if 'toe' in name else 'wrist'
    if name.endswith(('metacarpal bone', 'scaphoid', 'capitate', 'lunate', 'pisiform', 'hamate',
                      'trapezium', 'trapezoid', 'triquetral')):
        return 'wrist'
    if name.endswith(('metatarsal bone', 'talus', 'calcaneus', 'cuboid bone', 'cuneiform bone', 'foot')):
        return 'ankle'
    return None


def extract(source, cache):
    if hashlib.sha256(source.read_bytes()).hexdigest() != SHA:
        raise ValueError('Unexpected BodyParts3D archive')
    records = {}
    with zipfile.ZipFile(source) as archive:
        for obj in sorted(archive.namelist()):
            if not obj.endswith('.obj'):
                continue
            header = archive.open(obj).read(512).decode()
            name = re.search('English name : (.*)', header)[1].strip().lower()
            joint = bone_class(name)
            if not joint or name.startswith('hyoid') and 'FJ3201.' not in obj:
                continue
            data = archive.read(obj)
            v = np.fromstring(b' '.join(re.findall(rb'^v (.*)$', data, re.M)), dtype=np.float32, sep=' ').reshape(-1, 3)
            f = re.findall(rb'^f (.*)$', data, re.M)
            faces = np.fromstring(re.sub(rb'//[0-9]+', b'', b' '.join(f)), dtype=np.int32, sep=' ').reshape(-1, 3) - 1
            if len(faces) != len(f) or faces.min() < 0 or faces.max() >= len(v):
                raise ValueError('Bad OBJ topology in ' + obj)
            key = f'{joint}|{name}|{Path(obj).stem}'
            records[key + '@v'] = v
            records[key + '@f'] = faces
    np.savez(cache, **records)
    print('BodyParts3D:', len(records) // 2, 'parts')


if __name__ == '__main__':
    extract(*map(Path, sys.argv[1:]))
