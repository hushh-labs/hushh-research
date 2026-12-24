"""Receipt native client-tool roundtrip through production encrypted projection."""

from __future__ import annotations

import json
import os
import time
import uuid

os.environ.setdefault("TESTING", "true")
os.environ.setdefault("DB_OFFLINE", "1")
os.environ.setdefault("GOOGLE_CLOUD_PROJECT", "hushh-ci-test")
os.environ.setdefault("APP_SIGNING_KEY", "test_secret_key_for_ci_only_32chars_min")
os.environ.setdefault("VAULT_DATA_KEY", "0" * 64)

import pytest
from ag_ui.core import RunAgentInput, Tool, ToolMessage, UserMessage
from ag_ui_adk import ADKAgent, AGUIToolset
from ag_ui_adk.session_manager import SessionManager
from google.adk.agents import LlmAgent
from google.adk.apps import App, ResumabilityConfig
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.sessions import Session
from google.adk.sessions.base_session_service import BaseSessionService, ListSessionsResponse
from google.genai import types

from hushh_mcp.one_adk.account_context_contract import (
    ACCOUNT_CONTEXT_DESCRIPTION,
    ACCOUNT_CONTEXT_PARAMETERS,
    ACCOUNT_CONTEXT_TOOL,
    PRIVATE_ACCOUNT_ANSWER,
    STATE_ACCOUNT_CONTEXT_ENABLED,
)
from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.portfolio_context_contract import (
    PORTFOLIO_CONTEXT_DESCRIPTION,
    PORTFOLIO_CONTEXT_TOOL,
    PRIVATE_PORTFOLIO_ANSWER,
    STATE_PORTFOLIO_CONTEXT_ENABLED,
    portfolio_context_parameters,
)
from hushh_mcp.one_adk.receipt_client_tools import (
    PRIVATE_RECEIPT_ANSWER,
    STATE_RECEIPT_PENDING,
    STATE_RECEIPT_PRIVATE,
    STATE_RECEIPT_RESULT,
    admit_receipt_result,
    before_receipt_tool,
    read_receipt_continuation_session,
    receipt_after_model,
    receipt_before_model,
    receipt_tool_declaration,
)
from tests.helpers.chat_keys import static_chat_cipher

NAME = "receipt_spending"
OWNER = "synthetic-owner"
THREAD = "synthetic-thread"
APP = "receiptprobe"
QUERY = {
    "from_date": "2026-01-01",
    "to_date": "2027-01-01",
    "timezone": "UTC",
    "group_by": "merchant",
    "limit": 10,
}
PRIVATE_LABEL = "SYNTHETIC_PRIVATE_MERCHANT"
PRIVATE_ANSWER = "SYNTHETIC_PRIVATE_RECEIPT_ANSWER 7.00"
ORDINARY_ANSWER = "SYNTHETIC_ORDINARY_ANSWER"
RESULT = {
    "schema": "receipt_analysis.v1",
    "operation": NAME,
    "requested_range": {
        "from": QUERY["from_date"],
        "to": QUERY["to_date"],
        "end_exclusive": True,
        "timezone": "UTC",
    },
    "source_freshness": "2026-10-13T00:00:00Z",
    "snapshot_revision": 1,
    "canonical_transaction_count": 1,
    "matched_count": 1,
    "included_count": 1,
    "coverage": {
        "partial": False,
        "truncated": False,
        "source_count": 1,
        "window_from": "2026-01-01",
        "window_to": "2026-12-31",
        "source": "gmail_live",
        "undated_count": 0,
        "excluded_from_paid_count": 0,
    },
    "truncated": False,
    "dedupe_policy": "Mail canonical groups",
    "refund_handling": {
        "record_count": 0,
        "amount": None,
        "net": None,
        "policy": "Verified refund allocation unavailable",
    },
    "cancellation_handling": "Excluded unpaid records",
    "limitations": ["Observed Mail receipts only"],
    "status": "ok",
    "group_by": "merchant",
    "currency_totals": [
        {
            "currency": "USD",
            "paid_amount": "7.00",
            "paid_transaction_count": 1,
            "refund_amount": None,
            "net_amount": "7.00",
        }
    ],
    "results": [
        {
            "label": PRIVATE_LABEL,
            "currency": "USD",
            "paid_amount": "7.00",
            "paid_transaction_count": 1,
            "rank": 1,
            "refund_amount": None,
            "net_amount": "7.00",
        }
    ],
}
ACCOUNT_QUERY = {"section": "identity"}
ACCOUNT_RESULT = {
    "status": "ok",
    "source": "committed_account_identity",
    "identity": {
        "display_name": "SYNTHETIC_PRIVATE_MERCHANT",
        "masked_email": "***@example.test",
        "masked_phone": "••• 4826",
        "email_verified": True,
        "phone_verified": None,
        "has_photo": False,
        "last_synced_at": "2026-11-24T06:00:00Z",
    },
}
PORTFOLIO_QUERY = {"section": "holdings", "source": "last_card", "ticker": "AAPL"}
PORTFOLIO_RESULT = {
    "status": "ok",
    "source": "statement",
    "selection": "last_card",
    "date_kind": "statement_end",
    "as_of": "2026-10-13",
    "currency": "USD",
    "holdings": {
        "positions": [
            {
                "ticker": "AAPL",
                "name": PRIVATE_LABEL,
                "currency": "USD",
                "market_value": 7.0,
            }
        ],
        "total_count": 2,
        "matched_count": 1,
    },
}


