"""Environment-pinned runtime settings survive the real deployment writer."""

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from hushh_mcp import runtime_settings
from tests.helpers.runtime_config_writer import configuration_arguments, configuration_reader

CANDIDATE_SECRET_NAME = "BACKEND_RUNTIME_CONFIG_JSON_DRIVE_17_1"


def _calling_policy():
    return {
        "direct_calls_enabled": True,
        "direct_messages_e2ee_qualified": "1",
        "direct_calls_native_qualified": True,
        "direct_calls_voip_worker_qualified": True,
        "direct_calls_tasks_enabled": False,
        "direct_calls_turn_provider": "legacy",
        "direct_calls_task_origin": "",
        "direct_calls_turn_host": "turn-uat.example.test",
        "direct_calls_apns_team_id": "A" * 10,
        "direct_calls_apns_key_id": "B" * 10,
        "direct_calls_apns_bundle_id": "com.example.calling",
        # TestFlight uses production APNs even with a UAT application backend.
        "direct_calls_apns_environment": "production",
    }


def test_restored_calling_policy_keeps_main_authority_without_changing_old_app(
    tmp_path, monkeypatch
):
    from runpy import run_path

    root = Path(__file__).resolve().parents[2]
    checkout = tmp_path / "older-application"
    retention = checkout / "scripts/ops/runtime_config_retention.py"
    retention.parent.mkdir(parents=True)
    retention.write_bytes((root / "scripts/ops/runtime_config_retention.py").read_bytes())
    runner = tmp_path / "runner"
    preserved = runner / "release-tools/calling_runtime_settings.py"
    preserved.parent.mkdir(parents=True)
    preserved.write_bytes(
        (root / "consent-protocol/hushh_mcp/calling_runtime_settings.py").read_bytes()
    )
    monkeypatch.setenv("RUNNER_TEMP", str(runner))
    application_policy = checkout / "consent-protocol/hushh_mcp/calling_runtime_settings.py"
    policy = {
        "environment": "uat",
        "google_cloud_project": "hushh-pda-uat",
        **_calling_policy(),
    }
    retained = run_path(str(retention))["retained_settings"]
    assert retained(policy, project="hushh-pda-uat", environment="uat")["direct_calls_enabled"]
    assert not application_policy.exists()
    with pytest.raises(ValueError, match="different environment"):
        retained(policy, project="hushh-pda", environment="production")

    # Even an older app containing its own policy cannot replace Main's writer policy.
    application_policy.parent.mkdir(parents=True)
    old_policy = b"raise RuntimeError('Application policy must not execute in release writer')\n"
    application_policy.write_bytes(old_policy)
    retained = run_path(str(retention))["retained_settings"]
    assert retained(policy, project="hushh-pda-uat", environment="uat")["direct_calls_enabled"]
    assert application_policy.read_bytes() == old_policy
    preserved.write_text("raise RuntimeError('Pinned calling policy is invalid')\n")
    with pytest.raises(RuntimeError, match="Pinned calling policy is invalid"):
        run_path(str(retention))


@pytest.mark.parametrize(
    "environment,candidate",
    [("dev", False), ("uat", False), ("production", False), ("production", True)],
)
def test_calling_policy_survives_writer_hydration_and_native_admission(
    monkeypatch, plg_runtime_sync, environment, candidate
):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    from hushh_mcp.calling_runtime_settings import CALLING_ENV_MAP, CALLING_FLAGS
    from hushh_mcp.services import direct_call_voip
    from hushh_mcp.services.direct_calls_service import DirectCallsService

    monkeypatch.setattr(runtime_settings.os, "environ", os.environ.copy())
    for name in CALLING_ENV_MAP.values():
        monkeypatch.delenv(name, raising=False)
    private_key = (
        ec.generate_private_key(ec.SECP256R1())
        .private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        .decode()
    )
    monkeypatch.setenv("DIRECT_CALLS_TURN_SECRET", "s" * 64)
    monkeypatch.setenv("DIRECT_CALLS_APNS_PRIVATE_KEY", private_key)
    monkeypatch.setattr(direct_call_voip, "_provider_tokens", {})
    writes, target = _write_configuration(
        monkeypatch, plg_runtime_sync, environment, candidate, _calling_policy()
    )
    policy = json.loads(writes[target])
    assert set(CALLING_ENV_MAP) <= policy.keys()
    assert all(policy[key] is True for key in CALLING_FLAGS if key != "direct_calls_tasks_enabled")
    assert policy["direct_calls_tasks_enabled"] is False
    assert "direct_calls_turn_secret" not in policy
    assert "direct_calls_apns_private_key" not in policy
    if candidate:
        assert "BACKEND_RUNTIME_CONFIG_JSON" not in writes
    monkeypatch.setenv("BACKEND_RUNTIME_CONFIG_JSON", writes[target])
    runtime_settings.hydrate_runtime_environment()
    assert DirectCallsService.capabilities()["available"] is True
    assert DirectCallsService.capabilities()["iosAvailable"] is True
    # A supervised-worker attestation is independent of basic relay admission.
    monkeypatch.setenv("DIRECT_CALLS_VOIP_WORKER_QUALIFIED", "0")
    runtime_settings.hydrate_runtime_environment()
    assert DirectCallsService.capabilities()["available"] is True
    assert DirectCallsService.capabilities()["iosAvailable"] is False
    assert os.environ["DIRECT_CALLS_APNS_PRIVATE_KEY"] == private_key
    # A cleared or invalid public setting cannot fall back to production APNs.
    monkeypatch.setenv("DIRECT_CALLS_VOIP_WORKER_QUALIFIED", "1")
    for environment_value in ("", None, "uat", {}):
        monkeypatch.delenv("DIRECT_CALLS_APNS_ENVIRONMENT", raising=False)
        monkeypatch.setenv(
            "BACKEND_RUNTIME_CONFIG_JSON",
            json.dumps({**policy, "direct_calls_apns_environment": environment_value}),
        )
        runtime_settings.hydrate_runtime_environment()
        assert DirectCallsService.capabilities()["available"] is True
        assert DirectCallsService.capabilities()["iosAvailable"] is False


