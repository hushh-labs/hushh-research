# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contract tests for the Release Control Center live-state sync."""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import release_control_center_sync as sync  # noqa: E402
import release_version_control as rvc  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = REPO_ROOT / ".github" / "workflows"

SHA_WEB_PROD = "a" * 40
SHA_STAGE = "b" * 40
SHA_UAT = "c" * 40
SHA_DEV = "d" * 40
SHA_MAIN = "e" * 40


class FakeGit(sync.GitFacts):
    def __init__(self) -> None:
        super().__init__(REPO_ROOT)
        self.heads = {"main": SHA_MAIN, "uat": SHA_UAT, "dev": "f" * 40}

    def branch_head(self, branch: str) -> str | None:
        return self.heads.get(branch)

    def version_at(self, sha: str) -> str | None:
        return "26.12.6"

    def schema_at(self, sha: str) -> int | None:
        return {SHA_DEV: 500, SHA_UAT: 498}.get(sha, 487)


def _ring(env: str, name: str, **extra: Any) -> dict[str, Any]:
    return {
        "environment": env,
        "name": name,
        "posture": "stage_dark" if env == "stage_dark" else "live",
        "web_revision": f"{env}-web-old",
        "backend_revision": f"{env}-api-old",
        "web_sha": "0" * 10,
        "backend_sha": "0" * 10,
        "branch_sha": "0" * 10,
        "version": "26.12.5 (0000000000)",
        "db_schema": 480,
        **extra,
    }


def _body() -> str:
    snapshot = {
        "schema": "hussh-release-control-snapshot-v1",
        "updated_at": "2026-12-15T10:44:57Z",
        "next_version": "26.12.5",
        "canonical_version": "26.12.5",
        "operator_notice": "> [!IMPORTANT]\n> **Hold the dark stage.** Operator words.",
        "rings": [
            _ring(
                "production",
                "Production",
                hold_active=True,
                status="HELD_ON_BASELINE",
                warm_pods=1,
            ),
            _ring(
                "stage_dark",
                "Dark stage",
                status="BLOCKED_SHARED_EDGE",
                public_traffic_percent=0,
            ),
            _ring("uat", "UAT", status="IN_SYNC", warm_pods=2),
            _ring("dev", "Dev", status="IN_SYNC", warm_pods=1),
        ],
        "mobile_stores": [
            {
                "channel": "iOS TestFlight",
                "version": "2.0.0",
                "build_code": "185",
                "status": "HOLD",
                "notes": "old",
            }
        ],
        "active_plans": [],
        "production_rehearsal": {"summary": "Operator prose."},
    }
    return rvc.render_control_center_markdown(snapshot)


def _service(
    revision: str, sha: str, stage: dict[str, Any] | None = None
) -> dict[str, Any]:
    return {"revision": revision, "sha": sha, "stage": stage}


def _lanes() -> dict[str, dict[str, Any]]:
    stage_web = {"revision": "web-stage-2", "sha": SHA_STAGE, "percent": 0}
    stage_api = {"revision": "api-stage-2", "sha": SHA_STAGE, "percent": 0}
    return {
        "production": {
            "lane": "production",
            "services": {
                "web": _service("web-prod-2", SHA_WEB_PROD, stage_web),
                "backend": _service("api-prod-2", SHA_WEB_PROD, stage_api),
            },
        },
        "uat": {
            "lane": "uat",
            "services": {
                "web": _service("web-uat-2", SHA_UAT),
                "backend": _service("api-uat-2", SHA_UAT),
            },
        },
        "dev": {
            "lane": "dev",
            "services": {
                "web": _service("web-dev-2", SHA_DEV),
                "backend": _service("api-dev-2", SHA_DEV),
            },
        },
    }


def _rings(body: str) -> dict[str, dict[str, Any]]:
    snapshot = rvc.extract_snapshot_from_markdown(body)
    assert snapshot is not None
    return {ring["environment"]: ring for ring in snapshot["rings"]}