class SealedReadbackService(BaseSessionService):
    """Use the production encrypted projection, with no database or live aliases.

    Every get decrypts a fresh Session. This deliberately reproduces the storage
    boundary that InMemorySessionService misses: deferred ToolContext mutations
    do not persist until an event is appended and sealed.
    """

    def __init__(self):
        self.rows = {}
        self.codec = EncryptedAdkSessionService(static_chat_cipher())

    @staticmethod
    def key(session):
        return session.app_name, session.user_id, session.id

    def save(self, session):
        self.rows[self.key(session)] = {
            f"payload_{key}": value for key, value in self.codec._encode(session).items()
        }

    async def create_session(self, *, app_name, user_id, state=None, session_id=None):
        session = Session(
            app_name=app_name,
            user_id=user_id,
            id=session_id or str(uuid.uuid4()),
            state=state or {},
        )
        self.save(session)
        return session

    async def get_session(self, *, app_name, user_id, session_id, config=None):
        row = self.rows.get((app_name, user_id, session_id))
        return (
            self.codec._decode(row, app_name=app_name, user_id=user_id, session_id=session_id)
            if row
            else None
        )

    async def list_sessions(self, *, app_name, user_id=None):
        return ListSessionsResponse(sessions=[])

    async def delete_session(self, *, app_name, user_id, session_id):
        self.rows.pop((app_name, user_id, session_id), None)

    async def append_event(self, session, event):
        appended = await super().append_event(session, event)
        if not event.partial:
            self.save(session)
        return appended


class NoSweepSessionManager(SessionManager):
    def _start_cleanup_task(self):
        return None


class StubReceiptModel(BaseLlm):
    calls: int = 0
    operation: str = NAME
    query: dict = QUERY
    streamed_function_call: bool = False
    observations: list[dict] = []

    async def generate_content_async(self, llm_request, stream=False):
        self.calls += 1
        prompt = json.dumps(
            [content.model_dump(mode="json", exclude_none=True) for content in llm_request.contents]
        )
        self.observations.append(
            {
                "private_label_seen": PRIVATE_LABEL in prompt,
                "private_answer_seen": PRIVATE_ANSWER in prompt,
            }
        )
        if self.calls == 1:
            assert PRIVATE_LABEL not in prompt
            if self.streamed_function_call:
                yield LlmResponse(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name=self.operation, args=self.query
                                )
                            )
                        ],
                    ),
                    partial=True,
                    turn_complete=False,
                )
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(name=self.operation, args=self.query)
                        )
                    ],
                ),
                partial=False,
                turn_complete=True,
            )
        elif self.calls == 2:
            assert PRIVATE_LABEL in prompt, "The authorized result must reach this model request"
            assert (
                "7.00"
                if self.operation == NAME
                else "email_verified"
                if self.operation == ACCOUNT_CONTEXT_TOOL
                else "market_value"
            ) in prompt
            if self.query.get("detail") == "expanded":
                result_text = llm_request.contents[-1].parts[0].text
                assert "HOLD52" in result_text and '"investment_rows": 52' in result_text
            config = llm_request.config.tool_config.function_calling_config
            assert str(config.mode).endswith("NONE")
            yield LlmResponse(
                content=types.Content(role="model", parts=[types.Part(text=PRIVATE_ANSWER)]),
                partial=False,
                turn_complete=True,
            )
        else:
            assert "HOLD52" not in prompt
            assert PRIVATE_LABEL not in prompt, "Later ordinary turn must not replay raw tool data"
            if self.operation != PORTFOLIO_CONTEXT_TOOL:
                assert PRIVATE_ANSWER not in prompt, (
                    "Later ordinary turn must not replay receipt detail"
                )
            yield LlmResponse(
                content=types.Content(role="model", parts=[types.Part(text=ORDINARY_ANSWER)]),
                partial=False,
                turn_complete=True,
            )


