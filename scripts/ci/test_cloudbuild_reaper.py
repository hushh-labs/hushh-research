# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline tests for superseded PR build cleanup."""

import io
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, call

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ci_compute_backend as cb  # noqa: E402
import cloudbuild_reaper as reaper  # noqa: E402
from test_ci_compute_backend import POLICY, WORKFLOW, as_google_returns  # noqa: E402

CONFIG = cb.gha.load_yaml(cb.CLOUDBUILD_CONFIG)
CURRENT = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})
LANE = cb.Lane("protocol-check")


def build(name="old", status="WORKING", **changes):
    previous = replace(CURRENT, sha="d" * 40, pr_head_sha="e" * 40)
    payload = previous.lane_payload(LANE, WORKFLOW, origin="github", run_id="9", run_attempt="3")
    payload.update(changes)
    tags = cb.lane_tags(LANE, payload, cb.idempotency_key(payload, "cfg"))
    return as_google_returns(cb.build_body(POLICY, CONFIG, payload, tags, 30), name, status)


class Reaper(unittest.TestCase):
    def setUp(self):
        self.api = Mock()
        self.log = io.StringIO()

    def reap(self, facts=CURRENT, run_id="10"):
        with redirect_stderr(self.log), redirect_stdout(self.log):
            reaper.reap(self.api, POLICY, CONFIG, facts, {"GITHUB_RUN_ID": run_id})

    def test_only_older_active_pr_heads(self):
        queued = build("queued", "QUEUED")
        queued["tags"].append("machine-n2d-standard-8")
        self.api.list_builds.return_value = [
            build(),
            queued,
            build(status="SUCCESS"),
            build(status="CANCELLED"),
            build(run_id="10"),
            build(run_id="11"),
            build(run_id="unknown"),
            build(sha=CURRENT.sha),
            build(pr_head_sha=CURRENT.pr_head_sha),
            build(pr_head_sha="bad"),
            build(base_ref="other"),
            build(repository="another/repo"),
            build(pr="43"),
            build(event="merge_group"),
            build(origin="developer"),
        ]
        self.reap()
        self.assertEqual(self.api.cancel.call_args_list, [call("old"), call("queued")])
        self.assertIn('tags="pr-42"', self.api.list_builds.call_args.args[0])

    def test_invalid_current_identity_and_merge_groups_do_not_list(self):
        for field, value in [
            ("event", "merge_group"),
            ("pr", ""),
            ("repository", "other/repo"),
            ("sha", ""),
            ("pr_head_sha", ""),
            ("base_ref", ""),
        ]:
            self.reap(replace(CURRENT, **{field: value}))
        self.reap(run_id="")
        self.api.list_builds.assert_not_called()

    def test_tags_alone_cannot_authorize_cancellation(self):
        bad_run = build()
        bad_run["tags"].append("run-8-a1")
        bad_sha = build()
        bad_sha["substitutions"]["_SHA"] = CURRENT.sha
        self.api.list_builds.return_value = [
            bad_run,
            bad_sha,
            {**build(), "steps": []},
            {**build(), "serviceAccount": "other"},
            {**build(), "tags": build(run_id="8")["tags"]},
            {**build(), "substitutions": {}},
            build("../path"),
            None,
        ]
        self.reap()
        self.api.cancel.assert_not_called()

    def test_listing_and_individual_cancellation_errors_do_not_abort(self):
        self.api.list_builds.side_effect = PermissionError("sensitive detail")
        self.reap()
        self.api.cancel.assert_not_called()
        self.api.list_builds.side_effect = None
        self.api.list_builds.return_value = [build("one"), build("two")]
        self.api.cancel.side_effect = [TimeoutError("sensitive detail"), None]
        self.reap()
        self.assertEqual(self.api.cancel.call_args_list, [call("one"), call("two")])
        self.assertIn("PermissionError", self.log.getvalue())
        self.assertIn("TimeoutError", self.log.getvalue())
        self.assertNotIn("sensitive detail", self.log.getvalue())
