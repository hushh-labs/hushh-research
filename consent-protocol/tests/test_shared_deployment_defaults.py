"""Hosted defaults and the image provenance required before omitting deploy flags."""

import os
import runpy
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def test_image_default_requires_matching_evidence_and_complete_overrides():
    gate = runpy.run_path(str(ROOT / "scripts/ci/managed_provider_readiness.py"))
    provider = gate["revision_provider"]
    labels = {"managed-default": "vertex"}
    assert provider({}, labels) == "vertex"
    pair = dict.fromkeys(
        ("HUSHH_UAT_MANAGED_AI_PROVIDER", "HUSHH_UAT_MANAGED_TEXT_PROVIDER"), "azure_openai"
    )
    assert provider(pair, labels) == "azure_openai"
    for stale in ({}, {"managed-default": "azure_openai"}):
        with pytest.raises(ValueError):
            provider({}, stale)
    with pytest.raises(ValueError):
        provider({"HUSHH_UAT_MANAGED_AI_PROVIDER": "vertex"}, labels)
    recovery = runpy.run_path(str(ROOT / "scripts/ops/run_uat_text_recovery_job.py"))
    revision = {"metadata": {"labels": labels}, "spec": {"containers": [{"env": []}]}}
    normalized = recovery["revision_processor_environment"](revision)
    assert {k: v["value"] for k, v in normalized.items()} == dict.fromkeys(pair, "vertex")


def test_shared_uat_does_not_bind_unshipped_clients():
    from hushh_mcp.runtime_settings import workos_sso_enabled
    from hushh_mcp.services.crm_product_availability import crm_product_available

    assert not crm_product_available(environment="uat", explicit_enabled=True)
    script = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
    assert 'if [[ "${_DEPLOY_ENV}" != uat ]]; then\n    append_optional_secret "$s" "$s"' in script
    assert (
        "WORKOS_SSO_UAT_ENABLED"
        not in (ROOT / ".github/workflows/deploy-uat-implementation.yml").read_text()
    )
    with pytest.MonkeyPatch.context() as env:
        env.delenv("WORKOS_SSO_ENABLED", raising=False)
        assert not workos_sso_enabled()


@pytest.mark.parametrize("lane", ["uat", "production", "dev"])
def test_effective_runtime_defaults(monkeypatch, lane):
    from api.routes.sse import _consent_sse_enabled
    from hushh_mcp.runtime_settings import (
        kai_analyze_durable_run_store_enabled,
        one_calendar_enabled,
        one_mail_enabled,
    )

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane)
    monkeypatch.setenv("ENVIRONMENT", lane)
    for key in (
        "ONE_MAIL_ENABLED",
        "ONE_CALENDAR_ENABLED",
        "KAI_ANALYZE_DURABLE_RUN_STORE",
        "CONSENT_WEB_FALLBACK_ENABLED",
        "CONSENT_SSE_ENABLED",
    ):
        monkeypatch.delenv(key, raising=False)
    assert one_calendar_enabled() and one_mail_enabled() and kai_analyze_durable_run_store_enabled()
    assert _consent_sse_enabled() is (lane == "dev")


@pytest.mark.parametrize("switch,expected", [("true", ""), ("false", "ONE_MAIL_ENABLED=false")])
def test_backend_emits_only_non_default_settings(switch, expected):
    source = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
    body = source[
        source.index("# Omit redundant defaults") : source.index(
            'append_optional_env "ONE_PROACTIVE_PUSH_ENABLED"'
        )
    ]
    body += source[
        source.index('if [[ "$_KAI_ANALYZE_DURABLE_RUN_STORE"') : source.index(
            "# Source from the same reviewed application archive"
        )
    ]
    result = subprocess.run(  # noqa: S603 - bounded source with synthetic inputs only
        [
            shutil.which("bash") or "bash",
            "-c",
            """
        append_optional_env() { if [[ -n "$2" ]]; then echo "$1=$2"; fi; }
        _DEPLOY_ENV=production
        one_calendar_enabled=true
        _KAI_ANALYZE_DURABLE_RUN_STORE=true
        _ONE_LIFECYCLE_REMINDERS_ENABLED=false
        _CONSENT_WEB_FALLBACK_ENABLED=false
        _CONSENT_SSE_ENABLED=false
        """
            + body,
        ],
        env={"PATH": os.environ["PATH"], "one_mail_enabled": switch},
        check=True,
        capture_output=True,
        text=True,
    )
    assert result.stdout.strip() == expected


def test_recovery_uses_default_only_for_absent_pair():
    generation = runpy.run_path(str(ROOT / "scripts/ops/run_uat_text_recovery_job.py"))[
        "expected_policy_generation"
    ]
    env = []
    container = {"env": env}
    template = {"spec": {"containers": [container]}}
    job = {"spec": {"template": {"spec": {"template": template}}}}
    default = generation(job)
    env.append({"name": "HUSHH_UAT_MANAGED_TEXT_PROVIDER", "value": "vertex"})
    with pytest.raises(ValueError, match="bindings disagree"):
        generation(job)
    env.append({"name": "HUSHH_UAT_MANAGED_AI_PROVIDER", "value": "vertex"})
    assert generation(job) == default
    for row in env:
        row["value"] = ""
    with pytest.raises(ValueError, match="bindings disagree"):
        generation(job)
