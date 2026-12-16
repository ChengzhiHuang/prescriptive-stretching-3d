"""Read-only triage of stretching geometry reports. Never grants release approval."""

import argparse
import hashlib
import json
import math
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
DOCS = ROOT / "docs" / "九期"
ALL = set(range(1, 41))
LODS = ("desktop", "mobile")
BREATHS = (0, 0.5, 1)
KINDS = "muscleMuscle muscleBone boneBone muscleSkin boneSkin muscleSelf boneSelf".split()
GRID = {(lod, b) for lod in LODS for b in BREATHS}
UNSPECIFIED = object()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def positive(n):
    return type(n) is int and n > 0


def unique(rows):
    data = dict(rows)
    require(len(rows) == len(data), "duplicate JSON key")
    return data


def finite(text):
    value = float(text)
    require(math.isfinite(value), "nonfinite value")
    return value


def read(path, expected=UNSPECIFIED):
    raw = path.read_bytes()
    if expected is not UNSPECIFIED:
        require(hashlib.sha256(raw).hexdigest() == expected, "SHA-256 mismatch in " + path.name)
    return json.loads(raw, object_pairs_hook=unique, parse_float=finite, parse_constant=finite)


def action_set(values):
    items = list(values)
    require(items and all(positive(i) for i in items) and len(set(items)) == len(items)
            and set(items) <= ALL, "expected distinct exercise IDs from 1 to 40")
    return set(items)


class Brief:
    def __init__(self, ids, top):
        self.ids = ids
        self.top = top
        self.flags = Counter()
        self.affected = set()
        self.examples = []
        self.coverage = {}
        self.global_data = {}
        self.actions = set()

    def select(self, available):
        self.actions.update(available)
        return available if self.ids is None else self.ids & available

    def flag(self, kind, action, severity, **example):
        self.flags[kind] += 1
        if action in ALL:
            self.affected.add(action)
        if self.top:
            for key, value in example.items():
                snippet = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
                if len(snippet) > 200:
                    example[key] = snippet[:199] + "…"
            self.examples.append(dict(kind=kind, id=action, severity=round(severity, 5), **example))
            self.examples.sort(key=lambda e: -e["severity"])
            del self.examples[self.top:]

    def result(self):
        if self.ids and self.actions:
            require(self.ids <= self.actions, "requested exercises missing from report")
        scope = ("global" if not self.actions else "selected" if self.ids
                 else "catalogue" if self.actions == ALL else "partial")
        info = dict(diagnosticOnly=True, scope=scope, actions=len(self.actions & (self.ids or ALL)),
                    coverage=self.coverage, flags=self.flags, affected=sorted(self.affected),
                    examples=self.examples)
        if self.ids or scope == "partial":
            info["ids"] = sorted(self.ids or self.actions)
        if self.global_data:
            info["global"] = self.global_data
        return info


def contour(row, doc):
    # Rank by relative threshold violation. Keep only the worst witness per action.
    problems = {}
    require(row["regions"] and row["dihedrals"] and row["faces"] and
            len(row["regions"]) == 2 * len(doc["limits"]) and
            len(row["dihedrals"]) == 2 * len(doc["creaseLimits"]) and
            row["faces"].keys() == doc["faceLimits"].keys(), "missing contour regions")

    def limit(name, point, field, threshold, minimum=False, strict=False):
        value = point[field]
        delta = threshold - value if minimum else value - threshold
        if delta > 0 or (strict and delta == 0):
            problems[name] = dict(metric=name, value=round(value, 6), limit=threshold,
                                  severity=delta / threshold,
                                  **{k: point[k] for k in ("path", "step", "breath")})

    for key, bound in doc["faceLimits"].items():
        limit(key, row["faces"][key], "value", bound, key.startswith("min"))
    for side in "LR":
        knee = row["kneeCover"][side]
        limit("kneeCover" + side, knee["min"], "mm", doc["minKneeCover"], True)
        limit("kneeCover" + side, knee["max"], "mm", doc["maxKneeCover"])
        for key, bounds in doc["limits"].items():
            points = row["regions"][key + side]
            require(len(points) == len(doc["metrics"]) == len(bounds), "missing contour metrics")
            for metric, point, bound in zip(doc["metrics"], points, bounds):
                limit(key + side + "." + metric, point, "mm", bound)
        for key, bounds in doc["creaseLimits"].items():
            for j, metric in enumerate(("convex", "concave")):
                limit(key + side + "." + metric, row["dihedrals"][key + side][metric],
                      "degrees", bounds[j], strict=True)
    require(sorted(problems) == sorted(row["failures"]), "contour failure records disagree")
    return list(problems.values())