@pytest.mark.parametrize(
    "change",
    [
        {"environment": "dev"},
        {"google_cloud_project": "hushh-pda"},
        {"direct_calls_enabled": "true"},
        {"direct_calls_native_qualified": {}},
        {"direct_calls_turn_host": "https://untrusted.example"},
        {"direct_calls_apns_environment": "uat"},
        {"direct_calls_turn_secret": "s" * 64},
        {"direct_calls_cloudflare_turn_api_token": "s" * 64},
        {"direct_calls_cloudflare_turn_key_id": "private-key-id"},
        {"direct_calls_turn_provider": "unknown"},
        {"direct_calls_task_origin": "https://consent-protocol-621416509462.us-central1.run.app"},
        {"DIRECT_CALLS_APNS_PRIVATE_KEY": "x" * 64},
        {"direct_calls_unknown_override": True},
    ],
)
def test_calling_writer_refuses_foreign_or_ambiguous_policy_without_echoing_credentials(
    plg_runtime_sync, change
):
    retained = plg_runtime_sync._runtime_config_retention["retained_settings"]
    original = {"environment": "uat", "google_cloud_project": "hushh-pda-uat", **_calling_policy()}
    with pytest.raises(ValueError) as error:
        retained({**original, **change}, project="hushh-pda-uat", environment="uat")
    assert "s" * 64 not in str(error.value)
    assert "x" * 64 not in str(error.value)


def test_calling_writer_keeps_missing_settings_absent_and_accepts_explicit_public_clear(
    plg_runtime_sync,
):
    retained = plg_runtime_sync._runtime_config_retention["retained_settings"]
    assert not any(
        key.startswith("direct_calls_")
        for key in retained({}, project="hushh-pda-uat", environment="uat")
    )
    policy = {
        "environment": "uat",
        "google_cloud_project": "hushh-pda-uat",
        "direct_calls_enabled": False,
        "direct_calls_turn_host": "",
    }
    result = retained(policy, project="hushh-pda-uat", environment="uat")
    assert result["direct_calls_enabled"] is False
    assert result["direct_calls_turn_host"] == ""


def test_calling_writer_retains_managed_relay_and_environment_bound_task_policy(plg_runtime_sync):
    retained = plg_runtime_sync._runtime_config_retention["retained_settings"]
    policy = {
        "environment": "uat",
        "google_cloud_project": "hushh-pda-uat",
        "direct_calls_turn_provider": "cloudflare",
        "direct_calls_tasks_enabled": True,
        "direct_calls_task_origin": "https://api.uat.hushh.ai",
    }
    result = retained(policy, project="hushh-pda-uat", environment="uat")
    assert result["direct_calls_turn_provider"] == "cloudflare"
    assert result["direct_calls_tasks_enabled"] is True
    assert result["direct_calls_task_origin"] == "https://api.uat.hushh.ai"


def _feature_binding(environment):
    binding = {
        "approved": True,
        "reportKind": "feature_observations",
        "definitionVersion": "1",
        "sourceGeneration": "a" * 64,
        "scopeDigest": "b" * 64,
        "populationPolicyRevision": "c" * 64,
        "reconciliationDigest": "d" * 64,
        "coverageFrom": "2026-11-22",
    }
    if environment == "uat":
        binding.update(databaseName="postgres", databaseUser="hushh_uat_app")
    return binding


