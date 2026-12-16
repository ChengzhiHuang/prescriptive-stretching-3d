"""Exercise the workflow's actual CLI and Git history, including missing bases."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import yaml


GITHUB = Path(__file__).resolve().parents[1]
SKILL = ".agents/skills/stretch-mesh-qa/"


class GitRouteTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "repo"
        self.root.mkdir()
        self.event = self.root.parent / "event.json"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        self.git("init", "-q")
        self.git("config", "user.name", "Route Test")
        self.git("config", "user.email", "route@example.invalid")
        self.write("README.md", "initial")
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, env=self.env,
                                       text=True).strip()

    def write(self, name, text="content"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "--quiet", "--allow-empty", "-m", "fixture")
        return self.git("rev-parse", "HEAD")

    def mode(self, event, payload, sha):
        self.event.write_text(json.dumps(payload))
        result = subprocess.run(
            [sys.executable, "-B", str(GITHUB / "ci/route.py")],
            env=dict(self.env, GITHUB_EVENT_NAME=event, GITHUB_SHA=sha,
                     GITHUB_EVENT_PATH=str(self.event)),
            cwd=self.root, capture_output=True, text=True, check=True,
        )
        return result.stdout.strip()

    def push(self, before, after, **extra):
        return self.mode("push", dict(before=before, after=after, **extra), after)

    def pr(self, base, head):
        event = {"pull_request": {"base": {"sha": base}, "head": {"sha": head}}}
        # github.sha is the test merge on pull_request, not the contributor tip.
        return self.mode("pull_request", event, "f" * 40)

    def test_document_and_skill_only(self):
        self.write("README.md")
        self.write("web/README.md")
        self.write("docs/整体技术方案.md")
        self.write(SKILL + "SKILL.md")
        helper = self.write(SKILL + "scripts/scan_brief.py")
        head = self.commit()
        self.assertEqual(self.push(self.base, head), "light")
        helper.rename(helper.with_name("new name.py"))
        (self.root / "web/README.md").unlink()
        self.assertEqual(self.push(head, self.commit()), "light")

    def test_full_push_diff_covers_earlier_commit_and_more_than_300_files(self):
        self.write("web/src/main.ts")
        self.commit()
        for i in range(301):
            self.write(SKILL + f"references/{i}.md")
        self.assertEqual(self.push(self.base, self.commit()), "full")

    def test_non_whitelisted_files_including_site_inputs(self):
        before = self.base
        for name in ("docs/九期/图谱与体表.json", "docs/九期/对照/index.html",
                     "docs/九期-网页性能.json", "web/public/anatomy/LICENSE.md",
                     ".github/workflows/deploy-pages.yml", "web/scripts/check_phase_playback.cjs",
                     ".agents/skills/stretch-mesh-qa-old/SKILL.md", "README.md\nweb/README.md"):
            with self.subTest(name=name):
                self.write(name)
                head = self.commit()
                self.assertEqual(self.push(before, head), "full")
                before = head

    def test_rename_in_both_directions_and_deletion(self):
        outside = self.write("web/src/main.ts")
        inside = self.root / SKILL / "scripts/old.py"
        inside.parent.mkdir(parents=True)
        start = self.commit()
        outside.rename(inside)
        moved_in = self.commit()
        self.assertEqual(self.push(start, moved_in), "full")
        inside.rename(outside)
        moved_out = self.commit()
        self.assertEqual(self.push(moved_in, moved_out), "full")
        outside.unlink()
        self.assertEqual(self.push(moved_out, self.commit()), "full")

    def test_pr_uses_merge_base_while_non_fast_forward_push_runs_full(self):
        self.write("web/src/main.ts")
        runtime = self.commit()
        self.git("checkout", "-q", "--detach", self.base)
        self.write("README.md", "new")
        docs = self.commit()
        self.assertEqual(self.pr(runtime, docs), "light")
        self.assertEqual(self.pr(docs, runtime), "full")
        self.git("checkout", "-q", "--detach", self.base)
        self.write("README.md", "another")
        divergent = self.commit()
        self.assertEqual(self.push(docs, divergent), "full")

    def test_no_proof_always_runs_full(self):
        empty = self.commit()
        self.assertEqual(self.push(self.base, empty), "full")
        self.write("README.md")
        head = self.commit()
        self.assertEqual(self.push(self.base, head, forced=True), "full")
        for before in ("", "0" * 40, "a" * 40, "HEAD~1"):
            with self.subTest(before=before):
                self.assertEqual(self.push(before, head), "full")
                self.assertEqual(self.pr(before, head), "full")
        valid = {"before": self.base, "after": head}
        self.assertEqual(self.mode("push", valid, empty), "full")
        self.assertEqual(self.mode("pull_request", {}, head), "full")
        for name in ("workflow_dispatch", "unknown"):
            self.assertEqual(self.mode(name, valid, head), "full")


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        def workflow(name):
            return yaml.load((GITHUB / "workflows" / name).read_text(), Loader=yaml.BaseLoader)

        self.entry = workflow("deploy-pages.yml")
        self.full = workflow("full-pages.yml")

    def test_only_full_work_enters_deployment_group(self):
        entry = self.entry
        self.assertNotIn("concurrency", entry)
        self.assertEqual(set(entry["on"]), {"push", "pull_request", "workflow_dispatch"})
        jobs = entry["jobs"]
        self.assertEqual(jobs["full"]["uses"], "./.github/workflows/full-pages.yml")
        self.assertEqual(jobs["full"]["if"], "needs.route.outputs.mode != 'light'")
        self.assertEqual(set(jobs["verify"]["needs"]), {"route", "full"})
        self.assertEqual(jobs["verify"]["if"], "always()")
        commands = "\n".join(step.get("run", "") for step in jobs["route"]["steps"])
        self.assertNotIn("npm ", commands)
        self.assertIn("check_docs.py", commands)
        self.assertIn("timing.mjs --require-combined", commands)
        full = self.full
        self.assertEqual(set(full["on"]), {"workflow_call"})
        self.assertEqual(full["concurrency"]["group"], "pages-${{ github.ref }}")
        deploy = full["jobs"]["deploy"]
        self.assertEqual(deploy["if"], "github.event_name != 'pull_request'")
        self.assertEqual(set(deploy["needs"]), {"build", "geometry", "atlas"})
        self.assertEqual(deploy["permissions"], {"pages": "write", "id-token": "write"})

    def test_classifier_shell_defaults_to_full_on_failure_or_unknown_output(self):
        steps = self.entry["jobs"]["route"]["steps"]
        command = next(s["run"] for s in steps if s.get("id") == "classify")
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "outputs"
            for result in ("echo light", "echo unknown", "echo light && false", "false"):
                output.write_text("")
                script = "python3() { " + result + "; }\n" + command
                subprocess.run(["bash", "-e", "-c", script], cwd=temp,
                               env={"GITHUB_OUTPUT": str(output)}, capture_output=True, check=True)
                expected = "light" if result == "echo light" else "full"
                self.assertEqual(output.read_text().splitlines(), ["mode=" + expected])

    def test_unified_result_rejects_failed_or_missing_checks(self):
        command = self.entry["jobs"]["verify"]["steps"][0]["run"]
        for route in ("success", "failure", "cancelled"):
            for mode in ("light", "full", ""):
                for full in ("success", "skipped", "failure", "cancelled"):
                    env = {"ROUTE": route, "MODE": mode, "FULL": full}
                    result = subprocess.run(["bash", "-e", "-c", command], env=env)
                    expected = "skipped" if mode == "light" else "success"
                    self.assertEqual(result.returncode == 0, route == "success" and full == expected, env)


if __name__ == "__main__":
    unittest.main()