def containment(row, intervals):
    problems = []
    require(row["bundles"] and positive(row["probes"]), "missing fascicle samples")
    for b in row["bundles"]:
        frames, sweeps = b["failedFrames"], b["failedIntervals"]
        require(0 <= frames <= row["frames"] and 0 <= sweeps <= intervals and
                bool(frames) == bool(b["outside"] or b["intersections"]) and
                bool(sweeps) == bool(b["movingIntersections"]), "inconsistent bundle counts")
        if frames or sweeps:
            witness = b.get("firstOutside") or b.get("firstIntersection") or b["firstSweep"]
            problems.append(dict(bundle=b["id"], failedFrames=frames, failedIntervals=sweeps,
                                 first=witness["label"], severity=frames + sweeps))
    return problems


def profiles(doc, brief):
    rows = doc["results"]
    ids = action_set(row["id"] for row in rows)
    selected = brief.select(ids)
    bundles = "bundles" in doc
    playback = "fps" in doc
    key = "fascicles" if bundles else "returns" if playback else "contour"
    if ids == ALL:
        require(doc["paths"] == (len(ALL) if playback else 211), "missing catalogue paths")
    if not playback:
        require(positive(doc["steps"]) and doc["breaths"] and
                len(doc["breaths"]) == len(set(doc["breaths"])), "invalid profile resolution")
    frames = paths = 0
    failed = []
    if bundles:
        require(sum(len(r["bundles"]) for r in rows) == doc["bundles"] and
                (ids != ALL or doc["bundles"] == 77) and
                sum(r["probes"] for r in rows) == doc["probes"] and
                doc["movingTriangles"] * (doc["steps"] + 1) == doc["triangles"] * doc["steps"] and
                doc["intervals"] == doc["paths"] * doc["steps"] * len(doc["breaths"]),
                "fascicle totals disagree")
    for row in rows:
        n, p, i = row["frames"], row["paths"], row["id"]
        require(positive(n) and positive(p) and
                (p == 1 if playback else n == len(doc["breaths"]) * p * (doc["steps"] + 1)),
                f"invalid {key} grid for #{i}")
        issues = containment(row, p * doc["steps"] * len(doc["breaths"])) if bundles else contour(row, doc)
        if issues:
            failed.append(i)
        if i in selected:
            frames += n
            paths += p
            if issues:
                brief.flag(key, i, **max(issues, key=lambda x: x["severity"]))
    require(sum(r["frames"] for r in rows) == doc["frames"] and
            sum(r["paths"] for r in rows) == doc["paths"] and
            sorted(doc["failures"]) == sorted(failed), key + " totals disagree")
    info = dict(actions=len(selected), frames=frames, paths=paths)
    if bundles:
        info["bundles"] = sum(len(r["bundles"]) for r in rows if r["id"] in selected)
    brief.coverage[key] = info
    return ids


def windows(doc, brief):
    require(positive(doc["steps"]) and doc["breaths"], "empty projection grid")
    slugs = {r["slug"]: r["id"] for r in read(DOCS / "关节轮廓.json")["results"]}
    keys = ["results", "shoulderAndHip", "neck", "anteriorFold"]
    ids = set()
    count = samples = 0
    for key in keys:
        require(doc[key], "empty projection group")
        for row in doc[key]:
            i = slugs[row["slug"]]
            ids.add(i)
            require(positive(row["poses"]) and 0 <= row["failed"] <= row["samples"]
                    and positive(row["samples"]), "invalid window counts")
            low = row.get("min", 1) < row.get("minSection", doc["minimum"])
            leak = row.get("maxLeak", 0) > (0 if "min" in row else doc["maxThroughArm"])
            if key == "anteriorFold":
                require(0 < row["occluded"] < row["samples"], "incomplete front projection")
                low |= row["minPeak"] < doc["minimum"]
            if i in brief.select({i}):
                count += 1
                samples += row["samples"]
                if row["failed"] or low or leak:
                    brief.flag("window", i, row["failed"], preset=row["preset"], worst=row.get("worst"))
    brief.coverage["windows"] = dict(actions=len(brief.select(ids)), views=count, samples=samples)


