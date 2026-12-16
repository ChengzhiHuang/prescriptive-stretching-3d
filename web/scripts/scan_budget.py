"""One local geometry run per user, across terminals and language runtimes.

The OS releases the advisory lock even after SIGKILL. Leave its inode in place
so a new process cannot lock a different file while the old one is still held.
"""
import fcntl
import os
import stat
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from itertools import islice

CI = os.environ.get("GITHUB_ACTIONS") == "true"


def worker_limit():
    """Use the same per-run opt-in and defaults as scanBudget.mjs."""
    if CI:
        return 2
    value = os.environ.get("STRETCH_SCAN_WORKERS", "1")
    if value not in ("1", "2", "3", "4", "5"):
        raise SystemExit("STRETCH_SCAN_WORKERS must be 1 to 5")
    return int(value)


MAX_WORKERS = worker_limit()
_lease = None


def limit_native_threads():
    # Call before importing NumPy, libigl, IPC or spawning a bundler.
    for key in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS",
                "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS", "GOMAXPROCS"):
        os.environ[key] = "1"


def reserve():
    """Reserve the local machine until this process exits. CI uses isolated runners."""
    global _lease
    if CI or _lease is not None:
        return
    path = f"/tmp/stretch-geometry-{os.getuid()}.lock"
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode):
            raise SystemExit("Unsafe geometry lock file")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("A local geometry scan is already active. Run scans sequentially.") from None
        _lease = fd
    finally:
        if _lease is None:
            os.close(fd)
    try:
        if os.getpriority(os.PRIO_PROCESS, 0) < 12:
            os.setpriority(os.PRIO_PROCESS, 0, 12)
    except OSError:
        # Sandboxed processes may not have setpriority. The lock still applies.
        pass


def workers(requested):
    if requested < 1:
        raise ValueError("Expected at least one worker")
    if requested > MAX_WORKERS:
        print(f"Geometry scan: limiting {requested} workers to {MAX_WORKERS}", file=sys.stderr)
    return min(requested, MAX_WORKERS)


@contextmanager
def pose_map(jobs):
    """Avoid ThreadPoolExecutor.map eagerly submitting an entire pose archive."""
    count = workers(jobs)
    if count == 1:
        yield map
        return
    with ThreadPoolExecutor(max_workers=count) as pool:
        def bounded(fn, items):
            iterator = iter(items)
            while batch := list(islice(iterator, 4 * count)):
                yield from pool.map(fn, batch)
        yield bounded


if __name__ == "__main__":
    if sys.argv[1:] != ["--hold"]:
        raise SystemExit("Usage: python3 -B scripts/scan_budget.py --hold")
    reserve()
    # The parent owns the pipe. EOF also releases the lock if Node dies abruptly.
    print("ready", flush=True)
    sys.stdin.buffer.read(1)
