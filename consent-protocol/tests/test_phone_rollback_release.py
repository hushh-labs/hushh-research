# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Immutable phone rollback plans and retained-reader activation boundaries."""

import hashlib
import json
import subprocess
from unittest.mock import MagicMock
from urllib.error import URLError

import pytest
from helpers.phone_rollback_release import (
    FALLBACK,
    IMAGE,
    PRIMARY,
    REVISION,
    ROOT,
    _revision,
    _verify_args,
    cleanup_upgrade_source,
)
from helpers.phone_rollback_release import (
    closed_workos as closed_workos,
)
from helpers.phone_rollback_release import (
    release_plan as release_plan,
)

pytestmark = pytest.mark.feature_auth_reliability


def test_existing_plan_rechecks_actual_revision_and_propagates_identity(release_plan):
    state = release_plan
    prepared = state.plan.prepare(state.args)
    assert prepared["primary_sha"] == PRIMARY
    assert prepared["source"] == FALLBACK
    assert prepared["image"] == IMAGE
    assert prepared["production"]["run_id"] == "41"
    assert prepared["runtime"]["revision"] == REVISION
    result = state.plan.verify(_verify_args(state))
    assert (result["revision"], result["source"], result["image"]) == (REVISION, FALLBACK, IMAGE)
    assert result["probe"] == prepared["probe"]
    assert _verify_args(state).github_output.read_text() == f"revision={REVISION}\n"
    assert sum(command[-1].endswith("/artifacts/4/zip") for command in state.calls) == 2


@pytest.mark.parametrize(
    "qualified,explicit,enabled",
    [(False, "true", False), (True, "false", False), (True, "true", True)],
)
def test_recovery_activation_requires_all_retained_readers_and_explicit_enable(
    release_plan, qualified, explicit, enabled
):
    state = release_plan
    state.args.enable_recovery = explicit
    if not qualified:
        state.readers.append({"metadata": {"labels": {"deploy-sha": "d" * 40}}})
    prepared = state.plan.prepare(state.args)
    assert prepared["recovery_enabled"] is enabled
    assert f"recovery_enabled={str(enabled).lower()}\n" in state.args.github_output.read_text()


def test_retry_requalifies_cold_rollback_after_failed_run(release_plan):
    state = release_plan
    labels = state.revision["metadata"]["labels"]
    labels["deploy-source"] = "deploy-production-phone-rollback"
    labels["github-run-id"] = "40"
    state.args.current_json.write_text(json.dumps(state.revision))
    state.args.fallback_sha = FALLBACK
    prepared = state.plan.prepare(state.args)
    assert prepared["mode"] == "cold"
    assert prepared["predecessor"]["sha"] == FALLBACK
    assert any("verify-predecessor-acceptance.py" in row[1] for row in state.calls)
    assert not any(row[:2] == ["gh", "api"] for row in state.calls)


@pytest.mark.parametrize("same_source", [True, False])
def test_cold_plan_requires_independent_source_before_writing(release_plan, same_source):
    state = release_plan
    state.args.current_json.write_text(
        json.dumps({"metadata": {"labels": {"deploy-sha": "d" * 40}}})
    )
    state.args.fallback_sha = FALLBACK
    state.args.primary_sha = FALLBACK if same_source else "d" * 40
    reason = "requires_independent_source" if same_source else "primary_lacks_current_admission"
    with pytest.raises(ValueError, match=reason):
        state.plan.prepare(state.args)
    if not same_source:
        assert not state.calls
    assert not state.args.output.exists()
    assert not state.args.github_output.exists()