def skin(doc, brief):
    runs = doc.get("runs", [doc])
    require(isinstance(runs, list) and runs, "empty IPC runs")
    cycles = doc.get("cycles")
    total = seen = frames = paths = 0
    coverage = {}
    for run in runs:
        ids = action_set(map(int, run["exercises"]))
        selected = brief.select(ids)
        require(not coverage or coverage.keys() == ids, "inconsistent IPC exercises")
        for i in ids:
            routes = run["exercises"][str(i)]
            require(routes and (set(routes) == {"playback"} if cycles
                    else {"setup-stretch", "stretch-resist", "resist-deepen",
                          "deepen-setup", "setup-mistake"} <= routes.keys()), "missing IPC paths")
            require(coverage.setdefault(i, set(routes)) == set(routes), "IPC paths disagree")
            n = cycles[str(i)]["frames"] if cycles else run["steps"] + 1
            require(positive(n), "invalid IPC resolution")
            total += n * len(routes)
            seen += len(routes)
            if i in selected:
                frames += n * len(routes)
                paths += len(routes)
            for name, route in routes.items():
                for kind in ("static", "swept"):
                    hits = route[kind]
                    require(isinstance(hits, list) and all(int(kind == "swept") <= t < n for t in hits),
                            "invalid IPC samples")
                    if hits and i in selected:
                        brief.flag(kind, i, len(hits), path=name, first=hits[0], breath=run.get("breath"))
    if "runs" in doc:
        require(doc["staticPoses"] == total and doc["sweptIntervals"] == total - seen and
                len(runs) == 2 and {r["breath"] for r in runs} == {0, 1}, "invalid IPC totals")
    if set(coverage) == ALL:
        require(seen == len(runs) * (len(ALL) if cycles else 211), "missing IPC coverage")
    if "totals" in doc:
        require(doc["totals"]["frames"] == total and doc["totals"]["intervals"] == total - seen,
                "invalid playback totals")
    brief.coverage["playback" if cycles else "ipc"] = dict(
        actions=len(selected), poses=frames, intervals=frames - paths)
    return set(coverage)


