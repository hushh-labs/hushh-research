"""Private chat reads saved receipts from the owner's own device, once, for one answer."""

from __future__ import annotations

import asyncio
import copy
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from google.adk.agents import LlmAgent
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App
from google.adk.events import Event
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools import FunctionTool
from google.genai import types

from api.routes.one import pod_agent_chat
from hushh_mcp.one_adk import agent_tree, native_receipt_context, request_secrets
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    after_external_read_tool,
    before_external_read_model,
)
from hushh_mcp.one_adk.inbox_receipt_result import SCHEMA
from hushh_mcp.one_adk.native_receipt_context import NativeReceiptContext, resolve_native_receipt
from hushh_mcp.one_adk.output_privacy import drop_replayed_tool_placeholders
from hushh_mcp.one_adk.receipt_client_tools import (
    RECEIPT_TOOL_NAMES,
    STATE_RECEIPT_PENDING,
    STATE_RECEIPT_RESULT,
    receipt_after_model,
    receipt_before_model,
)
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.one_adk.tool_scoping import scope_tools_on_use_before_model
from tests.test_receipt_client_tools import NAME, PRIVATE_LABEL, QUERY, RESULT

OWNER, THREAD, RUN, BINDING = "owner-a", "thread-a", "run-a", b"binding-a"
LATER = {**QUERY, "from_date": "2027-01-01", "to_date": "2028-01-01"}


def _result(request: dict, label: str = PRIVATE_LABEL) -> dict:
    value = copy.deepcopy(RESULT)
    value["requested_range"].update({"from": request["from_date"], "to": request["to_date"]})
    value["results"][0]["label"] = label
    return value


def _call(call_id: str, args: dict, name: str = NAME) -> types.Part:
    return types.Part(function_call=types.FunctionCall(id=call_id, name=name, args=args))


def _event(*parts: types.Part, author: str = "one", partial: bool = False) -> Event:
    return Event(
        author=author, partial=partial, content=types.Content(role="model", parts=list(parts))
    )


def _offers(frame: bytes | None) -> list[dict]:
    blocks = (frame or b"").decode().strip().split("\n\n")
    return [
        json.loads(block.split("data: ", 1)[1])
        for block in blocks
        if block.startswith("event: receipt_context\n")
    ]


def _resolve(request_id: str, result: object, **changes) -> bool:
    binding = {"owner": OWNER, "thread": THREAD, "run": RUN, "binding": BINDING} | changes
    return resolve_native_receipt(request_id=request_id, result=result, **binding)


def _tool_context(call_id: str, user: str = OWNER) -> SimpleNamespace:
    return SimpleNamespace(function_call_id=call_id, user_id=user, state={})


@pytest.fixture
async def reads():
    context = NativeReceiptContext(OWNER, THREAD, RUN, BINDING)
    yield context
    context.finish()
    assert not native_receipt_context._pending


class _ScriptedOne(BaseLlm):
    steps: list[dict] = []
    script: list[list[types.Part]] = []

    async def generate_content_async(self, llm_request, stream=False):
        config = llm_request.config
        mode = config.tool_config and config.tool_config.function_calling_config.mode
        self.steps.append(
            {
                "tools": {
                    declaration.name
                    for tool in config.tools or []
                    for declaration in tool.function_declarations or []
                },
                "tools_off": mode == types.FunctionCallingConfigMode.NONE,
                "prompt": json.dumps(
                    [
                        item.model_dump(mode="json", exclude_none=True)
                        for item in llm_request.contents
                    ]
                ),
            }
        )
        parts = (
            self.script
            or [
                [_call("mail", {"request": "Compare my receipts"}, "ask_email_agent")],
                [_call("this-year", QUERY), _call("next-year", LATER)],
                [types.Part(text="Here is the comparison.")],
            ]
        )[len(self.steps) - 1]
        yield LlmResponse(content=types.Content(role="model", parts=parts), turn_complete=True)


