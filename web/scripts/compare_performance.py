"""Alternate two production builds on one machine, or audit saved browser runs."""
import argparse
import hashlib
import json
import os
import subprocess
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from statistics import mean, median


ORDER = "old1 new1 new2 old2 new3 old3 old4 new4".split()
LAYOUTS = ["desktop", "portrait", "landscape"]
BASELINE_MS = 137


def fingerprint(path):
    data = path.read_bytes()
    return dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())


def anatomy_files(root):
    names = ("cage.bin", "muscle.bin", "skeleton.bin", "muscle-mobile.bin", "skeleton-mobile.bin")
    return {name: fingerprint(root / "anatomy" / name) for name in names}


def surface_file(root):
    files = list((root / "assets").glob("human.glb-*.bin"))
    assert len(files) == 1, f"Expected exactly one packed skin in {root}"
    return fingerprint(files[0])


def check_profile_assets(report, root):
    files = report.get("anatomyFiles")
    if root is not None:
        assert files == anatomy_files(root), "Performance data belongs to different anatomy assets"
        assert report["surfacePackage"]["packedGzip"] == surface_file(root), "Different surface package"
    if not files:
        return  # Older, standalone timing reports predate the asset manifest.
    if "muscleSwitch" in report:
        assert report["muscleSwitch"]["anatomySHA256"] == [
            {name: stat["sha256"] for name, stat in layer.items()}
            for layer in (report["previousAnatomyFiles"], files)
        ], "Muscle switch samples belong to different anatomy assets"
    for key, manifest in (("previous", report["previousAnatomyFiles"]), ("current", files)):
        for run in report["rounds"][key]:
            for view in run["surface"]:
                suffix = ".bin" if view["name"] == "desktop" else "-mobile.bin"
                for mode in ("skeleton", "muscle"):
                    seen = view["anatomy"][mode]["assets"]
                    names = ["cage.bin", "skeleton" + suffix]
                    if mode == "muscle":
                        names.append("muscle" + suffix)
                    expected = sorted((name, manifest[name]["bytes"]) for name in names)
                    actual = sorted((item["file"].split("?", 1)[0], item["bytes"]) for item in seen)
                    assert actual == expected, f"Inconsistent anatomy download in {key} {view['name']} {mode}"


class LocalFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def supplemental(previous, current):
    env = {k: v for k, v in os.environ.items() if not k.startswith("PROFILE_")}

    def run(script, flag, *args):
        return json.loads(subprocess.check_output(["node", "scripts/" + script, *args],
                                                  env={**env, flag: "1"}, text=True))

    samples = {key: run("profile_viewer.cjs", "PROFILE_NAVIGATION", root)
               for key, root in (("previous", previous), ("current", current))}
    searches = run("check_interactions.cjs", "PROFILE_SEARCH", current, previous)
    for key in samples:
        samples[key]["search40Ms"] = searches[key]
    return samples


def check_supplemental(samples):
    for key in ("previous", "current"):
        extra = samples[key]
        assert len(extra["search40Ms"]) == 8 and all(ms > 0 for ms in extra["search40Ms"])
        for name in LAYOUTS:
            assert len(extra[name]) == 9
            for row in extra[name]:
                assert row["modules"] == 1, "Repeated Stage3D download"
                assert min(row[k] for k in ("fcp", "loadedDom", "load", "steps", "total")) > 0


def profile(root, current):
    env = {k: v for k, v in os.environ.items() if not k.startswith("PROFILE_")}
    env.update(PROFILE_ANATOMY="1", PROFILE_CORRECT="1")
    if current:
        env["PROFILE_STRICT"] = "1"

    def measure(script, target):
        lines = subprocess.check_output(["node", "scripts/" + script, target], env=env, text=True)
        return [json.loads(line) for line in lines.splitlines() if line.startswith("{")]

    surface = measure("profile_viewer.cjs", root)
    # The animation probe uses a URL. Serve just the selected static build.
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(LocalFiles, directory=str(root))) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            motion = measure("profile_atlas_motion.cjs", f"http://127.0.0.1:{server.server_port}/")
        finally:
            server.shutdown()
            worker.join()
    return dict(surface=surface, atlasMotion14=motion)


