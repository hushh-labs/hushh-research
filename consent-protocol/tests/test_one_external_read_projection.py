from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event, EventActions
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    STATE_EXTERNAL_READ,
    STATE_EXTERNAL_READ_CONTINUATION,
    external_read_active,
)
from hushh_mcp.one_adk.external_read_projection import (
    durable_external_read_projection,
    redacted_read_receipt,
)
from hushh_mcp.one_adk.history_descriptors import _safe_agent_history_metadata
from hushh_mcp.one_adk.native_chat_output import A2UI_TOOL_NAME
from tests.helpers.chat_keys import static_chat_cipher


def _event(parts, *, author="one", invocation="read-turn"):
    return Event(author=author, invocation_id=invocation, content=types.Content(parts=parts))


def test_encrypted_roundtrip_redacts_tools_but_preserves_answers_and_continuation():
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_EXTERNAL_READ: "read-turn",
            STATE_EXTERNAL_READ_CONTINUATION: "read-turn",
            "other": 1,
        },
        events=[
            Event(author="user", invocation_id="read-turn"),
            _event([types.Part(text="USER REQUEST")], author="user"),
            _event(
                [
                    types.Part(
                        function_call=types.FunctionCall(
                            id="call", name="ask_email_agent", args={"request": "PRIVATE_QUERY"}
                        ),
                        thought_signature=b"\xff\x00\x81",
                    )
                ]
            ),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="call",
                            name="ask_email_agent",
                            response={
                                "text": "PRIVATE_TOOL_TEXT",
                                "structured": {
                                    "connector": "mail",
                                    "status": "ok",
                                    "sources": [
                                        {
                                            "source_ref": "mail:1",
                                            "kind": "metadata",
                                            "label": "PRIVATE_SUBJECT",
                                        }
                                    ],
                                    "metadata_only": True,
                                },
                            },
                        )
                    )
                ]
            ),
            _event(
                [types.Part(text="PRIVATE_REASONING", thought=True, thought_signature=b"opaque")]
            ),
            _event([types.Part(text="NORMAL ASSISTANT ANSWER")]),
        ],
    )
    session.events[2].actions = EventActions(state_delta={STATE_EXTERNAL_READ: "read-turn"})
    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(session)
    decoded = service._decode(
        {f"payload_{key}": value for key, value in encoded.items()},
        app_name=session.app_name,
        user_id=session.user_id,
        session_id=session.id,
    )
    durable = decoded.model_dump_json()
    assert "PRIVATE_" not in durable
    assert "USER REQUEST" in durable and "NORMAL ASSISTANT ANSWER" in durable
    assert STATE_EXECUTION_SURFACE not in durable and STATE_EXTERNAL_READ not in durable
    assert STATE_EXTERNAL_READ_CONTINUATION not in durable
    call = decoded.events[2].content.parts[0]
    assert call.function_call.name == "ask_email_agent" and call.function_call.id == "call"
    assert call.function_call.args == {} and call.thought_signature == b"\xff\x00\x81"
    response = decoded.events[3].content.parts[0].function_response
    assert response.id == "call" and response.response["content_redacted"] is True
    assert response.response["structured"]["sources"][0]["label"] == "Mail"
    assert decoded.events[4].content.parts[0].thought_signature == b"opaque"
    # The live SDK still sees the current result; only the durable copy changes.
    assert session.events[2].content.parts[0].function_call.args == {"request": "PRIVATE_QUERY"}
    assert session.state[STATE_EXTERNAL_READ] == "read-turn"