def atlas(doc, brief):
    # The merged release archive includes neutral poses in both totals.
    merged = isinstance(doc.get("runs"), list)
    groups = doc.get("runs", doc)
    legacy = "runs" in doc and isinstance(groups, dict)
    runs = groups if isinstance(groups, list) else [
        dict(groups[lod], lod=lod, breath=doc["breath"]) for lod in LODS if lod in groups]
    require(runs and len(runs) == len({(r["lod"], r["breath"]) for r in runs}), "missing or duplicate grid")
    if merged:
        require({(r["lod"], r["breath"]) for r in runs} == GRID and doc["paths"] == 211,
                "incomplete atlas grid")
    total = scanned = frames = checked = resumed = 0
    available = None
    for run in runs:
        ids = action_set(map(int, run["exercises"]))
        selected = brief.select(ids)
        require(available is None or ids == available, "inconsistent atlas exercises")
        available = ids
        if merged:
            require(ids == ALL and sum(r["paths"] for r in run["exercises"].values()) == doc["paths"],
                    "incomplete atlas paths")
        for key, row in [("0", run["neutral"]), *run["exercises"].items()]:
            i = int(key)
            n, m, cached = row["frames"], row["scannedFrames"], row.get("resumedFrames", 0)
            require(positive(n) and positive(m) and 0 <= cached < m <= n and
                    (i or n == 1) and ("labels" not in row or len(row["labels"]) == n),
                    "invalid atlas counts for #" + key)
            if merged and i:
                steps = doc["finerStepCount"] if i in doc["finerIds"] else doc["steps"]
                extra = row.get("returnSamplesWithHolds", 0)
                require((extra > 2 if run["breath"] == 0.5 else extra == 0) and
                        n == (steps + 1) * row["paths"] + (7 if i == 27 else 0) + extra,
                        "invalid atlas sampling for #" + key)
            total += n
            scanned += m
            if i in selected:
                frames += n
                checked += m
                resumed += cached
            if i == 4 and not legacy:
                for kind in ("crossHandBones", "crossHandTissues"):
                    contacts = row[kind]
                    require(isinstance(contacts, list), "invalid hand contacts")
                    if contacts and i in selected:
                        brief.flag(kind, i, len(contacts), lod=run["lod"], first=contacts[0])
            for kind in KINDS[:5] if legacy else KINDS:
                data = row[kind]
                peaks = [data[k] for k in ("peakTriangles", "peakPairs", "peakContourMM")]
                if merged:
                    peaks.extend(data[k] for k in ("meanTriangles", "distinctPairs", "newPairs"))
                    peaks.append(len(data["largestIncreases"]))
                require(min(peaks) >= 0, "negative atlas counts")
                if (not i or i in selected) and any(peaks):
                    brief.flag(kind, i, peaks[0], lod=run["lod"], breath=run["breath"],
                               first=(data.get("largestIncreases") or [None])[0])
            if merged or "fingerMinimum" in row:
                height = row["fingerMinimum"]["minGridUnits"]
                if height < 1 and (not i or i in selected):
                    brief.flag("fingerMinimum", i, 1 - height, lod=run["lod"], at=row["fingerMinimum"]["at"])
    if merged:
        require(total == doc["totalFrames"] and scanned == doc["scannedFrames"], "atlas totals disagree")
    brief.coverage["atlas"] = dict(actions=len(selected), groups=len(runs), actionFrames=frames,
                                   actionScanned=checked, resumed=resumed, neutral=len(runs))


def bones(doc, brief):
    # Endpoints have IDs. Crossing, rigid motion and bind metrics stay global.
    frames = endpoints = failures = 0
    peak = 0
    require(doc["paths"] == (211 if doc["steps"] else 0), "invalid skeleton paths")
    for lod in LODS:
        data = doc[lod]
        scan, records, pairs = data["intersections"], data["records"], data["pairs"]
        expected = {(0, "neutral")} | {(i, p) for i in ALL for p in ("setup", "stretch", "resist", "deepen", "mistake")}
        require(len(records) == len(expected) and {(r["id"], r["phase"]) for r in records} == expected and
                len(pairs) == len({(p["a"], p["b"]) for p in pairs}) == 12, "incomplete bone endpoints")
        require(scan["bones"] == 222 and scan["pairsPerFrame"] == scan["bones"] * (scan["bones"] - 1) // 2
                and scan["frames"] == (1 + doc["paths"] * (doc["steps"] + 1) if doc["steps"] else len(records))
                and 0 <= scan["failedFrames"] <= scan["frames"], "invalid skeleton coverage")
        for pair in pairs:
            left, right = pair["aIntoBmm"], pair["bIntoAmm"]
            require(len(left) == len(right) == len(records) and min(min(left), min(right)) >= 0
                    and max(max(left), max(right)) == pair["maxMM"]
                    and sum(max(a, b) > 0 for a, b in zip(left, right)) == pair["positiveSamples"],
                    "inconsistent endpoint depths")
        require(max(p["maxMM"] for p in pairs) == data["maxMM"], "bone depth maximum disagrees")
        peak = max(peak, data["maxMM"])
        frames += scan["frames"]
        failures += scan["failedFrames"]
        endpoints += len(records)
        motion = data["motion"]
        require(motion["intervals"] == doc["steps"] * doc["paths"] and
                len(data["bindSelfIntersections"]) == 14, "incomplete skeleton motion")
        if (scan["hits"] or scan["failedFrames"] or data["maxMM"] or any(data["bindSelfIntersections"].values())
                or max(motion["maxStepMM"], motion["maxTenthMM"]) > motion["limitMM"]):
            brief.flag("bones", "global", scan["failedFrames"], lod=lod, maxMM=data["maxMM"])
    if not all([doc[k] is True for k in ("strictPass", "motionPass", "bindPass", "zeroPenetration", "zeroCrossings")]):
        if not brief.flags["bones"]:
            brief.flag("bones", "global", 1)
    brief.global_data["bones"] = dict(frames=frames, endpoints=endpoints, failedFrames=failures, maxMM=peak)


