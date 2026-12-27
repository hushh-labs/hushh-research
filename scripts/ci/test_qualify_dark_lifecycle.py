"""Exercise the held-release observer offline. No real credentials or SQL."""

import asyncio
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest
import yaml

CI = Path(__file__).resolve().parent
sys.path.insert(0, str(CI))
try:
    import qualify_dark_lifecycle as gate
finally:
    sys.path.pop(0)

APP = "a" * 40
MAIN = "b" * 40
INPUTS = dict(
    gate.recovery.dispatch.VERIFY_DEFAULTS,
    operation="deploy",
    sha=APP,
    scope="all",
    traffic_posture="stage_dark",
    main_approval_sha=MAIN,
    phone_rollback_sha=MAIN,
    phone_rollback_qualification="main",
    frontend_auth_domain_refresh=False,
)


@pytest.fixture
def env(tmp_path):
    return dict(
        GITHUB_ACTIONS="true",
        GITHUB_EVENT_NAME="workflow_dispatch",
        GITHUB_REF="refs/heads/main",
        GITHUB_REPOSITORY=gate.recovery.REPO,
        GITHUB_WORKFLOW_REF=gate.recovery.REPO
        + "/.github/workflows/deploy-production.yml@refs/heads/main",
        GITHUB_SHA=MAIN,
        RELEASE_MODE="ordinary",
        GCP_PROJECT_ID="hushh-pda",
        GCP_REGION="us-central1",
        BACKEND_SERVICE="consent-protocol",
        BASE_SHA=gate.source.PUBLIC,
        PROD_CLOUDSQL_INSTANCE=gate.INSTANCE,
        PROD_DB_NAME="hushh_vault",
        TRAFFIC_POSTURE="stage_dark",
        PHONE_DEPLOY_PHASE="standard",
        GITHUB_RUN_ID="123",
        GITHUB_RUN_ATTEMPT="1",
        RUNNER_TEMP=str(tmp_path),
        DARK_DISPATCH_INPUTS=json.dumps(INPUTS),
        NEW_STAGE_REVISION="stage",
    )


@pytest.mark.parametrize("key", list(INPUTS) + ["unknown"])
def test_refuse_non_default_or_undeclared_inputs(env, key):
    env["DARK_DISPATCH_INPUTS"] = json.dumps({**INPUTS, key: "unexpected"})
    with pytest.raises((ValueError, KeyError)):
        gate.run(env, "preflight")


@pytest.mark.parametrize(
    "key",
    [
        "GITHUB_SHA",
        "GITHUB_ACTIONS",
        "GITHUB_REPOSITORY",
        "GITHUB_WORKFLOW_REF",
        "GITHUB_EVENT_NAME",
        "GITHUB_REF",
        "RELEASE_MODE",
        "GCP_REGION",
        "GCP_PROJECT_ID",
        "BACKEND_SERVICE",
        "BASE_SHA",
        "TRAFFIC_POSTURE",
        "PHONE_DEPLOY_PHASE",
        "PROD_CLOUDSQL_INSTANCE",
        "PROD_DB_NAME",
    ],
)
def test_refuse_authority_change(env, key):
    env[key] = "wrong"
    with pytest.raises(ValueError, match="dark_authority"):
        gate.run(env, "preflight")


@pytest.fixture
def probes(monkeypatch):
    values = {"source": "exact", "inventory": "observed", "database": "read_only"}
    monkeypatch.setattr(gate.source, "git", lambda *_: APP.encode())
    monkeypatch.setattr(gate.source, "verify", lambda app, approval: values["source"])
    monkeypatch.setattr(gate, "retained", lambda: values["inventory"])
    monkeypatch.setattr(gate, "database", lambda: values["database"])
    monkeypatch.setattr(gate, "current_main", lambda approval: None)
    monkeypatch.setattr(
        gate.recovery, "delivery", lambda: dict(configured=True, enabled=True)
    )
    for method in ("backup", "cleanup_health"):
        monkeypatch.setattr(gate.recovery, method, lambda: {"checked": True})
    return values


@pytest.mark.parametrize(
    "key", ["source", "database", "inventory", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]
)
def test_recheck_rejects_drift(env, probes, key):
    assert gate.run(env, "preflight") == 0
    (probes if key in probes else env)[key] = "changed"
    with pytest.raises(ValueError, match="drift"):
        gate.run(env, "decision")


def test_no_recheck_without_baseline(env, probes):
    with pytest.raises(FileNotFoundError):
        gate.run(env, "decision")


def test_recheck_and_postflight(env, probes, monkeypatch):
    calls = []
    monkeypatch.setitem(
        sys.modules,
        "verify_dark_inventory",
        SimpleNamespace(verify=lambda *args: calls.append(args) or {"verified": True}),
    )
    for phase in ("preflight", "decision", "build", "postflight"):
        assert gate.run(env, phase) == 0
    assert calls == [(APP, MAIN, "123", "stage")]