def test_cold_plan_propagates_the_freshly_qualified_zero_traffic_revision(release_plan):
    state = release_plan
    state.args.current_json.write_text(
        json.dumps({"metadata": {"labels": {"deploy-sha": "d" * 40}}})
    )
    state.args.fallback_sha = FALLBACK
    prepared = state.plan.prepare(state.args)
    assert prepared["mode"] == "cold"
    cold_name = "consent-protocol-00002-def"
    state.revision["metadata"]["name"] = cold_name
    state.revision["metadata"]["labels"].update(
        {"deploy-source": "deploy-production-phone-rollback", "github-run-id": "42"}
    )
    values = state.revision["spec"]["containers"][0]["env"]
    for row in values:
        if row["name"] == "HUSHH_DEPLOY_SOURCE":
            row["value"] = "deploy-production-phone-rollback"
        elif row["name"] == "HUSHH_DEPLOY_RUN_ID":
            row["value"] = "42"
    values.extend(
        [
            {"name": "AUTH_PHONE_RECOVERY_ENABLED", "value": "false"},
            {"name": "WORKOS_SSO_ENABLED", "value": "false"},
        ]
    )
    state.service["status"]["traffic"].append(
        {
            "tag": "phone-rollback-42",
            "revisionName": cold_name,
            "percent": 0,
            "url": "https://phone-rollback-42---consent-protocol-example-uc.a.run.app",
        }
    )
    result = state.plan.verify(_verify_args(state))
    assert (result["revision"], result["source"], result["image"]) == (cold_name, FALLBACK, IMAGE)
    assert result["recovery"] is False
    assert result["health"] == "passed"
    assert _verify_args(state).github_output.read_text() == f"revision={cold_name}\n"


@pytest.mark.parametrize("forgery", ["run", "primary", "image", "probe", "verdict", "generation"])
def test_forged_plan_evidence_refuses_before_qualification_output(release_plan, forgery):
    state = release_plan
    prepared = state.plan.prepare(state.args)
    if forgery == "run":
        prepared["run_id"] = "43"
    elif forgery == "primary":
        prepared["primary_sha"] = "e" * 40
    elif forgery == "image":
        prepared["probe"]["image"] = IMAGE[:-1] + "c"
    elif forgery == "probe":
        prepared["probe"]["probe_sha256"] = "0" * 64
    elif forgery == "verdict":
        prepared["probe"]["phone_reader"]["retired"] = "admitted"
    else:
        prepared["probe"]["probe_generation_admission"] = True
    state.args.output.write_text(json.dumps(prepared))
    args = _verify_args(state)
    with pytest.raises(ValueError, match="preparation_evidence_mismatch"):
        state.plan.verify(args)
    assert not args.output.exists()
    assert not args.github_output.exists()


@pytest.mark.parametrize("lookalike", [False, True])
def test_closed_window_notice_keeps_recovery_and_a_lookalike_stops_it(release_plan, lookalike):
    state = release_plan
    state.args.enable_recovery = "true"
    assert state.plan.prepare(state.args)["recovery_enabled"] is True
    account = "app" if lookalike else "maintenance-notice-prod"
    # The notice is created after prepare and still exists when verify runs.
    state.readers.append(
        {
            "metadata": {
                "name": "consent-protocol-notice-42",
                "labels": {"maintenance-notice": "42"},
            },
            "spec": {
                "serviceAccountName": f"{account}@hushh-pda.iam.gserviceaccount.com",
                "containers": [
                    {
                        "image": "gcr.io/hushh-pda/maintenance-responder@sha256:" + "7" * 64,
                        "env": [{"name": "MAINTENANCE_TARGET", "value": "production"}],
                    }
                ],
            },
        }
    )
    if lookalike:
        with pytest.raises(ValueError, match="preparation_evidence_mismatch"):
            state.plan.verify(_verify_args(state))
    else:
        assert state.plan.verify(_verify_args(state))["qualification"] == "passed"


def test_reader_stage_regression_blocks_prepared_enable_before_output(release_plan):
    state = release_plan
    state.args.enable_recovery = "true"
    assert state.plan.prepare(state.args)["recovery_enabled"] is True
    state.readers.append({"metadata": {"labels": {"deploy-sha": "d" * 40}}})
    args = _verify_args(state)
    with pytest.raises(ValueError, match="preparation_evidence_mismatch"):
        state.plan.verify(args)
    assert not args.output.exists()
    assert not args.github_output.exists()