def summarize(runs):
    assert len(runs) == len(ORDER) // 2
    for run in runs:
        assert [row["name"] for row in run["surface"]] == LAYOUTS
        for row in run["surface"]:
            assert not row["errors"] and row["idleFrames"] == 0 and row["start"] == row["end"]
            assert len(row["cold"]) == 5 and all(c["surfaceMs"] > 0 and c["stepsMs"] > 0 for c in row["cold"])
            for key in ("stepsMs", "surfaceMs"):
                assert row[key] == median(c[key] for c in row["cold"]), "Inconsistent cold samples"
            assert row["frames"] > 0 and row["uploadBytesPerFrame"] > 0
            for mode in ("muscle", "skeleton"):
                layer = row["anatomy"][mode]
                assert layer["firstDrawMs"] > 0 and layer["assets"]
                assert all(asset["bytes"] > 0 for asset in layer["assets"])
        assert [m["viewport"]["width"] for m in run["atlasMotion14"]] == [1440, 390]
        for motion in run["atlasMotion14"]:
            assert motion["updateIntervalMs"]["count"] > 1 and motion["updateCpuMs"]["count"] > 1

    layouts = []
    for i, name in enumerate(LAYOUTS):
        rows = [r["surface"][i] for r in runs]
        entry = dict(name=name)
        for key in ("stepsMs", "surfaceMs"):
            entry[key] = median(c[key] for row in rows for c in row["cold"])
        for key in ("frameP95Ms", "submitP95Ms", "submitMeanMs", "uploadBytesPerFrame"):
            entry[key] = median(row[key] for row in rows)
        for mode in ("muscle", "skeleton"):
            entry[mode + "Ms"] = median(row["anatomy"][mode]["firstDrawMs"] for row in rows)
        layouts.append(entry)
    motion = []
    for i in range(2):
        rows = [r["atlasMotion14"][i] for r in runs]
        assert all(r["viewport"] == rows[0]["viewport"] for r in rows)
        entry = dict(viewport=rows[0]["viewport"])
        for key in ("updateCpuMs", "updateIntervalMs"):
            entry[key] = {k: median(row[key][k] for row in rows) for k in ("mean", "median", "p95")}
        motion.append(entry)
    return dict(meanMs=round(mean(row["surfaceMs"] for row in layouts), 3), layouts=layouts, atlasMotion14=motion)


def check_muscle_switch(samples):
    assert samples["order"] == "01101001" * 10
    for name in LAYOUTS:
        before, after = samples[name]
        for values in (before, after):
            assert len(values) == 40 and all(isinstance(ms, int) and ms > 0 for ms in values)
        print(name, "cold muscle (ms):", median(before), "->", median(after))
        assert median(after) <= median(before), name + " cold muscle switch regressed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--previous", type=Path)
    source.add_argument("--verify", type=Path)
    parser.add_argument("--current", type=Path, default=Path("dist"))
    parser.add_argument("--assets", type=Path, help="Verify the surface, atlas and paired samples for a release")
    parser.add_argument("--supplemental", action="store_true", help="Also measure navigation events and catalogue search")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--muscle", type=Path, help="Include paired cold-switch samples from PROFILE_COMPARE_MUSCLE")
    parser.add_argument("--machine", default="本地 Chrome")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run without -O so all checks are active")
    if args.verify:
        if args.muscle or args.supplemental:
            parser.error("Use --muscle and --supplemental only when recording a comparison")
        report = json.loads(args.verify.read_text(encoding="utf-8"))
        if args.assets:
            assert "muscleSwitch" in report, "Missing paired cold muscle switch timings"
        assert report["initialMs"] == BASELINE_MS and report["order"] == ORDER
        rounds = report["rounds"]
    else:
        if not args.output or args.previous.resolve() == args.current.resolve():
            parser.error("Use two distinct builds and specify --output")
        for root in (args.previous, args.current):
            if not (root / "index.html").is_file() or not (root / "anatomy/cage.bin").is_file():
                parser.error(f"Expected a complete production build in {root}")
        files = anatomy_files(args.current)
        previous_files = anatomy_files(args.previous)
        surfaces = dict(originalGzip=surface_file(args.previous), packedGzip=surface_file(args.current))
        rounds = dict(previous=[], current=[])
        report = dict(initialMs=BASELINE_MS, previousBuild=args.previous.name, currentBuild=args.current.name,
                      machine=args.machine, order=ORDER, rounds=rounds, anatomyFiles=files,
                      previousAnatomyFiles=previous_files, surfacePackage=surfaces)
        if args.muscle:
            report["muscleSwitch"] = json.loads(args.muscle.read_text(encoding="utf-8"))
        check_profile_assets(report, args.current)
        for name in ORDER:
            print("Measuring", name, flush=True)
            current = name.startswith("new")
            key = "current" if current else "previous"
            rounds[key].append(profile(args.current if current else args.previous, current))
        if args.supplemental:
            report["supplemental"] = supplemental(args.previous, args.current)

    check_profile_assets(report, args.assets if args.verify else args.current)
    if "supplemental" in report:
        check_supplemental(report["supplemental"])
    summary = {key: summarize(rounds[key]) for key in ("previous", "current")}
    improvement = round(100 * (1 - summary["current"]["meanMs"] / BASELINE_MS), 2)
    print("Average cold surface (ms):", summary["previous"]["meanMs"], "->", summary["current"]["meanMs"])
    if args.verify:
        assert report["summary"] == summary and report["improvementPct"] == improvement, "Stale summary"
    else:
        report.update(summary=summary, improvementPct=improvement)
        args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    # Compare all 20 cold samples per layout. A build can pass the original
    # 137 ms budget and still be slower than the release it replaces.
    assert summary["current"]["meanMs"] <= BASELINE_MS * 0.8
    assert summary["current"]["meanMs"] <= summary["previous"]["meanMs"], "Cold surface regressed"
    if "muscleSwitch" in report:
        check_muscle_switch(report["muscleSwitch"])
    for before, after in zip(summary["previous"]["layouts"], summary["current"]["layouts"]):
        assert after["uploadBytesPerFrame"] <= before["uploadBytesPerFrame"], after["name"] + " upload grew"


if __name__ == "__main__":
    main()
