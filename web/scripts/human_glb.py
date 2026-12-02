"""Access the single skinned primitive written by the human model exporter."""

import json
import struct
from contextlib import contextmanager

COMPONENT_FORMATS = {5121: "B", 5123: "H", 5125: "I", 5126: "f"}
ACCESSOR_WIDTHS = {"SCALAR": 1, "VEC3": 3, "VEC4": 4}
GLB_MAGIC = 0x46546C67
JSON_CHUNK = 0x4E4F534A
BIN_CHUNK = 0x004E4942


@contextmanager
def edit_skin(path):
    data = path.read_bytes()
    magic, version, size, json_size, json_type = struct.unpack_from("<5I", data)
    binary_start = 20 + json_size
    binary_size, binary_type = struct.unpack_from("<2I", data, binary_start)
    if (magic, version, size, json_type, binary_type, binary_start + 8 + binary_size) != (
        GLB_MAGIC, 2, len(data), JSON_CHUNK, BIN_CHUNK, len(data)
    ):
        raise ValueError("Expected one Blender GLB with a JSON chunk and a binary chunk")
    asset = json.loads(data[20:binary_start])
    binary = bytearray(data[binary_start + 8:])
    mesh, = asset["meshes"]
    primitive, = mesh["primitives"]
    skin, = asset["skins"]
    joints = [asset["nodes"][index]["name"] for index in skin["joints"]]

    def accessor(index):
        info = asset["accessors"][index]
        view = asset["bufferViews"][info["bufferView"]]
        offset = view.get("byteOffset", 0) + info.get("byteOffset", 0)
        encoding = struct.Struct("<" + COMPONENT_FORMATS[info["componentType"]] * ACCESSOR_WIDTHS[info["type"]])
        return info, offset, encoding, view.get("byteStride", encoding.size)

    def read(index):
        info, offset, encoding, stride = accessor(index)
        return [encoding.unpack_from(binary, offset + row * stride) for row in range(info["count"])]

    def write(index, rows):
        info, offset, encoding, stride = accessor(index)
        for row, values in enumerate(rows):
            encoding.pack_into(binary, offset + row * stride, *values)
        for key, bound in (("min", min), ("max", max)):
            if key in info:
                info[key] = [bound(column) for column in zip(*rows)]

    def sparse_vector_target(rows, indices):
        def append_view(payload):
            binary.extend(bytes(-len(binary) % 4))
            start = len(binary)
            binary.extend(payload)
            index = len(asset["bufferViews"])
            asset["bufferViews"].append({"buffer": 0, "byteOffset": start, "byteLength": len(payload)})
            return index
        rows = rows.astype("<f4")
        indices_view = append_view(struct.pack("<" + "H" * len(indices), *indices))
        values_view = append_view(b"".join(struct.pack("<3f", *rows[i]) for i in indices))
        info = {"componentType": 5126, "type": "VEC3", "count": len(rows),
                "min": rows.min(axis=0).tolist(), "max": rows.max(axis=0).tolist(),
                "sparse": {"count": len(indices), "indices": {"bufferView": indices_view, "componentType": 5123},
                           "values": {"bufferView": values_view}}}
        asset["accessors"].append(info)
        return len(asset["accessors"]) - 1

    yield primitive, joints, read, write, sparse_vector_target
    binary.extend(bytes(-len(binary) % 4))
    asset["buffers"][0]["byteLength"] = len(binary)

    metadata = json.dumps(asset, separators=(",", ":")).encode()
    metadata += b" " * (-len(metadata) % 4)
    header = struct.pack("<5I", GLB_MAGIC, 2, 28 + len(metadata) + len(binary), len(metadata), JSON_CHUNK)
    path.write_bytes(header + metadata + struct.pack("<2I", len(binary), BIN_CHUNK) + binary)
