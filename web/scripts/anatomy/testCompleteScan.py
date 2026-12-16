"""Exercise the wall-clock guard without launching or signalling a real scan."""
import json
import signal
import subprocess
import time
import unittest
from pathlib import Path
from unittest.mock import call, patch

import completeScan as scan


class CampaignTests(unittest.TestCase):
    def test_no_start_after_deadline(self):
        with patch.object(subprocess, "Popen") as spawn:
            with self.assertRaises(TimeoutError):
                scan.run([], time.monotonic() - 1, {})
            spawn.assert_not_called()

    def test_terminate_only_the_new_group(self):
        with patch.object(subprocess, "Popen") as spawn, patch.object(scan.os, "killpg") as stop:
            task = spawn.return_value.__enter__.return_value
            task.pid = 12345
            task.wait.side_effect = [subprocess.TimeoutExpired("scan", 1), -signal.SIGTERM]
            with self.assertRaises(subprocess.TimeoutExpired):
                scan.run(["test", "scan"], time.monotonic() + 1, {})
            self.assertTrue(spawn.call_args.kwargs["start_new_session"])
            stop.assert_called_once_with(task.pid, signal.SIGTERM)

    def test_stuck_worker_cannot_extend_the_scan_indefinitely(self):
        with patch.object(subprocess, "Popen") as spawn, patch.object(scan.os, "killpg") as stop:
            task = spawn.return_value.__enter__.return_value
            task.pid = 12345
            task.wait.side_effect = [KeyboardInterrupt(), subprocess.TimeoutExpired("scan", 2)]
            with self.assertRaises(KeyboardInterrupt):
                scan.run(["test", "scan"], time.monotonic() + 1, {})
            self.assertEqual(task.wait.call_args, call(timeout=2))
            self.assertEqual(stop.call_args_list, [call(task.pid, signal.SIGTERM),
                                                    call(task.pid, signal.SIGKILL)])

    def test_strict_flag_alone_cannot_certify_missing_poses(self):
        sample = Path("../docs/九期/骨间接触.json").read_bytes()
        scan.check_bones(json.loads(sample))
        for lod in ("desktop", "mobile"):
            for fault in ("missing", "partial", "contact", "depth"):
                with self.subTest(lod=lod, fault=fault):
                    report = json.loads(sample)
                    view = report[lod]
                    if fault == "missing":
                        view["records"].pop()
                    elif fault == "partial":
                        view["intersections"]["frames"] -= 1
                    elif fault == "contact":
                        view["intersections"]["hits"].append({})
                    else:
                        view["maxMM"] = 0.001
                    with self.assertRaises(ValueError):
                        scan.check_bones(report)


if __name__ == "__main__":
    unittest.main()
