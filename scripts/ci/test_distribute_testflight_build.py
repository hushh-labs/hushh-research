#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

from __future__ import annotations

import json
import importlib.util
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from typing import Any

_SPEC = importlib.util.spec_from_file_location(
    "distribute_testflight_build",
    Path(__file__).with_name("distribute-testflight-build.py"),
)
if _SPEC is None or _SPEC.loader is None:  # pragma: no cover - import guard
    raise RuntimeError("cannot load distribute-testflight-build.py")
subject = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = subject
_SPEC.loader.exec_module(subject)


APP_ID = "1234567890"
BUILD_ID = "1234567891"
INTERNAL_GROUP_ID = "1234567892"
EXTERNAL_GROUP_ID = "1234567893"


def configuration() -> subject.DistributionConfiguration:
    return subject.DistributionConfiguration.from_values(
        internal_group_id=INTERNAL_GROUP_ID,
        external_group_id=EXTERNAL_GROUP_ID,
        review_contact_json=json.dumps(
            {
                "first_name": "Release",
                "last_name": "Owner",
                "email": "release@example.test",
                "phone": "+1 555 0100",
            }
        ),
        review_notes="Test the private agent voice handoff.",
    )


class FakeApple:
    def __init__(
        self,
        *,
        external_review_state: str | None = "APPROVED",
        internal_has_all_builds: bool = False,
        internal_beta_states: list[str] | None = None,
    ) -> None:
        self.external_review_state = external_review_state
        self.internal_has_all_builds = internal_has_all_builds
        self.internal_beta_states = list(internal_beta_states or ["IN_BETA_TESTING"])
        self.assignments: dict[str, set[str]] = {
            INTERNAL_GROUP_ID: set(),
            EXTERNAL_GROUP_ID: set(),
        }
        self.calls: list[tuple[str, str, dict[str, Any] | None]] = []

    def request(
        self, method: str, url: str, payload: dict[str, Any] | None
    ) -> dict[str, Any]:
        self.calls.append((method, url, payload))
        path = url.split(".com", 1)[-1]
        if method == "GET" and path.startswith(f"/v1/apps/{APP_ID}/buildUploads?"):
            return {
                "data": [
                    {
                        "type": "buildUploads",
                        "attributes": {
                            "cfBundleShortVersionString": "1.4.0",
                            "cfBundleVersion": "69",
                        },
                        "relationships": {
                            "build": {"data": {"type": "builds", "id": BUILD_ID}}
                        },
                    }
                ],
                "included": [
                    {
                        "type": "builds",
                        "id": BUILD_ID,
                        "attributes": {"version": "69", "processingState": "VALID"},
                    }
                ],
            }
        if method == "GET" and path.startswith("/v1/builds?"):
            return {
                "data": [
                    {
                        "type": "builds",
                        "id": BUILD_ID,
                        "attributes": {"version": "69", "processingState": "VALID"},
                    }
                ]
            }
        if (
            method == "GET"
            and path.startswith("/v1/betaGroups/")
            and "relationships/builds" not in path
        ):
            group_id = path.split("/v1/betaGroups/", 1)[1].split("?", 1)[0]
            attrs: dict[str, Any] = {"isInternalGroup": group_id == INTERNAL_GROUP_ID}
            if group_id == INTERNAL_GROUP_ID:
                attrs["hasAccessToAllBuilds"] = self.internal_has_all_builds
            return {
                "data": {
                    "type": "betaGroups",
                    "id": group_id,
                    "attributes": attrs,
                }
            }
        if method == "GET" and path == f"/v1/builds/{BUILD_ID}/buildBetaDetail":
            state = (
                self.internal_beta_states.pop(0)
                if len(self.internal_beta_states) > 1
                else self.internal_beta_states[0]
            )
            return {
                "data": {
                    "type": "buildBetaDetails",
                    "id": "beta-detail-1",
                    "attributes": {"internalBuildState": state},
                }
            }
        if method == "GET" and "relationships/builds" in path:
            group_id = path.split("/v1/betaGroups/", 1)[1].split("/", 1)[0]
            return {
                "data": [
                    {"type": "builds", "id": build_id}
                    for build_id in sorted(self.assignments[group_id])
                ],
                "links": {},
            }
        if method == "POST" and "relationships/builds" in path:
            group_id = path.split("/v1/betaGroups/", 1)[1].split("/", 1)[0]
            self.assignments[group_id].add(payload["data"][0]["id"])
            return {"data": payload["data"]}
        if method == "GET" and path.startswith(
            f"/v1/apps/{APP_ID}/betaAppReviewDetail"
        ):
            return {"data": None}
        if method == "POST" and path == "/v1/betaAppReviewDetails":
            return {"data": {"type": "betaAppReviewDetails", "id": "detail-1"}}
        if method == "GET" and path.startswith(
            f"/v1/builds/{BUILD_ID}/betaBuildLocalizations"
        ):
            params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
            assert set(params) <= {"limit", "fields[betaBuildLocalizations]"}, params
            return {"data": []}
        if method == "POST" and path == "/v1/betaBuildLocalizations":
            return {"data": {"type": "betaBuildLocalizations", "id": "localization-1"}}
        if method == "GET" and path == f"/v1/builds/{BUILD_ID}/betaAppReviewSubmission":
            if self.external_review_state is None:
                return {"data": None}
            return {
                "data": {
                    "type": "betaAppReviewSubmissions",
                    "id": "submission-1",
                    "attributes": {"betaReviewState": self.external_review_state},
                }
            }
        if method == "POST" and path == "/v1/betaAppReviewSubmissions":
            return {
                "data": {
                    "type": "betaAppReviewSubmissions",
                    "id": "submission-1",
                    "attributes": {"betaReviewState": "WAITING_FOR_REVIEW"},
                }
            }
        raise AssertionError(f"unexpected App Store Connect request {method} {path}")