@pytest.mark.parametrize(
    "changed",
    (
        "hushh_mcp/services/account_firebase_mutations.py",
        *(f"api/routes/account_{route}.py" for route in ("phone_recovery", "device_revocation")),
        "hushh_mcp/services/phone_recovery_state.py",
        "hushh_mcp/services/device_action_service.py",
        "db/migrations/431_phone_recovery_actions.sql",
        "db/contracts/prod_core_schema.json",
    ),
)
def test_consumer_drift_requires_qualification(release_plan, monkeypatch, changed):
    original = release_plan.compat._source

    def modified_source(sha, path):
        if sha == "e" * 40 and path == changed:
            return b"unreviewed additional authority"
        return original(PRIMARY if sha == "e" * 40 else sha, path)

    monkeypatch.setattr(release_plan.compat, "_source", modified_source)
    with pytest.raises(ValueError, match="consumer_change_unqualified"):
        release_plan.compat.qualify_consumers(FALLBACK, "e" * 40)


@pytest.mark.parametrize(
    ("changed", "mutation"),
    [
        (None, None),
        *(
            (path, mutation)
            for path in (
                "api/routes/account.py",
                "hushh_mcp/services/account_deletion_lifecycle_service.py",
            )
            for mutation in ("wrong_old", "wrong_new", "reversed")
        ),
    ],
)
def test_cleanup_reporting_pair_is_exact(release_plan, monkeypatch, changed, mutation):
    compat = release_plan.compat
    original = compat._source
    before = "0c32dc1cba0e5a0a4d7a3f9c257baf32e2e4b14b"
    after = "d5f5175957cecbfa1ba0394d5dcf7621cb6385b2"
    fallback, primary = "a" * 40, "e" * 40
    paths = (
        "api/routes/account.py",
        "hushh_mcp/services/account_deletion_lifecycle_service.py",
    )

    def source(sha, path):
        if path in paths:
            if sha in {before, fallback}:
                body = b"old complete file"
            elif sha in {after, primary}:
                body = b"new reporting file"
            else:
                return original(sha, path)
            if path == changed:
                if mutation == "wrong_old" and sha == fallback:
                    body += b"!"
                elif mutation == "wrong_new" and sha == primary:
                    body += b"!"
                elif mutation == "reversed" and sha in {fallback, primary}:
                    body = b"new reporting file" if sha == fallback else b"old complete file"
            return body
        if sha in {before, fallback}:
            sha = FALLBACK
        elif sha in {after, primary}:
            sha = PRIMARY
        return original(sha, path)

    monkeypatch.setattr(compat, "_source", source)
    if mutation is not None:
        with pytest.raises(ValueError, match="consumer_change_unqualified"):
            compat.qualify_consumers(fallback, primary)
        return
    proof = compat.qualify_consumers(fallback, primary)
    assert compat.ERASURE_REPORTING_EXCEPTIONS == paths
    assert len(proof["source_sha256"]) == 28
    assert all(
        proof["source_sha256"][path] == hashlib.sha256(b"new reporting file").hexdigest()
        for path in paths
    )


_CLEANUP_UPGRADE_PATHS = (
    "api/routes/account.py",
    "db/contracts/prod_core_schema.json",
    "hushh_mcp/services/account_cleanup_runtime.py",
    "hushh_mcp/services/support_email_service.py",
    "hushh_mcp/services/account_deletion_lifecycle_service.py",
    "uv.lock",
)
_SETTLEMENT_MIGRATION = "db/migrations/437_account_legacy_generation_settlement.sql"