def _sandbox(
    replicas: Any = 1, images: tuple[str, ...] = ("reg/agent@sha256:" + "9" * 64,)
) -> Any:
    def get(path: str) -> dict[str, Any]:
        if "/sandboxwarmpools/" in path:
            spec = {"sandboxTemplateRef": {"name": "agent-v1"}}
            return {
                "spec": spec if replicas is None else {**spec, "replicas": replicas}
            }
        assert path.endswith("/sandboxtemplates/agent-v1")
        containers = [{"image": image} for image in images]
        return {"spec": {"podTemplate": {"spec": {"containers": containers}}}}

    return lambda *_: get


DARK_TAG = "dark-51808477834-1"
DARK_URL = f"https://{DARK_TAG}---sandbox-edge-gateway-abc-uc.a.run.app"


def _dark_revision(*, url: str = DARK_URL, sha: str = SHA_STAGE) -> dict[str, Any]:
    return {
        "metadata": {
            "name": "consent-protocol-00002-stg",
            "labels": {"deploy-sha": sha, "github-run-id": "51808477834"},
        },
        "spec": {
            "containers": [
                {
                    "env": [
                        {"name": "HUSSH_SANDBOX_EDGE_PUBLIC_URL", "value": url},
                        {"name": "HUSSH_GEMINI_TEXT_MODEL", "value": "gemini-helium"},
                        {"name": "STRIPE_MODE", "value": "test"},
                        {"name": "STRIPE_CONNECT_MODE", "value": "live"},
                        {"name": "INTERNAL", "value": "private-value"},
                    ]
                }
            ]
        },
    }


def _production(
    revision: Any,
    *,
    template: str = f"pod-{DARK_TAG}",
    replicas: Any = 0,
    fail_live: bool = False,
) -> dict[str, Any]:
    def describe(project: str, region: str, service: str) -> dict[str, Any]:
        return {
            "status": {
                "servingRevisionName": f"{service}-00001-abc",
                "stage": {
                    "revision": f"{service}-00002-stg",
                    "commit_sha": SHA_STAGE,
                    "percent": 0,
                },
            },
            "spec": {
                "template": {
                    "metadata": {"labels": {"deploy-sha": SHA_WEB_PROD}},
                    "spec": {
                        "containers": [
                            {
                                "env": [
                                    {
                                        "name": "HUSSH_GEMINI_TEXT_MODEL",
                                        "value": "gemini-live",
                                    }
                                ]
                            }
                        ]
                    },
                }
            },
        }

    def get(path: str) -> dict[str, Any]:
        name = path.rsplit("/", 1)[1]
        meta = {"name": name, "namespace": sync.SANDBOX_NAMESPACE}
        if path.endswith(f"/sandboxwarmpools/one-{DARK_TAG}"):
            return {
                "metadata": meta,
                "spec": {
                    "replicas": replicas,
                    "sandboxTemplateRef": {"name": template},
                },
            }
        if path.endswith(f"/sandboxtemplates/pod-{DARK_TAG}"):
            containers = [{"image": "private-registry/agent@sha256:" + "8" * 64}]
            return {
                "metadata": meta,
                "spec": {"podTemplate": {"spec": {"containers": containers}}},
            }
        if fail_live:
            raise OSError("private-error")
        assert name in (sync.SANDBOX_POOL, "agent-v1")
        return _sandbox(replicas=2)()(path)

    def cluster(project: str, region: str, name: str) -> Any:
        assert name == "hussh-one-sandbox-prod"
        return get

    def frozen(project: str, region: str, name: str) -> Any:
        assert (project, region, name) == (
            "hushh-pda",
            "us-central1",
            "consent-protocol-00002-stg",
        )
        return revision

    return sync.collect_lane(
        "production", describe=describe, describe_revision=frozen, read_sandbox=cluster
    )


