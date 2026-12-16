"""Skip geometry and deployment only for a proven documentation/skill change."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


DOCUMENTS = {"README.md", "web/README.md", "docs/整体技术方案.md"}
SKILL = ".agents/skills/stretch-mesh-qa/"


def git(*args):
    return subprocess.check_output(["git", *args], timeout=60)


def commit(oid):
    if not re.fullmatch(r"[0-9a-f]{40}", oid) or oid == "0" * 40:
        raise ValueError("No valid commit")
    return oid


def classify(event, payload, sha):
    if event == "push":
        base, head = commit(payload["before"]), commit(sha)
        if payload.get("forced") or payload["after"] != head:
            return "full"
        git("merge-base", "--is-ancestor", base, head)
    elif event == "pull_request":
        pr = payload["pull_request"]
        base, head = commit(pr["base"]["sha"]), commit(pr["head"]["sha"])
        # A criss-cross merge can have several equally valid ancestors.
        bases = git("merge-base", "--all", base, head).decode("ascii").splitlines()
        if len(bases) != 1:
            return "full"
        base = commit(bases[0])
    else:
        return "full"

    # NUL separation preserves tabs and newlines in paths. Disabling rename
    # detection makes moving files into or out of the allowlist symmetric.
    diff = git("diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none",
               "--name-only", "-z", base, head, "--")
    if not diff.endswith(b"\0"):
        return "full"
    paths = diff[:-1].decode("utf-8").split("\0")
    if all(path in DOCUMENTS or path.startswith(SKILL) for path in paths):
        return "light"
    return "full"


def main():
    try:
        payload = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
        return classify(os.environ["GITHUB_EVENT_NAME"], payload, os.environ["GITHUB_SHA"])
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError) as exc:
        print(f"Cannot prove a docs-only change ({type(exc).__name__}), running all checks.",
              file=sys.stderr)
        return "full"


if __name__ == "__main__":
    print(main())
