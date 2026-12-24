"""A saved chat or connector problem must not end a message before One can reply.

Runs the real sign-in, storage, encryption, agent and reply stream. Only the model
is replaced.
"""

from __future__ import annotations

import asyncio

import pytest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from hushh_mcp.one_adk import mcp_turn_scope, pod_custody_mcp, text_runtime
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.one_adk.turn_warmup import _WarmupLlm
from hushh_mcp.services import pod_connector_credentials as store

# The pod app fixtures; pytest finds them by name in this module.
from tests.test_pod_session_routes import (  # noqa: F401
    Subject,
    _admit,
    hub_key,
    pod,
    pod_environment,
)

KEY = "hck1." + (b"c" * 32).hex()
OTHER_KEY = "hck1." + (b"d" * 32).hex()


class _Model(_WarmupLlm):
    async def generate_content_async(self, llm_request, stream=False):
        self.calls += 1
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text="Here you go.")]),
            partial=False,
            turn_complete=True,
        )


@pytest.fixture
def chat(pod, monkeypatch):  # noqa: F811
    from api.routes.one import pod_turn

    model = _Model(model="gemini-4-hydrogen")
    monkeypatch.setattr(text_runtime, "_runtime_model", lambda **_: model)
    monkeypatch.setattr(pod_turn, "_resolve_runtime_mode", lambda *_, **__: "hussh_vertex")
    client = pod["client"]
    session = _admit(client, Subject("tdv_chat_app", "web"))

    def headers(key=KEY):
        return {"Authorization": f"Bearer {session['session']}", "X-Hussh-Chat-Key": key}

    def send(thread, *, main=False, key=KEY):
        return client.post(
            "/api/one/pod/agent-chat",
            headers=headers(key),
            json={
                "transport": "native-adk-v1",
                "threadId": thread,
                "runId": f"run-{thread}-{model.calls}",
                "message": "search for a phone",
                "forwardedProps": {
                    "mcpConfigurations": [],
                    **({"mainChat": True} if main else {}),
                },
            },
        ).text

    def roles():
        response = client.get("/api/one/pod/agent-chat/conversations/uid-1", headers=headers())
        return {row["id"]: row["is_main_chat"] for row in response.json()["conversations"]}

    def history(thread):
        return client.get(f"/api/one/pod/agent-chat/history/{thread}", headers=headers()).text

    send.roles = roles
    send.history = history
    return send


def _answered(body: str) -> bool:
    return "Here you go." in body and "event: done" in body and "event: error" not in body


def test_a_second_main_chat_still_gets_its_reply_and_only_one_main_remains(chat):
    assert _answered(chat("chat-main", main=True))
    assert _answered(chat("chat-second", main=True))
    assert _answered(chat("chat-second", main=True))
    # Subsequent mainChat=True turns with a fresh client UUID continue the canonical
    # Main thread instead of spawning an orphaned secondary chat.
    assert chat.roles() == {"chat-main": True}
    main_history = chat.history("chat-main")
    assert main_history.count("search for a phone") == 3
    assert main_history.count("Here you go.") == 3


def test_an_older_chat_this_key_cannot_open_does_not_block_a_new_one(chat):
    assert _answered(chat("chat-old", key=OTHER_KEY))
    assert _answered(chat("chat-new", main=True))
    # The old chat itself stays closed to this key.
    refused = chat("chat-old")
    assert "event: error" in refused and "Here you go." not in refused


def test_a_slow_history_load_does_not_expire_the_turns_connectors(chat, monkeypatch):
    real = mcp_turn_scope.store_request_secret
    monkeypatch.setattr(
        mcp_turn_scope, "store_request_secret", lambda value, **_: real(value, ttl_seconds=1)
    )
    prepare = PodChatContext._prepare_text_head

    async def slow(self, *args, **kwargs):
        await asyncio.sleep(1.2)
        return await prepare(self, *args, **kwargs)

    monkeypatch.setattr(PodChatContext, "_prepare_text_head", slow)
    assert _answered(chat("chat-slow"))


def _device(connector_id: str = "custom_" + "a" * 32) -> dict:
    return {"connectorId": connector_id}


async def test_unreadable_logins_leave_connectors_out_instead_of_ending_the_chat(monkeypatch):
    attempts = []

    async def load(log=None, **_):
        attempts.append(log)

    monkeypatch.setattr(store, "_LOAD_FAILED", True)
    monkeypatch.setattr(store, "load_connector_credentials", load)
    assert await pod_custody_mcp.private_turn_connectors([_device()]) == ([], {})
    assert len(attempts) == 1


async def test_readable_logins_keep_device_connectors_and_refuse_a_claimed_one(monkeypatch):
    claimed = _device(pod_custody_mcp.custody_connector_id("mcp_stripe"))

    async def none_held():
        return []

    monkeypatch.setattr(store, "_LOAD_FAILED", False)
    monkeypatch.setattr(store, "known_connector_ids", lambda: ("mcp_stripe",))
    monkeypatch.setattr(pod_custody_mcp, "custody_configurations", none_held)
    records, admissions = await pod_custody_mcp.private_turn_connectors([_device(), claimed])
    assert records == [_device()] and admissions == {}


async def test_a_login_that_changes_during_start_is_left_out_alone(monkeypatch):
    changed = _device(pod_custody_mcp.custody_connector_id("mcp_stripe"))

    async def minted():
        return [changed]

    monkeypatch.setattr(store, "_LOAD_FAILED", False)
    monkeypatch.setattr(store, "known_connector_ids", lambda: ("mcp_stripe",))
    monkeypatch.setattr(store, "held_connector_ids", lambda: ())
    monkeypatch.setattr(pod_custody_mcp, "custody_configurations", minted)
    records, admissions = await pod_custody_mcp.private_turn_connectors([_device()])
    assert records == [_device()] and admissions == {}