@pytest.mark.parametrize("offered", [None, "received", "SYNTHETIC_PRIVATE_LABEL"])
def test_encrypted_history_preserves_a2ui_receipt_without_visual_values(offered):
    live = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        events=[
            _event(
                [
                    types.Part(
                        function_call=types.FunctionCall(
                            id="visual-call",
                            name=A2UI_TOOL_NAME,
                            args={"a2ui_payload": "SYNTHETIC_PRIVATE_INPUT"},
                        )
                    )
                ],
            ),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="visual-call",
                            name=A2UI_TOOL_NAME,
                            response={
                                "status": "card_offered",
                                "validated_a2ui_json": [{"dataModel": "SYNTHETIC_PRIVATE_RESULT"}],
                                "financeHistoryReceipt": offered,
                            },
                        )
                    )
                ],
            ),
            _event([types.Part(text="Here is your portfolio view.")]),
        ],
    )
    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(live)
    restored = service._decode(
        {f"payload_{key}": value for key, value in encoded.items()},
        app_name=live.app_name,
        user_id=live.user_id,
        session_id=live.id,
    )

    assert "SYNTHETIC_PRIVATE_" in live.model_dump_json()
    assert "SYNTHETIC_PRIVATE_" not in restored.model_dump_json()
    call = restored.events[0].content.parts[0].function_call
    response = restored.events[1].content.parts[0].function_response
    assert call.id == response.id == "visual-call"
    assert call.args == {}
    expected: dict[str, str | bool] = {"content_redacted": True}
    metadata = _safe_agent_history_metadata(restored.events[1])
    if offered == "received":
        expected["financeHistoryReceipt"] = "received"
        assert metadata is not None
        assert metadata["structuredExperience"] == {
            "activityType": "one.native_finance_receipt.v1",
            "content": {"type": "one.native_finance_receipt.v1", "offer": "received"},
        }
    else:
        assert metadata is None
    assert response.response == expected
    assert restored.events[2].content.parts[0].text == "Here is your portfolio view."


def test_mail_offer_restores_only_inside_owner_encrypted_session():
    key = "hussh:mail_read_offer"
    offer = {
        "owner_id": "owner",
        "conversation_id": "thread",
        "account": "private-account",
        "mailbox": "inbox",
        "message_ids": ["private-provider-id"],
        "created_at_ms": 1_800_000_000_000,
        "selected_ordinal": None,
    }
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={key: offer},
        events=[
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="call",
                            name="ask_email_agent",
                            response={"structured": {"connector": "mail", "status": "ok"}},
                        )
                    )
                ]
            )
        ],
    )
    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(session)
    assert "private-provider-id" not in str(encoded)
    decoded = service._decode(
        {f"payload_{key}": value for key, value in encoded.items()},
        app_name=session.app_name,
        user_id=session.user_id,
        session_id=session.id,
    )
    assert decoded.state[key] == offer
    assert "private-provider-id" not in str(
        decoded.events[0].content.parts[0].function_response.response
    )


@pytest.mark.parametrize(
    "payload", [None, [], {"structured": {"connector": "mail", "extra": "PRIVATE"}}]
)
def test_malformed_receipts_are_replaced_not_copied(payload):
    assert redacted_read_receipt(payload) == {"content_redacted": True}


def test_unrelated_sessions_and_events_are_preserved():
    session = Session(id="thread", app_name="one", user_id="owner", events=[Event(author="one")])
    assert durable_external_read_projection(session) is session


def _mixed_browser_portfolio_history():
    from hushh_mcp.one_adk.portfolio_context_contract import (
        PORTFOLIO_CONTEXT_TOOL,
        STATE_PORTFOLIO_CONTEXT_PRIVATE,
    )
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_PRIVATE

    binding = {
        "owner_id": "owner",
        "pod_id": "pod",
        "incarnation": "epoch",
        "task_id": "browser_" + "a" * 32,
        "environment": "development",
        "expires_at": 2000,
    }
    call = types.FunctionCall(
        id="adk-browser-call", name="start_browser_task", args={"goal": "PRIVATE_ARG"}
    )
    response = types.FunctionResponse(
        id=call.id,
        name=call.name,
        response={
            "status": "accepted",
            "binding": {**binding, "grant": "PRIVATE_TOKEN"},
            "password": "PRIVATE_PASS",
            "url": "https://private.example",
        },
    )
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={
            STATE_RECEIPT_PRIVATE: ["read-turn"],
            STATE_PORTFOLIO_CONTEXT_PRIVATE: ["read-turn"],
        },
        events=[
            _event([types.Part(function_call=call)]),
            _event([types.Part(function_response=response)]),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="portfolio-call",
                            name=PORTFOLIO_CONTEXT_TOOL,
                            response={"holdings": "PRIVATE_PORTFOLIO"},
                        )
                    )
                ]
            ),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="other-call", name="other_tool", response={"result": "PRIVATE_OTHER"}
                        )
                    )
                ]
            ),
        ],
    )
    return session, binding