@pytest.mark.parametrize(
    ("changed", "mutation"),
    [
        (None, None),
        *(
            (path, mutation)
            for path in _CLEANUP_UPGRADE_PATHS
            for mutation in ("wrong_old", "wrong_new", "reversed", "partial")
        ),
        (_SETTLEMENT_MIGRATION, "wrong_new"),
    ],
)
def test_cleanup_upgrade_requires_the_whole_reviewed_change(
    release_plan, monkeypatch, changed, mutation
):
    compat = release_plan.compat
    fallback, primary = "a" * 40, "e" * 40
    monkeypatch.setattr(
        compat,
        "_source",
        cleanup_upgrade_source(
            release_plan, _CLEANUP_UPGRADE_PATHS, _SETTLEMENT_MIGRATION, changed, mutation
        ),
    )
    if mutation is not None:
        with pytest.raises(ValueError, match="consumer_change_unqualified"):
            compat.qualify_consumers(fallback, primary)
        return
    proof = compat.qualify_consumers(fallback, primary)
    assert set(proof["source_sha256"]) == {*compat.UNCHANGED, *compat.REVIEWED_EXCEPTIONS}
    assert all(
        proof["source_sha256"][path]
        == hashlib.sha256(b"complete reviewed file:" + path.encode()).hexdigest()
        for path in _CLEANUP_UPGRADE_PATHS
    )


@pytest.mark.parametrize("flag", ["false", "true", None])
def test_workos_initial_rollout_requires_literal_closed_427_revision(closed_workos, flag):
    revision = _revision()
    revision["metadata"].update(creationTimestamp="2026-10-26T06:00:00Z")
    revision["metadata"]["labels"]["deploy-sha"] = PRIMARY
    if flag is not None:
        revision["spec"]["containers"][0]["env"].append(
            {"name": "WORKOS_SSO_ENABLED", "value": flag}
        )
    if flag == "false":
        assert closed_workos.revision_inventory([revision])[REVISION]["direct_sso_false"]
    else:
        with pytest.raises(ValueError, match="not_directly_closed"):
            closed_workos.revision_inventory([revision])


@pytest.mark.parametrize("birth_flag", ["false", "true"])
def test_workos_history_does_not_replace_creation_evidence_with_later_config(
    closed_workos, birth_flag
):
    template = {
        "metadata": {"name": REVISION, "labels": {"deploy-sha": PRIMARY}},
        "spec": {"containers": [{"env": [{"name": "WORKOS_SSO_ENABLED", "value": birth_flag}]}]},
    }
    event = {
        "resource": {"labels": {"service_name": "consent-protocol"}},
        "timestamp": "2026-10-26T06:00:00Z",
        "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
        "protoPayload": {
            "serviceName": "run.googleapis.com",
            "methodName": "/Services.ReplaceService",
            "response": {
                "kind": "Service",
                "spec": {"template": template},
                "status": {"latestCreatedRevisionName": REVISION},
            },
        },
    }
    inventory = {
        REVISION: {"source": PRIMARY, "created_at": event["timestamp"], "direct_sso_false": True}
    }
    if birth_flag == "true":
        with pytest.raises(ValueError, match="historical_issuer"):
            closed_workos.review_history(
                [event], inventory, project="hushh-pda", until="2026-10-26T07:00:00Z"
            )
    else:
        assert (
            closed_workos.review_history(
                [event], inventory, project="hushh-pda", until="2026-10-26T07:00:00Z"
            )
            == 1
        )
        with pytest.raises(ValueError, match="creation_history"):
            closed_workos.review_history(
                [], inventory, project="hushh-pda", until="2026-10-26T07:00:00Z"
            )


@pytest.mark.parametrize("authority", [False, True])
def test_workos_sql_qualifier_rejects_issued_authority(closed_workos, authority):
    connection = MagicMock()
    cursor = connection.cursor.return_value.__enter__.return_value
    cursor.fetchone.side_effect = [(True,), (False,), (True,), (authority,)]
    if authority:
        with pytest.raises(ValueError, match="mutation_authority"):
            closed_workos._database_empty(connection)
    else:
        assert closed_workos._database_empty(connection)["sso_receipts_empty"]
    connection.set_session.assert_called_once_with(
        isolation_level="REPEATABLE READ", readonly=True, autocommit=False
    )