async def test_a_mail_handover_ends_in_an_answer_from_the_saved_receipts(reads):
    """QA 11466: Mail told One to use receipt functions that private chat never had."""

    async def ask_email_agent(request: str) -> dict:
        return {"status": "receipt_functions_required"}

    model = _ScriptedOne(model="scripted", steps=[])
    one = LlmAgent(
        name="one",
        model=model,
        tools=[FunctionTool(ask_email_agent), *reads.tools()],
        before_tool_callback=agent_tree._before_one_tool,
        after_tool_callback=after_external_read_tool,
        before_model_callback=[
            before_external_read_model,
            receipt_before_model,
            scope_tools_on_use_before_model,
        ],
        after_model_callback=[receipt_after_model],
    )
    sessions = InMemorySessionService()
    await sessions.create_session(app_name="receipts", user_id=OWNER, session_id=THREAD)
    runner = Runner(app=App(name="receipts", root_agent=one), session_service=sessions)
    labels = {QUERY["from_date"]: "FIRST_YEAR_SHOP", LATER["from_date"]: "SECOND_YEAR_SHOP"}
    asked: list[dict] = []
    answer = ""

    async def device(offer: dict) -> None:
        request = offer["request"]
        # The first answer arrives last, so neither read may overwrite the other.
        await asyncio.sleep(0.05 if request["from_date"] == QUERY["from_date"] else 0)
        assert _resolve(offer["requestId"], _result(request, labels[request["from_date"]]))

    devices = []
    async for event in runner.run_async(
        user_id=OWNER,
        session_id=THREAD,
        new_message=types.Content(role="user", parts=[types.Part(text="Compare my receipts")]),
        state_delta={
            "hussh:user_id": OWNER,
            "hussh:conversation_id": THREAD,
            "hussh:consent_token": "synthetic-token",
            STATE_EXECUTION_SURFACE: "typed_chat",
        },
        run_config=RunConfig(streaming_mode=StreamingMode.SSE),
    ):
        offers = _offers(reads.offer(event))
        asked += offers
        devices += [asyncio.create_task(device(offer)) for offer in offers]
        if event.is_final_response() and event.content:
            answer = event.content.parts[0].text
    await asyncio.gather(*devices)

    assert [offer["tool"] for offer in asked] == [NAME, NAME]
    assert answer == "Here is the comparison."
    first, handed_over, answering = model.steps
    # Receipt functions join only when Mail hands over, so other turns stay lean.
    assert not first["tools"] & RECEIPT_TOOL_NAMES
    assert RECEIPT_TOOL_NAMES <= handed_over["tools"]
    assert answering["tools_off"]
    assert all(label in answering["prompt"] for label in labels.values())

    # Nothing the device sent is in the saved conversation.
    saved = await sessions.get_session(app_name="receipts", user_id=OWNER, session_id=THREAD)
    stored = saved.model_dump_json()
    assert not any(label in stored for label in labels.values())


LIST = "list_recent_receipts"
LISTED = {key: QUERY[key] for key in ("from_date", "to_date", "timezone", "limit")}


def _inbox(request: dict, label: str, *, counted: int = 0, still_reading: bool = False) -> dict:
    """An Inbox list of one receipt: paid when it is counted, unclear when it is not."""
    paid = bool(counted)
    total = {
        "currency": "USD",
        "paid_amount": "12.00",
        "refund_amount": "0.00",
        "net_amount": "12.00",
        "transaction_count": 1,
    }
    return {
        "schema": SCHEMA,
        "operation": LIST,
        "requested_range": {
            "from": request["from_date"],
            "to": request["to_date"],
            "timezone": request["timezone"],
            "end_exclusive": True,
        },
        "status": "ok",
        "partial": still_reading,
        "still_reading": still_reading,
        "through": request["from_date"],
        "counted": counted,
        "unclear": 0 if paid else 1,
        "excluded": 0,
        "currency_totals": [total] if paid else [],
        "truncated": False,
        "results": [
            {
                "merchant": label,
                "date": request["from_date"],
                "status": "paid" if paid else "unclear",
                "currency": "USD" if paid else None,
                "amount": "12.00" if paid else None,
            }
        ],
    }


def _drop_old_replies(callback_context, llm_request) -> None:
    drop_replayed_tool_placeholders(llm_request)