def state(**extra):
    return {
        "hussh:user_id": OWNER,
        "hussh:consent_token": "synthetic-owner-ref",
        "hussh:conversation_id": THREAD,
        "hussh:timezone": "UTC",
        **extra,
    }


def run_input(run_id, messages, *, operation=NAME, **extra_state):
    tools = [Tool(**receipt_tool_declaration(NAME))]
    if operation == PORTFOLIO_CONTEXT_TOOL:
        version = extra_state.setdefault(STATE_PORTFOLIO_CONTEXT_ENABLED, 1)
        tools = [
            Tool(
                name=operation,
                description=PORTFOLIO_CONTEXT_DESCRIPTION,
                parameters=portfolio_context_parameters(version),
            )
        ]
    if operation == ACCOUNT_CONTEXT_TOOL:
        tools = [
            Tool(
                name=operation,
                description=ACCOUNT_CONTEXT_DESCRIPTION,
                parameters=ACCOUNT_CONTEXT_PARAMETERS,
            )
        ]
        extra_state[STATE_ACCOUNT_CONTEXT_ENABLED] = True
    return RunAgentInput(
        thread_id=THREAD,
        run_id=run_id,
        state=state(**extra_state),
        messages=messages,
        tools=tools,
        context=[],
        forwarded_props={},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "streamed_function_call", "same_worker", "expanded"),
    [
        (NAME, False, False, False),
        (NAME, True, False, False),
        (NAME, False, True, False),
        (NAME, True, True, False),
        (PORTFOLIO_CONTEXT_TOOL, True, False, False),
        (PORTFOLIO_CONTEXT_TOOL, True, False, True),
        (ACCOUNT_CONTEXT_TOOL, True, False, False),
        (ACCOUNT_CONTEXT_TOOL, False, True, False),
    ],
)
async def test_native_receipt_result_current_turn_only_and_encrypted_reload(
    operation, streamed_function_call, same_worker, expanded
):
    portfolio = operation == PORTFOLIO_CONTEXT_TOOL
    account = operation == ACCOUNT_CONTEXT_TOOL
    query, result = (
        (ACCOUNT_QUERY, ACCOUNT_RESULT)
        if account
        else (PORTFOLIO_QUERY, PORTFOLIO_RESULT)
        if portfolio
        else (QUERY, RESULT)
    )
    portfolio_state = {STATE_PORTFOLIO_CONTEXT_ENABLED: 2} if expanded else {}
    if expanded:
        query = {"section": "holdings", "source": "active", "detail": "expanded"}
        base_position = PORTFOLIO_RESULT["holdings"]["positions"][0]
        result = {
            **PORTFOLIO_RESULT,
            "selection": "active",
            "holdings": {
                "positions": [base_position]
                + [{**base_position, "ticker": f"HOLD{index}"} for index in range(2, 53)],
                "total_count": 52,
                "matched_count": 52,
                "investment_rows": 52,
                "unique_tickers": 52,
            },
        }
    store = SealedReadbackService()
    model = StubReceiptModel(
        model="synthetic-receipt-probe",
        streamed_function_call=streamed_function_call,
        operation=operation,
        query=query,
    )

    def gate(tool, args, tool_context):
        return before_receipt_tool(tool, args, tool_context)

    root = LlmAgent(
        name="one",
        model=model,
        tools=[AGUIToolset(tool_filter=[operation])],
        before_tool_callback=gate,
        before_model_callback=receipt_before_model,
        after_model_callback=receipt_after_model,
    )
    app = App(name=APP, root_agent=root, resumability_config=ResumabilityConfig(is_resumable=True))
    manager = NoSweepSessionManager(session_service=store, use_thread_id_as_session_id=True)
    agent = ADKAgent.from_app(
        app,
        user_id=OWNER,
        session_manager=manager,
        use_in_memory_services=True,
        use_thread_id_as_session_id=True,
        emit_messages_snapshot=True,
    )
    user = UserMessage(
        id="synthetic-user-1",
        role="user",
        content="How much Apple was in those holdings?"
        if portfolio
        else "Show spending by merchant",
    )
    initial_events = [
        event
        async for event in agent.run(
            run_input("synthetic-run-1", [user], operation=operation, **portfolio_state)
        )
    ]
    assert not any(str(event.type).endswith("RUN_ERROR") for event in initial_events)
    calls = [event for event in initial_events if str(event.type).endswith("TOOL_CALL_END")]
    assert len(calls) == 1
    call_id = calls[0].tool_call_id
    loads = 0

    async def read_sealed():
        nonlocal loads
        loads += 1
        return await store.get_session(app_name=APP, user_id=OWNER, session_id=THREAD)

    started = time.perf_counter()
    saved = await read_receipt_continuation_session(
        agent if same_worker else None,
        read_sealed,
        owner_id=OWNER,
        conversation_id=THREAD,
        results=[
            {"toolCallId": call_id, "toolName": operation, "request": query, "result": result}
        ],
    )
    elapsed = time.perf_counter() - started
    print(
        f"settling same_worker={same_worker} streamed={streamed_function_call} loads={loads} elapsed_ms={elapsed * 1000:.2f}"
    )
    assert 1 <= loads <= 20
    assert elapsed < 2.5
    assert call_id in saved.state["pending_tool_calls"]
    actual_call_id = saved.state.get("lro_tool_call_id_remap", {}).get(call_id, call_id)
    assert saved.state[STATE_RECEIPT_PENDING][actual_call_id]["operation"] == operation
    assert model.calls == 1
    saved_calls = [
        part.function_call
        for event in saved.events
        if event.content
        for part in event.content.parts or []
        if part.function_call
    ]
    assert saved_calls and saved_calls[0].args == {}, "Receipt query args are not durable"

    wire = ToolMessage(
        id="synthetic-tool-result",
        role="tool",
        tool_call_id=call_id,
        content=json.dumps(
            {"schema": "receipt_result.v1", "operation": operation, "ephemeral_result": True}
        ),
    )
    assert PRIVATE_LABEL not in wire.content and "7.00" not in wire.content
    forwarded = {
        "receiptToolResults": [
            {"toolCallId": call_id, "toolName": operation, "request": query, "result": result}
        ]
    }
    reference = admit_receipt_result(
        forwarded, owner_id=OWNER, conversation_id=THREAD, session=saved, messages=[user, wire]
    )
    assert "receiptToolResults" not in forwarded
    assistant = {
        "id": "synthetic-assistant-call",
        "role": "assistant",
        "toolCalls": [
            {
                "id": call_id,
                "type": "function",
                "function": {"name": operation, "arguments": json.dumps(query)},
            }
        ],
    }
    continuation_events = [
        event
        async for event in agent.run(
            run_input(
                "synthetic-run-2",
                [user, assistant, wire],
                operation=operation,
                **portfolio_state,
                **{STATE_RECEIPT_RESULT: reference},
            )
        )
    ]
    assert not any(str(event.type).endswith("RUN_ERROR") for event in continuation_events)
    live_text = "".join(
        event.delta
        for event in continuation_events
        if hasattr(event, "delta") and isinstance(event.delta, str)
    )
    assert PRIVATE_ANSWER in live_text, "The active authorized turn should display its answer"
    assert model.calls == 2 and model.observations[1]["private_label_seen"]
    restored = await store.get_session(app_name=APP, user_id=OWNER, session_id=THREAD)
    restored_json = restored.model_dump_json()

    def string_values(value):
        if isinstance(value, str):
            yield value
        elif isinstance(value, dict):
            for child in value.values():
                yield from string_values(child)
        elif isinstance(value, list):
            for child in value:
                yield from string_values(child)

    # Money is a decimal string in this contract. Searching serialized JSON
    # also matches innocent numeric timestamps ending in e.g. 1997.001327.
    assert PRIVATE_LABEL not in restored_json
    if portfolio:
        # Private Pod sessions encrypt history under the owner's key; finished
        # portfolio answers persist across reload while raw tool payloads remain redacted.
        assert PRIVATE_ANSWER in restored_json
        assert PRIVATE_PORTFOLIO_ANSWER not in restored_json
        # Raw tool payloads stay redacted even though the owner-encrypted answer persists.
        for ev in restored.events:
            for part in getattr(getattr(ev, "content", None), "parts", None) or []:
                if getattr(part, "function_call", None):
                    assert PRIVATE_LABEL not in json.dumps(part.function_call.args or {})
                if getattr(part, "function_response", None):
                    assert PRIVATE_LABEL not in json.dumps(part.function_response.response or {})
    else:
        assert PRIVATE_ANSWER not in restored_json and not any(
            "7.00" in text for text in string_values(json.loads(restored_json))
        )
        assert (PRIVATE_ACCOUNT_ANSWER if account else PRIVATE_RECEIPT_ANSWER) in restored_json
    assert restored.state[STATE_RECEIPT_PRIVATE]
    assert STATE_RECEIPT_RESULT not in restored_json and reference not in restored_json
    assert "HOLD52" not in restored_json

    ordinary = UserMessage(id="synthetic-user-ordinary", role="user", content="Say hello")
    ordinary_events = [event async for event in agent.run(run_input("synthetic-run-3", [ordinary]))]
    assert not any(str(event.type).endswith("RUN_ERROR") for event in ordinary_events)
    control = await store.get_session(app_name=APP, user_id=OWNER, session_id=THREAD)
    control_json = control.model_dump_json()
    assert ORDINARY_ANSWER in control_json, "Unrelated assistant answers remain durable"
    assert PRIVATE_LABEL not in control_json
    if portfolio:
        assert PRIVATE_ANSWER in control_json
    else:
        assert PRIVATE_ANSWER not in control_json and not any(
            "7.00" in text for text in string_values(json.loads(control_json))
        )
    assert model.calls == 3