class DistributeTestFlightBuildTests(unittest.TestCase):
    def test_configured_tester_access_requires_the_exact_active_build(self) -> None:
        email = "tester@example.test"
        assigned = {BUILD_ID}
        external = False

        def read(method, url, payload):
            self.assertEqual(method, "GET")
            self.assertIsNone(payload)
            parsed = urllib.parse.urlsplit(url)
            if parsed.path == "/v1/betaTesters":
                filters = urllib.parse.parse_qs(parsed.query)
                self.assertEqual(filters["filter[email]"], [email])
                self.assertEqual(filters["filter[apps]"], [APP_ID])
                return {
                    "data": [
                        {
                            "id": "tester-1",
                            "type": "betaTesters",
                            "attributes": {"email": email, "state": "ACCEPTED"},
                        }
                    ]
                }
            group = EXTERNAL_GROUP_ID if external else INTERNAL_GROUP_ID
            if parsed.path == "/v1/betaTesters/tester-1/relationships/betaGroups":
                return {"data": [{"type": "betaGroups", "id": group}]}
            if parsed.path == f"/v1/builds/{BUILD_ID}":
                return {
                    "data": {
                        "type": "builds",
                        "id": BUILD_ID,
                        "attributes": {"expired": False, "processingState": "VALID"},
                    }
                }
            if parsed.path == f"/v1/builds/{BUILD_ID}/buildBetaDetail":
                return {
                    "data": {
                        "type": "buildBetaDetails",
                        "id": "beta-1",
                        "attributes": {
                            "internalBuildState": "IN_BETA_TESTING",
                            "externalBuildState": "READY_FOR_BETA_SUBMISSION",
                        },
                    }
                }
            self.assertEqual(
                parsed.path, f"/v1/betaGroups/{group}/relationships/builds"
            )
            return {"data": [{"type": "builds", "id": build} for build in assigned]}

        client = subject.AppStoreConnectClient("synthetic", request=read)

        def access():
            return subject.configured_tester_access(
                client, APP_ID, BUILD_ID, configuration(), email
            )

        self.assertEqual(access(), "eligible_internal")
        assigned.clear()
        self.assertEqual(access(), "configured_group_access_unconfirmed")
        assigned.add(BUILD_ID)
        external = True
        self.assertEqual(access(), "configured_group_access_unconfirmed")
        with self.assertRaisesRegex(subject.DistributionError, "expected API origin"):
            client.get("https://example.invalid/v1/betaTesters")

    def test_localization_update_finds_locale_on_later_page_and_only_patches_notes(
        self,
    ) -> None:
        calls = []

        def request(method, url, payload):
            calls.append((method, url, payload))
            if method == "PATCH":
                self.assertEqual(
                    payload["data"]["attributes"], {"whatsNew": "new notes"}
                )
                return {}
            if "cursor=next" in url:
                return {
                    "data": [
                        {
                            "type": "betaBuildLocalizations",
                            "id": "loc-en",
                            "attributes": {"locale": "en-US"},
                        }
                    ]
                }
            self.assertNotIn("filter", url)
            return {
                "data": [
                    {
                        "type": "betaBuildLocalizations",
                        "id": "loc-fr",
                        "attributes": {"locale": "fr-FR"},
                    }
                ],
                "links": {
                    "next": f"{subject.ASC_API_ROOT}/v1/builds/{BUILD_ID}/betaBuildLocalizations?cursor=next"
                },
            }

        subject.upsert_beta_build_localization(
            subject.AppStoreConnectClient("test", request=request),
            BUILD_ID,
            "new notes",
        )
        self.assertEqual([call[0] for call in calls], ["GET", "GET", "PATCH"])

    def run_distribution(self, apple: FakeApple) -> dict[str, str]:
        return subject.distribute_valid_build(
            client=subject.AppStoreConnectClient("test", request=apple.request),
            app_id=APP_ID,
            marketing_version="1.4.0",
            build_number="69",
            configuration=configuration(),
        )

    def test_assigns_the_same_valid_build_to_both_group_types(self) -> None:
        apple = FakeApple(external_review_state="APPROVED")
        result = self.run_distribution(apple)

        self.assertEqual(result["internal"], "active")
        self.assertEqual(result["external"], "active")
        self.assertEqual(apple.assignments[INTERNAL_GROUP_ID], {BUILD_ID})
        self.assertEqual(apple.assignments[EXTERNAL_GROUP_ID], {BUILD_ID})
        self.assertFalse(
            any(
                "appStoreVersions" in url or "reviewSubmissions" in url
                for _, url, _ in apple.calls
            )
        )
        self.assertFalse(
            any(
                method == "POST" and url.endswith("/betaAppReviewSubmissions")
                for method, url, _ in apple.calls
            )
        )

        detail_post = next(
            index
            for index, (method, url, _) in enumerate(apple.calls)
            if method == "POST" and url.endswith("/betaAppReviewDetails")
        )
        localization_post = next(
            index
            for index, (method, url, _) in enumerate(apple.calls)
            if method == "POST" and url.endswith("/betaBuildLocalizations")
        )
        relationship_posts = [
            index
            for index, (method, url, _) in enumerate(apple.calls)
            if method == "POST" and "relationships/builds" in url
        ]
        self.assertLess(detail_post, relationship_posts[0])
        self.assertLess(localization_post, relationship_posts[0])

    def test_internal_only_leaves_external_groups_and_review_untouched(self) -> None:
        apple = FakeApple(external_review_state="REJECTED")
        internal = subject.DistributionConfiguration.from_values(
            internal_group_id=INTERNAL_GROUP_ID,
            external_group_id="",
            review_contact_json="",
            review_notes="",
            internal_only=True,
        )
        result = subject.distribute_valid_build(
            client=subject.AppStoreConnectClient("test", request=apple.request),
            app_id=APP_ID,
            marketing_version="1.4.0",
            build_number="69",
            configuration=internal,
            build_id=BUILD_ID,
        )
        self.assertEqual(result["external"], "not_requested")
        self.assertEqual(apple.assignments[INTERNAL_GROUP_ID], {BUILD_ID})
        self.assertEqual(apple.assignments[EXTERNAL_GROUP_ID], set())
        for _, url, _ in apple.calls:
            self.assertNotIn(EXTERNAL_GROUP_ID, url)
            self.assertNotIn("betaAppReview", url)
            self.assertNotIn("betaBuildLocalizations", url)

    def test_exact_build_id_handoff_does_not_requery_transient_upload(self) -> None:
        apple = FakeApple(external_review_state="APPROVED")
        result = subject.distribute_valid_build(
            client=subject.AppStoreConnectClient("test", request=apple.request),
            app_id=APP_ID,
            marketing_version="1.4.0",
            build_number="69",
            configuration=configuration(),
            build_id=BUILD_ID,
        )

        self.assertEqual(result["build_id"], BUILD_ID)
        self.assertFalse(any("buildUploads" in url for _, url, _ in apple.calls))

    def test_build_id_file_requires_the_processing_gate_contract(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as handle:
            json.dump(
                {
                    "type": "builds",
                    "id": BUILD_ID,
                    "attributes": {"processingState": "VALID"},
                },
                handle,
            )
            handle.flush()
            self.assertEqual(
                subject.read_build_id_file(handle.name, build_number="69"), BUILD_ID
            )

        with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as handle:
            json.dump(
                {
                    "type": "builds",
                    "id": BUILD_ID,
                    "attributes": {"processingState": "PROCESSING"},
                },
                handle,
            )
            handle.flush()
            with self.assertRaisesRegex(subject.DistributionError, "not VALID"):
                subject.read_build_id_file(handle.name, build_number="69")

    def test_existing_group_assignment_is_idempotent(self) -> None:
        apple = FakeApple(external_review_state="WAITING_FOR_REVIEW")
        apple.assignments[INTERNAL_GROUP_ID].add(BUILD_ID)
        apple.assignments[EXTERNAL_GROUP_ID].add(BUILD_ID)

        result = self.run_distribution(apple)

        self.assertEqual(result["internal_assignment"], "already_assigned")
        self.assertEqual(result["external_assignment"], "already_assigned")
        self.assertEqual(result["external"], "pending_apple_beta_review")

    def test_new_external_submission_is_pending_not_misreported_as_active(self) -> None:
        apple = FakeApple(external_review_state=None)

        result = self.run_distribution(apple)

        self.assertEqual(result["external"], "pending_apple_beta_review")
        self.assertEqual(result["external_beta_review_state"], "NOT_SUBMITTED")
        self.assertFalse(
            any(
                method == "POST" and url.endswith("/betaAppReviewSubmissions")
                for method, url, _ in apple.calls
            )
        )

    def test_external_review_rejection_fails_closed(self) -> None:
        with self.assertRaisesRegex(subject.DistributionError, "rejected"):
            self.run_distribution(FakeApple(external_review_state="REJECTED"))

    def test_invalid_or_missing_release_configuration_fails_closed(self) -> None:
        with self.assertRaisesRegex(subject.DistributionError, "must differ"):
            subject.DistributionConfiguration.from_values(
                internal_group_id=INTERNAL_GROUP_ID,
                external_group_id=INTERNAL_GROUP_ID,
                review_contact_json="{}",
                review_notes="notes",
            )
        with self.assertRaisesRegex(subject.DistributionError, "beta review notes"):
            subject.DistributionConfiguration.from_values(
                internal_group_id=INTERNAL_GROUP_ID,
                external_group_id=EXTERNAL_GROUP_ID,
                review_contact_json=json.dumps(
                    {
                        "first_name": "A",
                        "last_name": "B",
                        "email": "a@example.test",
                        "phone": "+1",
                    }
                ),
                review_notes="",
            )

    def test_http_error_surfaces_enum_codes_without_leaking_payload_text(self) -> None:
        body = json.dumps(
            {
                "errors": [
                    {
                        "status": "404",
                        "code": "ENTITY_ERROR.RELATIONSHIP.INVALID",
                        "title": "Sensitive reviewer title",
                        "detail": "Private detail for group 1234567892",
                    },
                    {
                        "status": "404",
                        "code": "not-an-enum-code with spaces",
                        "detail": "Ignored",
                    },
                    {
                        "status": "404",
                        "code": "ENTITY_ERROR.RELATIONSHIP.INVALID",
                    },
                ]
            }
        ).encode("utf-8")
        codes = subject._extract_error_codes(body)
        self.assertEqual(codes, ("ENTITY_ERROR.RELATIONSHIP.INVALID",))
        err = subject.AppStoreConnectHTTPError(
            "POST", "/v1/betaGroups/g/relationships/builds", 404, codes
        )
        self.assertIn("HTTP 404 (codes: ENTITY_ERROR.RELATIONSHIP.INVALID)", str(err))
        self.assertNotIn("Sensitive", str(err))
        self.assertNotIn("Private detail", str(err))
        self.assertNotIn("not-an-enum-code", str(err))
        self.assertEqual(subject._extract_error_codes(b"not-json"), ())

    def test_attach_retries_transient_404_propagation_until_success(self) -> None:
        apple = FakeApple()
        failures_remaining = [3]
        clock = [0.0]
        sleeps: list[float] = []

        def fake_request(
            method: str, url: str, payload: dict[str, Any] | None
        ) -> dict[str, Any]:
            if method == "POST" and "relationships/builds" in url and failures_remaining[0] > 0:
                failures_remaining[0] -= 1
                raise subject.AppStoreConnectHTTPError(
                    method,
                    f"/v1/betaGroups/{INTERNAL_GROUP_ID}/relationships/builds",
                    404,
                    ("NOT_FOUND",),
                )
            return apple.request(method, url, payload)

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        client = subject.AppStoreConnectClient("token", request=fake_request)
        outcome = subject.attach_build_once(
            client,
            INTERNAL_GROUP_ID,
            BUILD_ID,
            timeout_seconds=120,
            poll_interval_seconds=20,
            now=lambda: clock[0],
            sleep=fake_sleep,
        )
        self.assertEqual(outcome, "assigned")
        self.assertEqual(sleeps, [20.0, 20.0, 20.0])
        self.assertIn(BUILD_ID, apple.assignments[INTERNAL_GROUP_ID])

    def test_attach_fails_closed_after_404_propagation_budget_expires(self) -> None:
        apple = FakeApple()
        clock = [0.0]
        sleeps: list[float] = []

        def fake_request(
            method: str, url: str, payload: dict[str, Any] | None
        ) -> dict[str, Any]:
            if method == "POST" and "relationships/builds" in url:
                raise subject.AppStoreConnectHTTPError(
                    method,
                    f"/v1/betaGroups/{INTERNAL_GROUP_ID}/relationships/builds",
                    404,
                    ("NOT_FOUND",),
                )
            return apple.request(method, url, payload)

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        client = subject.AppStoreConnectClient("token", request=fake_request)
        with self.assertRaises(subject.AppStoreConnectHTTPError) as ctx:
            subject.attach_build_once(
                client,
                INTERNAL_GROUP_ID,
                BUILD_ID,
                timeout_seconds=50,
                poll_interval_seconds=20,
                now=lambda: clock[0],
                sleep=fake_sleep,
            )
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(sleeps, [20.0, 20.0, 10.0])

    def test_attach_does_not_retry_non_retryable_403_error(self) -> None:
        apple = FakeApple()
        sleeps: list[float] = []

        def fake_request(
            method: str, url: str, payload: dict[str, Any] | None
        ) -> dict[str, Any]:
            if method == "POST" and "relationships/builds" in url:
                raise subject.AppStoreConnectHTTPError(
                    method,
                    f"/v1/betaGroups/{INTERNAL_GROUP_ID}/relationships/builds",
                    403,
                    ("FORBIDDEN_ERROR",),
                )
            return apple.request(method, url, payload)

        client = subject.AppStoreConnectClient("token", request=fake_request)
        with self.assertRaises(subject.AppStoreConnectHTTPError) as ctx:
            subject.attach_build_once(
                client,
                INTERNAL_GROUP_ID,
                BUILD_ID,
                timeout_seconds=120,
                poll_interval_seconds=20,
                now=lambda: 0.0,
                sleep=lambda s: sleeps.append(s),
            )
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(sleeps, [])

    def test_internal_all_builds_group_skips_post_when_in_beta_testing(self) -> None:
        apple = FakeApple(
            internal_has_all_builds=True,
            internal_beta_states=["IN_BETA_TESTING"],
        )
        internal = subject.DistributionConfiguration.from_values(
            internal_group_id=INTERNAL_GROUP_ID,
            external_group_id="",
            review_contact_json="",
            review_notes="",
            internal_only=True,
        )
        result = subject.distribute_valid_build(
            client=subject.AppStoreConnectClient("test", request=apple.request),
            app_id=APP_ID,
            marketing_version="26.12.6",
            build_number="210",
            configuration=internal,
            build_id=BUILD_ID,
        )
        self.assertEqual(result["internal"], "active")
        self.assertEqual(result["internal_assignment"], "automatic_all_builds")
        self.assertFalse(
            any(
                method == "POST" and "relationships/builds" in url
                for method, url, _ in apple.calls
            )
        )

    def test_internal_all_builds_group_polls_processing_until_active(self) -> None:
        apple = FakeApple(
            internal_has_all_builds=True,
            internal_beta_states=["PROCESSING", "READY_FOR_BETA_TESTING", "IN_BETA_TESTING"],
        )
        clock = [0.0]
        sleeps: list[float] = []

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        outcome = subject.confirm_internal_all_builds_distribution(
            subject.AppStoreConnectClient("test", request=apple.request),
            INTERNAL_GROUP_ID,
            BUILD_ID,
            timeout_seconds=120,
            poll_interval_seconds=20,
            now=lambda: clock[0],
            sleep=fake_sleep,
        )
        self.assertEqual(outcome, "automatic_all_builds")
        self.assertEqual(sleeps, [20.0, 20.0])

    def test_internal_all_builds_group_fails_fast_on_missing_export_compliance(
        self,
    ) -> None:
        apple = FakeApple(
            internal_has_all_builds=True,
            internal_beta_states=["MISSING_EXPORT_COMPLIANCE"],
        )
        sleeps: list[float] = []
        with self.assertRaisesRegex(
            subject.DistributionError, "MISSING_EXPORT_COMPLIANCE"
        ):
            subject.confirm_internal_all_builds_distribution(
                subject.AppStoreConnectClient("test", request=apple.request),
                INTERNAL_GROUP_ID,
                BUILD_ID,
                timeout_seconds=120,
                poll_interval_seconds=20,
                now=lambda: 0.0,
                sleep=lambda s: sleeps.append(s),
            )
        self.assertEqual(sleeps, [])


if __name__ == "__main__":
    unittest.main()
