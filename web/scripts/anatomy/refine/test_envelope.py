"""Regression tests for the offline contact search. Run alongside the bone checks."""

import tempfile
import unittest
from pathlib import Path

import numpy as np

from fit import tissue_faces
from partition import Search, build_tools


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
