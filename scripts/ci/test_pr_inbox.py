#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Focused contract tests for the read-only `./bin/hushh agents pr-inbox` CLI."""

from __future__ import annotations

from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / ".agents/skills/repo-operations/scripts/pr_inbox.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("pr_inbox_under_test", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules["pr_inbox_under_test"] = module
    spec.loader.exec_module(module)
    return module


def _node(
    number: int,
    *,
    base: str = "dev",
    head: str = "feat/sample",
    author: str = "teammate",
    ci: str = "SUCCESS",
    mergeable: str = "MERGEABLE",
    merge_state: str = "CLEAN",
    review: str | None = None,
    draft: bool = False,
    fork: bool = False,
    auto: bool = False,
    queued: bool = False,
    updated: str = "2026-12-06T12:00:00Z",
    files: int = 2,
    adds: int = 30,
    dels: int = 5,
    title: str = "Sample PR",
) -> dict:
    return {
        "number": number,
        "title": title,
        "baseRefName": base,
        "headRefName": head,
        "headRefOid": "a" * 40,
        "isDraft": draft,
        "isCrossRepository": fork,
        "mergeable": mergeable,
        "mergeStateStatus": merge_state,
        "reviewDecision": review,
        "updatedAt": updated,
        "additions": adds,
        "deletions": dels,
        "changedFiles": files,
        "author": {"login": author},
        "autoMergeRequest": {"enabledAt": updated} if auto else None,
        "mergeQueueEntry": {"id": "mq-1", "position": 1, "state": "QUEUED"} if queued else None,
        "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": ci}}}]},
    }


class PrInboxTest(unittest.TestCase):
    def test_classify_pr_covers_landing_buckets_and_hints(self) -> None:
        mod = _load_module()
        now = datetime(2026, 12, 6, 22, 0, 0, tzinfo=timezone.utc)
        viewer = "kushaltrivedi5"

        queued = mod.classify_pr(_node(1, queued=True, auto=True), now=now, viewer=viewer)
        self.assertEqual(queued["bucket"], "in_merge_queue")

        fork_pr = mod.classify_pr(_node(2, fork=True, author="BryanZaneee"), now=now, viewer=viewer)
        self.assertEqual(fork_pr["bucket"], "external_fork_ready")
        self.assertIn("Approve", fork_pr["hint"])

        zombie_main = mod.classify_pr(
            _node(3, base="main", author=viewer, auto=True, merge_state="BLOCKED"),
            now=now,
            viewer=viewer,
        )
        self.assertEqual(zombie_main["bucket"], "zombie_auto_merge")
        self.assertIn("admin-merge", zombie_main["hint"])

        own_dev = mod.classify_pr(_node(4, base="dev", author=viewer), now=now, viewer=viewer)
        self.assertEqual(own_dev["bucket"], "green_unqueued")
        self.assertIn("directly", own_dev["hint"])

        peer_dev = mod.classify_pr(_node(5, base="dev", author="other"), now=now, viewer=viewer)
        self.assertEqual(peer_dev["bucket"], "green_unqueued")
        self.assertIn("author != enqueuer", peer_dev["hint"])

        self_main = mod.classify_pr(
            _node(6, base="main", author=viewer, merge_state="BLOCKED", review="REVIEW_REQUIRED"),
            now=now,
            viewer=viewer,
        )
        self.assertEqual(self_main["bucket"], "needs_approval")
        self.assertIn("admin-merge", self_main["hint"])

        direct_uat = mod.classify_pr(
            _node(7, base="uat", head="fix/ordinary-ui", ci="FAILURE"),
            now=now,
            viewer=viewer,
        )
        self.assertEqual(direct_uat["bucket"], "ci_failing")
        self.assertTrue(direct_uat["direct_uat_non_train"])
        self.assertIn("retarget to dev", direct_uat["hint"])

        train_uat = mod.classify_pr(
            _node(8, base="uat", head="train/26.12.4", ci="PENDING"),
            now=now,
            viewer=viewer,
        )
        self.assertEqual(train_uat["bucket"], "ci_running")
        self.assertFalse(train_uat["direct_uat_non_train"])

        stale_conflicted = mod.classify_pr(
            _node(9, mergeable="CONFLICTING", updated="2026-11-10T00:00:00Z"),
            now=now,
            stale_days=14,
            viewer=viewer,
        )
        self.assertEqual(stale_conflicted["bucket"], "conflicted")
        self.assertTrue(stale_conflicted["stale"])

    def test_fetch_open_prs_paginates_and_retries_transient_502(self) -> None:
        mod = _load_module()
        page1 = {
            "data": {
                "repository": {
                    "pullRequests": {
                        "pageInfo": {"hasNextPage": True, "endCursor": "c1"},
                        "nodes": [_node(10)],
                    }
                }
            }
        }
        page2 = {
            "data": {
                "repository": {
                    "pullRequests": {
                        "pageInfo": {"hasNextPage": False, "endCursor": None},
                        "nodes": [_node(11)],
                    }
                }
            }
        }
        responses = iter([
            subprocess.CompletedProcess([], 1, "", "gh: HTTP 502"),
            subprocess.CompletedProcess([], 0, json.dumps(page1), ""),
            subprocess.CompletedProcess([], 0, json.dumps(page2), ""),
        ])
        sleeps: list[float] = []
        rows = mod.fetch_open_prs(
            "hushh-labs/hushh-research",
            page_size=12,
            run_gh=lambda _args: next(responses),
            sleep=sleeps.append,
        )
        self.assertEqual([r["number"] for r in rows], [10, 11])
        self.assertEqual(sleeps, [2.0])

        with self.assertRaisesRegex(RuntimeError, "HTTP 401"):
            mod.fetch_open_prs(
                "hushh-labs/hushh-research",
                run_gh=lambda _args: subprocess.CompletedProcess([], 1, "", "gh: HTTP 401"),
                sleep=lambda _s: self.fail("should not sleep on HTTP 401"),
            )

    def test_build_report_detects_multi_base_twins_and_renders_text(self) -> None:
        mod = _load_module()
        now = datetime(2026, 12, 6, 22, 0, 0, tzinfo=timezone.utc)
        nodes = [
            _node(100, base="main", author="dev1", files=5, adds=80, dels=3, title="Twin feature"),
            _node(101, base="dev", author="dev1", files=5, adds=80, dels=3, title="Twin feature"),
            _node(102, base="dev", author="dev1", files=1, adds=5, dels=0, title="Tiny unrelated"),
        ]
        report = mod.build_report(nodes, repo="hushh-labs/hushh-research", now=now, viewer="kushaltrivedi5")
        self.assertEqual(len(report["potential_twins"]), 1)
        self.assertEqual([p["number"] for p in report["potential_twins"][0]["prs"]], [101, 100])
        rendered = mod.render_text(report)
        self.assertIn("PR Inbox (hushh-labs/hushh-research)", rendered)
        self.assertIn("potential_multi_base_twins", rendered)
        self.assertIn("#101(dev)", rendered)
        self.assertIn("#100(main)", rendered)

    def test_bin_hushh_exposes_pr_inbox_help(self) -> None:
        completed = subprocess.run(
            ["bash", str(REPO_ROOT / "bin/hushh"), "agents", "pr-inbox", "--help"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(completed.returncode, 0)
        self.assertIn("--stale-days", completed.stdout)
        self.assertIn("--base", completed.stdout)


if __name__ == "__main__":
    unittest.main()