@pytest.mark.parametrize("handed_over", [True, False])
@pytest.mark.parametrize("still_reading", [True, False])
@pytest.mark.parametrize("reachable", [True, False])
async def test_an_incomplete_list_searches_gmail_in_the_same_turn(
    reads, monkeypatch, handed_over, still_reading, reachable
):
    """UAT 26 Dec, item 12: One listed two unclear emails, then asked whether to search Gmail."""
    from hushh_mcp.agents.email import chat_tools

    async def ask_email_agent(request: str) -> dict:
        return {"status": "receipt_functions_required"}

    scanned: list[dict] = []

    async def gmail_scan_receipts(after_date: str, before_date: str, timezone: str = "") -> dict:
        scanned.append({"after_date": after_date, "before_date": before_date})
        if not reachable:
            return {"status": "connect_required"}
        return {"status": "ok", "items": [{"merchant": "GMAIL_SHOP", "amount": "40.00"}]}

    async def gmail_search_mail(query: str) -> dict:
        raise AssertionError("Only the receipt scan may follow a hand-back.")

    monkeypatch.setattr(chat_tools, "gmail_scan_receipts", gmail_scan_receipts)
    scan = _call(
        "scan",
        {"after_date": LISTED["from_date"], "before_date": LISTED["to_date"]},
        "gmail_scan_receipts",
    )
    script = [
        [_call("mail", {"request": "Find my receipts"}, "ask_email_agent")] if handed_over else [],
        [_call("saved", LISTED, LIST)],
        [scan, _call("search", {"query": "x"}, "gmail_search_mail")] if handed_over else [scan],
        # One scan for one list; then the saved list, if Gmail could not be read.
        [] if reachable else [_call("scan-2", scan.function_call.args, "gmail_scan_receipts")],
        [] if reachable else [_call("again", LISTED, LIST)],
        [types.Part(text="You spent $40.00 at one shop.")],
    ]

    model = _ScriptedOne(model="scripted", steps=[], script=[parts for parts in script if parts])
    one = LlmAgent(
        name="one",
        model=model,
        tools=[
            FunctionTool(ask_email_agent),
            FunctionTool(gmail_scan_receipts),
            FunctionTool(gmail_search_mail),
            *reads.tools(),
        ],
        before_tool_callback=agent_tree._before_one_tool,
        after_tool_callback=after_external_read_tool,
        before_model_callback=[
            before_external_read_model,
            receipt_before_model,
            scope_tools_on_use_before_model,
            _drop_old_replies,
        ],
        after_model_callback=[receipt_after_model],
    )
    sessions = InMemorySessionService()
    await sessions.create_session(app_name="receipts", user_id=OWNER, session_id=THREAD)
    runner = Runner(app=App(name="receipts", root_agent=one), session_service=sessions)
    answer = ""
    async for event in runner.run_async(
        user_id=OWNER,
        session_id=THREAD,
        new_message=types.Content(role="user", parts=[types.Part(text="Find my receipts")]),
        state_delta={
            "hussh:user_id": OWNER,
            "hussh:conversation_id": THREAD,
            "hussh:consent_token": "synthetic-token",
            STATE_EXECUTION_SURFACE: "typed_chat",
        },
        run_config=RunConfig(streaming_mode=StreamingMode.SSE),
    ):
        for offer in _offers(reads.offer(event)):
            found = _inbox(
                offer["request"],
                "A_PERSON",
                counted=int(still_reading),
                still_reading=still_reading,
            )
            assert _resolve(offer["requestId"], found)
        if event.is_final_response() and event.content:
            answer = event.content.parts[0].text

    asked = {"after_date": LISTED["from_date"], "before_date": LISTED["to_date"]}
    # After a hand-back only the one scan is open; a turn that read no mail keeps its own rules.
    assert scanned == [asked] * (1 if handed_over or reachable else 2)
    assert answer == "You spent $40.00 at one shop."
    searching, answering = model.steps[-2 if reachable else -4], model.steps[-1]
    assert "gmail_scan_receipts" in searching["tools"]
    assert "search_mail_next" in searching["prompt"]
    assert ("GMAIL_SHOP" if reachable else "A_PERSON") in answering["prompt"]
    # The held-back values reached neither the model nor the saved chat.
    saved = await sessions.get_session(app_name="receipts", user_id=OWNER, session_id=THREAD)
    assert "A_PERSON" not in saved.model_dump_json()
    assert not reachable or "A_PERSON" not in answering["prompt"]
    assert not saved.state.get(STATE_RECEIPT_PENDING)