@pytest.mark.parametrize(
    "mutation",
    [
        lambda result: result.update(body="RAW_BODY"),
        lambda result: result["results"][0].update(subject="RAW_SUBJECT"),
        lambda result: result["results"][0].update(label="billing@example.com"),
        lambda result: result["results"][0].update(label={"subject": "RAW_SUBJECT"}),
        lambda result: result.update(source_freshness={"body": "RAW_BODY"}),
        lambda result: result.update(limitations=[{"sender": "RAW_SENDER"}]),
        lambda result: result["refund_handling"].update(policy={"body": "RAW_BODY"}),
        lambda result: result["results"][0].update(paid_amount=7.0),
        lambda result: result["refund_handling"].update(amount="7.00"),
        lambda result: result["currency_totals"][0].update(currency=["USD"]),
        lambda result: result["currency_totals"][0].update(net_amount="6.00"),
        lambda result: result["currency_totals"][0].update(paid_transaction_count=2),
    ],
)
def test_result_envelope_rejects_raw_fields_and_unsupported_evidence(mutation):
    import copy

    from hushh_mcp.one_adk.receipt_client_tools import validate_result

    result = copy.deepcopy(RESULT)
    mutation(result)
    with pytest.raises(ValueError):
        validate_result(NAME, QUERY, result)


