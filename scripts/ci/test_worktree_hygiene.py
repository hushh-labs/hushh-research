#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""The worktree report must surface unique work and never block or delete."""

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "worktree_hygiene", ROOT / ".agents/skills/repo-operations/scripts/worktree_hygiene.py"
)
hygiene = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hygiene)


class WorktreeHygiene(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.repo, self.pool = root / "repo", root / "pool"
        self.task = self.pool / "task"
        self.pool.mkdir()
        self.git(root, "init", "-q", "-b", "dev", str(self.repo))
        (self.repo / ".gitignore").write_text(".env\nnode_modules\n", encoding="utf-8")
        self.git(self.repo, "add", "-A")
        self.git(self.repo, "commit", "-q", "-m", "base")
        self.git(self.repo, "update-ref", "refs/remotes/origin/dev", "HEAD")
        self.git(self.repo, "worktree", "add", "-q", "--detach", str(self.task))

    def git(self, path, *args):
        identity = {f"GIT_{role}_{field}": value for role in ("AUTHOR", "COMMITTER")
                    for field, value in (("NAME", "t"), ("EMAIL", "t@example.com"))}
        env = {"PATH": os.environ["PATH"], "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", **identity}
        subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True, env=env)

    def row(self):
        rows = hygiene.build_report(self.repo, self.pool)["worktrees"]
        self.assertEqual([row["path"] for row in rows], [str(self.task)])
        return rows[0]

    def run_check(self, free_gb=100):
        output = io.StringIO()
        usage = SimpleNamespace(free=free_gb * 1024**3)
        with patch.object(hygiene.shutil, "disk_usage", return_value=usage), contextlib.redirect_stdout(output):
            code = hygiene.main(["--check", "--repo", str(self.repo), "--worktree-pool", str(self.pool)])
        return code, output.getvalue()

    def test_low_disk_advises_without_blocking(self):
        self.assertEqual([hygiene.disk_status(gb) for gb in (14.9, 15, 29.9, 30)], ["low", "warn", "warn", "ok"])
        code, output = self.run_check(free_gb=5)
        self.assertEqual(code, 0)
        self.assertIn("Keep working", output)

    def test_clean_pushed_worktree(self):
        self.assertEqual(self.row()["state"], "clean and pushed")

    def test_uncommitted_and_unpushed_work_is_unique(self):
        (self.task / "note.txt").write_text("draft", encoding="utf-8")
        self.assertEqual(self.row()["state"], "has unique work")
        self.git(self.task, "add", "-A")
        self.git(self.task, "commit", "-q", "-m", "local")
        row = self.row()
        self.assertEqual((row["state"], row["changed_files"], row["unpushed_commits"]), ("has unique work", 0, 1))

    def test_ignored_files_are_named_without_their_contents(self):
        (self.task / ".env").write_text("KEY=private-value", encoding="utf-8")
        row = self.row()
        self.assertEqual((row["state"], row["ignored_files"]), ("check ignored files", [".env"]))
        self.assertNotIn("private-value", json.dumps(row))

    def test_copied_dependencies_are_reported_but_links_are_not(self):
        shared = self.repo / "node_modules"
        shared.mkdir()
        (self.task / "node_modules").symlink_to(shared)
        self.assertEqual(self.row()["copied_dependencies"], [])
        (self.task / "node_modules").unlink()
        (self.task / "node_modules").mkdir()
        (self.task / "node_modules/package.json").write_text("{}", encoding="utf-8")
        row = self.row()
        self.assertEqual((row["state"], row["copied_dependencies"]), ("clean and pushed", ["node_modules"]))

    def test_leftover_folder_fails_the_check_and_is_kept(self):
        self.assertEqual(self.run_check()[0], 0)
        leftover = self.pool / "old-task"
        leftover.mkdir()
        (leftover / "notes.md").write_text("keep me", encoding="utf-8")
        code, output = self.run_check()
        self.assertEqual(code, 2)
        self.assertIn(str(leftover), output)
        self.assertEqual((leftover / "notes.md").read_text(encoding="utf-8"), "keep me")

    def test_folder_that_groups_checkouts_is_not_leftover(self):
        self.git(self.repo, "worktree", "add", "-q", "--detach", str(self.pool / "group/one"))
        self.assertEqual(hygiene.leftover_directories(self.pool), [])

    def test_missing_worktree_is_reported(self):
        self.task.rename(self.pool.parent / "moved")
        self.assertEqual(self.row()["state"], "missing")

    def test_a_folder_without_git_reports_failure(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(hygiene.main(["--repo", str(self.pool)]), 1)


if __name__ == "__main__":
    unittest.main()
