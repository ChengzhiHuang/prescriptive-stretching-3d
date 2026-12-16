"""Test IPC's actual native collision kernels before exporting the pose batches."""

import platform

import scan_budget

scan_budget.limit_native_threads()

import ipctk as ipc
import numpy as np


def check_ipc():
    """Exercise the native static and swept tests before exporting motion batches."""
    faces = np.array([[0, 1, 2], [3, 4, 5]], dtype=np.int32)
    edges = np.array([[0, 1], [0, 2], [1, 2], [3, 4], [3, 5], [4, 5]], dtype=np.int32)
    start = np.asfortranarray([[0., 0., 0.], [1., 0., 0.], [0., 1., 0.],
                              [.2, .2, .5], [.4, .2, 1.5], [.2, .5, 1.5]])
    mesh = ipc.CollisionMesh(start, edges, faces)

    def shift(dz):
        pose = start.copy(order='F')
        pose[3:, 2] += dz
        return pose

    # Both endpoints are clear. Only a continuous check can catch the traversal.
    end = shift(-2.)
    if ipc.has_intersections(mesh, start) or ipc.has_intersections(mesh, end):
        raise RuntimeError('IPC reported a static crossing between separated triangles')
    if not ipc.has_intersections(mesh, shift(-1.)):
        raise RuntimeError('IPC missed a static crossing')
    if ipc.is_step_collision_free(mesh, start, end):
        raise RuntimeError('IPC missed a crossing between clear endpoints')
    if not ipc.is_step_collision_free(mesh, start, shift(.25)):
        raise RuntimeError('IPC reported a collision as the triangles moved apart')


if __name__ == '__main__':
    scan_budget.reserve()
    ipc.set_num_threads(1)
    print('IPC', ipc.__version__, 'Python', platform.python_version(), platform.machine(), flush=True)
    check_ipc()
    print('Passed IPC static and continuous checks for crossing and clear pairs')