@pytest.mark.parametrize(
    "environment,candidate,candidate_only,encoded",
    [
        ("production", False, False, False),
        ("production", True, False, True),
        ("production", True, True, False),
        ("uat", False, False, False),
    ],
)
def test_feature_binding_survives_the_actual_runtime_writer(
    monkeypatch, plg_runtime_sync, environment, candidate, candidate_only, encoded
):
    key = (
        "one_metrics_uat_feature_observations_binding_json"
        if environment == "uat"
        else "one_metrics_feature_observations_binding_json"
    )
    binding = _feature_binding(environment)
    writes, target = _write_configuration(
        monkeypatch,
        plg_runtime_sync,
        environment,
        candidate,
        {key: json.dumps(binding) if encoded else binding},
        candidate_only=candidate_only,
    )
    actual = json.loads(writes[target])
    assert actual[key] == binding
    assert "unowned_configuration" not in actual
    assert "one_plg_export_account_ids" not in actual
    if candidate:
        assert "BACKEND_RUNTIME_CONFIG_JSON" not in writes


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
def test_missing_feature_binding_stays_absent(plg_runtime_sync, environment):
    helper = plg_runtime_sync._runtime_config_retention["_retained_feature_observation_binding"]
    assert helper({}, project="unconfigured", environment=environment) == {}


@pytest.mark.parametrize(
    "environment,project,stored_environment,key_environment",
    [
        ("dev", "hushh-pda-dev", "dev", "production"),
        ("uat", "hushh-pda-uat", "uat", "production"),
        ("production", "hushh-pda", "production", "uat"),
        ("production", "hushh-pda-uat", "production", "production"),
        ("uat", "hushh-pda-uat", "production", "uat"),
    ],
)
def test_feature_binding_cannot_cross_environment_authority(
    plg_runtime_sync, environment, project, stored_environment, key_environment
):
    key = (
        "one_metrics_uat_feature_observations_binding_json"
        if key_environment == "uat"
        else "one_metrics_feature_observations_binding_json"
    )
    helper = plg_runtime_sync._runtime_config_retention["_retained_feature_observation_binding"]
    with pytest.raises(ValueError, match="different environment"):
        helper(
            {
                "environment": stored_environment,
                "google_cloud_project": project,
                key: _feature_binding(key_environment),
            },
            project=project,
            environment=environment,
        )


@pytest.mark.parametrize(
    "change",
    [
        {"approved": False},
        {"definitionVersion": "2"},
        {"sourceGeneration": "wrong"},
        {"coverageFrom": "2026-02-30"},
        {"databaseUser": "bad user"},
        {"accountIds": ["private"]},
    ],
)
def test_feature_binding_rejects_unapproved_or_extended_shapes(plg_runtime_sync, change):
    key = "one_metrics_uat_feature_observations_binding_json"
    helper = plg_runtime_sync._runtime_config_retention["_retained_feature_observation_binding"]
    with pytest.raises(ValueError, match="exact approved shape"):
        helper(
            {
                "environment": "uat",
                "google_cloud_project": "hushh-pda-uat",
                key: {**_feature_binding("uat"), **change},
            },
            project="hushh-pda-uat",
            environment="uat",
        )


def _write_configuration(
    monkeypatch,
    module,
    environment,
    candidate,
    stored,
    *,
    candidate_only=False,
    candidate_payload=None,
):
    project = {"dev": "hushh-pda-dev", "uat": "hushh-pda-uat", "production": "hushh-pda"}[
        environment
    ]
    origin = (
        "https://one.hussh.ai"
        if environment == "production"
        else f"https://{environment}.one.hussh.ai"
    )
    existing = {
        "environment": environment,
        "google_cloud_project": project,
        "unowned_configuration": "must not be retained",
        "one_plg_export_account_ids": ["synthetic-private-cohort"],
        **stored,
    }
    writes = {}
    monkeypatch.setattr(module, "_mirror_directory_key", lambda **_: None)
    monkeypatch.setattr(module, "_resolve_secret", lambda *_: None)
    monkeypatch.setattr(module, "_sync_oauth_redirects", lambda *_: [])
    monkeypatch.setattr(
        module,
        "_read_secret",
        lambda _, name: json.dumps(existing) if name == "BACKEND_RUNTIME_CONFIG_JSON" else "",
    )
    monkeypatch.setattr(
        module, "_upsert_secret", lambda _, name, value: writes.update({name: value})
    )

    arguments = configuration_arguments(project, environment, origin)
    target = "BACKEND_RUNTIME_CONFIG_JSON"
    if candidate:
        target = "BACKEND_RUNTIME_CONFIG_JSON_DRIVE_17_1"
        arguments["production-drive-candidate-secret"] = target
    monkeypatch.setattr(
        module,
        "_run",
        configuration_reader(
            project=project,
            existing=existing,
            target=target,
            candidate_only=candidate_only,
            candidate_payload=candidate_payload,
        ),
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [str(module.__file__)]
        + [item for key, value in arguments.items() for item in ("--" + key, value)],
    )
    if candidate_only:
        sys.argv.append("--production-drive-candidate-only")

        def forbidden(*_args, **_kwargs):
            pytest.fail("Candidate-only mode reached a shared secret mutation")

        for name in ("_mirror_directory_key", "_resolve_secret", "_sync_oauth_redirects"):
            monkeypatch.setattr(module, name, forbidden)
    assert module.main() == 0
    return writes, target


