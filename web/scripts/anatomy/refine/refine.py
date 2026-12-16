"""Reconstruct the two conforming atlases from neutral tissue surfaces.

Run after cage/build.py and tissues.py. --verify takes directories containing
the unmodified production evaluator's poses.f64 and index.json. It also uses
scan/faces.u32 written by cage/build.py. The optional --fit mode derives a new
cut list when source geometry changes. The reference recipes preserve
the results of the offline search, including the fitted neutral coordinates.

Examples (run from web):
    python scripts/anatomy/refine/refine.py WORK 5.1 WORK/desktop.npz
    python scripts/anatomy/refine/refine.py WORK 6.7 WORK/mobile.npz --verify POSES EXTRA
    python scripts/anatomy/refine/refine.py WORK 6.7 WORK/test.npz --fit --recipe WORK/test-cuts.npz --verify POSES EXTRA
"""

import argparse
import hashlib
import json
import tempfile
from pathlib import Path

from partition import Cage, Search, Selection, SubCage, build_tools, scan_budget
import numpy as np

HERE = Path(__file__).resolve().parent


def fingerprint(mesh):
    h = hashlib.sha256()
    for k, t in [("v", "<f8"), ("v0", "<f8"), ("f", "<i4"), ("ids", "<i4")]:
        h.update(np.ascontiguousarray(mesh[k], dtype=t))
    return h.hexdigest()


def save_recipe(path, source, mesh):
    """Store only changed neutral locations and the set of source faces to clip."""
    v = mesh["v"][: len(source["v"])]
    idx = np.flatnonzero(np.any(v != source["v"], axis=1))
    np.savez_compressed(
        path,
        fingerprint=fingerprint(source),
        vertices=idx.astype("<i4"),
        fit=v[idx],
        faces=np.packbits(mesh["split"]),
    )


def read_recipe(mesh, path):
    with np.load(path) as data:
        if str(data["fingerprint"]) != fingerprint(mesh):
            raise ValueError(
                "Neutral tissue mesh differs from the registration used to build " + str(path)
            )
        v = mesh["v"].copy()
        if data["faces"].size != (len(mesh["f"]) + 7) // 8:
            raise ValueError("Inconsistent source-face selection")
        v[data["vertices"]] = data["fit"]
        selected = np.unpackbits(data["faces"], count=len(mesh["f"])).astype(bool)
    return v, selected


def restore(mesh, cage, path):
    v, selected = read_recipe(mesh, path)
    cut = Selection(cage, v, mesh["f"], mesh["ids"])
    cut.split = selected
    return cut.assemble()


def samples(folders):
    seen = set()
    for folder in folders:
        labels = json.loads((folder / "index.json").read_text())["frames"]
        if not labels:
            raise ValueError(f"Empty pose sequence in {folder}")
        data = np.memmap(folder / "poses.f64", mode="r", dtype="<f8").reshape(len(labels), -1, 3)
        if data.shape[1] not in (26291, 26292):
            raise ValueError(f"Unexpected node count in {folder}")
        for name, pose in zip(labels, data):
            digest = hashlib.sha256(pose).digest()
            if digest not in seen:
                seen.add(digest)
                yield name, pose


def verify(mesh, frames, jobs, boundary):
    search = Search(mesh, boundary=boundary)

    def check(item):
        name, pose = item
        return name, len(search.scan(pose))

    count = failed = 0
    examples = []
    with scan_budget.pose_map(jobs) as scan:
        for name, hits in scan(check, frames):
            count += 1
            if hits:
                failed += 1
                if len(examples) < 12:
                    examples.append((name, hits))
    if not count:
        raise ValueError("No poses verified")
    if failed:
        raise ValueError(f"{failed} poses have transverse intersections: {examples}")
    print("Verified", count, "different poses including self and skin contacts")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path, help="Directory with final.npz and tissues-<spacing>.npz")
    parser.add_argument("spacing", choices=("5.1", "6.7"))
    parser.add_argument("out", type=Path)
    parser.add_argument("--verify", type=Path, nargs="+", metavar="POSE_DIR")
    parser.add_argument("--jobs", type=int, default=1)
    parser.add_argument("--recipe", type=Path)
    parser.add_argument("--base-recipe", type=Path,
                        help="Start fitting from an earlier subdivision of the same neutral mesh")
    parser.add_argument("--fit", action="store_true")
    args = parser.parse_args()
    if args.jobs <= 0:
        parser.error("--jobs must be positive")
    if args.fit and (not args.verify or not args.recipe):
        parser.error("--fit needs --recipe OUTPUT.npz and --verify POSE_DIR ...")
    if args.base_recipe and (not args.fit or args.base_recipe.resolve() in
                             (args.recipe.resolve(), args.out.resolve())):
        parser.error("--base-recipe requires --fit and must be separate from both output files")
    args.jobs = scan_budget.workers(args.jobs)
    scan_budget.reserve()
    source = dict(np.load(args.work / f"tissues-{args.spacing}.npz"))
    v, f = source["v"], source["f"]
    if (
        v.ndim != 2
        or v.shape[1] != 3
        or not np.isfinite(v).all()
        or f.ndim != 2
        or f.shape[1] != 3
        or not np.issubdtype(f.dtype, np.integer)
        or f.min() < 0
        or f.max() >= len(v)
        or source["ids"].shape != (len(f), 2)
    ):
        raise ValueError("Invalid source mesh")
    if not np.array_equal(np.unique(source["ids"]), np.arange(601)):
        raise ValueError("Expected all 600 tissues and exterior label zero")
    recipe = args.recipe or HERE / f"cuts-{args.spacing}.npz"
    if args.fit and recipe.resolve() == args.out.resolve():
        parser.error("Choose separate output files for the recipe and mesh")
    # Fitting revisits the same poses. Verification alone needs only one pass.
    frames = samples(args.verify) if args.verify else None
    if args.fit:
        frames = list(frames)
    cage = SubCage(Cage(args.work / "final.npz"))
    with tempfile.TemporaryDirectory() as tmp:
        build_tools(Path(tmp))
        if args.fit:
            from fit import fit

            initial = read_recipe(source, args.base_recipe) if args.base_recipe else None
            mesh = fit(cage, args.work, source, frames, args.jobs, initial)
        else:
            mesh = restore(source, cage, recipe)
        if not np.array_equal(np.unique(mesh["ids"]), np.arange(601)):
            raise ValueError("Lost material during subdivision")
        if args.verify:
            surface = np.fromfile(args.work / "scan/faces.u32", "<u4").reshape(-1, 3)
            verify(mesh, frames, args.jobs, (cage.v[:int(surface.max()) + 1], surface))
        if args.fit:
            save_recipe(recipe, source, mesh)
    np.savez(args.out, **mesh)
    print(args.out, len(mesh["v"]), "vertices", len(mesh["f"]), "triangles")


if __name__ == "__main__":
    main()