def check_groups(stage, merged):
    rows = stage["timings"]
    require(positive(stage["jobs"]) and stage["jobs"] <= 4, "invalid worker budget")
    expected = {"cases-" + lod + "-0.5" for lod in LODS}
    for lod, breath in GRID:
        tag = f"{lod}-{breath}"
        expected.update(["pilot-" + tag + "-4", "dense-" + tag])
        expected.update(f"atlas-{tag}-{first}" for first in range(1, 41, 5))
    require(len(rows) == len(expected) and {r["key"] for r in rows} == expected, "missing timing groups")
    for row in rows:
        require(positive(row["ms"]) and positive(row["frames"]) and row["frames"] <= row["labels"]
                and row["gpuMS"] >= 0 and all(positive(row[k]) for k in ("blocks", "builds", "candidates")),
                "invalid timing group")
    for field, pilot in (("sample", True), ("series", False)):
        group = [r for r in rows if r["key"].startswith("pilot-") == pilot]
        counts = stage[field]
        require(sum(r["labels"] for r in group) == counts["frames"] and
                sum(r["frames"] for r in group) == counts["scanned"] and
                max(r["ms"] for r in group) <= counts["ms"], "inconsistent " + field + " timing")
    for name, a, b, neutral in (("dense", "denseFrames", "denseScanned", 0),
                                ("atlas", "totalFrames", "scannedFrames", len(GRID))):
        group = [r for r in rows if r["key"].startswith(name + "-")]
        require(sum(r["labels"] - 1 for r in group) + neutral == stage[a] and
                sum(r["frames"] - 1 for r in group) + neutral == stage[b], name + " timing totals disagree")
    require(all(stage[k] == merged[k] for k in ("totalFrames", "scannedFrames")) and
            stage["sample"]["ms"] < stage["estimateMS"] < stage["budgetMS"] and
            0 < stage["sample"]["ms"] + stage["series"]["ms"] <= stage["elapsedMS"] < stage["budgetMS"],
            "atlas timing inconsistent or exceeded")


def stage_hash(stage):
    # Reconstruct the exact indented Node output. JS writes small fractional
    # GPU times in decimal even when Python would choose exponent notation.
    from decimal import Decimal
    pieces = []
    for token in json.JSONEncoder(indent=2, ensure_ascii=False).iterencode(stage):
        if "e" in token and token[0].isdigit():
            x = Decimal(token)
            token = format(x, "f") if x >= Decimal("1e-6") else token.replace("e-0", "e-")
        pieces.append(token)
    return hashlib.sha256(("".join(pieces) + "\n").encode()).hexdigest()