class CollectTests(unittest.TestCase):
    def test_stage_settings_follow_tagged_backend_and_pool_through_publish(
        self,
    ) -> None:
        state = _production(_dark_revision())
        self.assertEqual(state["errors"], [])
        self.assertEqual(state["services"]["web"]["sha"], SHA_WEB_PROD)
        plan = sync.plan_publish(
            _body(), {"production": state}, FakeGit(), now="2026-12-18T12:00:00Z"
        )
        assert plan.body is not None
        for forbidden in ("private-", DARK_URL, DARK_TAG):
            self.assertNotIn(forbidden, str(state))
            self.assertNotIn(forbidden, plan.body)
        rings = _rings(plan.body)
        live, dark = rings["production"], rings["stage_dark"]
        self.assertEqual(live["text_model"], "gemini-live")
        self.assertEqual(live["warm_pods"], 2)
        self.assertEqual(live["pod_image"], "sha256:" + "9" * 12)
        self.assertEqual(dark["backend_revision"], "consent-protocol-00002-stg")
        self.assertEqual(dark["warm_pods"], 0)
        self.assertEqual(dark["pod_image"], "sha256:" + "8" * 12)
        self.assertEqual(dark["text_model"], "gemini-helium")
        self.assertEqual(
            dark["payment_modes"],
            {
                "STRIPE_MODE": "test",
                "STRIPE_CONNECT_MODE": "live",
                "PKM_ANSWER_STRIPE_MODE": "unset",
            },
        )
        self.assertEqual(dark["status"], "DARK_STAGE_COLD_READY")
        self.assertIn("`gemini-helium`", plan.body)
        self.assertIn("`sha256:888888888888`", plan.body)
        self.assertIn("PKM_ANSWER_STRIPE_MODE=unset", plan.body)

    def test_dark_sync_drops_unverified_route_and_digest_even_after_partial_refresh(self) -> None:
        lanes = {"production": _production(_dark_revision())}
        now = "2026-12-18T12:00:00Z"
        fresh = sync.plan_publish(_body(), lanes, FakeGit(), now=now)
        assert fresh.body is not None
        stale = {
            "edge_tag": "dark-1234-1",
            "edge_revision": "sandbox-edge-gateway-dark-1234-1-warm",
            "pod_digest": "sha256:" + "d" * 64,
        }
        current = _rings(fresh.body)["stage_dark"]
        self.assertTrue(stale.keys().isdisjoint(current))
        for case in ("new train", "backend only", "already refreshed"):
            with self.subTest(case=case):
                snapshot = rvc.extract_snapshot_from_markdown(fresh.body)
                assert snapshot is not None
                rings = {row["environment"]: row for row in snapshot["rings"]}
                live = rings["production"]
                live.update(edge_revision="public-edge", pod_digest="sha256:" + "9" * 64)
                dark = rings["stage_dark"]
                dark.update(stale, hold_active=True)
                if case != "already refreshed":
                    dark.update(backend_revision="prior-api", pod_image="sha256:" + "d" * 12)
                if case == "new train":
                    dark["web_revision"] = "prior-web"
                body = rvc.render_control_center_markdown(snapshot)
                plan = sync.plan_publish(body, lanes, FakeGit(), now=now)
                assert plan.body is not None
                updated = _rings(plan.body)
                self.assertEqual(updated["production"], live)
                self.assertEqual(updated["stage_dark"], {**current, "hold_active": True})
                self.assertTrue(plan.changes)
                for value in stale.values():
                    self.assertNotIn(value, str(plan.changes))
                again = sync.plan_publish(plan.body, lanes, FakeGit(), now=now)
                self.assertIsNone(again.body)

    def test_dark_reads_are_independent_and_fail_closed(self) -> None:
        wrong = _dark_revision()
        wrong["metadata"]["name"] = "other-revision"
        for revision in (None, wrong, _dark_revision(sha=SHA_DEV)):
            state = _production(revision)
            stage = state["services"]["backend"]["stage"]
            self.assertNotIn("settings", stage)
            self.assertNotIn("private_agents", stage)
            self.assertTrue(state["errors"])
        for state in (
            _production(_dark_revision(url=DARK_URL + ".invalid")),
            _production(_dark_revision(url=DARK_URL.replace("51808477834", "42"))),
            _production(_dark_revision(), template="agent-v1"),
            _production(_dark_revision(), replicas=False),
        ):
            stage = state["services"]["backend"]["stage"]
            self.assertEqual(stage["settings"]["text_model"], "gemini-helium")
            self.assertNotIn("private_agents", stage)
            self.assertEqual(state["private_agents"]["warm_pods"], 2)
            self.assertTrue(state["errors"])
        state = _production(_dark_revision(), replicas=3, fail_live=True)
        self.assertIsNone(state["private_agents"])
        self.assertNotIn("private-error", str(state))
        self.assertEqual(
            state["services"]["backend"]["stage"]["private_agents"]["warm_pods"], 3
        )

    def test_unreadable_stage_cannot_reuse_cold_ready_or_settings(self) -> None:
        state = _production(_dark_revision())
        snapshot, _ = sync.merge_live_state(
            {"rings": [_ring("stage_dark", "Dark stage")]},
            {"production": state},
            FakeGit(),
        )
        malformed = _production(_dark_revision())
        malformed["services"]["backend"]["stage"]["percent"] = False
        alias = _production(_dark_revision())
        service = alias["services"]["backend"]
        service["stage"]["revision"] = service["revision"]
        for lanes in (
            {},
            _lanes(),
            {"production": malformed},
            {"production": alias},
            {"production": _production(None)},
        ):
            merged, _ = sync.merge_live_state(snapshot, lanes, FakeGit())
            dark = merged["rings"][0]
            self.assertEqual(dark["status"], "DARK_STAGE_UNVERIFIED")
            for field in ("warm_pods", "pod_image", "text_model", "payment_modes"):
                self.assertNotIn(field, dark)

    def test_partial_stage_keeps_verified_backend_but_never_claims_pair_readiness(self) -> None:
        for case in ("absent", "alias", "split", "missing_sha"):
            with self.subTest(case=case):
                state = _production(_dark_revision())
                web = state["services"]["web"]
                if case == "absent":
                    del web["stage"]
                elif case == "alias":
                    web["stage"]["revision"] = web["revision"]
                elif case == "split":
                    web["stage"]["percent"] = 100
                else:
                    web["stage"]["sha"] = ""
                plan = sync.plan_publish(
                    _body(), {"production": state}, FakeGit(), now="2026-12-18T12:00:00Z"
                )
                assert plan.body is not None
                row = _rings(plan.body)["stage_dark"]
                self.assertEqual(row["backend_revision"], "consent-protocol-00002-stg")
                self.assertEqual(row["text_model"], "gemini-helium")
                self.assertEqual(row["warm_pods"], 0)
                self.assertNotIn("public_traffic_percent", row)
                self.assertEqual(row["status"], "DARK_STAGE_UNVERIFIED")
                self.assertTrue(any("stage traffic unverified" in n for n in plan.notes))

    def test_collect_records_split_traffic_as_an_error_not_a_guess(self) -> None:
        def describe(project: str, region: str, service: str) -> dict[str, Any] | None:
            if service == "consent-protocol":
                raise ValueError("unresolved or split traffic (a=50%, b=50%)")
            return None

        state = sync.collect_lane(
            "uat", describe=describe, read_sandbox=_sandbox(replicas=0)
        )
        self.assertEqual(state["services"], {})
        self.assertEqual(len(state["errors"]), 2)
        self.assertEqual(
            state["private_agents"], {"warm_pods": 0, "image": "sha256:" + "9" * 12}
        )

    def test_only_allowlisted_settings_leave_the_service(self) -> None:
        env = [
            {"name": "HUSSH_GEMINI_TEXT_MODEL", "value": "gemini-4-hydrogen"},
            {"name": "STRIPE_MODE", "value": "live"},
            {"name": "STRIPE_CONNECT_MODE", "value": "sk_live_private"},
            {"name": "STRIPE_SECRET_KEY", "value": "private-value"},
            {"name": "PKM_ANSWER_STRIPE_MODE", "valueFrom": {"secretKeyRef": {}}},
        ]
        settings = sync._public_settings({"spec": {"containers": [{"env": env}]}})
        self.assertEqual(settings["text_model"], "gemini-4-hydrogen")
        self.assertEqual(
            settings["payment_modes"],
            {
                "STRIPE_MODE": "live",
                "STRIPE_CONNECT_MODE": "other",
                "PKM_ANSWER_STRIPE_MODE": "unset",
            },
        )
        self.assertNotIn("private", str(settings))
        env[0]["value"] = "projects/private/endpoint"
        settings = sync._public_settings({"spec": {"containers": [{"env": env}]}})
        self.assertIsNone(settings["text_model"])

    def test_unreadable_agents_are_unknown_and_never_leak_the_error(self) -> None:
        def refused(*_: str) -> Any:
            raise OSError("https://10.0.0.1 private body")

        state = sync.collect_lane("dev", describe=lambda *_: None, read_sandbox=refused)
        self.assertIsNone(state["private_agents"])
        self.assertIn("private agents: unavailable (OSError)", state["errors"])
        for broken in (
            _sandbox(replicas=None),
            _sandbox(replicas=True),
            _sandbox(images=("reg/agent:latest",)),
            _sandbox(images=("reg/a@sha256:" + "9" * 64, "reg/a@sha256:" + "8" * 64)),
        ):
            state = sync.collect_lane(
                "dev", describe=lambda *_: None, read_sandbox=broken
            )
            self.assertIsNone(state["private_agents"])


