"""Plans must be usable from a clean clone without starting any scan."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
PLAN = ROOT / ".agents/skills/stretch-mesh-qa/scripts/check_plan.py"
NPM = json.loads((ROOT / "web/package.json").read_bytes())["scripts"]


class PlannerTests(unittest.TestCase):
    def plan(self, *args, rejected=False):
        with tempfile.TemporaryDirectory() as tmp:
            call = subprocess.run([sys.executable, "-I", "-B", "-S", str(PLAN), *args],
                                  env={"PATH": "", "TMPDIR": tmp}, cwd=tmp,
                                  text=True, capture_output=True, timeout=5)
            self.assertEqual(list(Path(tmp).iterdir()), [])
        self.assertEqual(call.returncode, 2 if rejected else 0, call.stderr)
        if rejected:
            self.assertEqual(call.stdout, "")
            return
        subprocess.run(["bash", "-n"], input=call.stdout, text=True, check=True)
        for key in re.findall(r"npm run ([\w:-]+)", call.stdout):
            self.assertIn(key, NPM)
        return call.stdout

    def test_no_implicit_full_scan(self):
        summary = self.plan()
        self.assertIn("scan_brief.py --summary", summary)
        self.assertNotIn("npm run", summary)
        one = self.plan("--ids", "14", "--issue", "axilla")
        self.assertEqual(one.count("--ids 14 "), 2)
        self.assertNotIn("validate:scan", one)
        self.assertIn("STRETCH_SCAN_WORKERS=1", one)
        for invalid in (["--level", "L1"], ["--level", "L2"], ["--ids", "0"],
                        ["--ids", "14,14"], ["--ids", "41"], ["--ids", "1;echo"],
                        ["--level", "L3", "--ids", "14"], ["--level", "L3", "--lod", "mobile"]):
            self.plan(*invalid, rejected=True)

    def test_issue_specific_regressions(self):
        for issue, ids, expected in [
            ("axilla", "14", ["--ids 13,14,17", "--returns", "validate:axilla"]),
            ("shoulder", "9", ["--ids 2,8,9,18,19,25", "validate:windows"]),
            ("hand", "4", ["--ids 4,39,40", "validate:supports", "--mistake-rates", "validate:atlas-precision"]),
            ("hip-knee", "27", ["--ids 22,27,29,35", "--replay"]),
            ("pectoral", "7", ["--ids 7,8", "validate:pectoral"]),
            ("skin", "13,14", ["--ids 13 14", "--replay"]),
            ("bone", "37", ["--mode skeleton"]),
            ("volume", "37", ["--mode muscle", "--steps 100"]),
            ("atlas", "13", ["--steps 21", "--lod both", "--plan"]),
            ("fascicle", "12", ["validate:containment -- --ids 12"]),
            ("contour", "27", ["validate:contours", "--returns"]),
        ]:
            with self.subTest(issue=issue):
                plan = self.plan("--issue", issue, "--ids", ids, "--level", "L2")
                for part in expected:
                    self.assertIn(part, plan)
                self.assertNotIn("--full", plan)

    def test_all_stages_once_without_publishing(self):
        plan = self.plan("--level", "L3")
        self.assertEqual(plan.count("validate:scan -- --full"), 1)
        self.assertNotIn("validate:atlas-fast", plan)
        self.assertIn("STRETCH_SCAN_WORKERS=4", plan)
        for part in ("validate:packed", "validate:performance", "validate:collisions", "--mistake-rates",
                     "validate:rigidity", "validate:profiles", "validate:shoulders", "--catalogue"):
            self.assertIn(part, plan)
        self.assertNotIn("git push", plan)
