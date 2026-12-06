#!/usr/bin/env python3
"""Build a local test ZIP whose version carries a build number.

Release builds (build_release.py) keep manifest.json's three-part version, which
must match the release tag. Local test builds get a fourth part that grows with
every build, so two ZIPs are never shown as the same version in Chrome:

    manifest 0.3.28  ->  version 0.3.28.N, version_name "0.3.28.N" (+ "-dev" when
    the working tree has uncommitted changes)

The counter lives in the repository's shared .git directory, so all worktrees
share one sequence and nothing tracked changes.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

FIXED_TIME = (2020, 1, 1, 0, 0, 0)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, check=True).stdout.strip()


def next_build_number(repo: Path, base_version: str) -> int:
    common = Path(git(repo, "rev-parse", "--git-common-dir"))
    if not common.is_absolute():
        common = repo / common
    counter_path = common / "anireko-dev-build.json"
    try:
        state = json.loads(counter_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    number = int(state.get(base_version, 0)) + 1
    state[base_version] = number
    counter_path.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return number


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, help="Directory for the ZIP (default: <repo>/dist)")
    args = parser.parse_args()

    extension = Path(__file__).resolve().parents[1]
    repo = extension.parent
    base_version = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))["version"]
    if len(base_version.split(".")) != 3:
        raise SystemExit(f"expected a three-part manifest version, got {base_version}")
    dirty = bool(git(repo, "status", "--porcelain", "--untracked-files=no"))
    build = next_build_number(repo, base_version)
    version = f"{base_version}.{build}"
    version_name = f"{version}-dev" if dirty else version

    output = (args.output or repo / "dist").resolve()
    output.mkdir(parents=True, exist_ok=True)
    target = output / f"anireko-extension-{version_name}.zip"
    with tempfile.TemporaryDirectory() as temp:
        subprocess.run([sys.executable, str(extension / "scripts" / "build_release.py"),
                        "--allow-dirty", "--output", temp], check=True, capture_output=True)
        source = Path(temp) / f"anireko-extension-{base_version}.zip"
        with zipfile.ZipFile(source) as src, zipfile.ZipFile(target, "w", compression=zipfile.ZIP_STORED) as dst:
            for info in src.infolist():
                data = src.read(info.filename)
                if info.filename == "manifest.json":
                    manifest = json.loads(data.decode("utf-8"))
                    manifest["version"] = version
                    manifest["version_name"] = version_name
                    data = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
                entry = zipfile.ZipInfo(info.filename, FIXED_TIME)
                entry.external_attr = info.external_attr
                dst.writestr(entry, data)
    print(target)
    return 0


if __name__ == "__main__":
    sys.exit(main())