async def _read_once(reads, call_id: str, result: dict) -> tuple[dict, SimpleNamespace]:
    (offer,) = _offers(reads.offer(_event(_call(call_id, LISTED, LIST))))
    context = _tool_context(call_id)
    context.invocation_id = "turn"
    waiting = asyncio.create_task(reads.read(LIST, LISTED, context))
    await asyncio.sleep(0)
    assert _resolve(offer["requestId"], result)
    return await waiting, context


async def test_a_second_read_hands_over_the_saved_list_as_it_is(reads):
    """Without Gmail the owner still gets the saved list, and One cannot be sent round twice."""
    first, _ = await _read_once(reads, "one", _inbox(LISTED, "A_PERSON"))
    assert first["status"] == "search_mail_next"
    second, context = await _read_once(reads, "two", _inbox(LISTED, "A_PERSON"))
    assert second["status"] == "read_complete"
    assert "A_PERSON" in resolve_request_secret(context.state[STATE_RECEIPT_RESULT])


async def test_reads_held_back_for_gmail_do_not_use_up_the_limit(reads):
    calls = [_call(f"held-{n}", LISTED, LIST) for n in range(4)]
    offers = _offers(reads.offer(_event(*calls)))
    waiting = [
        asyncio.create_task(reads.read(LIST, LISTED, _tool_context(f"held-{n}"))) for n in range(4)
    ]
    await asyncio.sleep(0)
    for offer in offers:
        assert _resolve(offer["requestId"], _inbox(LISTED, "A_PERSON"))
    assert {(await read)["status"] for read in waiting} == {"search_mail_next"}
    again, _ = await _read_once(reads, "again", _inbox(LISTED, "A_PERSON"))
    assert again["status"] == "read_complete"


async def test_account_facts_beside_an_empty_list_are_never_sent_to_gmail():
    context = NativeReceiptContext(OWNER, THREAD, RUN, BINDING, account=True)
    calls = [
        _call("list", LISTED, LIST),
        _call("account", {"section": "identity"}, "read_account_context"),
    ]
    offers = _offers(context.offer(_event(*calls)))
    assert len(offers) == 2
    waiting = [
        asyncio.create_task(context.read(call.name, dict(call.args), _tool_context(call.id)))
        for call in (part.function_call for part in calls)
    ]
    await asyncio.sleep(0)
    for offer in offers:
        if offer["tool"] == LIST:
            assert _resolve(offer["requestId"], _inbox(LISTED, "A_PERSON"))
        else:
            native_receipt_context._expire(offer["requestId"])
    assert {(await read)["status"] for read in waiting} == {"read_complete"}
    context.finish()


async def test_a_complete_list_is_answered_without_gmail(reads):
    read, context = await _read_once(reads, "one", _inbox(LISTED, "Shop", counted=1))
    assert read["status"] == "read_complete"
    assert context.state[STATE_RECEIPT_RESULT]


async def _handed_over(reads, monkeypatch, later: float) -> tuple[SimpleNamespace, SimpleNamespace]:
    """A finished receipt read, then the next model step ``later`` seconds after it."""
    (offer,) = _offers(reads.offer(_event(_call("call-1", QUERY))))
    context = _tool_context("call-1")
    waiting = asyncio.create_task(reads.read(NAME, QUERY, context))
    await asyncio.sleep(0)
    assert _resolve(offer["requestId"], _result(QUERY))
    assert (await waiting)["status"] == "read_complete"
    now = request_secrets.time.monotonic()
    monkeypatch.setattr(
        request_secrets, "time", SimpleNamespace(monotonic=lambda: now + later), raising=True
    )
    context.state.update({"hussh:user_id": OWNER, "hussh:conversation_id": THREAD})
    context.invocation_id = "turn"
    return context, SimpleNamespace(contents=[], config=types.GenerateContentConfig())