@pytest.mark.parametrize("pending", [True, None, False])
def test_catalog_checks_settlement_in_same_readonly_snapshot(monkeypatch, pending):
    closed = []

    class DB:
        def transaction(self, *, isolation, readonly):
            assert isolation == "repeatable_read" and readonly
            return self

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def fetchval(self, statement, timeout):
            assert "public.account_deletion_tombstones" in statement
            return pending

        async def close(self, timeout):
            closed.append(True)

    async def connect(**kwargs):
        return DB()

    async def verify(conn):
        return {"ok": True}

    monkeypatch.setitem(sys.modules, "asyncpg", SimpleNamespace(connect=connect))
    monkeypatch.setattr(gate.schema, "verify", verify)
    qry = gate.catalog(
        dict(PGHOST="127.0.0.1", PGPORT="6544", PGUSER="", PGDATABASE="", PGPASSWORD="")
    )
    if pending is False:
        assert asyncio.run(qry) == {"ok": True}
    else:
        with pytest.raises(ValueError, match="provider_cleanup"):
            asyncio.run(qry)
    assert closed == [True]


def test_dark_review_supplements_unmodified_ordinary_classifier():
    workflow = yaml.safe_load(
        (CI.parents[1] / ".github/workflows/deploy-production.yml").read_text()
    )
    steps = workflow["jobs"]["deploy"]["steps"]
    byid = {s.get("id"): s for s in steps}
    assert any(
        "held-dark-proof/" in step.get("with", {}).get("path", "") for step in steps
    )
    held = byid["held-dark"]
    assert gate.source.PUBLIC in held["if"] and "stage_dark" in held["if"]
    assert "main_approval_sha != ''" in held["if"]
    assert steps.index(held) < steps.index(byid["phone-rollback-plan"])
    assert held["run"].index("qualify_dark_lifecycle.py preflight") < held["run"].index(
        "reviewed=true"
    )
    decision = byid["account-deletion-fence-decision"]
    assert decision["env"]["HELD_REVIEW"] == "${{ steps.held-dark.outputs.reviewed }}"
    check = decision["run"]
    assert (
        check.index("account-deletion-fence-decision.py")
        < check.index("qualify_dark_lifecycle.py decision")
        < check.index("expected_fence_count=0")
        < check.index("required=false")
    )
    assert 'if [[ "$HELD_REVIEW" == true ]]' in check
    assert "Dark staging cannot install a shared account deletion fence" in check
    recheck = next(
        s for s in steps if "qualify_dark_lifecycle.py build" in s.get("run", "")
    )
    assert steps[steps.index(recheck) + 1]["name"] == "Deploy backend using Cloud Build"
    assert "qualify_dark_lifecycle.py postflight" in byid["dark-proof"]["run"]


def test_declared_defaults_and_explicit_authority(env):
    workflow = yaml.safe_load(
        (CI.parents[1] / ".github/workflows/deploy-production.yml").read_text()
    )
    declared = workflow[True]["workflow_dispatch"]["inputs"]
    assert declared["traffic_posture"]["default"] == "stage_dark"
    explicit = {
        key: INPUTS[key]
        for key in (
            "operation",
            "sha",
            "scope",
            "phone_rollback_sha",
            "phone_rollback_qualification",
            "main_approval_sha",
        )
    }
    for data in (
        {**{k: v["default"] for k, v in declared.items()}, **explicit},
        explicit,
        {**explicit, "traffic_posture": "stage_dark"},
    ):
        env["DARK_DISPATCH_INPUTS"] = json.dumps(data)
        assert gate.authority(env, gate.dispatch_inputs(env)) == (APP, MAIN)
    for key in explicit:
        env["DARK_DISPATCH_INPUTS"] = json.dumps(
            {k: v for k, v in explicit.items() if k != key}
        )
        with pytest.raises((KeyError, ValueError)):
            gate.authority(env, gate.dispatch_inputs(env))
    env["DARK_DISPATCH_INPUTS"] = json.dumps({**explicit, "traffic_posture": "live"})
    with pytest.raises(ValueError):
        gate.authority(env, gate.dispatch_inputs(env))


def test_postflight_fails_if_main_has_advanced(env, probes, monkeypatch):
    gate.run(env, "preflight")
    monkeypatch.setattr(
        gate,
        "current_main",
        lambda approval: (_ for _ in ()).throw(ValueError("main_advanced")),
    )
    with pytest.raises(ValueError, match="main_advanced"):
        gate.run(env, "postflight")


def test_no_disabled_document_delivery(env, probes, monkeypatch):
    monkeypatch.setattr(
        gate.recovery, "delivery", lambda: dict(configured=True, enabled=False)
    )
    with pytest.raises(ValueError, match="protected_delivery"):
        gate.run(env, "preflight")
