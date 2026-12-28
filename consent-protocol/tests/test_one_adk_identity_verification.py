"""KYC uses a live owner-bound, read-only hub projection. No Stripe session in chat."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.genai import types

from hushh_mcp.adk_bridge.dispatch import SpecialistRuntime, bind_specialist_runtime
from hushh_mcp.one_adk import agent_tree, tool_scoping
from hushh_mcp.one_adk import identity_verification_tools as kyc
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret
from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills


def test_identity_read_joins_only_on_demand(monkeypatch):
    monkeypatch.setattr(agent_tree, "pod_mode", lambda: True)
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.private_pod_runtime", lambda: True)
    roster = agent_tree._one_roster_tools(specialist_model="test-model", allow_planning_review=True)
    assert kyc.read_identity_verification in roster
    skill = next(s for s in load_one_domain_skills() if s.name == "identity-verification")
    name = kyc.read_identity_verification.__name__
    assert name in skill.instructions
    declaration = types.FunctionDeclaration(name=name)
    assert tool_scoping.scope_declarations([declaration], []) == []
    call = types.FunctionCall(name="load_skill", args={"skill_name": skill.name})
    history = [types.Content(role="model", parts=[types.Part(function_call=call)])]
    families = tool_scoping.active_tool_families({}, history)
    assert tool_scoping.scope_declarations([declaration], families) == [declaration]


@pytest.mark.parametrize(
    ("pod", "private", "surface", "available"),
    [
        (False, False, "typed_chat", False),
        (True, False, "typed_chat", False),
        (True, True, "voice", False),
        (True, True, "scheduled_task", False),
        (True, True, None, False),
        (True, True, "typed_chat", True),
    ],
)
def test_discovery_matches_identity_read_surface(monkeypatch, pod, private, surface, available):
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: pod)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.private_pod_runtime", lambda: private)
    loader = tool_scoping.build_load_tools(typed_chat=surface == "typed_chat")
    context = SimpleNamespace(state={kyc.STATE_EXECUTION_SURFACE: surface})
    result = loader(["identity"], context)
    assert ("- identity:" in loader.__doc__) is available
    assert ("identity" in result["available"]) is available
    if available:
        assert result["tools"] == {"identity": ["read_identity_verification"]}
    else:
        assert result["status"] == "unavailable_here"
        assert not result["loaded"] and not result["tools"]
        assert "identity" not in tool_scoping.active_tool_families(context.state)


@pytest.fixture
def turn(monkeypatch):
    owner = "owner"
    token = "pod-session:local"
    reference = store_request_secret(token)
    context = SimpleNamespace(
        user_id=owner,
        state={
            kyc.STATE_USER_ID: owner,
            kyc.STATE_EXECUTION_SURFACE: "typed_chat",
            agent_tree.STATE_CONSENT_TOKEN: reference,
        },
    )
    runtime = SpecialistRuntime(owner, AsyncMock(), AsyncMock(), owner, AsyncMock())
    monkeypatch.setattr(kyc, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(kyc, "pod_owner_user_id", lambda: owner)
    response = Mock(status_code=200)
    client = Mock(spec=["get"])
    client.get.return_value = response
    monkeypatch.setattr(kyc, "get_pod_hub_client", lambda: client)
    try:
        with bind_specialist_runtime(runtime):
            yield context, runtime, client.get, response
    finally:
        consume_request_secret(reference)


@pytest.mark.asyncio
async def test_live_status_uses_only_signed_get_and_local_guidance(turn):
    context, runtime, get, response = turn
    response.json.return_value = {"status": "requires_input", "failure_code": "document_expired"}
    result = await kyc.read_identity_verification(context)
    runtime.admit_owner.assert_awaited_once_with("owner", "pod-session:local")
    get.assert_called_once_with("/api/one/identity-verification/status")
    assert result == {
        "status": "requires_input",
        "failure_code": "document_expired",
        "failure_category": "document",
        "user_summary": "The ID has expired.",
        "recovery_action": "Use a current, unexpired U.S. photo ID.",
        "retryable": True,
        "can_resume_existing_session": True,
    }
    response.json.return_value = {"status": "requires_input", "failure_code": "under_supported_age"}
    result = await kyc.read_identity_verification(context)
    assert result["retryable"] is result["can_resume_existing_session"] is False
    assert get.call_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["voice", "foreign", "literal", "expired", "revoked", "pod"])
async def test_no_read_without_active_owner(turn, monkeypatch, fault):
    context, runtime, get, _ = turn
    if fault == "voice":
        context.state[kyc.STATE_EXECUTION_SURFACE] = "voice"
    elif fault == "foreign":
        context.user_id = "other"
    elif fault == "literal":
        context.state[agent_tree.STATE_CONSENT_TOKEN] = "pod-session:local"
    elif fault == "expired":
        consume_request_secret(context.state[agent_tree.STATE_CONSENT_TOKEN])
    elif fault == "revoked":
        runtime.admit_owner.side_effect = PermissionError("private")
    else:
        monkeypatch.setattr(kyc, "pod_owner_user_id", lambda: "other")
    assert await kyc.read_identity_verification(context) == {"status": "blocked"}
    get.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        {"status": "verified"},
        {"status": "verified", "failure_code": None, "verifiedAt": "private"},
        {"status": "private", "failure_code": None},
        {"status": "verified", "failure_code": "document_expired"},
        {"status": "requires_input", "failure_code": "private"},
        {"status": "requires_input", "failure_code": {"raw": "private"}},
    ],
)
async def test_nonminimal_or_unknown_result_never_reaches_chat(turn, body):
    context, _, _, response = turn
    response.json.return_value = body
    assert await kyc.read_identity_verification(context) == {"status": "unavailable"}


@pytest.mark.asyncio
async def test_outage_and_mid_read_revocation_never_reveal_status(turn):
    context, runtime, get, response = turn
    get.side_effect = ConnectionError("private")
    assert await kyc.read_identity_verification(context) == {"status": "unavailable"}
    get.side_effect = None
    response.status_code = 503
    assert await kyc.read_identity_verification(context) == {"status": "unavailable"}
    response.json.assert_not_called()
    response.status_code = 200
    runtime.require_access.side_effect = PermissionError("private")
    assert await kyc.read_identity_verification(context) == {"status": "blocked"}
    response.json.assert_not_called()
