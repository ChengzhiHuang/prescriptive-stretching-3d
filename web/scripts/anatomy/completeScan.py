"""One deadline for fresh atlas and independent bone-contact sweeps on Apple Silicon."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import scan_budget

SECONDS = 30 * 60


def run(argv, end, env):
    # A timeout or Ctrl-C must also stop the pool and its descendants. Only
    # signal a process group started by this invocation, never other scans.
    if time.monotonic() >= end:
        raise TimeoutError("30-minute scan budget exhausted")
    start = time.monotonic()
    with subprocess.Popen(argv, env=env, start_new_session=True) as proc:
        try:
            status = proc.wait(timeout=max(0, end - time.monotonic()))
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                # Popen.__exit__ waits indefinitely. A native worker stuck
                # in a driver call must not keep the scan alive after cancel.
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
    if status:
        raise SystemExit(f"{argv[1]} exited with code {status}")
    return round((time.monotonic() - start) * 1000)


def check_bones(report):
    if (not report["strictPass"] or report["steps"] != 100 or report["paths"] != 211
            or not all(report[key] is True for key in
                       ("zeroCrossings", "zeroPenetration", "motionPass", "bindPass"))):
        raise ValueError("Incomplete skeleton acceptance")
    for lod in ("desktop", "mobile"):
        view = report[lod]
        scan = view["intersections"]
        if (scan["frames"] != 21312 or scan["bones"] != 222 or scan["pairsPerFrame"] != 24531
                or scan["failedFrames"] or scan["hits"] or len(view["records"]) != 201
                or view["maxMM"] != 0 or len(view["pairs"]) != 12):
            raise ValueError("Missing bone frames, contacts or depths for " + lod)


def main():
    start = time.monotonic()
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--output", type=Path)
    action = cli.add_mutually_exclusive_group()
    action.add_argument("--full", action="store_true")
    action.add_argument("--plan", action="store_true")
    args = cli.parse_args()
    workers = min(4, scan_budget.MAX_WORKERS)
    if not args.full:
        print(json.dumps(dict(planOnly=True, budgetSeconds=SECONDS, atlasWorkers=workers,
                              skeletonWorkers=min(workers, 2), atlasFrames=152284,
                              denseFrames=38184, skeletonFrames=42624, endpoints=402)))
        return
    if scan_budget.CI or sys.platform != "darwin" or not args.output:
        cli.error("Use --full --output NEW_DIRECTORY on a local Mac with Metal")
    scan_budget.limit_native_threads()
    env = dict(os.environ, PYTHON=sys.executable, STRETCH_SCAN_WORKERS=str(workers))
    root = args.output.resolve()
    root.mkdir()  # Never accept partial results from an earlier run.
    atlas, bones = root / "atlas", root / "bones.json"
    end = start + SECONDS

    def stop(*_):
        raise SystemExit("Scan interrupted")

    signal.signal(signal.SIGTERM, stop)
    total_atlas = run(["node", "--v8-pool-size=1", "scripts/anatomy/runMetal.mjs", "--full",
                       "--output", atlas, "--jobs", str(workers)], end, env)
    group = json.loads((atlas / "complete.json").read_bytes())
    if (group["totalFrames"] != 152284 or group["denseFrames"] != 38184
            or group["elapsedMS"] > total_atlas or group["jobs"] != workers):
        raise ValueError("Incomplete atlas acceptance")
    print("Verifying both independent skeletons", flush=True)
    total_bones = run([sys.executable, "-B", "scripts/anatomy/measureBoneContact.py",
                       "--strict", "--steps", "100", "--metal", "--output", bones], end, env)
    check_bones(json.loads(bones.read_bytes()))
    digests = {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
               for p in (atlas / "merged.json", atlas / "complete.json", bones)}
    elapsed = round((time.monotonic() - start) * 1000)
    if elapsed >= SECONDS * 1000:
        raise TimeoutError("30-minute scan budget exhausted")
    receipt = dict(budgetMS=SECONDS*1000, elapsedMS=elapsed, atlasMS=total_atlas,
                   skeletonMS=total_bones, atlasWorkers=workers, skeletonWorkers=min(2, workers),
                   skeletonFrames=42624, endpoints=402, sha256=digests)
    with (root / "complete.json").open("x") as dest:
        json.dump(receipt, dest, indent=2)
        dest.write("\n")
    print("Combined scan passed", receipt)


if __name__ == "__main__":
    main()