class PublishTests(unittest.TestCase):
    def test_drift_updates_rings_and_preserves_operator_prose(self) -> None:
        plan = sync.plan_publish(
            _body(),
            _lanes(),
            FakeGit(),
            now="2026-12-18T12:00:00Z",
            run_url="https://x/run",
        )
        assert plan.body is not None
        rings = _rings(plan.body)
        self.assertEqual(rings["production"]["web_revision"], "web-prod-2")
        self.assertEqual(rings["production"]["status"], "HELD_ON_BASELINE")
        self.assertEqual(rings["stage_dark"]["web_revision"], "web-stage-2")
        self.assertEqual(rings["uat"]["status"], "IN_SYNC")
        self.assertEqual(rings["uat"]["db_schema"], 498)
        self.assertEqual(rings["dev"]["status"], "DEPLOY_PENDING")
        self.assertEqual(rings["dev"]["version"], f"26.12.6 ({SHA_DEV[:10]})")
        self.assertIn("**Hold the dark stage.** Operator words.", plan.body)
        self.assertIn("Operator prose.", plan.body)
        self.assertIn("2026-12-18T12:00:00Z", plan.body)
        self.assertTrue(plan.changes)

    def test_hand_written_plans_survive_a_ring_update(self) -> None:
        row = "| Launch | `26.12.9` | `3/5` | Production frozen until all connectors pass |"
        body = _body()
        start = body.index(sync.PLANS_HEADING)
        end = body.index("\n## ", start)
        edited = f"{body[:start]}{sync.PLANS_HEADING}\n\n{row}\n{body[end:]}"

        plan = sync.plan_publish(edited, _lanes(), FakeGit(), now="2026-12-18T12:00:00Z")

        assert plan.body is not None
        self.assertEqual(_rings(plan.body)["production"]["web_revision"], "web-prod-2")
        self.assertIn(row, plan.body)
        self.assertEqual(plan.body.count(sync.PLANS_HEADING), 1)
        self.assertIn("Operator prose.", plan.body)
        again = sync.plan_publish(plan.body, _lanes(), FakeGit(), now="2026-12-18T18:00:00Z")
        self.assertIsNone(again.body)

    def test_version_comes_from_the_branch_the_board_links(self) -> None:
        class BranchGit(FakeGit):
            def version_at(self, sha: str) -> str | None:
                return {SHA_MAIN: "26.12.5", SHA_UAT: "26.12.8"}.get(sha)

        url = "https://github.com/hushh-labs/hushh-research/blob/{}/config/release-version.json"
        for link, expected in ((url.format("uat"), "26.12.8"), (url.format("main"), "26.12.5"), ("", "26.12.5")):
            merged, _ = sync.merge_live_state({"rings": [], "canonical_version_url": link}, {}, BranchGit())
            self.assertEqual(merged["canonical_version"], expected, link)

    def test_operator_status_survives_only_while_revisions_are_unchanged(self) -> None:
        first = sync.plan_publish(
            _body(), {"production": _production(_dark_revision())}, FakeGit(), now="2026-12-18T12:00:00Z"
        )
        assert first.body is not None
        # The stage revisions changed, so the manual status was recomputed.
        self.assertEqual(
            _rings(first.body)["stage_dark"]["status"], "DARK_STAGE_COLD_READY"
        )

        body = _body()
        lanes = _lanes()
        lanes["production"]["services"]["web"]["stage"]["revision"] = (
            "stage_dark-web-old"
        )
        lanes["production"]["services"]["backend"]["stage"]["revision"] = (
            "stage_dark-api-old"
        )
        second = sync.plan_publish(body, lanes, FakeGit(), now="2026-12-18T12:00:00Z")
        assert second.body is not None
        self.assertEqual(
            _rings(second.body)["stage_dark"]["status"], "BLOCKED_SHARED_EDGE"
        )

    def test_no_write_when_live_state_matches(self) -> None:
        first = sync.plan_publish(
            _body(), _lanes(), FakeGit(), now="2026-12-18T12:00:00Z"
        )
        assert first.body is not None
        again = sync.plan_publish(
            first.body, _lanes(), FakeGit(), now="2026-12-18T18:00:00Z"
        )
        self.assertIsNone(again.body)

    def test_unreadable_lane_keeps_previous_values(self) -> None:
        lanes = _lanes()
        del lanes["dev"]
        plan = sync.plan_publish(_body(), lanes, FakeGit(), now="2026-12-18T12:00:00Z")
        assert plan.body is not None
        self.assertEqual(_rings(plan.body)["dev"]["web_revision"], "dev-web-old")
        self.assertTrue(any("Dev" in note for note in plan.notes))

    def test_missing_snapshot_refuses_to_write(self) -> None:
        plan = sync.plan_publish(
            "# hand written", _lanes(), FakeGit(), now="2026-12-18T12:00:00Z"
        )
        self.assertIsNone(plan.body)
        self.assertIn("refusing", plan.notes[0])

    def test_testflight_upload_updates_only_the_testflight_row(self) -> None:
        plan = sync.plan_publish(
            _body(),
            {},
            FakeGit(),
            now="2026-12-18T12:00:00Z",
            testflight={"version": "26.12.6", "build": "190"},
        )
        assert plan.body is not None
        snapshot = rvc.extract_snapshot_from_markdown(plan.body)
        assert snapshot is not None
        row = snapshot["mobile_stores"][0]
        self.assertEqual(
            (row["version"], row["build_code"], row["status"]),
            ("26.12.6", "190", "UPLOADED"),
        )

    def test_live_runtime_facts_do_not_fill_missing_dark_fields_and_zero_is_shown(self) -> None:
        lanes = _lanes()
        lanes["production"]["private_agents"] = {"warm_pods": 0, "image": "sha256:new"}
        lanes["production"]["services"]["backend"]["settings"] = {
            "text_model": "gemini-4-hydrogen",
            "payment_modes": {"STRIPE_MODE": "live"},
        }
        plan = sync.plan_publish(_body(), lanes, FakeGit(), now="2026-12-18T12:00:00Z")
        assert plan.body is not None
        rings = _rings(plan.body)
        self.assertEqual(rings["production"]["warm_pods"], 0)
        self.assertEqual(rings["production"]["pod_image"], "sha256:new")
        self.assertIn("| `api-prod-2` | `0` |", plan.body)
        self.assertIn("| `gemini-4-hydrogen` | `STRIPE_MODE=live` |", plan.body)
        self.assertNotIn("warm_pods", rings["stage_dark"])
        self.assertNotIn("text_model", rings["stage_dark"])
        # UAT agents were unreadable: the last value stays and the gap is named.
        self.assertEqual(rings["uat"]["warm_pods"], 2)
        self.assertTrue(any("UAT: private agent" in note for note in plan.notes))
        again = sync.plan_publish(
            plan.body, lanes, FakeGit(), now="2026-12-18T18:00:00Z"
        )
        self.assertIsNone(again.body)

    def test_play_upload_gets_its_own_track_row(self) -> None:
        body = _body()
        snapshot = rvc.extract_snapshot_from_markdown(body)
        assert snapshot is not None
        public = {
            "channel": "Android Google Play",
            "version": "1.3.9",
            "build_code": "2",
            "status": "LIVE",
            "notes": "operator",
        }
        snapshot["mobile_stores"].append(public)
        body = rvc.render_control_center_markdown(snapshot)
        for code in ("261200080", "261200081"):
            plan = sync.plan_publish(
                body,
                {},
                FakeGit(),
                now="2026-12-23T02:00:00Z",
                play=sync.play_upload("internal", "26.12.8", code),
            )
            assert plan.body is not None
            body = plan.body
        snapshot = rvc.extract_snapshot_from_markdown(body)
        assert snapshot is not None
        rows = snapshot["mobile_stores"]
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[1], public)
        self.assertEqual(rows[2]["channel"], "Android Google Play (internal)")
        self.assertEqual(rows[2]["build_code"], "261200081")

    def test_play_inputs_are_all_or_nothing_and_validated(self) -> None:
        self.assertIsNone(sync.play_upload("internal", "", ""))
        for bad in (("beta", "26.12.8", "1"), ("internal", "26.12.8", "1|x")):
            with self.assertRaises(ValueError):
                sync.play_upload(*bad)

    def test_operator_notice_extraction_round_trips(self) -> None:
        body = _body()
        self.assertEqual(
            sync.extract_operator_notice(body),
            "> [!IMPORTANT]\n> **Hold the dark stage.** Operator words.",
        )

    def test_default_notice_renders_when_absent(self) -> None:
        markdown = rvc.render_control_center_markdown(
            {"rings": [], "updated_at": "2026-12-18T00:00:00Z"}
        )
        self.assertIn("Immutable Bundle & Dark-Stage Contract", markdown)