def test_private_portfolio_turn_preserves_only_correlated_browser_creation_for_static_history():
    from hushh_mcp.one_adk.browser_activity_history import (
        accepted_browser_creations,
        restored_browser_activity,
    )
    from hushh_mcp.services.pod_browser.activity_receipt import activity_receipt
    from hushh_mcp.services.pod_browser.task_contracts import BrowserCapability, BrowserTaskSnapshot

    session, binding = _mixed_browser_portfolio_history()
    service = EncryptedAdkSessionService(static_chat_cipher())
    decoded = session
    for persistence in range(3):
        encoded = service._encode(decoded)
        decoded = service._decode(
            {f"payload_{key}": value for key, value in encoded.items()},
            app_name=session.app_name,
            user_id=session.user_id,
            session_id=session.id,
        )
        if persistence == 0:
            decoded.events.append(
                _event(
                    [types.Part(text="Ordinary next request")],
                    author="user",
                    invocation="later-turn",
                )
            )
    safe_binding = {key: binding[key] for key in ("owner_id", "pod_id", "incarnation", "task_id")}
    assert decoded.events[1].content.parts[0].function_response.response == {
        "status": "accepted",
        "binding": safe_binding,
    }
    assert decoded.events[0].content.parts[0].function_call.args == {}
    assert decoded.events[2].content.parts[0].function_response.response == {
        "content_redacted": True
    }
    assert decoded.events[3].content.parts[0].function_response.response == {
        "content_redacted": True
    }
    assert (
        "PRIVATE_" not in decoded.model_dump_json()
        and "private.example" not in decoded.model_dump_json()
    )
    assert [
        (index, event.invocation_id, value)
        for index, event, value in accepted_browser_creations(decoded.events)
    ] == [(1, "read-turn", safe_binding)]
    receipt = activity_receipt(
        kind="browser_sign_in",
        state="completed",
        task_id=binding["task_id"],
        operation_id="signin_operation",
    )
    snapshot = BrowserTaskSnapshot(
        binding=binding,
        phase="completed",
        control_owner="stopped",
        control_epoch=2,
        next_sequence=2,
        revision=2,
        capability=BrowserCapability(available=False, code="BROWSER_DISABLED"),
        activity_receipt=receipt,
    )
    restored, anchors = restored_browser_activity(decoded.events, (snapshot,))
    assert restored == {"read-turn": [receipt]} and anchors == {"read-turn": 1}
    assert (
        session.events[1].content.parts[0].function_response.response["password"] == "PRIVATE_PASS"
    )


