"""Offline HTTP contract for the owner-admitted, fixed-case UAT replay."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import UUID

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient

from api.routes.one import pod_first_tool_replay as replay
from api.routes.one.pod_command_proposals import command_owner_context
from hushh_mcp.services.pod_session_authority import ROLE_APP, SCOPE_PKM_READ, SCOPE_POD_STATUS
from scripts import eval_one_first_tool as evaluator

PATH = "/api/one/pod/first-tool-replay"
CASE = "consent.stop_sharing_finances"
BODY = {"case_id": CASE, "attempt": 1}
IMAGE = f"uat-{'a' * 40}-12345-1"
MODEL = "gemini-4-hydrogen"
ROSTER = "b" * 64
ACTION = "run_app_action:consent.revoke"


@pytest.fixture
async def endpoint(monkeypatch):
    # Exercise the real deployment predicate. No network client or inference
    # credential is needed to supply a synthetic selection at this boundary.
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-uat")
    # The offline Protocol runner supplies a CI project, not this simulated Pod's project.
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    for alias in ("APP_ENV", "ENVIRONMENT", "DEPLOY_ENV", "_DEPLOY_ENV"):
        monkeypatch.delenv(alias, raising=False)
    monkeypatch.setenv("HUSSH_POD_IMAGE_TAG", IMAGE)
    monkeypatch.setenv("ACE_SANDBOX_ID", "sandbox-fixture")
    monkeypatch.setenv("ACE_SANDBOX_REVISION", IMAGE)
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    monkeypatch.setattr(replay, "_managed_model", Mock(return_value=MODEL))
    selection = AsyncMock(return_value=(ACTION, ROSTER))
    monkeypatch.setattr(replay, "_selection", selection)
    owner = SimpleNamespace(
        authority=SimpleNamespace(environment="uat"),
        claims={"role": ROLE_APP, "scopes": [SCOPE_PKM_READ, SCOPE_POD_STATUS]},
        require_access=AsyncMock(return_value=None),
    )
    app = FastAPI()
    app.include_router(replay.router)
    app.dependency_overrides[command_owner_context] = lambda: owner
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        yield client, owner, selection


@pytest.mark.parametrize("attempt,first", [(1, ACTION), (2, None), (2, "list_active_grants")])
async def test_single_selection_receipt_binds_complete_reviewed_inputs(endpoint, attempt, first):
    client, owner, selection = endpoint
    selection.return_value = (first, ROSTER)
    response = await client.post(PATH, json={**BODY, "attempt": attempt})
    assert response.status_code == 200
    selection.assert_awaited_once_with(CASE)
    owner.require_access.assert_awaited()
    cases = evaluator.load_cases()
    assert len(cases) == 76
    receipt = response.json()
    request_id = receipt.pop("request_id")
    assert UUID(request_id).hex == request_id
    assert type(receipt["tools_executed"]) is int
    assert type(receipt["attempt"]) is int
    assert receipt["synthetic"] is True
    assert receipt == {
        "schema": "one.uat.first_tool.v1",
        "case_id": CASE,
        "attempt": attempt,
        "model": MODEL,
        "image_tag": IMAGE,
        "revision": IMAGE,
        "case_inputs_sha256": evaluator._case_inputs_sha256(cases),
        "roster_sha256": ROSTER,
        "first_tool": first,
        "tools_executed": 0,
        "synthetic": True,
    }


@pytest.mark.parametrize(
    "name,value",
    [
        ("HUSSH_POD_MODE", "0"),
        ("HUSHH_DEPLOY_ENV", "dev"),
        ("HUSHH_DEPLOY_ENV", "production"),
        ("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda"),
        ("GOOGLE_CLOUD_PROJECT", "hushh-ci-test"),
        ("APP_ENV", "production"),
        ("ENVIRONMENT", "dev"),
        ("DEPLOY_ENV", "dev"),
        ("_DEPLOY_ENV", "production"),
        ("HUSSH_POD_IMAGE_TAG", IMAGE.replace("uat-", "prod-")),
        ("HUSSH_POD_IMAGE_TAG", "uat-latest"),
        ("HUSSH_POD_IMAGE_TAG", f"uat-{'a' * 40}-12345-0"),
        ("ACE_SANDBOX_REVISION", ""),
    ],
)
async def test_unverified_deployment_never_selects(endpoint, monkeypatch, name, value):
    client, _, selection = endpoint
    monkeypatch.setenv(name, value)
    response = await client.post(PATH, json=BODY)
    assert response.status_code in {403, 404, 409, 503}
    selection.assert_not_awaited()


@pytest.mark.parametrize("defect", ["wrong_lane", "missing_scope"])
async def test_requires_uat_owner_with_status_scope(endpoint, defect):
    client, owner, selection = endpoint
    if defect == "wrong_lane":
        owner.authority.environment = "production"
    else:
        owner.claims["scopes"] = [SCOPE_PKM_READ]
    response = await client.post(PATH, json=BODY)
    assert response.status_code in {403, 404}
    selection.assert_not_awaited()


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"case_id": CASE},
        {"attempt": 1},
        {**BODY, "case_id": "../not-reviewed"},
        {**BODY, "case_id": f" {CASE}"},
        {**BODY, "case_id": [CASE]},
        *({**BODY, "attempt": value} for value in (0, 3, True, "1", 1.0, None)),
        *(
            {**BODY, key: "synthetic-private-input"}
            for key in ("prompt", "endpoint", "runtimeCredential", "model", "request_id", "data")
        ),
    ],
)
async def test_rejects_unreviewed_inputs_before_selection(endpoint, body):
    client, _, selection = endpoint
    response = await client.post(PATH, json=body)
    assert response.status_code in {400, 404, 422}
    assert "synthetic-private-input" not in response.text
    selection.assert_not_awaited()


async def test_model_failure_never_returns_a_no_tool_receipt_or_retries(endpoint):
    client, _, selection = endpoint
    selection.side_effect = RuntimeError("synthetic-provider-detail")
    response = await client.post(PATH, json=BODY)
    assert response.status_code in {502, 503, 504}
    assert "synthetic-provider-detail" not in response.text
    assert "first_tool" not in response.json()
    selection.assert_awaited_once_with(CASE)


@pytest.mark.parametrize("change", ["revocation", "source_drift", "revision_drift"])
async def test_rechecks_authority_and_source_after_selection(endpoint, monkeypatch, change):
    client, owner, selection = endpoint

    async def select(case_id):
        assert case_id == CASE
        if change == "revocation":
            owner.require_access.side_effect = HTTPException(status_code=403, detail="revoked")
        elif change == "source_drift":
            monkeypatch.setenv("HUSSH_POD_IMAGE_TAG", IMAGE.replace("a" * 40, "c" * 40))
        else:
            monkeypatch.setenv("ACE_SANDBOX_REVISION", IMAGE + "-replaced")
        return ACTION, ROSTER

    selection.side_effect = select
    response = await client.post(PATH, json=BODY)
    assert response.status_code in ({403} if change == "revocation" else {403, 404, 409, 503})
    assert ACTION not in response.text
    assert ROSTER not in response.text
    assert "first_tool" not in response.json()
    selection.assert_awaited_once_with(CASE)


@pytest.mark.parametrize("label", ["get_market_quotes", "no_tool", "not-a-reviewed-label"])
async def test_ungraded_selection_is_always_a_miss(endpoint, label):
    client, _, selection = endpoint
    selection.return_value = (label, ROSTER)
    response = await client.post(PATH, json=BODY)
    assert response.status_code == 200
    assert response.json()["first_tool"] == "unknown_tool"
    assert label not in response.text


@pytest.mark.parametrize(
    "target",
    [
        ("puppy", MODEL, "puppy_relay"),
        ("gemini", MODEL, "byok"),
        ("gemini", "unexpected", "sentinel_vertex"),
        ("gemini", MODEL, "hushh_managed_vertex"),
    ],
)
def test_refuses_any_model_fallback(monkeypatch, target):
    monkeypatch.setattr(replay, "_resolve_model", lambda _: ("gemini", MODEL))
    monkeypatch.setattr(replay, "_resolve_owner_target", lambda *_: (None, target))
    monkeypatch.setattr(replay, "pod_sentinel_model_enabled", lambda: True)
    with pytest.raises(HTTPException) as exc:
        replay._managed_model()
    assert exc.value.status_code == 409
