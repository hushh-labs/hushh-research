# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline rolling spend admission checks."""

import datetime as dt
import io
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloudbuild_spend as spend
from ci_compute_backend import CloudBuildApi

NOW = dt.datetime(2026, 12, 25, 12, tzinfo=dt.UTC)
POLICY = SimpleNamespace(region="us-central1", worker_pool="pool")
BUILD = {
    "id": "first",
    "status": "SUCCESS",
    "startTime": "2026-12-24T11:59:00Z",
    "finishTime": "2026-12-24T12:01:00Z",
    "options": {"pool": {"name": "pool"}},
    "tags": ["machine-e2-standard-4"],
}


def estimate(*pages):
    api = Mock()
    api._build_page.side_effect = pages
    return spend.snapshot(api, POLICY, now=NOW)


class SpendTest(unittest.TestCase):
    def test_regional_pagination_overlap_running_and_retries(self):
        running = dict(
            BUILD,
            id="retry",
            status="WORKING",
            startTime="2026-12-25T12:59:30+01:00",
            tags=["machine-n2d-standard-8"],
        )
        del running["finishTime"]
        pages = [
            {
                "builds": [dict(BUILD, status="INTERNAL_ERROR")],
                "nextPageToken": "a+b&c",
            },
            {"builds": [running, {"id": "queued", "status": "QUEUED"}]},
        ]
        opener = Mock(side_effect=[io.BytesIO(json.dumps(page).encode()) for page in pages])
        api = CloudBuildApi("project", POLICY.region, lambda: "test", opener)
        result = spend.snapshot(api, POLICY, now=NOW)
        self.assertEqual(result["estimated_usd"], 0.027124)
        self.assertEqual(result["builds_examined"], 3)
        self.assertIsNone(result["uncertainty"])
        first, second = [urlparse(call.args[0].full_url) for call in opener.call_args_list]
        self.assertEqual(first.path, "/v1/projects/project/locations/us-central1/builds")
        query = parse_qs(first.query)
        self.assertIn("nextPageToken", query["fields"][0])
        self.assertNotIn("substitutions", query["fields"][0])
        self.assertIn("finish_time", query["filter"][0])
        self.assertIn("2026-12-24T12:00:00", query["filter"][0])
        self.assertIn('status="WORKING"', query["filter"][0])
        self.assertEqual(parse_qs(second.query), dict(query, pageToken=["a+b&c"]))

    def test_cancelled_execution_and_legacy_pool_price(self):
        result = estimate(
            {
                "builds": [
                    dict(BUILD, tags=[], status="CANCELLED"),
                    dict(BUILD, id="two", tags=["machine-n2d-standard-4"]),
                ]
            }
        )
        self.assertEqual(result["estimated_usd"], 0.045372)
        self.assertEqual(result["legacy_builds"], 1)
        self.assertEqual(result["uncertainty"], "legacy_max_rate")

    def test_exact_cap_across_attempts(self):
        rows = [
            dict(
                BUILD,
                id=str(index),
                startTime="2026-12-24T12:00:00Z",
                finishTime="2026-12-25T08:50:00Z",
            )
            for index in range(10)
        ]
        self.assertEqual(estimate({"builds": rows})["estimated_usd"], 150.0)

    def test_empty_and_nonexecuting_builds(self):
        self.assertEqual(estimate({})["estimated_usd"], 0)
        rows = [
            dict(BUILD, finishTime="2026-12-24T12:00:00Z"),
            {"id": "queued", "status": "PENDING"},
            {"id": "expired", "status": "EXPIRED", "finishTime": NOW.isoformat()},
        ]
        self.assertEqual(estimate({"builds": rows})["estimated_usd"], 0)

    def test_unknown_timing_machine_or_pool_invalidates_sum(self):
        for changes in (
            {"startTime": None},
            {"finishTime": "2026-12-24T12:02:00"},
            {"status": "STATUS_UNKNOWN"},
            {"tags": ["machine-unknown"]},
            {"tags": ["machine-e2-standard-4", "machine-n2d-standard-8"]},
            {"options": {"pool": {"name": "elsewhere"}}},
            {"id": "first"},
        ):
            with self.subTest(changes=changes):
                rows = [BUILD, {**BUILD, "id": "two", **changes}]
                self.assertIsNone(estimate({"builds": rows})["estimated_usd"])
        other = SimpleNamespace(region="other")
        self.assertIsNone(spend.snapshot(Mock(), other)["estimated_usd"])

    def test_failure_or_incomplete_pagination_never_returns_partial_sum(self):
        first = {"builds": [BUILD], "nextPageToken": "token"}
        for page in (
            PermissionError("sensitive"),
            {"builds": None},
            {"nextPageToken": "token"},
            {"nextPageToken": 42},
            {"error": "sensitive"},
            {"items": [BUILD]},
            None,
        ):
            with self.subTest(page=page):
                result = estimate(first, page)
                self.assertIsNone(result["estimated_usd"])
                self.assertNotIn("sensitive", str(result))
        with patch.object(spend, "MAX_PAGES", 1):
            result = estimate(first)
            self.assertIsNone(result["estimated_usd"])
            self.assertEqual(result["uncertainty"], "page_limit")