@pytest.fixture
def plg_runtime_sync():
    path = Path(__file__).resolve().parents[2] / "scripts/ops/sync_backend_runtime_secrets.py"
    spec = importlib.util.spec_from_file_location("plg_runtime_sync", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    "environment,project", [("dev", "hushh-pda-dev"), ("uat", "hushh-pda-uat")]
)
def test_auth_authority_survives_the_real_runtime_writer(
    monkeypatch, plg_runtime_sync, environment, project
):
    writes, target = _write_configuration(
        monkeypatch,
        plg_runtime_sync,
        environment,
        False,
        {"firebase_auth_project_id": project},
    )
    config = json.loads(writes[target])
    assert config["firebase_auth_project_id"] == project
    monkeypatch.setenv("BACKEND_RUNTIME_CONFIG_JSON", json.dumps(config))
    monkeypatch.delenv("FIREBASE_AUTH_PROJECT_ID", raising=False)
    runtime_settings.hydrate_runtime_environment()
    runtime_settings.clear_runtime_settings_caches()
    assert runtime_settings.get_firebase_credential_settings().auth_project_id == project


def test_auth_authority_cannot_be_inherited_from_another_environment(monkeypatch, plg_runtime_sync):
    with pytest.raises(SystemExit):
        _write_configuration(
            monkeypatch, plg_runtime_sync, "dev", False, {"firebase_auth_project_id": "hushh-pda"}
        )


@pytest.mark.feature_auth_reliability
def test_listener_isolation_rollback_survives_the_deployment_writer(monkeypatch, plg_runtime_sync):
    writes, target = _write_configuration(
        monkeypatch,
        plg_runtime_sync,
        "uat",
        False,
        {"auth_db_listener_isolation_enabled": False},
    )
    assert json.loads(writes[target])["auth_db_listener_isolation_enabled"] is False


@pytest.mark.parametrize(
    ("environment", "candidate", "stored", "expected"),
    [
        ("uat", False, {}, (False, False, False, False, False)),
        ("production", False, {}, (False, False, False, False, False)),
        ("dev", False, {}, (False, False, False, False, False)),
        (
            "dev",
            False,
            {
                "pod_dev_inference_bridge_json": ' {"project":"hushh-vertex-personal54",'
                '"serviceAccount":"one-pod-fixture@synthetic-project.iam.gserviceaccount.com"} '
            },
            (False, False, False, False, False),
        ),
        (
            "production",
            True,
            {
                "one_plg_export_enabled": True,
                "one_plg_activity_enabled": "false",
                "one_plg_activity_all_registered": True,
                "one_plg_audience_enabled": "true",
                "one_plg_subscription_enabled": True,
            },
            (True, False, True, True, True),
        ),
        (
            "production",
            False,
            {"one_plg_export_enabled": "false", "one_plg_activity_enabled": True},
            (False, True, False, False, False),
        ),
    ],
)
def test_retained_settings_survive_actual_config_writer_and_hydration(
    monkeypatch, plg_runtime_sync, environment, candidate, stored, expected
):
    writes, target = _write_configuration(
        monkeypatch, plg_runtime_sync, environment, candidate, stored
    )
    actual = json.loads(writes[target])
    keys = (
        "one_plg_export_enabled",
        "one_plg_activity_enabled",
        "one_plg_activity_all_registered",
        "one_plg_audience_enabled",
        "one_plg_subscription_enabled",
    )
    assert tuple(actual[key] for key in keys) == expected
    assert all(isinstance(actual[key], bool) for key in keys)
    assert "unowned_configuration" not in actual
    assert "one_plg_export_account_ids" not in actual
    bridge_key = "pod_dev_inference_bridge_json"
    assert actual.get(bridge_key) == stored.get(bridge_key)
    if candidate:
        assert "BACKEND_RUNTIME_CONFIG_JSON" not in writes
    monkeypatch.setattr(runtime_settings.os, "environ", os.environ.copy())
    monkeypatch.delenv("HUSSH_POD_DEV_INFERENCE_BRIDGE_JSON", raising=False)
    for key in keys:
        monkeypatch.delenv(key.upper(), raising=False)
    monkeypatch.setenv("BACKEND_RUNTIME_CONFIG_JSON", writes[target])
    runtime_settings.hydrate_runtime_environment()
    assert tuple(os.environ[key.upper()] for key in keys) == tuple(
        str(value).lower() for value in expected
    )
    stored_bridge = stored.get(bridge_key)
    assert os.environ.get("HUSSH_POD_DEV_INFERENCE_BRIDGE_JSON") == (
        stored_bridge.strip() if stored_bridge is not None else None
    )


