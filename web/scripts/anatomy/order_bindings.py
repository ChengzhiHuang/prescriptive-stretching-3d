"""Reorder the shared binding table after pack_tissues.py, before publishing.

The renderer walks vertices in part order, once per frame. Numbering a seam
position when it is first used makes these reads mostly sequential. Keep the
v2 layer format, the draw order, per-part attributes and exact binding bytes.
Also group like bytes of the shared cage for lossless transport.
"""

import argparse
import gzip
import json
import struct
from pathlib import Path

import numpy as np
from zopfli.gzip import compress


def ordered(data, layer):
    start = 4 + int.from_bytes(data[:4], "little")
    meta = json.loads(data[4:start])
    if meta["version"] != 2 or meta["layer"] != layer:
        raise ValueError("Unexpected atlas format")
    n, b, indices = (meta[k] for k in ("vertices", "bindings", "indices"))
    stride = 12 if layer == "muscle" else 10
    if not 0 < b <= n or indices <= 0 or indices % 3 or len(data) != start + indices * 4 + n * stride + b * 12:
        raise ValueError("Unexpected atlas dimensions")

    links = start + indices * 4
    original = np.cumsum(np.frombuffer(data, "<u4", n, links), dtype="<u4")
    ids, first = np.unique(original, return_index=True)
    if not np.array_equal(ids, np.arange(b)):
        raise ValueError("Out-of-range or unused binding")
    order = np.argsort(first)
    inverse = np.empty(b, dtype="<u4")
    inverse[order] = np.arange(b)
    remapped = inverse[original]
    result = bytearray(data)
    result[links:links + 4*n] = np.diff(remapped, prepend=np.uint32(0)).astype("<u4").tobytes()
    decoded = np.cumsum(np.frombuffer(result, "<u4", n, links), dtype="<u4")
    # The optional fibre stream follows the links. A 24-bit normal per
    # rendered vertex separates the cell and weight tables.
    cells = links + 4*n + (2*n if layer == "muscle" else 0)
    weights = cells + 3*b + 3*n
    for offset, width in ((cells, 3), (weights, 9)):
        before = np.frombuffer(data, "u1", b * width, offset).reshape(b, width)
        after = np.frombuffer(result, "u1", b * width, offset).reshape(b, width)
        after[:] = before[order]
        if not np.array_equal(before[original], after[decoded]):
            raise ValueError("Binding changed during reordering")
    return bytes(result)


def order_cage(data):
    """Keep the executable and model header in place. Transpose only the tables."""
    magic, version, size, model = struct.unpack_from("<4sIII", data)
    start = model + 32
    if (magic != b"CAGE" or version not in (1, 2) or model != size + 16
            or len(data) <= start or (len(data) - start) % 4):
        raise ValueError("Unexpected cage format")
    if version == 2:
        return data
    planes = np.frombuffer(data, "u1", offset=start).reshape(-1, 4).T.tobytes()
    if np.frombuffer(planes, "u1").reshape(4, -1).T.tobytes() != data[start:]:
        raise ValueError("Cage changed during byte shuffle")
    return data[:4] + struct.pack("<I", 2) + data[8:start] + planes


def pack(path, transform):
    old = path.read_bytes()
    raw = transform(gzip.decompress(old))
    packed = compress(raw, numiterations=3)
    if gzip.decompress(packed) != raw:
        raise ValueError("Invalid gzip stream")
    if packed != old:
        path.write_bytes(packed)
    print(path, len(old), "->", len(packed), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Directory containing cage.bin and the four v2 atlas files")
    args = parser.parse_args()
    pack(args.directory / "cage.bin", order_cage)
    for layer in ("skeleton", "muscle"):
        for suffix in ("", "-mobile"):
            path = args.directory / (layer + suffix + ".bin")
            pack(path, lambda data: ordered(data, layer))


if __name__ == "__main__":
    main()
