"""Regression tests for the offline contact search. Run alongside the bone checks."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from partition import Search, build_tools, scan_budget
from fit import contact_witnesses, scan, tissue_faces
from refine import verify
import numpy as np


class EnvelopeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as folder:
            build_tools(Path(folder))

    def setUp(self):
        self.skin = np.array([[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]])
        self.boundary = self.skin, np.array([[0, 1, 2]])
        self.tissue = np.array([[x, y, z] for x in (.25, .5)
                                for y, z in ((.125, -.25), (.125, .25), (.375, .25))])
        # Two separate tissue sheets. The first three pose coordinates
        # belong to the skin, and the others drive the two moving sheets.
        self.mesh = {
            "v": self.tissue,
            "f": np.arange(6).reshape(2, 3),
            "nodes": np.repeat(np.arange(3, 9)[:, None], 4, axis=1),
            "weights": np.tile([1., 0., 0., 0.], (6, 1)),
        }

    def test_skin_is_an_independent_surface(self):
        query = Search(self.mesh, boundary=self.boundary)
        pose = np.vstack((self.skin, self.tissue))
        self.assertEqual(len(Search(self.mesh).scan(pose)), 0)
        contacts = query.scan(pose)
        self.assertEqual(sorted(contacts.tolist()), [[0, 2], [1, 2]])
        self.assertEqual(sorted(tissue_faces(contacts, 2).tolist()), [[0, 0], [1, 1]])
        pose[:3, 2] = -.25  # Contact at one vertex per sheet.
        self.assertEqual(len(query.scan(pose)), 0)
        pose[:3, 2] = -.5
        self.assertEqual(len(query.scan(pose)), 0)

    def test_local_refit_keeps_the_skin(self):
        query = Search(self.mesh, dirty=1, boundary=self.boundary)
        pose = np.vstack((self.skin, self.tissue))
        self.assertEqual(query.scan(pose).tolist(), [[1, 2]])

    def test_verification_streams_and_preserves_failures(self):
        pose = np.vstack((self.skin, self.tissue))
        clear = pose.copy()
        clear[:3, 2] = -.5
        verify(self.mesh, iter([("safe", clear)]), 1, self.boundary)
        with self.assertRaisesRegex(ValueError, "bad.*2"):
            verify(self.mesh, iter([("safe", clear), ("bad", pose)]), 1, self.boundary)
        with self.assertRaisesRegex(ValueError, "No poses"):
            verify(self.mesh, iter([]), 1, self.boundary)
        mesh = dict(self.mesh, source=np.arange(2))
        with scan_budget.pose_map(1) as visit:
            hits, counts = scan(mesh, [clear, pose, clear], np.ones(2, bool), visit, self.boundary)
            self.assertEqual(counts, [0, 2, 0])
            self.assertEqual(contact_witnesses(hits, counts), {1})
            hits, counts = scan(mesh, [clear], np.ones(2, bool), visit, self.boundary)
            self.assertEqual(hits.shape, (0, 2))
            self.assertEqual(counts, [0])

    def test_pose_queue_is_bounded_and_ordered(self):
        for jobs in (1, 2, 4):
            consumed = []
            def poses():
                for i in range(50):
                    consumed.append(i)
                    yield i
            with patch.object(scan_budget, "MAX_WORKERS", jobs), scan_budget.pose_map(jobs) as visit:
                result = visit(lambda i: i, poses())
                self.assertEqual(next(result), 0)
                self.assertLessEqual(len(consumed), 1 if jobs == 1 else 4 * jobs)
                self.assertEqual(list(result), list(range(1, 50)))

    def test_local_budget_is_explicit_and_bounded(self):
        with patch.object(scan_budget, "CI", False), patch.dict(os.environ):
            os.environ.pop("STRETCH_SCAN_WORKERS", None)
            self.assertEqual(scan_budget.worker_limit(), 1)
            for value in ("", "0", "6", "-1", "1.5", "04", "4 "):
                os.environ["STRETCH_SCAN_WORKERS"] = value
                with self.assertRaises(SystemExit):
                    scan_budget.worker_limit()
            for value in range(1, 6):
                os.environ["STRETCH_SCAN_WORKERS"] = str(value)
                self.assertEqual(scan_budget.worker_limit(), value)
            with patch.object(scan_budget, "CI", True):
                self.assertEqual(scan_budget.worker_limit(), 2)

    def test_fractional_skin_coordinate(self):
        # Snapping the boundary to the atlas grid would turn a real
        # crossing into a tangency at a vertex. The renderer retains it.
        pose = np.vstack((self.skin, self.tissue))
        pose[:3, 2] = 2. ** -25
        pose[3:, 2] = np.tile([0., 2. ** -23, 2. ** -23], 2)
        contacts = Search(self.mesh, boundary=self.boundary).scan(pose)
        self.assertEqual(sorted(contacts.tolist()), [[0, 2], [1, 2]])


if __name__ == "__main__":
    unittest.main()