async def test_owner_gate_and_consumed_pending_bindings():
    from types import SimpleNamespace

    from hushh_mcp.one_adk.request_secrets import store_request_secret

    context = SimpleNamespace(state={}, function_call_id="call")
    assert (
        before_receipt_tool(SimpleNamespace(name=NAME), QUERY, context)["code"] == "vault_required"
    )
    context.state = state()
    context.invocation_id = "resumed"
    context.state[STATE_RECEIPT_PENDING] = {str(i): {"operation": NAME} for i in range(4)}
    context.state[STATE_RECEIPT_RESULT] = store_request_secret(
        json.dumps(
            {
                "owner": OWNER,
                "conversation": THREAD,
                "results": [
                    {"call_id": str(i), "operation": NAME, "result": RESULT} for i in range(4)
                ],
            }
        ),
        ttl_seconds=60,
    )
    request = SimpleNamespace(contents=[], config=types.GenerateContentConfig())
    receipt_before_model(context, request)
    assert context.state[STATE_RECEIPT_PENDING] == {}
    assert PRIVATE_LABEL in request.contents[-1].parts[0].text
    receipt_after_model(
        context,
        LlmResponse(content=types.Content(parts=[types.Part(text="answer")]), partial=False),
    )
    assert context.state[STATE_RECEIPT_RESULT] == ""


