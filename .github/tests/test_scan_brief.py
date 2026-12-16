"""Run the checked-in skill from outside the repository, without a configured home."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / ".agents/skills/stretch-mesh-qa/scripts/scan_brief.py"
DOCS = ROOT / "docs/九期"


def archive(name):
    return json.loads((DOCS / (name + ".json")).read_bytes())


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


class ScanBriefTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tmp = Path(directory.name)
        self.fixture = self.tmp / "report.json"

    def run_cli(self, *args, status=0):
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-S", str(SCRIPT), *map(str, args)],
            cwd=self.tmp, text=True, encoding="utf-8", capture_output=True, timeout=5,
        )
        self.assertEqual(result.returncode, status, (result.stderr, result.stdout[:1000]))
        self.assertNotIn("Traceback", result.stderr)
        if status == 2:
            self.assertFalse(result.stdout)
            return
        self.assertLess(len(result.stdout), 8000)
        info = json.loads(result.stdout)
        self.assertTrue(info["diagnosticOnly"])
        self.assertEqual(bool(info["flags"]), bool(status))
        return info

    def test_summary_and_selected_scope(self):
        info = self.run_cli("--summary")
        self.assertEqual((info["scope"], info["actions"]), ("catalogue", 40))
        self.assertEqual(info["affected"], [])
        self.assertEqual(info["coverage"]["contour"]["paths"], 211)
        self.assertEqual(info["coverage"]["returns"]["frames"], 3185)
        self.assertEqual(info["coverage"]["fascicles"]["bundles"], 77)
        self.assertEqual(info["coverage"]["ipc"]["intervals"], 42200)
        self.assertEqual(info["coverage"]["playback"]["poses"], 123304)
        self.assertEqual(info["coverage"]["windows"]["views"], 10)
        atlas = info["coverage"]["atlas"]
        self.assertEqual(atlas["groups"], 6)
        timing = info["global"]["timing"]
        self.assertEqual(timing["totalFrames"], atlas["actionFrames"] + atlas["neutral"])
        self.assertEqual(timing["scannedFrames"], atlas["actionScanned"] + atlas["neutral"])
        self.assertEqual(timing["elapsedMS"], archive("图谱扫描性能")["combined"]["elapsedMS"])
        selected = self.run_cli("--summary", "--ids", "13,14")
        self.assertEqual((selected["scope"], selected["ids"]), ("selected", [13, 14]))
        self.assertEqual(selected["coverage"]["contour"]["paths"], 10)
        self.assertLess(selected["coverage"]["atlas"]["actionFrames"], atlas["actionFrames"])
        self.assertEqual(info["global"], selected["global"])

    def test_old_and_new_witnesses(self):
        for name, kind, flags in (("关节轮廓", "contour", 32), ("肌束越界", "fascicles", 36),
                                  ("回程轮廓", "returns", 29)):
            with self.subTest(name=name):
                old = DOCS / ("旧版" + name + ".json")
                info = self.run_cli(old, "--top", "2", status=1)
                self.assertEqual(info["flags"], {kind: flags})
                worst, second = info["examples"]
                self.assertGreaterEqual(worst["severity"], second["severity"])
                self.assertEqual(info["affected"], sorted(set(archive("旧版" + name)["failures"])))
                self.assertIn(worst["id"], info["affected"])
                self.assertIn("first" if kind == "fascicles" else "path", worst)
                self.run_cli(DOCS / (name + ".json"))
        old = DOCS / "旧版肌束越界.json"
        self.run_cli(old, "--ids", "7,8,14")
        info = self.run_cli(old, "--ids", "13,14", "--top", "0", status=1)
        self.assertEqual(info["flags"]["fascicles"], 1)
        self.assertEqual(info["affected"], [13])
        self.assertEqual(info["examples"], [])

    def test_repeated_contact_is_counted_once_per_exercise(self):
        info = self.run_cli(DOCS / "上版图谱与体表.json", "--ids", "1,2", "--top", 0, status=1)
        self.assertEqual(info["flags"]["muscleSkin"], 4)
        self.assertEqual(info["affected"], [1, 2])
        self.assertEqual(info["examples"], [])

    def test_one_grid_and_neutral_contact(self):
        run = archive("图谱与体表")["runs"][0]
        run["exercises"] = {"13": run["exercises"]["13"]}
        run["exercises"]["13"]["resumedFrames"] = 2
        single = dict(steps=200, desktop=run, breath=0)
        info = self.run_cli(write(self.fixture, single))
        self.assertEqual(info["scope"], "partial")
        self.assertEqual(info["coverage"]["atlas"]["resumed"], 2)
        self.run_cli(self.fixture, "--ids", "14", status=2)
        run["neutral"]["boneSkin"]["peakPairs"] = 1
        info = self.run_cli(write(self.fixture, single), "--ids", "13", status=1)
        self.assertEqual(info["examples"][0]["id"], 0)
        self.assertEqual(info["affected"], [])
        row = run["exercises"]["13"]
        row["resumedFrames"] = row["scannedFrames"]
        self.run_cli(write(self.fixture, single), status=2)

    def test_focus_does_not_suppress_global_bone_failures(self):
        report = archive("骨间接触")
        info = self.run_cli(write(self.fixture, report), "--ids", "13")
        self.assertEqual(info["scope"], "global")
        self.assertEqual(info["global"]["bones"]["endpoints"], 402)
        report["strictPass"] = report["motionPass"] = False
        info = self.run_cli(write(self.fixture, report), "--ids", "13", status=1)
        self.assertEqual(info["examples"][0]["id"], "global")
        self.assertEqual(info["affected"], [])
        report["desktop"]["pairs"][0]["aIntoBmm"].pop()
        self.run_cli(write(self.fixture, report), status=2)

    def test_collision_and_projection_summaries(self):
        ipc = archive("体表连续碰撞")["runs"][0]
        ipc["exercises"]["2"]["setup-stretch"]["swept"] = [9, 12]
        info = self.run_cli(write(self.fixture, ipc), status=1)
        self.assertEqual(info["examples"][0]["id"], 2)
        self.run_cli(self.fixture, "--ids", "1")
        del ipc["exercises"]["3"]["setup-stretch"]
        self.run_cli(write(self.fixture, ipc), "--ids", "1", status=2)
        windows = archive("腋后投影")
        windows["anteriorFold"][0]["maxLeak"] = 0.01
        info = self.run_cli(write(self.fixture, windows), status=1)
        self.assertEqual(info["examples"][0]["id"], 8)

    def test_broken_reports(self):
        for text in ("{", "[]", "{}", '{"a":1,"a":2}', '{"staticPoses":0,"runs":[]}',
                     '{"n":NaN}', '{"n":1e999}', '{"n":Infinity}'):
            self.fixture.write_text(text, encoding="utf-8")
            self.run_cli(self.fixture, status=2)
        for name, field in (("关节轮廓", "frames"), ("肌束越界", "intervals"),
                            ("图谱与体表", "scannedFrames"), ("体表连续碰撞", "staticPoses")):
            doc = archive(name)
            doc[field] -= 1
            self.run_cli(write(self.fixture, doc), status=2)
        atlas = archive("图谱与体表")
        atlas["runs"].pop()
        self.run_cli(write(self.fixture, atlas), status=2)

    def test_cross_report_hashes(self):
        path = self.tmp / "图谱扫描性能.json"
        for name in ("图谱扫描性能", "图谱与体表", "指骨精度", "图谱回归帧", "骨间接触"):
            shutil.copyfile(DOCS / (name + ".json"), self.tmp / (name + ".json"))
        self.run_cli(path)
        report = archive("图谱扫描性能")
        report["timings"][0]["ms"] += 1
        self.run_cli(write(path, report), status=2)
        shutil.copyfile(DOCS / path.name, path)
        (self.tmp / "指骨精度.json").write_bytes(b"{}")
        self.run_cli(path, status=2)

    def test_campaign_and_interrupted_directory(self):
        out = self.tmp / "atlas"
        out.mkdir()
        record = archive("图谱扫描性能")
        receipt = record.pop("combined")
        del record["host"], record["reports"]
        stage = write(out / "complete.json", record)
        receipt["sha256"]["complete.json"] = hashlib.sha256(stage.read_bytes()).hexdigest()
        shutil.copyfile(DOCS / "图谱与体表.json", out / "merged.json")
        atlas = self.run_cli(out)
        self.assertNotIn("bones", atlas["global"])
        self.assertEqual(atlas["global"]["timing"]["stages"], ["atlas"])
        self.run_cli(self.tmp, status=2)
        write(self.tmp / "complete.json", receipt)
        self.run_cli(self.tmp, status=2)
        shutil.copyfile(DOCS / "骨间接触.json", self.tmp / "bones.json")
        full = self.run_cli(self.tmp)
        self.assertEqual(full["global"]["bones"]["frames"], 42624)
        self.assertEqual(full["global"]["timing"]["stages"], ["atlas", "bones"])
        receipt["elapsedMS"] = receipt["budgetMS"]
        write(self.tmp / "complete.json", receipt)
        self.run_cli(self.tmp, status=2)
        record["timings"].pop()
        write(stage, record)
        self.run_cli(out, status=2)

    def test_cli_rejects_ambiguous_input(self):
        self.run_cli(status=2)
        self.run_cli("--summary", DOCS, status=2)
        for option, value in (("--top", "11"), ("--top", "-1"), ("--ids", "0"), ("--ids", "41"),
                              ("--ids", "1,1"), ("--ids", "1_2"), ("--ids", "a")):
            self.run_cli("--summary", option, value, status=2)
