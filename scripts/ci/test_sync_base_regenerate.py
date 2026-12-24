#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contracts for `./bin/hushh sync base` generated-artifact conflict handling."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("sync_base_regenerate", ROOT / "scripts/git/sync_base_regenerate.py")
assert SPEC and SPEC.loader
sync_base = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sync_base
SPEC.loader.exec_module(sync_base)

GRAPH = "contracts/kai/one-capability-graph.v1.json"
GRAPH_COPY = "hushh-webapp/contracts/kai/one-capability-graph.v1.json"
EVALS = "hushh-webapp/contracts/kai/one-voice-utterance-evals.v1.json"
SOURCE = "agent.yaml"
ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
       "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}


def git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True,
                          text=True, env=ENV).stdout.strip()


def write(root: Path, path: str, text: str) -> None:
    target = root / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text)


def fake_generator(calls: list[tuple[str, str]]):
    """Derive every generated copy from the merged source, like the real build."""
    def regenerate(root: Path, base_ref: str) -> None:
        calls.append((git(root, "rev-parse", "HEAD"), base_ref))
        generate(root)
    return regenerate


def generate(root: Path) -> None:
    source = (root / SOURCE).read_text()
    for path in (GRAPH, GRAPH_COPY):
        write(root, path, f'{{"revision": "{len(source)}", "source": {source!r}}}\n')


class SyncBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.origin, self.work = base / "origin.git", base / "work"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "dev", str(self.origin)], check=True)
        subprocess.run(["git", "clone", "-q", str(self.origin), str(self.work)], check=True, env=ENV)
        # The tool runs plain git; hosted runners have no identity to inherit.
        git(self.work, "config", "user.name", "t")
        git(self.work, "config", "user.email", "t@example.com")
        git(self.work, "checkout", "-q", "-b", "dev")
        write(self.work, SOURCE, "a\nb\nc\n")
        write(self.work, EVALS, "evals-v1\n")
        generate(self.work)
        git(self.work, "add", "-A")
        git(self.work, "commit", "-q", "-m", "base")
        git(self.work, "push", "-q", "origin", "dev")
        git(self.work, "checkout", "-q", "-b", "feature")

    def tearDown(self) -> None:
        self.temp.cleanup()

    def land_on_dev(self, source: str, evals: str | None = None) -> None:
        git(self.work, "checkout", "-q", "dev")
        write(self.work, SOURCE, source)
        if evals is not None:
            write(self.work, EVALS, evals)
        generate(self.work)
        git(self.work, "commit", "-q", "-am", "dev change")
        git(self.work, "push", "-q", "origin", "dev")
        git(self.work, "checkout", "-q", "feature")

    def feature_change(self, source: str, evals: str | None = None) -> None:
        write(self.work, SOURCE, source)
        if evals is not None:
            write(self.work, EVALS, evals)
        generate(self.work)
        git(self.work, "commit", "-q", "-am", "feature change")

    def test_partition_never_claims_hand_authored_files(self) -> None:
        split = sync_base.partition_conflicts([GRAPH, EVALS, GRAPH, "README.md"])
        self.assertEqual(split.regenerated, (GRAPH,))
        self.assertEqual(split.manual, ("README.md", EVALS))
        for path in ("hushh-webapp/contracts/kai/one-voice-live-tools.v1.json",
                     "hushh-webapp/contracts/kai/one-voice-local-intent-data.v1.json",
                     "hushh-webapp/contracts/kai/capability-guard-coverage.v1.json"):
            self.assertNotIn(path, sync_base.REGENERATED_PATHS)

    def test_generated_only_conflict_merges_and_regenerates_from_merged_source(self) -> None:
        self.land_on_dev("a\nb\nc\nDEV\n")
        self.feature_change("FEATURE\na\nb\nc\n")
        calls: list[tuple[str, str]] = []
        code = sync_base.sync(self.work, "dev", regenerate=fake_generator(calls))
        self.assertEqual(code, sync_base.EXIT_OK)
        self.assertFalse(sync_base.merge_in_progress(self.work))
        self.assertEqual(git(self.work, "status", "--porcelain"), "")
        # Generation ran on the merge commit (so CI's merge-base matches).
        merge = git(self.work, "rev-parse", "HEAD^")
        self.assertEqual(len(git(self.work, "show", "-s", "--format=%P", merge).split()), 2)
        self.assertEqual(calls, [(merge, "origin/dev")])
        expected: list[tuple[str, str]] = []
        fake_generator(expected)(self.work, "origin/dev")
        self.assertEqual(git(self.work, "status", "--porcelain"), "", "artifacts must be current")
        self.assertIn("FEATURE", (self.work / GRAPH).read_text())
        self.assertIn("DEV", (self.work / GRAPH).read_text())
        self.assertIn("Signed-off-by:", git(self.work, "log", "-2", "--format=%B"))

    def test_manual_conflict_stops_then_continue_finishes(self) -> None:
        self.land_on_dev("a\nb\nc\nDEV\n", evals="evals-dev\n")
        self.feature_change("FEATURE\na\nb\nc\n", evals="evals-feature\n")
        calls: list[tuple[str, str]] = []
        code = sync_base.sync(self.work, "dev", regenerate=fake_generator(calls))
        self.assertEqual(code, sync_base.EXIT_NEEDS_RESOLUTION)
        self.assertEqual(calls, [], "never generate from unresolved sources")
        self.assertTrue(sync_base.merge_in_progress(self.work))
        self.assertEqual(sync_base.unmerged_paths(self.work), [EVALS])
        write(self.work, EVALS, "evals-dev\nevals-feature\n")
        git(self.work, "add", EVALS)
        code = sync_base.sync(self.work, "dev", resume=True, regenerate=fake_generator(calls))
        self.assertEqual(code, sync_base.EXIT_OK)
        self.assertEqual((self.work / EVALS).read_text(), "evals-dev\nevals-feature\n")
        self.assertEqual(git(self.work, "status", "--porcelain"), "")
        self.assertEqual(len(calls), 1)

    def test_clean_merge_still_refreshes_stale_artifacts(self) -> None:
        self.land_on_dev("a\nb\nc\n", evals="evals-dev\n")
        write(self.work, "notes.txt", "x\n")
        git(self.work, "add", "notes.txt")
        git(self.work, "commit", "-q", "-m", "unrelated")
        stale_before = (self.work / GRAPH).read_text()
        code = sync_base.sync(self.work, "dev", regenerate=fake_generator([]))
        self.assertEqual(code, sync_base.EXIT_OK)
        self.assertEqual((self.work / GRAPH).read_text(), stale_before)
        self.assertEqual(git(self.work, "status", "--porcelain"), "")

    def test_refuses_dirty_tree_and_bad_continue(self) -> None:
        write(self.work, SOURCE, "dirty\n")
        with self.assertRaises(sync_base.Refused):
            sync_base.sync(self.work, "dev", regenerate=fake_generator([]))
        git(self.work, "checkout", "--", SOURCE)
        with self.assertRaises(sync_base.Refused):
            sync_base.sync(self.work, "dev", resume=True, regenerate=fake_generator([]))

    def test_every_listed_artifact_exists_and_is_json(self) -> None:
        for path in sorted(sync_base.REGENERATED_PATHS):
            self.assertTrue((ROOT / path).is_file(), path)
            self.assertTrue(path.endswith(".json"), path)


if __name__ == "__main__":
    unittest.main()