class WorkflowContractTests(unittest.TestCase):
    CALLERS = (
        "deploy-dev.yml",
        "deploy-uat.yml",
        "deploy-production.yml",
        "ship-ios-testflight.yml",
        "ship-android-playstore-v1.yml",
    )

    def test_sync_workflow_cannot_fail_and_is_read_only(self) -> None:
        text = (WORKFLOWS / "release-control-center-sync.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("workflow_call:", text)
        self.assertIn('cron: "41 */6 * * *"', text)
        job_level = re.findall(r"^    continue-on-error: true$", text, re.M)
        step_level = re.findall(r"^        continue-on-error: true$", text, re.M)
        steps = re.findall(r"^      - name: ", text, re.M)
        self.assertEqual(len(job_level), 2)  # collect and publish
        self.assertEqual(len(step_level), len(steps))  # every step
        for forbidden in (
            "gcloud run deploy",
            "update-traffic",
            "services update",
            "psql",
            "secrets:",
        ):
            self.assertNotIn(forbidden, text)

    def test_every_caller_appends_a_non_blocking_sync_job(self) -> None:
        for name in self.CALLERS:
            text = (WORKFLOWS / name).read_text(encoding="utf-8")
            job = text[text.index("\n  release-control-center:\n") :]
            self.assertIn(
                "uses: ./.github/workflows/release-control-center-sync.yml", job, name
            )
            self.assertIn("if: always()", job, name)
            for permission in ("contents: read", "id-token: write", "issues: write"):
                self.assertIn(permission, job, name)


if __name__ == "__main__":
    unittest.main()