async def test_receipts_wait_for_a_slow_mail_read_beside_them(reads, monkeypatch):
    """UAT 26 Dec, item 13: a mail read may take 120 s, but the receipts were gone after 60."""
    context, request = await _handed_over(reads, monkeypatch, 130)
    receipt_before_model(context, request)
    assert PRIVATE_LABEL in request.contents[-1].parts[0].text


async def test_lost_receipts_never_end_the_whole_answer(reads, monkeypatch):
    context, request = await _handed_over(reads, monkeypatch, 3600)
    receipt_before_model(context, request)
    told = request.contents[-1].parts[0].text
    assert PRIVATE_LABEL not in told
    assert "could not be read" in told
    # No private value reached the model, so One may read again or use another tool.
    assert request.config.tool_config is None
    assert context.state[STATE_RECEIPT_RESULT] == ""


async def test_one_result_is_accepted_only_for_the_waiting_turn(reads):
    (offer,) = _offers(reads.offer(_event(_call("a", QUERY))))
    good = _result(QUERY)
    for changes in (
        {"owner": "owner-b"},
        {"thread": "thread-b"},
        {"run": "run-b"},
        {"binding": b"binding-b"},
    ):
        assert _resolve(offer["requestId"], good, **changes) is False
    assert _resolve("0" * 48, good) is False
    assert _resolve(offer["requestId"], good) is True
    assert _resolve(offer["requestId"], good) is False  # replay

    # Another person, another call or other arguments never reach the result.
    for context, args in (
        (_tool_context("a", "owner-b"), QUERY),
        (_tool_context("b"), QUERY),
        (_tool_context("a"), LATER),
    ):
        assert (await reads.read(NAME, args, context))["status"] == "unavailable"
        assert STATE_RECEIPT_RESULT not in context.state

    context = _tool_context("a")
    response = await reads.read(NAME, QUERY, context)
    assert response == {"status": "read_complete", "content_redacted": True}
    reference = context.state[STATE_RECEIPT_RESULT]
    assert PRIVATE_LABEL in resolve_request_secret(reference)
    reads.finish()
    assert resolve_request_secret(reference) == ""


async def test_inbox_result_uses_same_private_one_use_handoff(reads):
    from tests.test_inbox_receipt_result import REQUEST, RESULT

    (offer,) = _offers(reads.offer(_event(_call("inbox", REQUEST, "receipt_spending"))))
    assert offer["inboxReceipts"] is True
    assert _resolve(offer["requestId"], RESULT, owner="other-owner") is False
    assert _resolve(offer["requestId"], RESULT) is True
    assert _resolve(offer["requestId"], RESULT) is False
    context = _tool_context("inbox")
    assert await reads.read("receipt_spending", REQUEST, context) == {
        "status": "read_complete",
        "content_redacted": True,
    }
    ref = context.state[STATE_RECEIPT_RESULT]
    assert "105.00" in resolve_request_secret(ref)
    reads.finish()
    assert resolve_request_secret(ref) == ""


async def test_a_bad_or_missing_device_answer_is_said_plainly(reads, monkeypatch):
    monkeypatch.setattr(native_receipt_context, "RECEIPT_READ_TIMEOUT", 0.01)
    bad, silent = _offers(reads.offer(_event(_call("bad", QUERY), _call("silent", LATER))))
    with pytest.raises(ValueError):
        _resolve(bad["requestId"], {**_result(QUERY), "extra": "field"})
    assert _resolve(bad["requestId"], _result(QUERY)) is False
    contexts = [_tool_context("bad"), _tool_context("silent")]
    await asyncio.gather(reads.read(NAME, QUERY, contexts[0]), reads.read(NAME, LATER, contexts[1]))
    handed = json.loads(resolve_request_secret(contexts[0].state[STATE_RECEIPT_RESULT]))
    assert contexts[0].state == contexts[1].state
    assert [item["result"]["code"] for item in handed["results"]] == [
        "receipt_snapshot_unavailable"
    ] * 2
    assert _resolve(silent["requestId"], _result(LATER)) is False  # too late