def test_private_receipt_result_cannot_escape_through_another_tool():
    from types import SimpleNamespace

    from google.adk.events import Event

    from hushh_mcp.one_adk.agent_tree import _before_one_tool
    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection

    context = SimpleNamespace(
        state={STATE_RECEIPT_PRIVATE: ["receipt-results"]}, invocation_id="receipt-results"
    )
    assert (
        _before_one_tool(SimpleNamespace(name="unrelated_tool"), {"query": PRIVATE_LABEL}, context)[
            "code"
        ]
        == "receipt_result_turn_is_read_only"
    )
    session = Session(
        id=THREAD,
        user_id=OWNER,
        app_name=APP,
        state=context.state,
        events=[
            Event(
                author="one",
                invocation_id="receipt-request",
                content=types.Content(
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(name=NAME, id="request", args=QUERY)
                        ),
                        types.Part(
                            function_response=types.FunctionResponse(
                                name="ordinary_tool", response={"value": ORDINARY_ANSWER}
                            )
                        ),
                    ]
                ),
            ),
            Event(
                author="one",
                invocation_id="receipt-results",
                content=types.Content(
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="unrelated_tool", args={"query": PRIVATE_LABEL}
                            )
                        ),
                        types.Part(
                            function_response=types.FunctionResponse(
                                name="unrelated_tool", response={"value": PRIVATE_LABEL}
                            )
                        ),
                    ]
                ),
            ),
        ],
    )
    assert PRIVATE_LABEL in session.model_dump_json(), "Negative control contains the detail"
    projected = durable_external_read_projection(session).model_dump_json()
    assert PRIVATE_LABEL not in projected
    assert ORDINARY_ANSWER in projected, "Earlier governed tool history remains intact"


def test_validate_result_admits_iso4217_and_three_decimal_and_rejects_bogus_currencies():
    import copy

    from hushh_mcp.one_adk.receipt_client_tools import validate_result

    multi = copy.deepcopy(RESULT)
    multi["canonical_transaction_count"] = 3
    multi["matched_count"] = 3
    multi["included_count"] = 3
    multi["currency_totals"] = [
        {
            "currency": "AED",
            "paid_amount": "1450.00",
            "paid_transaction_count": 1,
            "refund_amount": None,
            "net_amount": "1450.00",
        },
        {
            "currency": "JPY",
            "paid_amount": "12800",
            "paid_transaction_count": 1,
            "refund_amount": None,
            "net_amount": "12800",
        },
        {
            "currency": "KWD",
            "paid_amount": "12.500",
            "paid_transaction_count": 1,
            "refund_amount": None,
            "net_amount": "12.500",
        },
    ]
    multi["results"] = [
        {
            "label": "Emirates",
            "currency": "AED",
            "paid_amount": "1450.00",
            "paid_transaction_count": 1,
            "rank": 1,
            "refund_amount": None,
            "net_amount": "1450.00",
        },
        {
            "label": "Tokyo Rail",
            "currency": "JPY",
            "paid_amount": "12800",
            "paid_transaction_count": 1,
            "rank": 1,
            "refund_amount": None,
            "net_amount": "12800",
        },
        {
            "label": "Kuwait Roasters",
            "currency": "KWD",
            "paid_amount": "12.500",
            "paid_transaction_count": 1,
            "rank": 1,
            "refund_amount": None,
            "net_amount": "12.500",
        },
    ]
    assert validate_result(NAME, QUERY, multi)["currency_totals"][2]["paid_amount"] == "12.500"

    # Negative controls: bogus currency code "XYZ" and 4-decimal money rejected.
    bad_currency = copy.deepcopy(multi)
    bad_currency["currency_totals"][0]["currency"] = "XYZ"
    with pytest.raises(ValueError, match="Invalid currency total"):
        validate_result(NAME, QUERY, bad_currency)

    bad_decimals = copy.deepcopy(multi)
    bad_decimals["currency_totals"][2]["paid_amount"] = "12.5000"
    bad_decimals["currency_totals"][2]["net_amount"] = "12.5000"
    with pytest.raises(ValueError, match="Invalid currency total"):
        validate_result(NAME, QUERY, bad_decimals)