@pytest.mark.parametrize(
    ("project", "environment", "stored_project", "stored_environment"),
    [
        ("hushh-pda-uat", "uat", "hushh-pda-dev", "dev"),
        ("hushh-pda-dev", "production", "hushh-pda-dev", "dev"),
        ("hushh-pda-dev", "dev", "hushh-pda-uat", "dev"),
        ("hushh-pda-dev", "dev", "hushh-pda-dev", "production"),
    ],
)
def test_dev_bridge_retention_refuses_cross_lane_configuration(
    plg_runtime_sync, project, environment, stored_project, stored_environment
):
    with pytest.raises(ValueError, match="dev environment and project"):
        plg_runtime_sync._retained_dev_inference_bridge(
            {
                "pod_dev_inference_bridge_json": "{}",
                "environment": stored_environment,
                "google_cloud_project": stored_project,
            },
            project=project,
            environment=environment,
        )


@pytest.mark.parametrize("value", [None, {}, "", " " * 10, "x" * 1025])
def test_dev_bridge_retention_refuses_invalid_envelopes(plg_runtime_sync, value):
    with pytest.raises(ValueError, match="bounded configuration string"):
        plg_runtime_sync._retained_dev_inference_bridge(
            {
                "pod_dev_inference_bridge_json": value,
                "environment": "dev",
                "google_cloud_project": "hushh-pda-dev",
            },
            project="hushh-pda-dev",
            environment="dev",
        )


@pytest.mark.parametrize(
    "key",
    [
        "one_plg_export_enabled",
        "one_plg_activity_enabled",
        "one_plg_activity_all_registered",
        "one_plg_audience_enabled",
        "one_plg_subscription_enabled",
    ],
)
@pytest.mark.parametrize("value", [None, 0, 1, [], {}, "yes", "True"])
def test_plg_activation_rejects_ambiguous_values(plg_runtime_sync, key, value):
    with pytest.raises(ValueError, match="explicit boolean"):
        plg_runtime_sync._retained_plg_config(
            {key: value}, project="hushh-pda", environment="production"
        )


@pytest.mark.parametrize(
    ("project", "environment", "stored_environment", "stored_project"),
    [
        ("hushh-pda-uat", "uat", "production", "hushh-pda"),
        ("hushh-pda-uat", "production", "production", "hushh-pda"),
        ("hushh-pda", "production", "uat", "hushh-pda"),
        ("hushh-pda", "production", "production", "hushh-pda-uat"),
    ],
)
@pytest.mark.parametrize(
    "key",
    [
        "one_plg_activity_enabled",
        "one_plg_activity_all_registered",
        "one_plg_audience_enabled",
        "one_plg_subscription_enabled",
    ],
)
def test_plg_activation_cannot_cross_environment_or_project(
    plg_runtime_sync, project, environment, stored_environment, stored_project, key
):
    with pytest.raises(ValueError, match="environment and project"):
        plg_runtime_sync._retained_plg_config(
            {
                key: True,
                "environment": stored_environment,
                "google_cloud_project": stored_project,
            },
            project=project,
            environment=environment,
        )


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
@pytest.mark.parametrize("enabled", [True, False])
def test_owner_activity_settings_survive_writer_and_hydration(
    monkeypatch, plg_runtime_sync, environment, enabled
):
    keys = (
        ("one_plg_owner_export_enabled",)
        if environment == "production"
        else (f"one_plg_{environment}_export_enabled", f"one_plg_activity_{environment}_enabled")
    )
    stored = {
        **dict.fromkeys(keys, enabled),
        "one_plg_activity_enabled": enabled,
        **({} if environment == "production" else {"one_plg_attempt_email_enabled": enabled}),
    }
    writes, target = _write_configuration(monkeypatch, plg_runtime_sync, environment, False, stored)
    actual = json.loads(writes[target])
    assert all(actual[key] is value for key, value in stored.items())
    assert "one_plg_export_account_ids" not in actual
    monkeypatch.setattr(runtime_settings.os, "environ", os.environ.copy())
    for key in stored:
        monkeypatch.delenv(key.upper(), raising=False)
    monkeypatch.setenv("BACKEND_RUNTIME_CONFIG_JSON", writes[target])
    runtime_settings.hydrate_runtime_environment()
    assert all(os.environ[key.upper()] == str(value).lower() for key, value in stored.items())


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
def test_owner_activation_rejects_other_lane_and_retains_no_cohort(plg_runtime_sync, environment):
    project = "hushh-pda" if environment == "production" else f"hushh-pda-{environment}"
    base = {"environment": environment, "google_cloud_project": project}
    foreign = "uat" if environment != "uat" else "dev"
    with pytest.raises(ValueError):
        plg_runtime_sync._retained_plg_config(
            {**base, f"one_plg_{foreign}_export_enabled": True},
            project=project,
            environment=environment,
        )
    for value in [1, [], "True", None]:
        with pytest.raises(ValueError, match="explicit boolean"):
            plg_runtime_sync._retained_plg_config(
                {**base, "one_plg_attempt_email_enabled": value},
                project=project,
                environment=environment,
            )