async def test_only_ones_own_closed_calls_reach_the_device(reads):
    assert reads.offer(_event(_call("a", QUERY), author="email")) is None
    assert reads.offer(_event(_call("a", QUERY), partial=True)) is None
    assert reads.offer(_event(_call("a", {**QUERY, "note": "x"}))) is None
    assert reads.offer(_event(_call("a", {}, "ask_email_agent"))) is None
    many = _event(*(_call(str(index), QUERY) for index in range(6)))
    assert len(_offers(reads.offer(many))) == 4
    assert reads.offer(_event(_call("later", QUERY))) is None


async def test_a_finished_turn_leaves_no_read_waiting(reads):
    reads.offer(_event(_call("a", QUERY)))
    context = _tool_context("a")
    waiting = asyncio.create_task(reads.read(NAME, QUERY, context))
    await asyncio.sleep(0)
    reads.finish()
    assert (await waiting)["status"] == "unavailable"
    assert context.state == {}
    assert reads.offer(_event(_call("b", QUERY))) is None


@pytest.fixture
def client(monkeypatch):
    owner = SimpleNamespace(owner=OWNER, require_access=AsyncMock(), claims={}, authority=None)
    app = FastAPI()
    app.include_router(pod_agent_chat.router)
    app.dependency_overrides[pod_agent_chat.context] = lambda: owner
    monkeypatch.setattr(pod_agent_chat, "_portfolio_binding", lambda _owner: BINDING)
    return TestClient(app)


def test_the_result_route_is_bounded_and_never_accepts_an_unknown_read(client):
    path = f"{pod_agent_chat.router.prefix}/receipt-context"
    body = {"threadId": THREAD, "runId": RUN, "requestId": "0" * 48, "result": RESULT}
    assert client.post(path, json=body).status_code == 409
    assert client.post(path, json={**body, "extra": 1}).status_code == 400
    assert client.post(path, json={**body, "runId": 1}).status_code == 400
    assert client.post(path, content=b"x" * 70_000).status_code == 413


def test_the_app_is_told_before_it_asks_and_a_connector_decision_never_reads(client):
    from pydantic import ValidationError

    from api.routes.one.pod_native_chat_request import NativePodChatRequest

    assert (
        client.get(f"{pod_agent_chat.router.prefix}/capabilities").json()[
            "nativeReceiptReadVersion"
        ]
        == 1
    )
    turn = {"transport": "native-adk-v1", "threadId": THREAD, "runId": RUN, "receiptContext": True}
    assert NativePodChatRequest.model_validate({**turn, "message": "hi"}).receipt_context is True
    with pytest.raises(ValidationError):
        NativePodChatRequest.model_validate(
            {**turn, "decision": {"interruptId": "i", "confirmed": False}}
        )


def test_account_support_is_negotiated_independently_and_decisions_have_no_access(client):
    from pydantic import ValidationError

    from api.routes.one.pod_native_chat_request import NativePodChatRequest

    assert (
        client.get(f"{pod_agent_chat.router.prefix}/capabilities").json()[
            "nativeAccountReadVersion"
        ]
        == 1
    )
    turn = {"transport": "native-adk-v1", "threadId": THREAD, "runId": RUN, "accountContext": True}
    request = NativePodChatRequest.model_validate({**turn, "message": "What is my name?"})
    assert request.account_context and not request.receipt_context
    with pytest.raises(ValidationError):
        NativePodChatRequest.model_validate(
            {**turn, "decision": {"interruptId": "i", "confirmed": False}}
        )
    with pytest.raises(ValidationError):
        NativePodChatRequest.model_validate({**turn, "message": "hi", "visualMode": "finance-dev"})


