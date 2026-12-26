# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for per-connector Production kill switches (Mail, Calendar, Location)."""

from __future__ import annotations

import asyncio
import re
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from fastapi import HTTPException

from api.routes.one._connector_guards import (
    require_one_calendar_enabled,
    require_one_mail_enabled,
)
from hushh_mcp.one_adk.connector_chat_tools import manage_connector
from hushh_mcp.one_adk.specialist_availability import resolve_specialist_availability
from hushh_mcp.one_adk.workspace_toolsets import CalendarToolset, GmailToolset
from hushh_mcp.runtime_settings import (
    one_calendar_enabled,
    one_location_enabled,
    one_mail_enabled,
)
from hushh_mcp.services.compute_backend import PodSpec
from hushh_mcp.services.connector_feature_admission import connector_feature_enabled
from hushh_mcp.services.gcp_backend import GcpBackend
from hushh_mcp.services.pod_common_env import shared_non_gcp_pod_env

REPO_ROOT = Path(__file__).resolve().parents[2]
SANDBOX_IMAGE = (
    "us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod@sha256:" + "a" * 64
)


def _read(rel_path: str) -> str:
    return (REPO_ROOT / rel_path).read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("env_var", "fn"),
    [
        ("ONE_MAIL_ENABLED", one_mail_enabled),
        ("ONE_CALENDAR_ENABLED", one_calendar_enabled),
        ("ONE_MAIN_CHAT_LOCATION_ENABLED", one_location_enabled),
    ],
)
def test_runtime_kill_switches_default_on_and_fail_closed(
    monkeypatch: pytest.MonkeyPatch, env_var: str, fn
) -> None:
    monkeypatch.delenv(env_var, raising=False)
    assert fn() is True

    for truthy in ("", "true", "TRUE", "1", "yes", "on", "enabled"):
        monkeypatch.setenv(env_var, truthy)
        assert fn() is True

    for falsy in ("false", "FALSE", "0", "no", "off", "disabled", "bogus"):
        monkeypatch.setenv(env_var, falsy)
        assert fn() is False


def test_gmail_chat_reads_honors_mail_kill_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ONE_MAIL_ENABLED", raising=False)
    assert connector_feature_enabled("gmail_chat_reads", "owner-1") is True

    monkeypatch.setenv("ONE_MAIL_ENABLED", "false")
    assert connector_feature_enabled("gmail_chat_reads", "owner-1") is False


def test_workspace_toolsets_hide_tools_when_connector_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _dummy_tool() -> dict[str, str]:
        """Dummy tool."""
        return {"ok": "true"}

    mail_set = GmailToolset([_dummy_tool])
    cal_set = CalendarToolset([_dummy_tool])

    monkeypatch.delenv("ONE_MAIL_ENABLED", raising=False)
    monkeypatch.delenv("ONE_CALENDAR_ENABLED", raising=False)
    assert len(asyncio.run(mail_set.get_tools(None))) == 1
    assert len(asyncio.run(cal_set.get_tools(None))) == 1

    monkeypatch.setenv("ONE_MAIL_ENABLED", "false")
    monkeypatch.setenv("ONE_CALENDAR_ENABLED", "false")
    assert asyncio.run(mail_set.get_tools(None)) == []
    assert asyncio.run(cal_set.get_tools(None)) == []


@pytest.mark.parametrize(
    ("provider", "env_var"),
    [
        ("gmail", "ONE_MAIL_ENABLED"),
        ("calendar", "ONE_CALENDAR_ENABLED"),
        ("location", "ONE_MAIN_CHAT_LOCATION_ENABLED"),
    ],
)
def test_manage_connector_refuses_disabled_connector(
    monkeypatch: pytest.MonkeyPatch, provider: str, env_var: str
) -> None:
    monkeypatch.setenv(env_var, "false")
    fake_ctx = SimpleNamespace(state={}, user_id="owner-1")
    result = asyncio.run(manage_connector(provider=provider, tool_context=fake_ctx))  # type: ignore[arg-type]
    assert result["status"] == "unavailable"
    assert result["reason"] == "connector_disabled"
    assert result["provider"] == provider
    assert "directive" not in result