@pytest.mark.parametrize("enabled", [False, True])
def test_uat_plg_flags_default_off_and_survive_the_deployment_writer(
    monkeypatch, plg_runtime_sync, enabled
):
    keys = (
        "one_plg_activity_enabled",
        "one_plg_uat_export_enabled",
        "one_plg_activity_uat_enabled",
        "one_plg_attempt_email_enabled",
    )
    stored = dict.fromkeys(keys, True) if enabled else {}
    writes, target = _write_configuration(monkeypatch, plg_runtime_sync, "uat", False, stored)
    actual = json.loads(writes[target])
    assert {key: actual[key] for key in keys} == dict.fromkeys(keys, enabled)
    assert not actual["one_plg_activity_all_registered"]


@pytest.mark.parametrize(
    ("environment", "project", "flags"),
    [
        ("uat", "hushh-pda-uat", {"one_plg_activity_enabled": True}),
        ("uat", "hushh-pda-uat", {"one_plg_export_enabled": True}),
        ("uat", "hushh-pda-uat", {"one_plg_dev_export_enabled": True}),
        ("uat", "hushh-pda-uat", {"one_plg_activity_dev_enabled": True}),
        ("uat", "hushh-pda-uat", {"one_plg_owner_export_enabled": True}),
        ("production", "hushh-pda", {"one_plg_attempt_email_enabled": True}),
        ("dev", "hushh-pda-dev", {"one_plg_uat_export_enabled": True}),
    ],
)
def test_uat_plg_rejects_foreign_flags_and_activity_without_its_lane(
    plg_runtime_sync, environment, project, flags
):
    with pytest.raises(ValueError, match="environment and project"):
        plg_runtime_sync._retained_plg_config(
            {"environment": environment, "google_cloud_project": project, **flags},
            project=project,
            environment=environment,
        )


