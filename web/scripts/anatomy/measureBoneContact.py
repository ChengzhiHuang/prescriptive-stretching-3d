"""Strict standalone skeleton contact check (C++17, numpy, libigl).

From web/: python3 scripts/anatomy/measureBoneContact.py --output report.json
Add --strict --steps 20 for the release check. Use --faces-only for rapid diagnostics.
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import scan_budget

scan_budget.limit_native_threads()

import igl
import numpy as np


WEB = Path(__file__).resolve().parents[2]
PAIRS = (
    ("humerus", "ulna"), ("humerus", "radius"), ("radius", "ulna"),
    ("hip bone", "femur"), ("femur", "tibia"), ("femur", "patella"),
)
BOTH_SIDES = [
    (f"{side} {a}", f"{side} {b}")
    for side in ("right", "left") for a, b in PAIRS
]


def build(directory, metal=False):
    """Keep the bundle, BVH scanner and posed buffers local to this invocation."""
    bundle = directory / "sample.mjs"
    subprocess.run([
        "node_modules/.bin/esbuild", "scripts/anatomy/boneSamples.mjs",
        "--bundle", "--platform=node", "--format=esm",
        '--define:import.meta.env.BASE_URL="/"', f"--outfile={bundle}",
    ], check=True, cwd=WEB)
    subprocess.run(["c++", "-O3", "-std=c++17", "scripts/anatomy/intersections.cpp",
                    "-o", directory / "scan"], check=True, cwd=WEB)
    if metal:
        subprocess.run(["node", "--input-type=module", "-e",
                        "import {buildNative} from './scripts/anatomy/metal/build.mjs'; buildNative(process.argv[1]);",
                        directory], check=True, cwd=WEB)


def intersections(directory, path, records, labels, endpoints=None):
    """One BVH per named part, testing every unordered pair on every frame."""
    text = subprocess.check_output([directory / "scan", path, "--bones"], text=True)
    frames = text.split("-\n")
    if frames.pop() or len(frames) != (len(endpoints) if endpoints is not None else len(records)):
        raise ValueError("Incomplete BVH scan")
    if endpoints is not None:
        # All contacts are measured in double precision. Recompute each
        # endpoint independently with the reference scanner before using it.
        stream = path.with_suffix(".contacts").read_text().split("-\n")
        if stream.pop() or len(stream) != len(records):
            raise ValueError("Incomplete Metal scan")
        for i, frame in zip(endpoints, frames):
            if sorted(frame.splitlines()) != sorted(stream[i].splitlines()):
                raise ValueError(f"Bone contact disagreement at {records[i]}")
        frames = stream
    hits, affected, failed = {}, set(), 0
    for pose, frame in zip(records, frames):
        if not frame:
            continue
        failed += 1
        affected.add(pose["id"])
        for row in frame.splitlines():
            i, j, pairs, mm = row.split()
            a, b = labels[int(i)], labels[int(j)]
            hit = hits.setdefault((a,b), {"a": a, "b": b, "frames": 0,
                                            "peakContourMM": 0, "maxPairs": 0})
            hit["frames"] += 1
            hit["maxPairs"] = max(hit["maxPairs"], int(pairs))
            if float(mm) > hit["peakContourMM"]:
                hit["peakContourMM"] = float(mm)
                hit["at"] = pose
    return {"bones": len(labels), "pairsPerFrame": len(labels)*(len(labels)-1)//2,
            "frames": len(records), "failedFrames": failed, "affected": sorted(affected),
            "hits": sorted(hits.values(), key=lambda v: -v["peakContourMM"])}


def depths(surface, faces, sources):
    """Query all neighbouring bones together to build one AABB tree per target."""
    low, high = surface.min(axis=0), surface.max(axis=0)
    queries = []
    for vertices in sources:
        # A strictly interior point necessarily lies inside the open bounding box.
        inside = ((vertices > low) & (vertices < high)).all(axis=1)
        queries.append(vertices[inside])
    points = np.concatenate(queries)
    if not len(points):
        return [0.0] * len(queries)
    # Some anatomical boundaries meet along non-manifold edges. Face or
    # vertex pseudonormals there can classify a distant exterior point as
    # penetrating. Use the target's full solid angle, with either orientation.
    winding = igl.winding_number(surface, faces, points)
    if not np.isfinite(winding).all():
        raise ValueError("Nonfinite winding number")
    interior = np.abs(winding) > 0.5
    distance = np.zeros(len(points))
    if np.any(interior):
        squared = igl.point_mesh_squared_distance(points[interior], surface, faces)[0]
        if not np.isfinite(squared).all() or np.any(squared < 0):
            raise ValueError("Invalid vertex-to-surface distance")
        distance[interior] = np.sqrt(squared)
    result, start = [], 0
    for query in queries:
        end = start + len(query)
        result.append(float(np.max(distance[start:end], initial=0.0)))
        start = end
    return result


def measure(directory, lod, steps, faces_only, metal=False):
    module = [directory / "scan.node"] if metal else []
    subprocess.run(["node", directory / "sample.mjs", directory, lod, str(steps), *module],
                   check=True, cwd=WEB)
    meta = json.loads((directory / f"{lod}.json").read_text())
    records, endpoints = meta["records"], meta["endpoints"]
    path = directory / f"{lod}.bin"
    selected = meta["selected"]
    if len(selected) != 222 or meta["pathCount"] != 211 or len(endpoints) != 201:
        raise ValueError("Incomplete bone or action coverage")
    if len(records) != (211*(steps+1)+1 if steps else 201):
        raise ValueError("Incomplete path coverage")
    motion = meta["motion"]
    if (motion["bones"] != 18 or motion["intervals"] != 211*steps
            or not np.isfinite([motion["maxStepMM"], motion["maxTenthMM"]]).all()
            or motion["limitMM"] != 30):
        raise ValueError("Invalid driver-relative motion survey")
    scan = intersections(directory, path, records, list(selected), endpoints if metal else None)
    print(f"{lod}: {scan['bones']} bones, {scan['frames']} poses, "
          f"{scan['failedFrames']} with crossing faces", flush=True)
    if faces_only:
        return {"intersections": scan, "motion": motion}
    start = 4*(5+len(selected)+1)
    indices = np.memmap(path, mode="r", dtype=np.uint32, offset=start,
                        shape=(max(v["end"] for v in selected.values()),))
    stored = len(endpoints) if metal else len(records)
    positions = np.memmap(path, mode="r", dtype=np.float32, offset=start+indices.nbytes,
                          shape=(stored,meta["total"],3))
    if path.stat().st_size != start + indices.nbytes + positions.nbytes:
        raise ValueError("Unexpected bone sample file size")
    faces, offsets, neighbours = {}, {}, {}
    for name in sorted({name for pair in BOTH_SIDES for name in pair}):
        part = selected[name]
        ids = indices[part["first"]:part["end"]].astype(np.int64)
        faces[name] = (ids - part["start"]).reshape(-1,3)
        offsets[name] = slice(part["start"], part["start"]+part["count"])
        neighbours[name] = []
    for a, b in BOTH_SIDES:
        neighbours[a].append(b)
        neighbours[b].append(a)
    # Independent of inter-bone tests, guard the calibrated joints against
    # folded faces. Use the fitted bind pose, not a skinned approximation.
    from igl.copyleft.cgal import remesh_self_intersections
    bind = np.fromfile(directory / f"{lod}.bind", dtype=np.float32).reshape(meta["total"], 3)
    self_hits = {}
    for side in ("left", "right"):
        for kind in ("humerus", "ulna", "radius", "hip bone", "femur", "tibia", "fibula"):
            name = f"{side} {kind}"
            part = selected[name]
            start = part["start"]
            v = bind[start:start+part["count"]].astype(np.float64)
            f = indices[part["first"]:part["end"]].astype(np.int64).reshape(-1, 3) - start
            if not np.isfinite(v).all() or np.any(np.ptp(v, axis=0) == 0):
                raise ValueError(f"Missing or invalid fitted surface for {name}")
            self_hits[name] = len(remesh_self_intersections(v, f, True)[2])
    directed = {(source, target): [] for target, sources in neighbours.items()
                for source in sources}
    records = [{key: records[i][key] for key in ("id","phase")} for i in endpoints]
    for i in range(stored) if metal else endpoints:
        frame = positions[i]
        # Use each rendered surface directly, without fitting a neutral proxy.
        mm = frame.astype(np.float64) * 1000
        if not np.isfinite(mm).all():
            raise ValueError("Nonfinite bone position")
        vertices = {name: mm[section] for name, section in offsets.items()}
        for target, sources in neighbours.items():
            values = depths(vertices[target], faces[target], [vertices[s] for s in sources])
            for source, value in zip(sources, values):
                directed[source, target].append(value)
    pairs = []
    for a, b in BOTH_SIDES:
        ab, ba = directed[a, b], directed[b, a]
        peak = np.maximum(ab, ba)
        pairs.append({
            "a": a, "b": b, "aIntoBmm": ab, "bIntoAmm": ba,
            "maxMM": float(peak.max()), "at": records[int(peak.argmax())],
            "positiveSamples": int(np.count_nonzero(peak > 0)),
        })
    return {"intersections": scan, "motion": motion, "records": records, "pairs": pairs,
            "bindSelfIntersections": self_hits,
            "maxMM": max(pair["maxMM"] for pair in pairs)}


def check_regression(report, reference):
    """Compare both directions at each endpoint, never just the global maximum."""
    for lod in ("desktop", "mobile"):
        current, prior = report[lod], reference[lod]
        if current["records"] != prior["records"] or len(current["records"]) != 201:
            raise ValueError(f"{lod} pose coverage changed")
        before = {(p["a"], p["b"]): p for p in prior["pairs"]}
        for series in (prior["pairs"], current["pairs"]):
            if (len(series) != len(BOTH_SIDES)
                    or {(p["a"], p["b"]) for p in series} != set(BOTH_SIDES)):
                raise ValueError(f"{lod} bone pair coverage changed")
        for pair in current["pairs"]:
            names = pair["a"], pair["b"]
            for direction in ("aIntoBmm", "bIntoAmm"):
                measured = np.asarray(pair[direction])
                expected = np.asarray(before[names][direction])
                if any(a.shape != (201,) or not np.isfinite(a).all() or (a < 0).any()
                       for a in (measured, expected)):
                    raise ValueError(f"{lod} invalid depth series")
                # Allow 10 micrometres of platform rounding only in the
                # comparison. The independent strict flag has no tolerance.
                for i in np.flatnonzero(measured > expected + .01):
                    raise ValueError(f"{lod} {names} {direction} {current['records'][i]} "
                                     f"{expected[i]:.4f} -> {measured[i]:.4f} mm")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write the full JSON report")
    parser.add_argument("--baseline", type=Path, help="Fail on increased depth at any sampled endpoint")
    parser.add_argument("--strict", action="store_true",
                        help="Exit 1 for any positive measured penetration")
    parser.add_argument("--steps", type=int, help="Intervals per path, 0 selects endpoints only")
    parser.add_argument("--faces-only", action="store_true", help="Skip libigl for diagnostics only")
    parser.add_argument("--serial", action="store_true", help="Keep only one LOD on disk at a time")
    parser.add_argument("--metal", action="store_true",
                        help="Apple Silicon only. Stream all frames and also verify endpoints with the CPU BVH")
    args = parser.parse_args()
    if args.steps is None:
        args.steps = 20 if args.strict else 0
    if args.steps < 0 or (args.strict and (args.steps < 20 or args.steps % 20)):
        parser.error("Release checks must include every 5% sample, including movement 13 at 35%")
    if args.faces_only and (args.strict or args.baseline):
        parser.error("Diagnostics cannot replace the independent endpoint check")
    if args.baseline and args.output and args.baseline.resolve() == args.output.resolve():
        parser.error("Do not overwrite the reference measurements")
    scan_budget.reserve()
    args.serial = args.serial or scan_budget.MAX_WORKERS == 1
    report = {
        "mode": "skeleton",
        "method": "Refit the BVH of each visible bone. Test all unordered pairs for transverse "
                  "crossings with common-vertex alignment and no length tolerance. "
                  "At each endpoint, query both directions using libigl.winding_number. "
                  "Vertices with absolute winding number > 0.5 are inside the opposite bone. "
                  "Report their maximum Euclidean point-to-triangle distance in mm from "
                  "libigl.point_mesh_squared_distance. Each array follows records in order.",
        "steps": args.steps, "paths": 211 if args.steps else 0,
        "scope": "All bone pairs tested for transverse face crossings on every sampled "
                 "frame. When enabled, independent bidirectional penetration depths at "
                 "neutral and five endpoints per exercise for six joint pairs per side.",
        "criterion": "No positive endpoint penetration. No transverse crossings. "
                     "Rendered limb centroids may move at most 30 mm relative to their "
                     "driver per interval and per tenth of each motion. "
                     "Not a continuous collision proof between sampled frames.",
    }
    lods = ("desktop", "mobile")
    with TemporaryDirectory(prefix="bone-contact-") as tmp:
        directory = Path(tmp)
        build(directory, args.metal)
        # Independent LOD workers read only their own memory-mapped samples.
        with ProcessPoolExecutor(max_workers=1 if args.serial else 2) as pool:
            jobs = ((lod, pool.submit(measure, directory, lod, args.steps, args.faces_only, args.metal))
                    for lod in lods)
            # In serial mode submit the next job only after releasing the previous file.
            if not args.serial:
                jobs = list(jobs)
            for lod, job in jobs:
                result = job.result()
                (directory / f"{lod}.bin").unlink()
                report[lod] = result
                if not args.faces_only:
                    print(f"{lod}: {len(result['records'])} endpoints, peak {result['maxMM']} mm",
                          flush=True)
    report["zeroCrossings"] = all(not report[lod]["intersections"]["hits"] for lod in lods)
    report["zeroPenetration"] = None if args.faces_only else all(report[lod]["maxMM"] == 0 for lod in lods)
    report["motionPass"] = bool(args.steps >= 20 and args.steps % 20 == 0 and all(
        m["tenthIntervals"] == 2110 and max(m["maxStepMM"], m["maxTenthMM"]) <= m["limitMM"]
        for m in (report[lod]["motion"] for lod in lods)))
    report["bindPass"] = None if args.faces_only else all(
        not any(report[lod]["bindSelfIntersections"].values()) for lod in lods)
    report["strictPass"] = bool(report["motionPass"] and report["zeroCrossings"]
                                and report["zeroPenetration"] and report["bindPass"])
    if args.output:
        args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n",
                               encoding="utf-8")
    if args.baseline:
        check_regression(report, json.loads(args.baseline.read_text(encoding="utf-8")))
        print("No increase against the bone contact reference. Zero penetration:", report["zeroPenetration"])
    return int(args.strict and not report["strictPass"])


if __name__ == "__main__":
    raise SystemExit(main())