async def test_native_identity_is_private_for_one_answer_only(reads):
    from hushh_mcp.one_adk.account_context_contract import (
        ACCOUNT_CONTEXT_TOOL,
        STATE_ACCOUNT_CONTEXT_ENABLED,
        STATE_ACCOUNT_CONTEXT_PRIVATE,
    )
    from tests.test_receipt_client_tools import ACCOUNT_QUERY, ACCOUNT_RESULT

    call = _event(_call("id", ACCOUNT_QUERY, ACCOUNT_CONTEXT_TOOL))
    assert reads.offer(call) is None
    device = NativeReceiptContext(OWNER, THREAD, RUN, BINDING, receipts=False, account=True)
    try:
        assert [tool.name for tool in device.tools()] == [ACCOUNT_CONTEXT_TOOL]
        assert device.offer(_event(_call("mail", QUERY))) is None
        (offer,) = _offers(device.offer(call))
        assert not _resolve(offer["requestId"], ACCOUNT_RESULT, owner="other")
        assert _resolve(offer["requestId"], ACCOUNT_RESULT)
        assert not _resolve(offer["requestId"], ACCOUNT_RESULT)
        ctx = _tool_context("id")
        ctx.state.update(
            {
                "hussh:user_id": OWNER,
                "hussh:conversation_id": THREAD,
                STATE_ACCOUNT_CONTEXT_ENABLED: True,
            }
        )
        ctx.invocation_id = "turn"
        result = await device.tools()[0].run_async(args=ACCOUNT_QUERY, tool_context=ctx)
        assert result == {"status": "read_complete", "content_redacted": True}
        req = SimpleNamespace(contents=[], config=types.GenerateContentConfig())
        receipt_before_model(ctx, req)
        assert (
            req.config.tool_config.function_calling_config.mode
            == types.FunctionCallingConfigMode.NONE
        )
        assert ctx.state[STATE_ACCOUNT_CONTEXT_PRIVATE] == ["turn"]
        assert ctx.state["temp:hussh:chat_trace"] == {"account.read": 1}
        name = ACCOUNT_RESULT["identity"]["display_name"]
        assert name in req.contents[-1].parts[0].text
        assert name not in json.dumps(ctx.state)
    finally:
        device.finish()


async def test_an_account_read_the_device_could_not_answer_is_not_counted_as_read():
    from hushh_mcp.one_adk.account_context_contract import ACCOUNT_CONTEXT_TOOL
    from tests.test_receipt_client_tools import ACCOUNT_QUERY

    device = NativeReceiptContext(OWNER, THREAD, RUN, BINDING, receipts=False, account=True)
    try:
        (offer,) = _offers(device.offer(_event(_call("id", ACCOUNT_QUERY, ACCOUNT_CONTEXT_TOOL))))
        missing = {"status": "unavailable", "reason": "identity_unavailable"}
        assert _resolve(offer["requestId"], missing)
        ctx = _tool_context("id")
        await device.tools()[0].run_async(args=ACCOUNT_QUERY, tool_context=ctx)
        assert "temp:hussh:chat_trace" not in ctx.state
    finally:
        device.finish()