def test_referral_scheduler_configuration_survives_sync_and_hydration(monkeypatch):
    path = Path(__file__).resolve().parents[2] / "scripts/ops/sync_backend_runtime_secrets.py"
    spec = importlib.util.spec_from_file_location("referral_runtime_sync", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    existing = {
        "environment": "uat",
        "referral_scoring_drain_enabled": True,
        "referral_scoring_drain_scheduler_audience": "https://api.uat.hushh.ai",
        "referral_scoring_drain_scheduler_project_id": "hushh-pda-uat",
        "referral_scoring_drain_scheduler_service_account_email": "referral-scoring-sched@hushh-pda-uat.iam.gserviceaccount.com",
        "unowned_configuration": "must not be retained",
    }
    retained = module._retained_referral_config(
        existing, project="hushh-pda-uat", environment="uat"
    )
    assert "unowned_configuration" not in retained
    for key in retained:
        monkeypatch.delenv(key.upper(), raising=False)
    monkeypatch.setenv("BACKEND_RUNTIME_CONFIG_JSON", json.dumps(retained))
    runtime_settings.hydrate_runtime_environment()
    assert os.environ["REFERRAL_SCORING_DRAIN_ENABLED"] == "true"
    assert os.environ["REFERRAL_SCORING_DRAIN_SCHEDULER_AUDIENCE"] == "https://api.uat.hushh.ai"
    with pytest.raises(ValueError, match="different environment"):
        module._retained_referral_config(existing, project="hushh-pda", environment="production")
    existing["referral_scoring_drain_scheduler_audience"] = "https://untrusted.example"
    with pytest.raises(ValueError, match="scheduler identity"):
        module._retained_referral_config(existing, project="hushh-pda-uat", environment="uat")


@pytest.mark.parametrize("enabled", [True, False])
@pytest.mark.parametrize(
    "environment,project", [("uat", "hushh-pda-uat"), ("production", "hushh-pda")]
)
def test_document_delivery_storage_survives_real_writer_and_admission_pause(
    monkeypatch, plg_runtime_sync, enabled, environment, project
):
    stored = {
        "protected_document_delivery": enabled,
        "document_delivery_bucket": f"{project}-document-delivery",
        "document_delivery_bucket_identity": "a" * 64,
    }
    writes, target = _write_configuration(monkeypatch, plg_runtime_sync, environment, False, stored)
    actual = json.loads(writes[target])
    assert {key: actual[key] for key in stored} == stored
    monkeypatch.setattr(runtime_settings.os, "environ", os.environ.copy())
    for name in (
        "PROTECTED_DOCUMENT_DELIVERY_ENABLED",
        "DOCUMENT_DELIVERY_BUCKET",
        "DOCUMENT_DELIVERY_BUCKET_IDENTITY",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("BACKEND_RUNTIME_CONFIG_JSON", writes[target])
    runtime_settings.hydrate_runtime_environment()
    runtime_settings.get_app_runtime_settings.cache_clear()
    try:
        settings = runtime_settings.get_app_runtime_settings()
        assert settings.document_delivery_bucket == stored["document_delivery_bucket"]
        assert settings.document_delivery_bucket_identity == "a" * 64
        assert os.environ["PROTECTED_DOCUMENT_DELIVERY_ENABLED"] == str(enabled).lower()
    finally:
        runtime_settings.get_app_runtime_settings.cache_clear()


@pytest.mark.parametrize(
    "correction",
    [
        {"google_cloud_project": "hushh-pda"},
        {"environment": "production"},
        {"document_delivery_bucket": "hushh-pda-document-delivery"},
        {"document_delivery_bucket_identity": ""},
        {"protected_document_delivery": 1},
    ],
)
def test_document_delivery_retention_rejects_cross_lane_or_ambiguous_authority(correction):
    from runpy import run_path

    retain = run_path(
        str(Path(__file__).resolve().parents[2] / "scripts/ops/runtime_config_retention.py")
    )["retained_settings"]
    stored = {
        "environment": "uat",
        "google_cloud_project": "hushh-pda-uat",
        "protected_document_delivery": True,
        "document_delivery_bucket": "hushh-pda-uat-document-delivery",
        "document_delivery_bucket_identity": "a" * 64,
        **correction,
    }
    with pytest.raises(ValueError, match="Document delivery"):
        retain(stored, project="hushh-pda-uat", environment="uat")


@pytest.mark.parametrize("reuse", [False, True])
def test_candidate_only_uses_real_builder_and_retention_without_shared_writes(
    monkeypatch, plg_runtime_sync, reuse
):
    stored = {
        "one_plg_activity_enabled": True,
        "auth_db_listener_isolation_enabled": False,
        "protected_document_delivery": True,
        "document_delivery_bucket": "hushh-pda-document-delivery",
        "document_delivery_bucket_identity": "a" * 64,
    }
    normal, target = _write_configuration(monkeypatch, plg_runtime_sync, "production", True, stored)
    expected = json.loads(normal[target])
    writes, actual_target = _write_configuration(
        monkeypatch,
        plg_runtime_sync,
        "production",
        True,
        stored,
        candidate_only=True,
        candidate_payload=expected if reuse else None,
    )
    assert actual_target == target
    assert writes == ({} if reuse else {target: normal[target]})
    assert expected["one_plg_activity_enabled"] is True
    assert expected["auth_db_listener_isolation_enabled"] is False
    assert expected["document_delivery_bucket_identity"] == "a" * 64
    assert "unowned_configuration" not in expected


def test_existing_candidate_mismatch_never_appends_a_version(plg_runtime_sync):
    from argparse import Namespace

    args = Namespace(
        project="hushh-pda",
        environment="production",
        production_drive_candidate_only=True,
        production_drive_candidate_secret=CANDIDATE_SECRET_NAME,
    )

    def read(command, **_kwargs):
        return subprocess.CompletedProcess(
            command, 0, json.dumps({"environment": "production"}), ""
        )

    def forbidden(*_args):
        pytest.fail("Existing candidate must not receive another version")

    with pytest.raises(ValueError, match="differs from requested policy"):
        plg_runtime_sync._production_drive_candidate["sync_candidate_only"](
            args,
            {"environment": "production", "google_cloud_project": "hushh-pda"},
            read,
            forbidden,
        )


@pytest.mark.parametrize(
    "access_error,describe_error",
    [
        ("PERMISSION_DENIED", ""),
        ("UNAVAILABLE", ""),
        ("NOT_FOUND", "PERMISSION_DENIED"),
        ("NOT_FOUND", ""),
    ],
)
def test_candidate_only_read_failures_never_create_or_update(
    access_error, describe_error, plg_runtime_sync
):
    from argparse import Namespace

    args = Namespace(
        project="hushh-pda",
        environment="production",
        production_drive_candidate_only=True,
        production_drive_candidate_secret=CANDIDATE_SECRET_NAME,
    )

    def read(command, **_kwargs):
        error = access_error if "access" in command else describe_error
        return subprocess.CompletedProcess(command, 1 if error else 0, "", error)

    def forbidden(*_args):
        pytest.fail("Unverified candidate must not be written")

    with pytest.raises(ValueError, match="verified"):
        plg_runtime_sync._production_drive_candidate["sync_candidate_only"](
            args,
            {"environment": "production", "google_cloud_project": "hushh-pda"},
            read,
            forbidden,
        )


def test_candidate_only_mutation_guard_detects_normal_sync_fallthrough(
    monkeypatch, plg_runtime_sync
):
    import ast
    import inspect
    from types import CodeType, FunctionType

    source = inspect.getsource(plg_runtime_sync.main)
    tree = ast.parse(source)
    function_tree = tree.body[0]
    boundaries = [
        node
        for node in function_tree.body
        if isinstance(node, ast.If)
        and ast.dump(node.test)
        == ast.dump(ast.parse("args.production_drive_candidate_only", mode="eval").body)
    ]
    assert len(boundaries) == 1
    assert isinstance(boundaries[0].body[0], ast.Return)
    function_tree.body.remove(boundaries[0])
    # Negative control changes this isolated module in memory, never disk/runtime.
    code = compile(tree, "candidate-only-negative-control", "exec")
    function = next(
        value for value in code.co_consts if isinstance(value, CodeType) and value.co_name == "main"
    )
    plg_runtime_sync.main = FunctionType(function, plg_runtime_sync.__dict__)
    with pytest.raises(pytest.fail.Exception, match="shared secret mutation"):
        _write_configuration(
            monkeypatch, plg_runtime_sync, "production", True, {}, candidate_only=True
        )


@pytest.mark.parametrize(
    ("exists", "current", "add_status"),
    [(True, "same", 0), (True, "older", 0), (False, None, 0), (True, None, 0), (True, "older", 1)],
)
def test_secret_upsert_preserves_recovery_versions(
    monkeypatch, tmp_path, exists, current, add_status
):
    path = Path(__file__).resolve().parents[2] / "scripts/ops/upsert_gcp_secret.py"
    spec = importlib.util.spec_from_file_location("upsert_recovery", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    commands = []

    def cloud(command, **kwargs):
        commands.append(command[1:4])
        prefix = command[1:4]
        status, output = 0, ""
        if prefix[:2] == ["secrets", "describe"]:
            status, output = (0, "fixture-secret") if exists else (1, "")
        elif prefix == ["secrets", "versions", "access"]:
            status, output = (0, current) if current is not None else (1, "")
        elif prefix == ["secrets", "versions", "list"]:
            output = "1\n2\n"
        elif prefix == ["secrets", "versions", "add"]:
            assert kwargs["input"] == "same"
            status = add_status
        return subprocess.CompletedProcess(
            command, status, output, "write refused" if status else ""
        )

    monkeypatch.setattr(module.subprocess, "run", cloud)
    payload = tmp_path / "synthetic-payload"
    payload.write_text("same")
    monkeypatch.setattr(
        sys,
        "argv",
        [str(path), "--project", "fixture", "--secret", "fixture", "--value-file", str(payload)],
    )
    if add_status:
        with pytest.raises(SystemExit, match="1"):
            module.main()
    else:
        assert module.main() == 0
    assert ["secrets", "versions", "destroy"] not in commands
    assert ["secrets", "versions", "list"] not in commands
    assert (["secrets", "versions", "add"] in commands) is (current != "same")
    assert any(command[:2] == ["secrets", "create"] for command in commands) is (not exists)


def _version_inventory_module():
    path = Path(__file__).resolve().parents[2] / "scripts/ops/prune_gcp_secret_versions.py"
    spec = importlib.util.spec_from_file_location("version_inventory", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_secret_inventory_never_admits_destruction(monkeypatch):
    module = _version_inventory_module()
    monkeypatch.setattr(
        module, "_get_access_token", lambda: pytest.fail("Mutation reached credentials")
    )
    with pytest.raises(ValueError, match="reference-aware"):
        module.prune_project("fixture", dry_run=False)
    monkeypatch.setattr(module, "_get_access_token", lambda: "synthetic-token")
    methods = []

    def read(request, **_kwargs):
        methods.append(request.get_method())
        if "/versions?" in request.full_url:
            return {
                "versions": [
                    {"name": f"projects/fixture/secrets/fixture/versions/{n}"} for n in (1, 2)
                ]
            }
        return {"secrets": [{"name": "projects/fixture/secrets/fixture"}]}

    monkeypatch.setattr(module, "_request_with_retry", read)
    assert module.prune_project("fixture") == {"total_enabled": 2, "destroyed": 0, "remaining": 2}
    assert methods == ["GET", "GET"]


def test_secret_inventory_rejects_writes_and_incomplete_pagination(monkeypatch):
    module = _version_inventory_module()
    request = module.urllib.request.Request("https://fixture.invalid", data=b"{}", method="POST")
    with pytest.raises(ValueError, match="GET only"):
        module._request_with_retry(request)

    class Page:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            return b'{"secrets": [{"name": "projects/fixture/secrets/fixture"}], "nextPageToken": "next"}'

    def read(request, **_kwargs):
        if "pageToken=" in request.full_url:
            raise module.urllib.error.HTTPError(request.full_url, 403, "refused", {}, None)
        return Page()

    monkeypatch.setattr(module.urllib.request, "urlopen", read)
    with pytest.raises(RuntimeError, match="inventory unavailable"):
        module._get_all_secrets("fixture", "synthetic-token")
