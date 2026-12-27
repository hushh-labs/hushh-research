#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Decide whether two commits build the same backend or private agent image.

Each release makes a new merge commit, so comparing commits never lets a tested
image move to the next environment. This compares what the image is built from:
the uploaded source, its generated contracts, the upload filters and the build
recipes. The manifest is always computed from both commits' own Git content and
is never read from a note, label or tag, so nothing can claim a match it lacks.

A match says only that the inputs are equal. The caller must separately prove
that the source commit's exact digest was accepted by a healthy release.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

SHARED = ("consent-protocol", "contracts", ".gcloudignore")
RECIPES = {
    "backend": ("deploy/backend-image.cloudbuild.yaml",),
    "pod": ("deploy/pod-image.cloudbuild.yaml",),
}
# Dropped only while both upload filters of that commit still exclude them.
NEVER_SHIPPED = ("tests", "docs")
FILE_MODES = {"100644", "100755", "120000"}
MAX_CANDIDATES = 60
SHA = re.compile(r"[0-9a-f]{40}")


class InputsUnavailable(ValueError):
    """The inputs cannot be proven, so no image may be reused."""


def _git(root: Path, *arguments: str, stdin: bytes | None = None) -> bytes:
    result = subprocess.run(
        ["git", *arguments], cwd=root, input=stdin, capture_output=True, timeout=60, check=False
    )
    if result.returncode:
        raise InputsUnavailable("image inputs are unavailable for this commit")
    return result.stdout


def _dropped(root: Path, commit: str) -> tuple[str, ...]:
    filters = [
        _git(root, "show", f"{commit}:{path}").decode("utf-8").splitlines()
        for path in (".gcloudignore", "consent-protocol/.dockerignore")
    ]
    return tuple(
        f"consent-protocol/{name}/"
        for name in NEVER_SHIPPED
        if all(
            f"{name}/" in lines
            and not any(line.startswith("!") and name in line for line in lines)
            for lines in filters
        )
    )


def listing(root: Path, commit: str, kind: str) -> tuple[tuple[str, str, str], ...]:
    """Return every input as (path, mode, object id), in Git's stable order."""
    if not SHA.fullmatch(commit):
        raise InputsUnavailable("a full commit is required")
    paths = SHARED + RECIPES[kind]
    dropped = _dropped(root, commit)
    entries = []
    for record in _git(root, "ls-tree", "-r", "-z", "--full-tree", commit, "--", *paths).split(b"\0"):
        if not record:
            continue
        header, name = record.split(b"\t", 1)
        mode, kind_name, object_id = header.decode("ascii").split()
        path = name.decode("utf-8")
        if mode not in FILE_MODES or kind_name != "blob":
            raise InputsUnavailable("image inputs contain an unsupported entry")
        if not path.startswith(dropped or ("\0",)):
            entries.append((path, mode, object_id))
    for required in paths:
        if not any(path == required or path.startswith(required + "/") for path, _, _ in entries):
            raise InputsUnavailable("image inputs are incomplete for this commit")
    return tuple(entries)


def manifest_sha256(root: Path, commit: str, kind: str) -> str:
    """Hash every input's path, mode and full content with SHA-256."""
    entries = listing(root, commit, kind)
    raw = _git(root, "cat-file", "--batch", stdin="".join(f"{o}\n" for _, _, o in entries).encode())
    digest = hashlib.sha256(f"hussh-image-inputs-v1\0{kind}\0".encode())
    offset = 0
    for path, mode, object_id in entries:
        end = raw.index(b"\n", offset)
        found, object_type, size = raw[offset:end].decode("ascii").split()
        body = raw[end + 1 : end + 1 + int(size)]
        if found != object_id or object_type != "blob" or len(body) != int(size):
            raise InputsUnavailable("image input content is incomplete")
        offset = end + 2 + int(size)
        digest.update(
            json.dumps([path, mode, hashlib.sha256(body).hexdigest()]).encode() + b"\n"
        )
    return digest.hexdigest()


def require_same_inputs(root: Path, source: str, target: str, kind: str) -> str:
    """Return the shared input hash, or refuse."""
    expected = manifest_sha256(root, target, kind)
    if source != target and manifest_sha256(root, source, kind) != expected:
        raise InputsUnavailable("image inputs differ between the tested and selected commits")
    return expected


def matching(root: Path, candidates: list[str], target: str, kind: str) -> list[str]:
    """Keep candidates with the target's inputs: the same commit first, then given order."""
    wanted = listing(root, target, kind)
    seen: dict[str, bool] = {}
    for commit in candidates:
        if commit in seen or len(seen) >= MAX_CANDIDATES:
            continue
        try:
            seen[commit] = commit == target or listing(root, commit, kind) == wanted
        except InputsUnavailable:
            seen[commit] = False
    return sorted((c for c, same in seen.items() if same), key=lambda commit: commit != target)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("hash", "candidates"))
    parser.add_argument("--kind", choices=tuple(RECIPES), required=True)
    parser.add_argument("--target", required=True)
    args = parser.parse_args()
    root = Path.cwd()
    try:
        if args.command == "hash":
            print(manifest_sha256(root, args.target, args.kind))
            return 0
        # Lines of "<release tag> <commit>", newest first, on standard input.
        rows = [line.split() for line in sys.stdin.read().splitlines() if line.strip()]
        if any(len(row) != 2 or not SHA.fullmatch(row[1]) for row in rows):
            raise InputsUnavailable("release candidates are malformed")
        for commit in matching(root, [row[1] for row in rows], args.target, args.kind):
            for tag, owner in rows:
                if owner == commit:
                    print(tag, commit)
    except (InputsUnavailable, OSError, ValueError, subprocess.SubprocessError) as error:
        reason = error if isinstance(error, InputsUnavailable) else type(error).__name__
        print(f"Image inputs refused: {reason}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