def timing(root, brief, archive=None, verify_assets=False):
    if archive:
        hashes = archive["reports"]
        require(set(hashes) == {"图谱与体表", "图谱回归帧", "指骨精度"}, "missing archive hashes")
        combined = archive["combined"]
        stage = {k: v for k, v in archive.items() if k not in ("host", "reports", "combined")}
        receipts = combined["sha256"]
        require(stage_hash(stage) == receipts["complete.json"] and
                hashes["图谱与体表"] == receipts["merged.json"], "stale atlas receipt")
        merged = read(root / "图谱与体表.json", hashes["图谱与体表"])
        precise = read(root / "指骨精度.json", hashes["指骨精度"])
        cases = read(root / "图谱回归帧.json", hashes["图谱回归帧"])
        skeleton = read(root / "骨间接触.json", receipts["bones.json"])
        for run in merged["runs"]:
            lod = run["lod"]
            require(precise[lod]["hashes"] == cases[lod]["after"] == run["hashes"],
                    "mixed anatomy versions")
        if verify_assets:
            for lod in LODS:
                suffix = "-mobile.bin" if lod == "mobile" else ".bin"
                for name in ("human.glb", "cage.bin", "muscle" + suffix, "skeleton" + suffix):
                    folder = "src/assets" if name == "human.glb" else "public/anatomy"
                    digest = hashlib.sha256((ROOT / "web" / folder / name).read_bytes()).hexdigest()
                    require(digest == precise[lod]["hashes"][name], "stale model " + name)
    else:
        combined = read(root / "complete.json")
        if "sha256" not in combined:
            require(not (root / "atlas").exists(), "missing two-stage receipt")
            stage = combined
            merged = read(root / "merged.json")
            skeleton = None
        else:
            receipts = combined["sha256"]
            stage = read(root / "atlas/complete.json", receipts["complete.json"])
            merged = read(root / "atlas/merged.json", receipts["merged.json"])
            skeleton = read(root / "bones.json", receipts["bones.json"])
    check_groups(stage, merged)
    atlas(merged, brief)
    info = dict(stages=["atlas"] if skeleton is None else ["atlas", "bones"],
                atlasMS=stage["elapsedMS"], groups=len(stage["timings"]), budgetMS=stage["budgetMS"],
                totalFrames=stage["totalFrames"], scannedFrames=stage["scannedFrames"],
                denseFrames=stage["denseFrames"], denseScanned=stage["denseScanned"])
    if skeleton is not None:
        bones(skeleton, brief)
        b = brief.global_data["bones"]
        require(skeleton["steps"] == 100 and b["frames"] == combined["skeletonFrames"]
                and b["endpoints"] == combined["endpoints"]
                and combined["atlasWorkers"] == stage["jobs"] and combined["skeletonWorkers"] == min(2, stage["jobs"])
                and combined["budgetMS"] == stage["budgetMS"] and combined["atlasMS"] >= stage["elapsedMS"]
                and 0 < combined["skeletonMS"] <= combined["elapsedMS"] + 1 - combined["atlasMS"]
                and combined["elapsedMS"] < combined["budgetMS"], "invalid two-stage receipt")
        info.update({k: combined[k] for k in ("atlasMS", "skeletonMS", "elapsedMS")})
    brief.global_data["timing"] = info


def summary(brief):
    for name in ("关节轮廓", "回程轮廓", "肌束越界"):
        require(profiles(read(DOCS / (name + ".json")), brief) == ALL, name + " missing exercises")
    for name in ("体表连续碰撞", "整轮播放"):
        require(skin(read(DOCS / (name + ".json")), brief) == ALL, name + " missing exercises")
    windows(read(DOCS / "腋后投影.json"), brief)
    timing(DOCS, brief, read(DOCS / "图谱扫描性能.json"), verify_assets=True)


def inspect(path, brief):
    if path.is_dir():
        timing(path, brief)
        return
    doc = read(path)
    if "timings" in doc:
        timing(path.parent, brief, doc)
    elif doc.get("mode") == "skeleton":
        bones(doc, brief)
    elif "maxThroughArm" in doc:
        windows(doc, brief)
    elif "failures" in doc and "results" in doc:
        profiles(doc, brief)
    elif "exercises" in doc or "staticPoses" in doc:
        skin(doc, brief)
    elif "runs" in doc or any(k in doc for k in LODS):
        atlas(doc, brief)
    else:
        raise ValueError("unrecognized report")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("report", nargs="?", type=Path, help="one JSON report or completed scan directory")
    parser.add_argument("--summary", action="store_true", help="inspect the repository's archived results")
    parser.add_argument("--ids", help="comma-separated exercise IDs, e.g. 13,14")
    parser.add_argument("--top", type=int, choices=range(11), default=3)
    args = parser.parse_args()
    if args.summary == bool(args.report):
        parser.error("specify either --summary or a report path")
    try:
        ids = None
        if args.ids is not None:
            parts = args.ids.split(",")
            require(all(part.strip().isdecimal() for part in parts), "invalid exercise IDs")
            ids = action_set(map(int, parts))
        brief = Brief(ids, args.top)
        if args.summary:
            summary(brief)
        else:
            inspect(args.report, brief)
        result = brief.result()
    except (ValueError, KeyError, IndexError, TypeError, OSError, AttributeError, ArithmeticError, RecursionError) as exc:
        print(f"Unreadable or incomplete scan: {str(exc)[:200]}", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    return int(bool(brief.flags))


if __name__ == "__main__":
    sys.exit(main())