@pytest.mark.parametrize(
    "fault",
    [
        "foreign_agent",
        "foreign_call_author",
        "foreign_owner",
        "refused",
        "partial",
        "thought",
        "missing_call",
        "wrong_call",
        "missing_id",
        "malformed_binding",
        "empty_incarnation",
        "oversized_pod",
        "projected_extra_field",
    ],
)
@pytest.mark.parametrize("already_projected", [False, True])
def test_private_portfolio_turn_does_not_preserve_untrusted_browser_result(
    fault, already_projected
):
    from hushh_mcp.one_adk.browser_activity_history import accepted_browser_creations

    session, _ = _mixed_browser_portfolio_history()
    if already_projected:
        session = durable_external_read_projection(session)
    event = session.events[1]
    response = event.content.parts[0].function_response
    if fault == "foreign_agent":
        event.author = "finance"
    elif fault == "foreign_call_author":
        session.events[0].author = "finance"
    elif fault == "foreign_owner":
        response.response["binding"]["owner_id"] = "foreign"
    elif fault == "refused":
        response.response["status"] = "refused"
    elif fault == "partial":
        event.partial = True
    elif fault == "thought":
        event.content.parts[0].thought = True
    elif fault == "missing_call":
        session.events[0].content.parts = []
    elif fault == "wrong_call":
        response.id = "another-call"
    elif fault == "missing_id":
        response.id = None
    elif fault == "empty_incarnation":
        response.response["binding"]["incarnation"] = ""
    elif fault == "oversized_pod":
        response.response["binding"]["pod_id"] = "p" * 257
    elif fault == "projected_extra_field":
        response.response["binding"].pop("environment", None)
        response.response["binding"].pop("expires_at", None)
        response.response["binding"].pop("grant", None)
        response.response["private"] = "PRIVATE_EXTRA"
    else:
        response.response["binding"]["pod_id"] = []
    projected = durable_external_read_projection(session)
    assert projected.events[1].content.parts[0].function_response.response == {
        "content_redacted": True
    }
    assert accepted_browser_creations(projected.events) == []
    assert "PRIVATE_" not in projected.model_dump_json()


@pytest.mark.parametrize("in_state", [False, True])
def test_mcp_approval_reference_is_never_durable_even_in_event_only(in_state):
    key = "temp:hussh:mcp_approval"
    reference = "one_secret_ref:private-reference"
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={key: reference} if in_state else {},
        events=[Event(author="one", actions=EventActions(state_delta={key: reference}))],
    )
    projected = durable_external_read_projection(session)
    assert reference not in projected.model_dump_json()
    assert key not in projected.model_dump_json()
    assert session.events[0].actions.state_delta[key] == reference


def test_selected_gmail_reply_context_and_draft_body_are_not_durable():
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={
            "temp:hussh:gmail_information_request_context": "PRIVATE_SOURCE_EMAIL",
            "temp:hussh:gmail_information_request_workflow_id": "workflow-1",
        },
        events=[
            _event(
                [
                    types.Part(
                        function_call=types.FunctionCall(
                            id="call",
                            name="open_gmail_information_request_reply",
                            args={"body": "PRIVATE_DRAFT_BODY"},
                        )
                    )
                ],
                invocation="draft-turn",
            ),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="call",
                            name="open_gmail_information_request_reply",
                            response={"message": "PRIVATE_DRAFT_BODY"},
                        )
                    )
                ],
                invocation="draft-turn",
            ),
        ],
    )

    durable = durable_external_read_projection(session)

    assert "PRIVATE_" not in durable.model_dump_json()
    assert durable.events[0].content.parts[0].function_call.args == {}
    assert durable.events[1].content.parts[0].function_response.response == {
        "content_redacted": True
    }
    assert session.events[0].content.parts[0].function_call.args == {"body": "PRIVATE_DRAFT_BODY"}


async def test_compare_and_swap_retry_preserves_live_guard_without_persisting_it(monkeypatch):
    service = EncryptedAdkSessionService(static_chat_cipher())
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={STATE_EXTERNAL_READ: "read-turn", STATE_EXECUTION_SURFACE: "typed_chat"},
    )
    durable = Session(id="thread", app_name="one", user_id="owner", state={"concurrent": 1})
    service._set_revision(session, 1)
    service._set_revision(durable, 2)
    monkeypatch.setattr(
        service,
        "_execute",
        AsyncMock(
            side_effect=[
                SimpleNamespace(data=[]),
                SimpleNamespace(data=[{"revision": 3}]),
            ]
        ),
    )
    monkeypatch.setattr(service, "get_session", AsyncMock(return_value=durable))
    event = _event(
        [
            types.Part(
                function_response=types.FunctionResponse(
                    id="call", name="ask_email_agent", response={"text": "PRIVATE_RESULT"}
                )
            )
        ]
    )
    await service.append_event(session, event)
    assert external_read_active(SimpleNamespace(invocation_id="read-turn", state=session.state))
    assert session.state[STATE_EXECUTION_SURFACE] == "typed_chat"
    assert session.state["concurrent"] == 1
    for call in service._execute.call_args_list:
        encoded = call.args[1]
        decoded = service._decode(
            {f"payload_{key}": encoded[key] for key in ("ciphertext", "iv", "tag", "algorithm")},
            app_name="one",
            user_id="owner",
            session_id="thread",
        )
        assert STATE_EXTERNAL_READ not in decoded.state
        assert "PRIVATE_RESULT" not in decoded.model_dump_json()