def test_failed_cold_qualification_prevents_the_shell_primary_deploy():
    helper = ROOT / "scripts/deploy/backend-phone-rollback.sh"
    command = 'source "$1"; stage_phone_rollback "$2" "$3" production hushh-pda true gcloud run deploy consent-protocol; printf primary-deployed'
    result = subprocess.run(  # noqa: S603 - Fixed repo shell and synthetic identities; no provider command executes.
        ["bash", "-euo", "pipefail", "-c", command, "phone-release", str(helper), FALLBACK, IMAGE],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert result.returncode != 0
    assert "primary-deployed" not in result.stdout
    assert "Phone fallback staging refused" in result.stderr


@pytest.mark.parametrize(
    "transient",
    [URLError("Name or service not known"), TimeoutError("The read operation timed out")],
)
@pytest.mark.parametrize("posture", ["stage_dark", "live"])
def test_inspect_cold_retries_transient_cold_start_failures_within_budget(
    release_plan, monkeypatch, posture, transient
):
    import revision_qualification

    state = release_plan
    cold_name = "consent-protocol-00002-def"
    state.revision["metadata"]["name"] = cold_name
    state.revision["metadata"]["labels"].update(
        {"deploy-source": "deploy-production-phone-rollback", "github-run-id": "42"}
    )
    values = state.revision["spec"]["containers"][0]["env"]
    monkeypatch.setenv("TRAFFIC_POSTURE", posture)
    traffic = next(row for row in values if row["name"] == "HUSHH_TRAFFIC_POSTURE")
    traffic["value"] = posture
    for row in values:
        if row["name"] == "HUSHH_DEPLOY_SOURCE":
            row["value"] = "deploy-production-phone-rollback"
        elif row["name"] == "HUSHH_DEPLOY_RUN_ID":
            row["value"] = "42"
    values.extend(
        [
            {"name": "AUTH_PHONE_RECOVERY_ENABLED", "value": "false"},
            {"name": "WORKOS_SSO_ENABLED", "value": "false"},
        ]
    )
    state.service["status"]["traffic"].append(
        {
            "tag": "phone-rollback-42",
            "revisionName": cold_name,
            "percent": 0,
            "url": "https://phone-rollback-42---consent-protocol-example-uc.a.run.app",
        }
    )
    monkeypatch.setattr(revision_qualification, "COLD_HEALTH_RETRY_DELAY", 0.0)
    ok_ctx = MagicMock()
    ok_ctx.__enter__.return_value.status = 200
    opener = MagicMock()
    opener.open.side_effect = [transient, ok_ctx]
    monkeypatch.setattr(revision_qualification, "build_opener", lambda _handler: opener)
    receipt = revision_qualification.inspect_cold(sha=FALLBACK, image=IMAGE, run_id="42")
    assert receipt["health"] == "passed"
    assert opener.open.call_count == 2
    # A revision that never answers is still refused once the budget is spent.
    opener.open.reset_mock()
    opener.open.side_effect = transient
    with pytest.raises(type(transient)):
        revision_qualification.inspect_cold(sha=FALLBACK, image=IMAGE, run_id="42")
    assert opener.open.call_count == revision_qualification.COLD_HEALTH_ATTEMPTS
    # A wrong answer is a real failure and is never retried.
    opener.open.reset_mock()
    bad_ctx = MagicMock()
    bad_ctx.__enter__.return_value.status = 204
    opener.open.side_effect = [bad_ctx, ok_ctx]
    with pytest.raises(ValueError, match="phone_fallback_health_failed"):
        revision_qualification.inspect_cold(sha=FALLBACK, image=IMAGE, run_id="42")
    assert opener.open.call_count == 1
    opener.open.reset_mock()
    if posture == "stage_dark":
        state.revision["metadata"]["annotations"] = {"autoscaling.knative.dev/minScale": "1"}
        with pytest.raises(ValueError, match="dark_min_scale"):
            revision_qualification.inspect_cold(sha=FALLBACK, image=IMAGE, run_id="42")
        state.revision["metadata"]["annotations"].clear()
    traffic["value"] = "live" if posture == "stage_dark" else "stage_dark"
    with pytest.raises(ValueError, match="revision_not_qualified"):
        revision_qualification.inspect_cold(sha=FALLBACK, image=IMAGE, run_id="42")
    opener.open.assert_not_called()


def _dark_hold_schema_bytes(version: int, *, extra_col: str | None = None, drop_col: bool = False):
    cols = ["id"] if drop_col else ["id", "event_id"]
    if extra_col:
        cols.append(extra_col)
    return json.dumps(
        {
            "expected_migration_version": version,
            "expected_schema_head": version,
            "migration_version_policy": "exact",
            "required_tables": {"one_product_activity_observations": cols},
            "required_functions": ["verify_fn"],
        }
    ).encode("utf-8")


def _dark_hold_runtime_bytes(
    *,
    extra_entries: dict[str, str] | None = None,
    extra_code: str = "",
    drop_existing: bool = False,
) -> bytes:
    entries = {} if drop_existing else {"existing_key": "EXISTING_KEY"}
    if extra_entries:
        entries.update(extra_entries)
    items = ",\n".join(f'    "{k}": "{v}"' for k, v in entries.items())
    return (
        "def helper() -> int:\n"
        "    return 1\n\n"
        "_BACKEND_RUNTIME_ENV_MAP: dict[str, str] = {\n"
        f"{items},\n"
        "}\n"
        f"{extra_code}\n"
    ).encode("utf-8")


@pytest.mark.parametrize(
    "defect",
    [
        None,
        "no_dark_hold",
        "baseline_mismatch",
        "auth_module_changed",
        "schema_downgrade",
        "schema_dropped_column",
        "schema_unreviewed_column",
        "runtime_logic_changed",
        "runtime_dropped_key",
        "runtime_forbidden_auth_key",
        "runtime_unreviewed_key",
    ],
)
def test_dark_hold_emergency_continuity_preserves_security_locks(release_plan, monkeypatch, defect):
    compat = release_plan.compat
    fallback, primary = "a" * 40, "e" * 40
    original = compat._source

    prev_schema = _dark_hold_schema_bytes(448)
    curr_schema = _dark_hold_schema_bytes(465, extra_col="event_result")
    main_schema = _dark_hold_schema_bytes(465, extra_col="event_result")

    prev_runtime = _dark_hold_runtime_bytes()
    added_key = "one_metrics_feature_observations_binding_json"
    added_env = "ONE_METRICS_FEATURE_OBSERVATIONS_BINDING_JSON"
    curr_runtime = _dark_hold_runtime_bytes(extra_entries={added_key: added_env})
    main_runtime = _dark_hold_runtime_bytes(
        extra_entries={added_key: added_env, "other_main_key": "OTHER_MAIN_KEY"}
    )

    if defect == "schema_downgrade":
        curr_schema = _dark_hold_schema_bytes(447)
    elif defect == "schema_dropped_column":
        curr_schema = _dark_hold_schema_bytes(465, extra_col="event_result", drop_col=True)
    elif defect == "schema_unreviewed_column":
        curr_schema = _dark_hold_schema_bytes(465, extra_col="unreviewed_col")
    elif defect == "runtime_logic_changed":
        curr_runtime = _dark_hold_runtime_bytes(
            extra_entries={added_key: added_env}, extra_code="EXTRA_FLAG = True"
        )
    elif defect == "runtime_dropped_key":
        curr_runtime = _dark_hold_runtime_bytes(
            extra_entries={added_key: added_env}, drop_existing=True
        )
    elif defect == "runtime_forbidden_auth_key":
        bad_key, bad_env = "custom_auth_bypass_key", "CUSTOM_AUTH_BYPASS_KEY"
        curr_runtime = _dark_hold_runtime_bytes(extra_entries={bad_key: bad_env})
        main_runtime = _dark_hold_runtime_bytes(extra_entries={bad_key: bad_env})
    elif defect == "runtime_unreviewed_key":
        curr_runtime = _dark_hold_runtime_bytes(
            extra_entries={"one_metrics_unreviewed_key": "ONE_METRICS_UNREVIEWED_KEY"}
        )

    def source(sha, path):
        if path == compat.DARK_HOLD_SCHEMA_PATH:
            return {fallback: prev_schema, primary: curr_schema, "origin/main": main_schema}[sha]
        if path == compat.DARK_HOLD_RUNTIME_SETTINGS_PATH:
            return {fallback: prev_runtime, primary: curr_runtime, "origin/main": main_runtime}[sha]
        if defect == "auth_module_changed" and path == "api/utils/firebase_auth.py":
            return b"mutated-auth" if sha == primary else b"baseline-auth"
        return original(FALLBACK, path)

    monkeypatch.setattr(compat, "_source", source)
    dark_hold = (
        None
        if defect == "no_dark_hold"
        else {
            "train": "train-2026-11-49-one-agentic-os",
            "live_baseline_sha": ("f" * 40) if defect == "baseline_mismatch" else fallback,
            "emergency_sha": primary,
        }
    )

    if defect is not None:
        with pytest.raises(ValueError, match="consumer_change_unqualified"):
            compat.qualify_consumers(fallback, primary, dark_hold_emergency=dark_hold)
        return

    proof = compat.qualify_consumers(fallback, primary, dark_hold_emergency=dark_hold)
    assert set(proof["source_sha256"]) == {*compat.UNCHANGED, *compat.REVIEWED_EXCEPTIONS}
    assert proof["dark_hold_continuity"] == {
        "train": "train-2026-11-49-one-agentic-os",
        "live_baseline_sha": fallback,
        "added_runtime_keys": [added_key],
    }


def test_plan_prepare_and_verify_bind_dark_hold_continuity_only_for_active_emergency(
    release_plan, monkeypatch, tmp_path
):
    state = release_plan
    hold_dir = tmp_path / "deploy"
    hold_dir.mkdir()
    hold_file = hold_dir / "production-dark-stage-hold.json"
    hold_file.write_text(
        json.dumps(
            {
                "active": True,
                "train": "train-2026-11-49-one-agentic-os",
                "live_baseline_sha": FALLBACK,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(state.plan, "ROOT", tmp_path)
    monkeypatch.setattr(state.plan, "validate_emergency_receipt", lambda _path, *, root: PRIMARY)

    captured = []

    def fake_qualify(fallback, primary, *, dark_hold_emergency=None):
        captured.append(dark_hold_emergency)
        assert dark_hold_emergency == {
            "train": "train-2026-11-49-one-agentic-os",
            "live_baseline_sha": FALLBACK,
            "emergency_sha": PRIMARY,
        }
        return {
            "fallback": fallback,
            "primary": primary,
            "source_sha256": {},
            "dark_hold_continuity": {
                "train": dark_hold_emergency["train"],
                "live_baseline_sha": FALLBACK,
                "added_runtime_keys": ["one_metrics_feature_observations_binding_json"],
            },
        }

    monkeypatch.setattr(state.plan, "qualify_consumers", fake_qualify)
    prepared = state.plan.prepare(state.args)
    assert (
        prepared["consumer_compatibility"]["dark_hold_continuity"]["live_baseline_sha"] == FALLBACK
    )
    verified = state.plan.verify(_verify_args(state))
    assert verified["revision"] == REVISION
    assert len(captured) == 2

    # When hold becomes inactive, verify() must not silently reuse dark-hold continuity.
    hold_file.write_text(
        json.dumps(
            {
                "active": False,
                "train": "train-2026-11-49-one-agentic-os",
                "live_baseline_sha": FALLBACK,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        state.plan,
        "qualify_consumers",
        lambda fallback, primary: {"fallback": fallback, "primary": primary, "source_sha256": {}},
    )
    with pytest.raises(ValueError, match="preparation_evidence_mismatch"):
        state.plan.verify(_verify_args(state))


def test_plan_admits_chained_published_hotfix_and_subtractive_leaf_dep_removal(
    release_plan, monkeypatch, tmp_path
):
    import subprocess as sp

    state = release_plan
    hold_anchor = "9" * 40
    hold_dir = tmp_path / "deploy"
    hold_dir.mkdir()
    (hold_dir / "production-dark-stage-hold.json").write_text(
        json.dumps(
            {
                "active": True,
                "train": "train-2026-11-49-one-agentic-os",
                "live_baseline_sha": hold_anchor,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(state.plan, "ROOT", tmp_path)
    monkeypatch.setattr(state.plan, "validate_emergency_receipt", lambda _path, *, root: PRIMARY)
    monkeypatch.setattr(
        state.plan, "published_production_tag_shas", lambda _root: frozenset({FALLBACK})
    )

    def fake_git(cmd, **_kwargs):
        pair = (cmd[3], cmd[4]) if len(cmd) >= 5 else ()
        rc = 0 if pair in {(hold_anchor, FALLBACK), (FALLBACK, PRIMARY)} else 1
        return sp.CompletedProcess(cmd, rc, "", "")

    monkeypatch.setattr(state.plan.subprocess, "run", fake_git)
    ctx = state.plan._dark_hold_continuity(PRIMARY, FALLBACK, PRIMARY, mode="existing")
    assert ctx == {
        "train": "train-2026-11-49-one-agentic-os",
        "live_baseline_sha": FALLBACK,
        "emergency_sha": PRIMARY,
    }

    # Negative control: untagged fallback_sha must be rejected even if ancestral.
    monkeypatch.setattr(state.plan, "published_production_tag_shas", lambda _root: frozenset())
    assert state.plan._dark_hold_continuity(PRIMARY, FALLBACK, PRIMARY, mode="existing") is None

    compat = state.compat
    prev_py = b'[project]\nname = "hushh-consent-protocol"\nversion = "1.0.0"\ndependencies = ["fastapi>=0.115", "pytesseract>=0.3.10"]\n'
    curr_py = b'[project]\nname = "hushh-consent-protocol"\nversion = "1.0.0"\ndependencies = ["fastapi>=0.115"]\n'
    bad_py = b'[project]\nname = "hushh-consent-protocol"\nversion = "1.0.0"\ndependencies = []\n'
    assert compat._dark_hold_subtractive_pyproject(prev_py, curr_py, curr_py) == ["pytesseract"]
    assert compat._dark_hold_subtractive_pyproject(prev_py, bad_py, bad_py) is None

    prev_lock = (
        b"version = 1\n"
        b'[[package]]\nname = "fastapi"\nversion = "0.115.0"\n'
        b'[[package]]\nname = "pytesseract"\nversion = "0.3.13"\n'
        b'[[package]]\nname = "hushh-consent-protocol"\nversion = "1.0.0"\nsource = { virtual = "." }\n'
        b'dependencies = [{ name = "fastapi" }, { name = "pytesseract" }]\n'
        b'[package.metadata]\nrequires-dist = [{ name = "fastapi" }, { name = "pytesseract" }]\n'
    )
    curr_lock = (
        b"version = 1\n"
        b'[[package]]\nname = "fastapi"\nversion = "0.115.0"\n'
        b'[[package]]\nname = "hushh-consent-protocol"\nversion = "1.0.0"\nsource = { virtual = "." }\n'
        b'dependencies = [{ name = "fastapi" }]\n'
        b'[package.metadata]\nrequires-dist = [{ name = "fastapi" }]\n'
    )
    bumped_lock = curr_lock.replace(b'version = "0.115.0"', b'version = "0.116.0"')
    assert compat._dark_hold_subtractive_uv_lock(prev_lock, curr_lock, curr_lock) == ["pytesseract"]
    assert compat._dark_hold_subtractive_uv_lock(prev_lock, bumped_lock, bumped_lock) is None
