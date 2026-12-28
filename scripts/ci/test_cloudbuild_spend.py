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
from ci_compute_backend import CloudBuildApi, spend_fallback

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
        self.assertEqual(result["estimated_usd"], 0.079124)
        self.assertEqual(result["legacy_builds"], 1)
        self.assertEqual(result["uncertainty"], "legacy_max_rate")

    def test_pool_history_once_per_snapshot_including_numeric_project_response(self):
        pool = "projects/ci/locations/us-central1/workerPools/mirror"
        policy = SimpleNamespace(worker_pool=pool, region=POLICY.region)
        row = dict(BUILD, tags=[], options={"pool": {"name": pool}, "machineType": "UNSPECIFIED"})
        pages = [
            {"builds": [row], "nextPageToken": "next"},
            {
                "name": pool.replace("/ci/", "/123/"),
                "updateTime": BUILD["startTime"],
                "privatePoolV1Config": {"workerConfig": {"machineType": "e2-standard-4"}},
            },
            {"builds": [dict(row, id="second", tags=["machine-unresolved"])]},
        ]
        opener = Mock(side_effect=[io.BytesIO(json.dumps(page).encode()) for page in pages])
        api = CloudBuildApi("ci", policy.region, lambda: "test", opener)
        report = spend.snapshot(api, policy, now=NOW)
        self.assertEqual(report["estimated_usd"], 0.024)
        self.assertEqual(report["pool_priced_builds"], 2)
        self.assertIsNone(report["uncertainty"])
        urls = [call.args[0].full_url for call in opener.call_args_list]
        self.assertEqual(urls[1], f"https://cloudbuild.googleapis.com/v1/{pool}")
        self.assertIn("machineType", parse_qs(urlparse(urls[0]).query)["fields"][0])
        self.assertEqual(len(urls), 3)

    def test_unproved_history_uses_max_even_when_pool_is_cheap_now(self):
        for config in (
            None,
            ("e2-standard-4", None),
            ("e2-standard-4", "invalid"),
            ("e2-standard-4", "2026-12-24T12:00:00Z"),
            ("unpriced", BUILD["startTime"]),
        ):
            with self.subTest(config=config):
                api = Mock()
                api.pool_config.return_value = config
                api._build_page.return_value = {"builds": [dict(BUILD, tags=[])]}
                report = spend.snapshot(api, POLICY, now=NOW)
                self.assertEqual(report["estimated_usd"], 0.064)
                self.assertEqual(report["max_rate_builds"], 1)
                self.assertEqual(report["uncertainty"], "legacy_max_rate")

    def test_overrides_and_tags_do_not_inherit_pool_pricing(self):
        api = Mock()
        for machine, price in (
            ("e2-standard-8", 0.024),
            ("e2-standard-16", 0.048),
            ("e2-highcpu-16", 0.032),
            ("e2-highcpu-32", 0.064),
            ("OTHER", 0.064),
        ):
            options = dict(BUILD["options"], machineType=machine)
            api._build_page.return_value = {"builds": [dict(BUILD, options=options, tags=[])]}
            self.assertEqual(spend.snapshot(api, POLICY, now=NOW)["estimated_usd"], price)
            api._build_page.return_value = {"builds": [dict(BUILD, options=options)]}
            self.assertIsNone(spend.snapshot(api, POLICY, now=NOW)["estimated_usd"])
        api.pool_config.assert_not_called()

    def test_denied_pool_read_only_prices_verified_pool_and_interval(self):
        policy = SimpleNamespace(
            region=POLICY.region,
            worker_pool=spend.VERIFIED_POOL,
            raw={"worker_pool_machine_type": "e2-standard-4"},
        )
        row = dict(BUILD, options={"pool": {"name": policy.worker_pool}}, tags=[])
        opener = Mock(
            side_effect=[io.BytesIO(json.dumps({"builds": [row]}).encode()), PermissionError()]
        )
        api = CloudBuildApi("project", policy.region, lambda: "test", opener)
        with patch("sys.stderr"):
            report = spend.snapshot(api, policy, now=NOW)
        self.assertEqual(report["estimated_usd"], 0.012)
        self.assertEqual(report["pinned_pool_builds"], 1)
        api = Mock()
        api.pool_config.return_value = None
        outside = dict(row, startTime="2026-12-25T18:33:00Z", finishTime="2026-12-25T18:34:00Z")
        api._build_page.return_value = {"builds": [outside]}
        later = NOW.replace(hour=19)
        self.assertEqual(spend.snapshot(api, policy, now=later)["estimated_usd"], 0.064)
        api._build_page.return_value = {"builds": [row]}
        api.pool_config.return_value = ("e2-standard-8", BUILD["startTime"])
        self.assertEqual(spend.snapshot(api, policy, now=NOW)["estimated_usd"], 0.024)
        api.pool_config.return_value = ("e2-standard-16", BUILD["startTime"])
        self.assertEqual(spend.snapshot(api, policy, now=NOW)["estimated_usd"], 0.048)
        api.pool_config.return_value = None
        policy.raw["worker_pool_machine_type"] = "e2-standard-16"
        self.assertEqual(spend.snapshot(api, policy, now=NOW)["estimated_usd"], 0.064)

    def test_actual_cap_with_pool_evidence(self):
        api = Mock()
        api.pool_config.return_value = ("e2-standard-4", BUILD["startTime"])
        policy = SimpleNamespace(**vars(POLICY), daily_spend_cap_usd=200)
        for count in (13, 14, 15):
            rows = [
                dict(BUILD, id=str(i), tags=[], finishTime="2026-12-25T08:50:00Z")
                for i in range(count)
            ]
            api._build_page.return_value = {"builds": rows}
            report = spend.snapshot(api, policy, now=NOW)
            self.assertEqual(report["estimated_usd"], count * 15)
            expected = "daily_spend_cap_exceeded" if count >= 14 else None
            self.assertEqual(spend_fallback(report, policy), expected)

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

    def test_default_pool_and_outside_pool_builds_price_conservatively_without_blocking(self):
        policy = SimpleNamespace(**vars(POLICY), daily_spend_cap_usd=200)
        # Reproduces the live default-pool cache-seeder build shape (options.pool={})
        # alongside normal mirror-pool builds so admission stays open under cap.
        default_pool_untyped = {
            "id": "seed-default",
            "status": "WORKING",
            "startTime": "2026-12-25T11:59:00Z",
            "options": {"pool": {}},
        }
        default_pool_e2_highcpu_8 = {
            "id": "ops-e2-highcpu-8",
            "status": "SUCCESS",
            "startTime": "2026-12-25T11:58:00Z",
            "finishTime": "2026-12-25T11:59:00Z",
            "options": {"machineType": "E2_HIGHCPU_8"},
        }
        default_pool_e2_highcpu_32 = {
            "id": "ops-e2-highcpu-32",
            "status": "SUCCESS",
            "startTime": "2026-12-25T11:57:00Z",
            "finishTime": "2026-12-25T11:58:00Z",
            "options": {"pool": {}, "machineType": "E2_HIGHCPU_32"},
        }
        api = Mock()
        api._build_page.return_value = {
            "builds": [
                BUILD,
                default_pool_untyped,
                default_pool_e2_highcpu_8,
                default_pool_e2_highcpu_32,
            ]
        }
        report = spend.snapshot(api, policy, now=NOW)
        # 1m mirror e2-standard-4 (0.012) + 1m untyped default pool (0.064)
        # + 1m E2_HIGHCPU_8 (0.0156) + 1m E2_HIGHCPU_32 (0.064)
        self.assertAlmostEqual(report["estimated_usd"], 0.1556, places=6)
        self.assertEqual(report["builds_examined"], 4)
        self.assertEqual(report["outside_pool_builds"], 3)
        self.assertEqual(report["max_rate_builds"], 1)
        self.assertEqual(report["uncertainty"], "legacy_max_rate")
        self.assertIsNone(spend_fallback(report, policy))
        api.pool_config.assert_not_called()

    def test_unknown_timing_machine_or_corrupt_options_invalidates_sum(self):
        for changes in (
            {"startTime": None},
            {"finishTime": "2026-12-24T12:02:00"},
            {"status": "STATUS_UNKNOWN"},
            {"tags": ["machine-c4-standard-192"]},
            {"tags": ["machine-unknown", "machine-e2-standard-4"]},
            {"tags": ["machine-e2-standard-4", "machine-n2d-standard-8"]},
            {"options": {"pool": {"name": "elsewhere"}}},
            {"options": {"machineType": "E2_HIGHCPU_8"}, "tags": ["machine-E2_HIGHCPU_32"]},
            {"options": {}, "tags": ["machine-unknown"]},
            {"options": None},
            {"options": {"pool": None}},
            {"options": "corrupt"},
            {"options": {"pool": "corrupt"}},
            {"options": {"pool": {"name": 123}}},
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

    def test_private_pool_machine_unknown_tag_prices_conservatively_without_blocking(self):
        # Older branches emit machine-unknown when the live private pool runs a newer SKU.
        unknown_row = dict(BUILD, id="legacy-unknown", tags=["machine-unknown"])
        policy = SimpleNamespace(**vars(POLICY), daily_spend_cap_usd=200)
        api = Mock()
        api._build_page.return_value = {"builds": [BUILD, unknown_row]}
        # Pool resized AFTER unknown_row started: cannot apply current SKU, so bill at ceiling.
        api.pool_config.return_value = ("e2-standard-16", "2026-12-25T11:59:30Z")
        report = spend.snapshot(api, policy, now=NOW)
        # 1m e2-standard-4 (0.012) + 1m conservative max rate (0.064) = 0.076
        self.assertAlmostEqual(report["estimated_usd"], 0.076, places=6)
        self.assertEqual(report["legacy_builds"], 1)
        self.assertEqual(report["pool_priced_builds"], 0)
        self.assertEqual(report["max_rate_builds"], 1)
        self.assertEqual(report["uncertainty"], "legacy_max_rate")
        self.assertIsNone(spend_fallback(report, policy))
        # When pool updateTime precedes unknown_row startTime, pool SKU prices it accurately.
        api.pool_config.return_value = ("e2-standard-16", BUILD["startTime"])
        priced = spend.snapshot(api, policy, now=NOW)
        # 1m e2-standard-4 (0.012) + 1m e2-standard-16 (0.048) = 0.060
        self.assertAlmostEqual(priced["estimated_usd"], 0.060, places=6)
        self.assertEqual(priced["pool_priced_builds"], 1)
        self.assertEqual(priced["max_rate_builds"], 0)
        self.assertIsNone(priced["uncertainty"])
        self.assertIsNone(spend_fallback(priced, policy))
        # Conservative ceiling still enforces the daily spend cap (never under-counts).
        tight = SimpleNamespace(**vars(POLICY), daily_spend_cap_usd=0.05)
        self.assertEqual(spend_fallback(report, tight), "daily_spend_cap_exceeded")

    def test_dual_region_us_central1_and_global_sums_without_duplicates(self):
        policy = SimpleNamespace(
            region="us-central1",
            worker_pool="pool",
            global_pool_enabled=True,
            global_pool_region="global",
            daily_spend_cap_usd=200,
        )
        global_build = {
            "id": "global-e2-8",
            "status": "SUCCESS",
            "startTime": "2026-12-25T11:58:00Z",
            "finishTime": "2026-12-25T11:59:00Z",
            "options": {"machineType": "E2_HIGHCPU_8"},
            "tags": ["machine-E2_HIGHCPU_8"],
        }
        regional_page = {"builds": [BUILD]}
        global_page = {"builds": [global_build, BUILD]}
        opener = Mock(
            side_effect=[
                io.BytesIO(json.dumps(regional_page).encode()),
                io.BytesIO(json.dumps(global_page).encode()),
            ]
        )
        api = CloudBuildApi("project", "us-central1", lambda: "test", opener)
        report = spend.snapshot(api, policy, now=NOW)
        # 1m regional e2-standard-4 (0.012) + 1m global E2_HIGHCPU_8 (0.0156), duplicate BUILD skipped.
        self.assertAlmostEqual(report["estimated_usd"], 0.0276, places=6)
        self.assertEqual(report["builds_examined"], 2)
        self.assertEqual(report["outside_pool_builds"], 1)
        self.assertIsNone(report["uncertainty"])
        urls = [urlparse(call.args[0].full_url).path for call in opener.call_args_list]
        self.assertEqual(
            urls,
            [
                "/v1/projects/project/locations/us-central1/builds",
                "/v1/projects/project/locations/global/builds",
            ],
        )

        # Even when global_pool_enabled is toggled off during drain, global 24h spend stays counted.
        drain_policy = SimpleNamespace(
            region="us-central1",
            worker_pool="pool",
            global_pool_enabled=False,
            global_pool_region="global",
            daily_spend_cap_usd=200,
        )
        drain_opener = Mock(
            side_effect=[
                io.BytesIO(json.dumps(regional_page).encode()),
                io.BytesIO(json.dumps({"builds": [global_build]}).encode()),
            ]
        )
        drain_api = CloudBuildApi("project", "us-central1", lambda: "test", drain_opener)
        drain_report = spend.snapshot(drain_api, drain_policy, now=NOW)
        self.assertAlmostEqual(drain_report["estimated_usd"], 0.0276, places=6)

        # Conflicting metadata for the same build ID across regions fails closed.
        conflicting = dict(BUILD, tags=["machine-e2-standard-16"])
        conflict_opener = Mock(
            side_effect=[
                io.BytesIO(json.dumps(regional_page).encode()),
                io.BytesIO(json.dumps({"builds": [conflicting]}).encode()),
            ]
        )
        conflict_api = CloudBuildApi("project", "us-central1", lambda: "test", conflict_opener)
        conflict_report = spend.snapshot(conflict_api, policy, now=NOW)
        self.assertIsNone(conflict_report["estimated_usd"])
        self.assertEqual(conflict_report["uncertainty"], "invalid_or_unpriced_build")