async def test_history_exposes_receipt_once_on_final_answer_without_private_tool_payload(
    monkeypatch,
):
    from api.routes.one import agent_chat

    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        events=[
            _event([types.Part(text="User request")], author="user"),
            _event([types.Part(text="I will check.")]),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            name="ask_email_agent",
                            response={
                                "text": "PRIVATE_BODY",
                                "provider_subject": "PRIVATE_ID",
                                "structured": {
                                    "connector": "mail",
                                    "status": "ok",
                                    "metadata_only": True,
                                    "sources": [
                                        {
                                            "source_ref": "mail:1",
                                            "label": "PRIVATE_NAME",
                                            "kind": "metadata",
                                        }
                                    ],
                                },
                            },
                        )
                    )
                ]
            ),
            _event([types.Part(text="PRIVATE_REASONING", thought=True)]),
            _event([types.Part(text="Visible answer")]),
        ],
    )
    get_session = AsyncMock(return_value=session)
    monkeypatch.setattr(agent_chat, "_session_service", SimpleNamespace(get_session=get_session))
    result = await agent_chat.conversation_history("thread", limit=50, token={"user_id": "owner"})
    assert "PRIVATE_" not in str(result)
    assert len(result["messages"]) == 3
    assert result["messages"][0]["metadata"] is None and result["messages"][1]["metadata"] is None
    assert result["messages"][2]["metadata"]["specialist_read"]["sources"][0]["label"] == "Mail"
    get_session.assert_awaited_once_with(
        app_name=agent_chat.ONE_APP_NAME, user_id="owner", session_id="thread"
    )


def test_drive_current_evidence_state_is_ephemeral_even_without_read_events():
    from hushh_mcp.one_adk.external_read_boundary import STATE_DRIVE_READ_OUTCOME

    outcome = {"invocation": "current-turn", "outcome": "failed"}
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={STATE_DRIVE_READ_OUTCOME: outcome},
        events=[
            Event(
                author="one", actions=EventActions(state_delta={STATE_DRIVE_READ_OUTCOME: outcome})
            )
        ],
    )
    projected = durable_external_read_projection(session)
    assert STATE_DRIVE_READ_OUTCOME not in projected.model_dump_json()
    assert session.state[STATE_DRIVE_READ_OUTCOME] == outcome


def test_invitation_read_and_client_review_keep_provider_details_out_of_durable_tool_state():
    directive_key = "hussh:pending_directive:calendar_invitations"
    session = Session(
        id="chat",
        app_name="one",
        user_id="owner",
        state={directive_key: {"eventId": "PRIVATE_PROVIDER_ID"}},
        events=[
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            name="calendar_invitations",
                            response={"events": [{"title": "PRIVATE_TITLE"}]},
                        )
                    )
                ]
            ),
            _event(
                [
                    types.Part(
                        function_call=types.FunctionCall(
                            name="open_calendar_invitation",
                            args={"ordinal": 1, "decision": "accepted"},
                        )
                    )
                ]
            ),
        ],
    )
    projected = durable_external_read_projection(session)
    assert directive_key not in projected.state
    assert "PRIVATE_" not in projected.model_dump_json()
    assert projected.events[1].content.parts[0].function_call.args == {}


