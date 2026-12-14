"""Read the standalone Z-Anatomy archive with Blender, retaining postcranial meshes only."""
import hashlib
from pathlib import Path
import sys
import tempfile
import zipfile

import bpy
import numpy as np

SHA = 'e029688545627bd0214b269e1063143abb580aad72b2c2445d6d8a9a0d9da736'
HYOID = ('omohyoid', 'sternohyoid', 'sternothyroid', 'thyrohyoid')


def region_for(obj):
    tags = {c.name for c in obj.users_collection}
    name = obj.name.lower()
    if 'Muscles' not in tags or 'Muscles of head' in tags or 'Head' in tags:
        return None
    if name.startswith(HYOID):
        return 'infrahyoid'
    if any(sub in name for sub in (
        'pharynge', 'digastric', 'thyroid', 'hyoid', 'arytenoid', 'platysma',
        'pelvic diaphragm', 'coccygeus', 'pubo-anal', 'sphincter', 'levator ani',
    )):
        return None
    if 'Muscles of upper limb' in tags or 'wrist' in name or 'metacarpal' in name:
        return 'arm'
    if 'Muscles of lower limb' in tags:
        return 'leg'
    return 'trunk'


def extract(source, cache):
    if hashlib.sha256(source.read_bytes()).hexdigest() != SHA:
        raise ValueError('Unexpected Z-Anatomy archive')
    records = {}
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(source) as archive:
        blend = archive.extract('Z-Anatomy/Startup.blend', tmp)
        bpy.ops.wm.open_mainfile(filepath=blend, load_ui=False, use_scripts=False)
        for obj in sorted(bpy.data.collections['4: Muscular system'].all_objects, key=lambda o: o.name):
            region = region_for(obj)
            if not region or obj.type != 'MESH' or not len(obj.data.polygons):
                continue
            mesh = obj.data
            mesh.calc_loop_triangles()
            v = np.empty(len(mesh.vertices)*3, dtype=np.float32)
            mesh.vertices.foreach_get('co', v)
            matrix = np.asarray(obj.matrix_world)
            p = (v.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]) * 1000
            if p[:, 2].min() > 1450 and 'capitis' not in obj.name.lower() and region != 'infrahyoid':
                continue
            faces = np.empty(len(mesh.loop_triangles)*3, dtype=np.int32)
            mesh.loop_triangles.foreach_get('vertices', faces)
            faces = faces.reshape(-1, 3)
            mat = np.empty(len(faces), dtype=np.int32)
            mesh.loop_triangles.foreach_get('material_index', mat)
            flags = np.array([bool(m and m.name in ('Tendon', 'Ligament')) for m in mesh.materials])
            if np.linalg.det(matrix[:3, :3]) < 0:
                faces = faces[:, ::-1]
            key = region + '|' + obj.name.lower()
            records[key + '@v'] = p.astype(np.float32)
            records[key + '@f'] = faces
            records[key + '@t'] = flags[mat] if len(flags) else np.zeros(len(faces), dtype=bool)
        # Retain reference bounds for BP3D registration, plus the six costal
        # cartilages absent from the PART-OF archive.
        for obj in bpy.data.collections['1: Skeletal system'].all_objects:
            if obj.type != 'MESH' or not len(obj.data.polygons):
                continue
            v = np.empty(len(obj.data.vertices) * 3, dtype=np.float32)
            obj.data.vertices.foreach_get('co', v)
            matrix = np.asarray(obj.matrix_world)
            p = (v.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]) * 1000
            if p[:, 2].min() < 1550:
                records['reference|' + obj.name.lower()] = np.array((p.min(0), p.max(0)))
            if obj.name.startswith(tuple(f'Costal cartilage of {i} rib.' for i in ('eighth', 'ninth', 'tenth'))):
                mesh = obj.data
                mesh.calc_loop_triangles()
                triangles = np.empty(len(mesh.loop_triangles) * 3, dtype=np.int32)
                mesh.loop_triangles.foreach_get('vertices', triangles)
                faces = triangles.reshape(-1, 3)
                key = 'thoracic|' + obj.name.lower() + '|za'
                records[key + '@v'] = p.astype(np.float32)
                records[key + '@f'] = faces[:, ::-1] if np.linalg.det(matrix[:3, :3]) < 0 else faces
    np.savez(cache, **records)
    print('Z-Anatomy:', sum(k.endswith('@v') for k in records), 'muscular and costal parts')


if __name__ == '__main__':
    extract(*map(Path, sys.argv[-2:]))