def test_specialist_availability_reports_connector_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_MAIL_ENABLED", "false")
    monkeypatch.setenv("ONE_MAIN_CHAT_LOCATION_ENABLED", "false")

    mail = resolve_specialist_availability(
        agent_id="agent_email",
        user_id="owner-1",
        consent_token="test-consent-ref",  # noqa: S106 - synthetic test fixture
        voice_context={},
        execution_surface="typed_chat",
    )
    location = resolve_specialist_availability(
        agent_id="agent_location",
        user_id="owner-1",
        consent_token="test-consent-ref",  # noqa: S106 - synthetic test fixture
        voice_context={},
        execution_surface="typed_chat",
    )
    assert (mail.state, mail.reason_code) == ("unavailable", "connector_disabled")
    assert (location.state, location.reason_code) == ("unavailable", "connector_disabled")


def test_connector_route_guards_raise_404_when_disabled(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ONE_MAIL_ENABLED", raising=False)
    monkeypatch.delenv("ONE_CALENDAR_ENABLED", raising=False)
    require_one_mail_enabled()
    require_one_calendar_enabled()

    monkeypatch.setenv("ONE_MAIL_ENABLED", "false")
    with pytest.raises(HTTPException) as mail_exc:
        require_one_mail_enabled()
    assert mail_exc.value.status_code == 404

    monkeypatch.setenv("ONE_CALENDAR_ENABLED", "false")
    with pytest.raises(HTTPException) as cal_exc:
        require_one_calendar_enabled()
    assert cal_exc.value.status_code == 404


def test_pod_env_renderers_propagate_mail_and_calendar_switches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spec = PodSpec(
        hushh_id="HA1TEST123",
        phone_e164_hash="h" * 64,
        pod_pubkey="p" * 43,
        region="us-central1",
    )
    backend = GcpBackend(project="proj-x", region="us-central1", image="img:1", live=False)

    monkeypatch.delenv("ONE_MAIL_ENABLED", raising=False)
    monkeypatch.delenv("ONE_CALENDAR_ENABLED", raising=False)
    for entries in (
        backend.render_deploy_config(spec)["spec"]["template"]["spec"]["containers"][0]["env"],
        shared_non_gcp_pod_env(spec, "us-central1"),
    ):
        env_map = {e["name"]: e["value"] for e in entries}
        assert env_map["ONE_MAIL_ENABLED"] == "true"
        assert env_map["ONE_CALENDAR_ENABLED"] == "true"

    monkeypatch.setenv("ONE_MAIL_ENABLED", "false")
    monkeypatch.setenv("ONE_CALENDAR_ENABLED", "false")
    for entries in (
        backend.render_deploy_config(spec)["spec"]["template"]["spec"]["containers"][0]["env"],
        shared_non_gcp_pod_env(spec, "us-central1"),
    ):
        env_map = {e["name"]: e["value"] for e in entries}
        assert env_map["ONE_MAIL_ENABLED"] == "false"
        assert env_map["ONE_CALENDAR_ENABLED"] == "false"


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
def test_sandbox_reconciler_propagates_and_validates_connector_switches(tmp_path: Path) -> None:
    script = _read("scripts/deploy/reconcile-sandbox-cluster.sh")
    render = script[
        script.index('TEMPLATE_MANIFEST="') : script.index('kctl apply -f "${TEMPLATE_MANIFEST}"')
    ]
    base_env = {
        "WORK_DIR": str(tmp_path),
        "DEPLOY_ENV": "production",
        "DARK_EDGE_TAG": "",
        "IMAGE_REF": SANDBOX_IMAGE,
        "SANDBOX_MEMORY_LIMIT": "6Gi",
        "SANDBOX_NODE_SELECTOR": "",
        "SENTINEL_CLUSTER_IP": "192.0.2.1",
        "WARM_REPLICAS": "2",
        "SANDBOX_OAUTH_ENV": "",
        "UAT_MAIL_SIDECAR": "",
    }
    subprocess.run(  # noqa: S603 - render checked-in manifest template locally
        ["bash", "-euc", render],
        env={
            **base_env,
            "ONE_MAIL_ENABLED": "false",
            "ONE_CALENDAR_ENABLED": "false",
            "ONE_MAIN_CHAT_LOCATION_ENABLED": "false",
        },
        check=True,
        timeout=5,
    )
    template, _ = yaml.safe_load_all((tmp_path / "sandbox-template-and-pool.yaml").read_text())
    env_map = {
        item["name"]: item.get("value")
        for item in template["spec"]["podTemplate"]["spec"]["containers"][0]["env"]
    }
    assert env_map["ONE_MAIL_ENABLED"] == "false"
    assert env_map["ONE_CALENDAR_ENABLED"] == "false"
    assert env_map["ONE_MAIN_CHAT_LOCATION_ENABLED"] == "false"

    invalid = subprocess.run(  # noqa: S603 - render checked-in manifest template locally
        ["bash", "-euc", render],
        env={**base_env, "ONE_MAIL_ENABLED": "maybe"},
        capture_output=True,
        text=True,
        check=False,
        timeout=5,
    )
    assert invalid.returncode != 0
    assert "invalid ONE_MAIL_ENABLED" in invalid.stderr


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
@pytest.mark.parametrize(
    ("packed_connectors", "expected_output", "expected_ok"),
    [
        ("", "|", True),
        ("mail=true:calendar=true", "true|true", True),
        ("mail=false:calendar=false", "false|false", True),
        ("mail=false:calendar=true", "false|true", True),
        ("mail=true:calendar=false", "true|false", True),
        ("mail=invalid:calendar=true", "", False),
        ("mail=true:calendar=1", "", False),
        ("mail=true", "", False),
    ],
)
def test_app_surface_parser_unpacks_mail_and_calendar_switches(
    packed_connectors: str, expected_output: str, expected_ok: bool
) -> None:
    config = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    deploy_step = next(step for step in config["steps"] if step.get("id") == "deploy-backend")
    raw_pack = next(
        entry for entry in deploy_step["env"] if entry.startswith("_APP_SURFACE_SETTINGS=")
    ).split("=", 1)[1]
    values = {
        **config["substitutions"],
        "_ONE_CONNECTOR_SWITCHES": packed_connectors,
    }
    packed = re.sub(r"\$\{(_[A-Z0-9_]+)\}", lambda m: str(values[m[1]]), raw_pack)

    parser = _read("scripts/deploy/backend-phone-rollback.sh") + "\n"
    parser += _read("scripts/deploy/backend-app-surface-settings.sh")
    result = subprocess.run(  # noqa: S603 - repository shell parser only
        [
            "bash",
            "-euc",
            parser + '\nprintf "%s|%s" "${one_mail_enabled}" "${one_calendar_enabled}"',
        ],
        env={"_APP_SURFACE_SETTINGS": packed},
        capture_output=True,
        text=True,
        check=False,
    )
    if expected_ok:
        assert result.returncode == 0, result.stderr
        assert result.stdout == expected_output
    else:
        assert result.returncode != 0
        assert result.stdout == ""


def test_deploy_production_workflow_wires_all_three_connector_kill_switches() -> None:
    raw = _read(".github/workflows/deploy-production.yml")
    workflow = yaml.safe_load(raw)

    # Stay safely within GitHub Actions' 25 workflow_dispatch input hard cap.
    on_block = workflow.get("on") or workflow.get(True)
    assert len(on_block["workflow_dispatch"]["inputs"]) <= 25

    env = workflow["env"]
    assert "vars.ONE_MAIL_PROD_ENABLED" in env["ONE_MAIL_ENABLED"]
    assert "vars.ONE_CALENDAR_PROD_ENABLED" in env["ONE_CALENDAR_ENABLED"]
    assert "vars.ONE_MAIN_CHAT_LOCATION_PROD_ENABLED" in env["ONE_MAIN_CHAT_LOCATION_ENABLED"]

    # Location is no longer hardcoded to true in either frontend or backend build substitutions.
    assert "_ONE_MAIN_CHAT_LOCATION_ENABLED=true," not in raw
    assert "_ONE_MAIN_CHAT_LOCATION_ENABLED=${ONE_MAIN_CHAT_LOCATION_ENABLED:-true}" in raw

    # Mail and Calendar substitutions are rollback-guarded for both frontend and backend configs.
    assert (
        "_ONE_CONNECTOR_SWITCHES=mail=${ONE_MAIL_ENABLED:-true}:calendar=${ONE_CALENDAR_ENABLED:-true}"
        in raw
    )

    # Dockerfile and Cloud Build configs carry all three frontend args.
    dockerfile = _read("hushh-webapp/Dockerfile")
    for key in (
        "NEXT_PUBLIC_ONE_MAIL_ENABLED",
        "NEXT_PUBLIC_ONE_CALENDAR_ENABLED",
        "NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED",
    ):
        assert f"ARG {key}" in dockerfile
        assert f"ENV {key}=${key}" in dockerfile