def test_email_review_payload_is_ephemeral_but_final_answer_and_commit_locator_survive():
    key = "hussh:pending_directive:agent_email_specialist"
    private = {
        "payload": {
            "body": "PRIVATE_REVIEW_ONLY_DRAFT",
            "fact_markdown": "PRIVATE_REVIEW_ONLY_FACT",
        }
    }
    locator = {
        "request_id": "opaque-request",
        "digest": "opaque-digest",
        "receipt_ref": "opaque-receipt",
    }
    final = _event([types.Part(text="Complete visible Email answer.")])
    final.custom_metadata = {"kind": "one_delegated_email_answer_v1"}
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        state={key: private, "hussh:email_memory_pending": locator},
        events=[final, Event(author="one", actions=EventActions(state_delta={key: private}))],
    )
    projected = durable_external_read_projection(session)
    assert "PRIVATE_REVIEW_ONLY" not in projected.model_dump_json()
    assert projected.events[0].content.parts[0].text == "Complete visible Email answer."
    assert projected.state["hussh:email_memory_pending"] == locator
    assert "PRIVATE_REVIEW_ONLY_DRAFT" in session.model_dump_json()


def test_calendar_history_restores_read_locator_without_executable_review():
    from hushh_mcp.one_adk.history_projection import project_conversation_history

    locator = {
        "accountId": "default",
        "timeZone": "UTC",
        "startAt": "2030-01-01T00:00:00Z",
        "endAt": "2030-02-01T00:00:00Z",
    }
    card = "1893456000." + "c" * 24
    turn = _event(
        [
            types.Part(
                function_response=types.FunctionResponse(
                    name="calendar_invitations", response={"events": [{"title": "PRIVATE_TITLE"}]}
                )
            )
        ]
    )
    turn.actions.state_delta["hussh:pending_directive:calendar_invitations"] = {
        "payload": {
            **locator,
            "review": {"card": card, "rows": [{"proof": "PRIVATE_SIGNATURE"}]},
            "accountEmail": "PRIVATE_ACCOUNT",
        }
    }
    reply = _event([types.Part(text="Four series.")])
    session = Session(id="chat", user_id="owner", app_name="one", events=[turn, reply])
    safe = durable_external_read_projection(session)
    assert "PRIVATE_" not in safe.model_dump_json()
    history = project_conversation_history(
        safe.events, "chat", 5, project_event=lambda e: (e.content.parts[0].text or "", None)
    )
    assert history["messages"][-1]["metadata"]["calendarReplyLookup"] == {**locator, "card": card}


@pytest.mark.parametrize(
    "name",
    [
        "list_recent_messages",
        "read_message_thread",
        "list_circle_messages",
        "files",
        "google_search",
        "finance",
        "get_ticker_news",
    ],
)
def test_text_the_owner_did_not_write_is_not_kept_for_later_turns(name):
    """The limits on a read end with the turn, so the text it covered must not come back."""
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        events=[
            _event([types.Part(text="Any new messages?")], author="user"),
            _event(
                [
                    types.Part(
                        function_call=types.FunctionCall(
                            id="call", name=name, args={"thread_id_or_person": "PRIVATE_NAME"}
                        )
                    )
                ]
            ),
            _event(
                [
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="call",
                            name=name,
                            response={"status": "ok", "messages": [{"content": "PRIVATE_TEXT"}]},
                        )
                    )
                ]
            ),
            _event([types.Part(text="Sam said hello.")]),
        ],
    )
    saved = durable_external_read_projection(session)
    assert "PRIVATE_" not in saved.model_dump_json()
    result = saved.events[2].content.parts[0].function_response
    assert (result.id, result.name) == ("call", name)
    assert result.response["status"] == "ok" and result.response["content_redacted"] is True
    assert saved.events[3].content.parts[0].text == "Sam said hello."
    # Only the saved copy changes. The turn that read the messages still answers from them.
    assert "PRIVATE_TEXT" in session.model_dump_json()