async def test_native_account_turn_with_adk_does_not_mirror_or_replay_private_answer():
    from hushh_mcp.one_adk.account_context_contract import (
        ACCOUNT_CONTEXT_TOOL,
        STATE_ACCOUNT_CONTEXT_ENABLED,
    )
    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.one_adk.pod_chat_transport import attach_pod_chat_frames
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
    from tests.test_receipt_client_tools import ACCOUNT_QUERY, ACCOUNT_RESULT

    device = NativeReceiptContext(OWNER, THREAD, RUN, BINDING, receipts=False, account=True)
    name = ACCOUNT_RESULT["identity"]["display_name"]
    settle_gate = asyncio.Event()
    steps = []

    class IdentityModel(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            steps.append(llm_request)
            if len(steps) == 1:
                assert ACCOUNT_CONTEXT_TOOL in llm_request.tools_dict
                parts = [_call("profile", ACCOUNT_QUERY, ACCOUNT_CONTEXT_TOOL)]
            else:
                assert len(steps) == 2
                assert name in llm_request.contents[-1].parts[0].text
                assert (
                    llm_request.config.tool_config.function_calling_config.mode
                    == types.FunctionCallingConfigMode.NONE
                )
                parts = [types.Part(text="Private summary", thought=True), types.Part(text=name)]
            yield LlmResponse(content=types.Content(role="model", parts=parts), turn_complete=True)

    one = LlmAgent(
        name="one",
        model=IdentityModel(model="scripted"),
        tools=device.tools(),
        before_tool_callback=agent_tree._before_one_tool,
        after_tool_callback=after_external_read_tool,
        before_model_callback=[
            before_external_read_model,
            receipt_before_model,
            scope_tools_on_use_before_model,
        ],
        after_model_callback=[receipt_after_model],
    )
    sessions = InMemorySessionService()
    await sessions.create_session(app_name="one", user_id=OWNER, session_id=THREAD)
    runner = Runner(app=App(name="one", root_agent=one), session_service=sessions)

    async def source():
        async for event in runner.run_async(
            user_id=OWNER,
            session_id=THREAD,
            new_message=types.Content(role="user", parts=[types.Part(text="What is my name?")]),
            state_delta={
                "hussh:user_id": OWNER,
                "hussh:conversation_id": THREAD,
                "hussh:consent_token": "synthetic",
                STATE_EXECUTION_SURFACE: "typed_chat",
                STATE_ACCOUNT_CONTEXT_ENABLED: True,
            },
            run_config=RunConfig(streaming_mode=StreamingMode.SSE),
        ):
            yield event

    async def settle():
        await asyncio.wait_for(settle_gate.wait(), 3)

    primary = []
    mirrors = []
    try:
        async with asyncio.timeout(8):
            async for frame in native_chat_frames(
                source,
                owner_id=OWNER,
                conversation_id=THREAD,
                require_access=AsyncMock(),
                settle=settle,
                admission=PodUpgradeAdmission(log_resolver=lambda: None),
                incarnation="private-answer",
                announce_start=True,
                receipt_offer=device.offer,
            ):
                primary.append(frame)
                if frame.startswith(b"event: start") or name.encode() in frame:
                    mirror = attach_pod_chat_frames(OWNER, THREAD)
                    assert mirror is not None
                    mirrors.append(mirror[1])
                for offer in _offers(frame):
                    assert _resolve(offer["requestId"], ACCOUNT_RESULT)
                if name.encode() in frame:
                    settle_gate.set()
            assert len(steps) == 2 and len(mirrors) == 2
            assert b"Private summary" not in b"".join(primary)
            for stream in mirrors:
                mirrored = b"".join([frame async for frame in stream])
                assert b"event: done" in mirrored
                assert b"receipt_context" not in mirrored and name.encode() not in mirrored
    finally:
        device.finish()
        settle_gate.set()


def test_a_pasted_document_fits_in_one_message_and_a_longer_one_is_refused():
    from pydantic import ValidationError

    from api.routes.one.pod_native_chat_request import NativePodChatRequest
    from api.routes.one.pod_turn import PodTurnRequest

    turn = {"transport": "native-adk-v1", "threadId": THREAD, "runId": RUN}
    pasted = "Synthetic profile line about robotics and football.\n" * 450  # about 23 KB
    assert NativePodChatRequest.model_validate({**turn, "message": pasted}).message == pasted
    assert PodTurnRequest.model_validate({"message": pasted}).message == pasted
    with pytest.raises(ValidationError):
        NativePodChatRequest.model_validate({**turn, "message": "x" * 64_001})
    with pytest.raises(ValidationError):
        PodTurnRequest.model_validate({"message": "x" * 64_001})


def test_the_scan_stays_shut_after_untrusted_probe_text():
    from hushh_mcp.agents.email.chat_tools import gmail_scan_receipts
    from hushh_mcp.one_adk import external_read_boundary as boundary

    context, scan = _tool_context("call-1"), FunctionTool(gmail_scan_receipts)
    context.invocation_id = "turn"
    assert not boundary._receipt_search_tool(scan, context)
    boundary.allow_receipt_search(context, 1)
    assert boundary._receipt_search_tool(scan, context)
    context.state[boundary.STATE_PROBE_UNTRUSTED] = "turn"
    assert not boundary._receipt_search_tool(scan, context)