def test_receipt_client_tools_accepts_dynamic_categories_and_rejects_malformed():
    import copy

    from hushh_mcp.one_adk.receipt_client_tools import validate_result

    list_query = {
        "from_date": "2026-01-01",
        "to_date": "2027-01-01",
        "timezone": "UTC",
        "limit": 5,
    }
    valid_list = {
        **copy.deepcopy(RESULT),
        "operation": "receipt_list",
        "results": [
            {
                "ref": "a" * 64,
                "merchant": "LetsAimIt",
                "category": "AI Tools",
                "amount": "999.00",
                "currency": "INR",
                "status": "paid",
                "transaction_date": "2026-12-01",
                "identifiers": [],
            }
        ],
    }
    valid_list.pop("group_by", None)
    valid_list.pop("currency_totals", None)
    assert (
        validate_result("receipt_list", list_query, valid_list)["results"][0]["category"]
        == "AI Tools"
    )

    # Negative controls: URL category and >40-char category rejected.
    bad_url = copy.deepcopy(valid_list)
    bad_url["results"][0]["category"] = "https://evil.example"
    with pytest.raises(ValueError, match="Invalid receipt identity"):
        validate_result("receipt_list", list_query, bad_url)

    too_long = copy.deepcopy(valid_list)
    too_long["results"][0]["category"] = "A" * 41
    with pytest.raises(ValueError, match="Invalid receipt identity"):
        validate_result("receipt_list", list_query, too_long)


def test_receipt_client_tools_enforces_currency_exponent_and_rejects_bidi():
    import copy

    from hushh_mcp.one_adk.receipt_client_tools import validate_result

    list_query = {
        "from_date": "2026-01-01",
        "to_date": "2027-01-01",
        "timezone": "UTC",
        "limit": 5,
    }
    base_list = {
        **copy.deepcopy(RESULT),
        "operation": "list_recent_receipts",
        "results": [
            {
                "ref": "b" * 64,
                "merchant": "Free Trial Co",
                "category": "Software",
                "amount": "0.00",
                "currency": "USD",
                "status": "trial",
                "transaction_date": "2026-12-01",
                "identifiers": [],
            }
        ],
    }
    base_list.pop("group_by", None)
    base_list.pop("currency_totals", None)
    assert (
        validate_result("list_recent_receipts", list_query, base_list)["results"][0]["amount"]
        == "0.00"
    )

    # KWD 3-decimal and JPY integer accepted.
    kwd_list = copy.deepcopy(base_list)
    kwd_list["results"][0].update({"currency": "KWD", "amount": "12.500"})
    assert (
        validate_result("list_recent_receipts", list_query, kwd_list)["results"][0]["amount"]
        == "12.500"
    )

    jpy_list = copy.deepcopy(base_list)
    jpy_list["results"][0].update({"currency": "JPY", "amount": "12800"})
    assert (
        validate_result("list_recent_receipts", list_query, jpy_list)["results"][0]["amount"]
        == "12800"
    )

    # Negative controls: JPY fractional rejected, USD 3-decimal rejected, BiDi rejected.
    bad_jpy = copy.deepcopy(base_list)
    bad_jpy["results"][0].update({"currency": "JPY", "amount": "12800.50"})
    with pytest.raises(ValueError, match="Invalid decimal money"):
        validate_result("list_recent_receipts", list_query, bad_jpy)

    bad_usd = copy.deepcopy(base_list)
    bad_usd["results"][0].update({"currency": "USD", "amount": "10.125"})
    with pytest.raises(ValueError, match="Invalid decimal money"):
        validate_result("list_recent_receipts", list_query, bad_usd)

    bad_grouped_jpy = copy.deepcopy(RESULT)
    bad_grouped_jpy["currency_totals"][0].update(
        {"currency": "JPY", "paid_amount": "12800.50", "net_amount": "12800.50"}
    )
    with pytest.raises(ValueError, match="Invalid currency total"):
        validate_result(NAME, QUERY, bad_grouped_jpy)

    bidi_merchant = copy.deepcopy(base_list)
    bidi_merchant["results"][0]["merchant"] = "Acme\u202eSpoof"
    with pytest.raises(ValueError, match="Invalid receipt identity"):
        validate_result("list_recent_receipts", list_query, bidi_merchant)

    bidi_limit = copy.deepcopy(base_list)
    bidi_limit["limitations"] = ["Observed\u202eMail"]
    with pytest.raises(ValueError, match="Invalid receipt provenance"):
        validate_result("list_recent_receipts", list_query, bidi_limit)
