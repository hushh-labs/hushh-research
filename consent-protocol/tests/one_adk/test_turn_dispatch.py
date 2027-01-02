"""Core consent checks for conditional dispatch, source identity and live proposal projection."""

import asyncio
import json
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest
from google.adk.tools import FunctionTool
from google.genai import types

from hushh_mcp.agents.calendar import tools
from hushh_mcp.one_adk import agent_tree, chat_task_state
from hushh_mcp.one_adk import location_chat_proposal as location
from hushh_mcp.one_adk import native_chat_output as output
from hushh_mcp.one_adk import turn_dispatch as dispatch


def context(text="Move the check-in and message the team"):
    return NS(
        state={
            "hussh:user_id": "tester",
            "hussh:conversation_id": "chat",
            "temp:one_execution_surface": "typed_chat",
        },
        invocation_id="one",
        user_content=types.Content(role="user", parts=[types.Part(text=text)]),
    )


def request(*steps, **flags):
    return dispatch.Request(
        steps=[dispatch.Step(kind=kind, needs=needs) for kind, needs in steps],
        **dict(
            {
                "from_shown_mail": False,
                "draft_only": False,
                "reply_ordinal": 0,
                "archive_scope_quote": "",
                "public_link_quote": "",
                "continues_pending_message": False,
            },
            **flags,
        ),
    )


def live_reviews(ctx):
    task = chat_task_state.get_held_task(ctx.state.get)
    return {entry["proposal_id"] for entry in chat_task_state.list_pending_prerequisites(task)}


def stage_move(ctx):
    agent_tree._after_one_tool(
        NS(name="propose_calendar_reschedule"),
        {"attendee_names": ["Maya"], "event_id": "evt-sync-3pm"},
        ctx,
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_move",
            "plan": {
                "account_id": "second",
                "event_id": "evt-sync-3pm",
                "current_event": {
                    "attendees": [{"displayName": "Maya", "email": "maya@example.com"}]
                },
            },
        },
    )
    assert live_reviews(ctx) == {"gcal_move"}


async def test_parallel_announcement_waits_for_requested_move(monkeypatch):
    """Reverse tool order cannot announce an explicitly dependent change."""
    ctx = context()
    read = AsyncMock(return_value=request(("reschedule", []), ("message", [1])))
    monkeypatch.setattr(dispatch, "_read", read)
    move = NS(name="propose_calendar_reschedule")
    draft = NS(name="open_gmail_email_draft")
    denied, allowed = await asyncio.gather(
        *(agent_tree._admit_one_tool(tool, {}, ctx) for tool in (draft, move))
    )
    assert allowed is None and denied["status"] == "waiting_for_confirmation"
    management = NS(name="gmail_manage_drafts")
    for action in ("create", "update"):
        assert (await agent_tree._admit_one_tool(management, {"action": action}, ctx))[
            "status"
        ] == "waiting_for_confirmation"
    read.assert_awaited_once()
    stage_move(ctx)
    assert (await agent_tree._admit_one_tool(draft, {"to": "maya@example.com"}, ctx))[
        "status"
    ] == "prerequisite_pending"
    team = NS(name="propose_send_circle_message")
    announcement = {"circle_name": "Team", "body": "It is now at four."}
    assert (await agent_tree._admit_one_tool(team, announcement, ctx))[
        "status"
    ] == "prerequisite_pending"
    ctx.invocation_id = "follow"
    read.return_value = request(("message", []), ("message", []))
    read.return_value.steps[0].channel = "circle"
    read.return_value.steps[0].announces_prior_change = True
    read.return_value.steps[1].channel = "mail"
    assert (await agent_tree._admit_one_tool(team, announcement, ctx))[
        "status"
    ] == "prerequisite_pending"
    assert await agent_tree._admit_one_tool(draft, {"to": "plumber@fixit.example"}, ctx) is None
    ctx.invocation_id = "edit"
    read.return_value = request(("message", []), continues_pending_message=True)
    assert await agent_tree._admit_one_tool(draft, {"to": "plumber@fixit.example"}, ctx) is None
    ctx.state["hussh:conversation_id"] = "another"
    assert dispatch.current_plan(ctx) is None and not live_reviews(ctx)


@pytest.mark.parametrize("separate", [False, True])
async def test_calendar_edit_waits_for_only_the_live_related_reviews(monkeypatch, separate):
    """A superseded review cannot strand an announcement or release its siblings."""
    from tests.agents.test_calendar_guest_review import Chat

    chat = Chat(monkeypatch)
    book = NS(name="propose_calendar_event")
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            side_effect=[
                request(("create", []), ("message", [1])),
                request(("create", []), ("message", [1]), continues_pending_message=True),
                request(("message", []), continues_pending_message=True),
            ]
        ),
    )
    ctx = chat.context("meet Ari")
    assert await dispatch.before_dispatch(book, {}, ctx) is None
    first = await chat.call(ctx, attendee_names=["Ari"])
    agent_tree._after_one_tool(book, {}, ctx, first)
    ctx = chat.context("also book Cy at 6" if separate else "6 PM instead")
    assert await dispatch.before_dispatch(book, {}, ctx) is None
    args = {"attendee_names": ["Cy"], "new_meeting": True} if separate else {}
    second = await chat.call(ctx, hour=18, **args)
    agent_tree._after_one_tool(book, args, ctx, second)
    assert first["proposal_id"] != second["proposal_id"]
    expected = {second["proposal_id"]}
    if separate:
        expected.add(first["proposal_id"])
    assert live_reviews(ctx) == expected
    chat_task_state.settle_held_task_prerequisite(
        ctx.state, proposal_id=second["proposal_id"], outcome="confirmed"
    )
    assert live_reviews(ctx) == ({first["proposal_id"]} if separate else set())
    chat.service.execute.assert_not_awaited()


@pytest.mark.parametrize(
    "change", ["same", "event", "calendar", "grant", "executing", "owner", "chat"]
)
async def test_only_a_verified_cancellation_edit_retires_its_earlier_review(monkeypatch, change):
    """An edit releases a dependent draft only after its own confirmation."""
    from tests.agents.test_calendar_guest_review import Chat

    chat = Chat(monkeypatch)
    cancel = NS(name="propose_calendar_cancellation")
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            side_effect=[
                request(("cancel", []), ("message", [1])),
                request(("cancel", []), ("message", [1]), continues_pending_message=True),
                request(("message", []), continues_pending_message=True),
            ]
        ),
    )

    async def resolve(context, owner, payload):
        assert owner == "owner"
        payload.pop("recent_booking")
        payload.pop("event_ordinal")
        payload["account_id"] = "default"
        payload["calendar_id"] = "other" if chat.turn == 2 and change == "calendar" else "primary"
        grant = "new" if chat.turn == 2 and change == "grant" else "original"
        return chat.service, (owner, "calendar", grant)

    monkeypatch.setattr(tools, "_resolve_event", resolve)
    ctx = chat.context("Cancel planning and message the team")
    assert await dispatch.before_dispatch(cancel, {}, ctx) is None
    first = await tools.propose_calendar_cancellation(ctx, event_id="event1")
    assert first["status"] == "confirmation_required"
    agent_tree._after_one_tool(cancel, {}, ctx, first)
    if change == "executing":
        chat.supersede.side_effect = ["pending", "executing"]
    ctx = chat.context("Update the cancellation reason")
    if change in {"owner", "chat"}:

        async def switch_context(**kwargs):
            assert kwargs.get("expire") is False
            key = "hussh:user_id" if change == "owner" else "hussh:conversation_id"
            ctx.state[key] = "other"
            return "pending"

        chat.supersede.side_effect = switch_context
    assert await dispatch.before_dispatch(cancel, {}, ctx) is None
    second = await tools.propose_calendar_cancellation(
        ctx, event_id="event2" if change == "event" else "event1", reason="New reason"
    )
    if change in {"executing", "owner", "chat"}:
        assert second["status"] != "confirmation_required"
        assert chat.service.propose.await_count == 1
        return
    assert second["status"] == "confirmation_required"
    agent_tree._after_one_tool(cancel, {}, ctx, second)
    if change == "same":
        chat.supersede.assert_awaited_with(user_id="owner", proposal_id=first["proposal_id"])
    else:
        chat.supersede.assert_not_awaited()

    assert live_reviews(ctx) == (
        {second["proposal_id"]}
        if change == "same"
        else {first["proposal_id"], second["proposal_id"]}
    )
    chat.service.execute.assert_not_awaited()


async def test_announcement_rechecks_a_review_staged_during_planning(monkeypatch):
    """A slow reading must not race the single pending task owner."""
    ctx = context()

    async def plan(*_):
        stage_move(ctx)
        return request(("message", []))

    monkeypatch.setattr(dispatch, "_read", plan)
    draft = NS(name="open_gmail_email_draft")
    guard = await agent_tree._admit_one_tool(draft, {"to": "maya@example.com"}, ctx)
    assert guard["status"] == "prerequisite_pending"


async def test_omitted_independent_work_is_visible_without_fabricating_completion(monkeypatch):
    ctx = context("Brief me on mail and set a reminder")
    monkeypatch.setattr(
        dispatch, "_read", AsyncMock(return_value=request(("mail", []), ("reminder", [])))
    )
    mail = NS(name="ask_email_agent")
    assert await dispatch.before_dispatch(mail, {}, ctx) is None
    dispatch.record_step(mail, ctx, {"status": "ok"})
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    assert "reminder" in prompt.contents[0].parts[0].text
    remaining = dispatch.unfinished_steps(ctx).parts[0].text
    assert "Reminder" in remaining and "Still open" in remaining
    remind = NS(name="propose_pod_schedule")
    assert await dispatch.before_dispatch(remind, {}, ctx) is None
    dispatch.record_step(remind, ctx, {"status": "proposal_ready"})
    assert dispatch.unfinished_steps(ctx) is None
    assert dispatch.current_plan(ctx)["steps"][1]["status"] == "review"


@pytest.mark.parametrize(
    "shown,other,tool,quotes",
    [
        ("mail", "calendar", "ask_email_agent", ("", "")),
        ("mail", "calendar", "ask_email_agent", ("", "What can wait?")),
        ("mail", "calendar", "ask_email_agent", ("What can wait?", "calendar")),
        ("mail", "calendar", "ask_email_agent", ("What can wait?", "wait")),
        ("calendar", "mail", "calendar_events", ("What can wait?", "What can wait?")),
    ],
)
async def test_a_follow_up_cannot_add_an_unsupported_second_read(
    monkeypatch, shown, other, tool, quotes
):
    ctx = context("What can wait?")
    plan = request((shown, []), (other, []))
    plan.steps[0].owner_quote, plan.steps[1].owner_quote = quotes
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    read = NS(name=tool)
    assert await dispatch.before_dispatch(read, {}, ctx) is None
    dispatch.record_step(read, ctx, {"status": "ok"})
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    assert not prompt.contents
    assert dispatch.unfinished_steps(ctx) is None


async def test_a_failed_lookup_still_surfaces_the_independent_reminder(monkeypatch):
    ctx = context("Brief me on mail and set a reminder")
    plan = request(("mail", []), ("reminder", []))
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    mail = NS(name="ask_email_agent")
    assert await dispatch.before_dispatch(mail, {}, ctx) is None
    dispatch.record_step(mail, ctx, {"status": "unavailable"})
    assert "Reminder · Still open" in dispatch.unfinished_steps(ctx).parts[0].text


async def test_explicit_compound_reads_keep_the_missing_outcome_and_no_quotes(monkeypatch):
    ctx = context("Revisa mi correo y la agenda de mañana")
    plan = request(("mail", []), ("calendar", []))
    plan.steps[0].owner_quote = "mi correo"
    plan.steps[1].owner_quote = "la agenda de mañana"
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    mail = NS(name="ask_email_agent")
    assert await dispatch.before_dispatch(mail, {}, ctx) is None
    dispatch.record_step(mail, ctx, {"status": "ok"})
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    projected = json.loads(prompt.contents[0].parts[0].text)["owner_requested_steps"]
    assert [(s["kind"], s["status"]) for s in projected] == [
        ("mail", "done"),
        ("calendar", "pending"),
    ]
    assert dispatch.unfinished_steps(ctx).parts[0].text == "\n\nCheck Calendar · Still open"
    assert "mi correo" not in str(dispatch.current_plan(ctx))
    assert "la agenda" not in str(projected)
    dispatch.record_step(NS(name="calendar_events"), ctx, {"status": "ok"})
    assert dispatch.unfinished_steps(ctx) is None


async def test_hiding_an_inferred_lookup_does_not_relax_or_renumber_private_dependencies(
    monkeypatch,
):
    ctx = context("Brief me on mail and then remind me to reply")
    plan = request(("calendar", []), ("mail", []), ("reminder", [2]), ("reply", [1]))
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    mail = NS(name="ask_email_agent")
    assert await dispatch.before_dispatch(mail, {}, ctx) is None
    dispatch.record_step(mail, ctx, {"status": "ok"})
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    steps = json.loads(prompt.contents[0].parts[0].text)["owner_requested_steps"]
    assert [s["kind"] for s in steps] == ["mail", "reminder", "reply"]
    assert steps[1]["needs"] == [1]
    assert steps[2]["status"] == "blocked"
    assert "Reminder · Still open" in dispatch.unfinished_steps(ctx).parts[0].text
    assert await dispatch.before_dispatch(NS(name="propose_pod_schedule"), {}, ctx) is None
    refused = await dispatch.before_dispatch(NS(name="open_gmail_reply_draft"), {}, ctx)
    assert refused["status"] == "waiting_for_confirmation"
    assert dispatch.current_plan(ctx)["steps"][3]["needs"] == [1]


@pytest.mark.parametrize(
    "reading", ["continuation", "omitted", "missing", "overlap", "with_reminder"]
)
async def test_an_invitation_is_not_a_second_message(monkeypatch, reading):
    ctx = context("Set up the meeting with Ankit")
    book = NS(name="propose_calendar_event")
    answer = "Yes, invite Sharu Khan"
    owner = answer
    if reading in {"continuation", "omitted"}:
        plan = request(("message", []), continues_pending_message=reading == "continuation")
        plan.steps[0].owner_quote = answer
    else:
        plan = request(("create", []), ("message", [1]))
        plan.steps[0].owner_quote = answer
        if reading == "overlap":
            plan.steps[1].owner_quote = "invite Sharu Khan"
        if reading == "with_reminder":
            owner += " and remind me at five"
            plan.steps.append(dispatch.Step(kind="reminder", needs=[]))
    monkeypatch.setattr(dispatch, "_read", AsyncMock(side_effect=[request(("create", [])), plan]))
    assert await dispatch.before_dispatch(book, {}, ctx) is None
    dispatch.record_step(book, ctx, {"status": "recipient_not_found"})
    ctx.invocation_id = "answer"
    ctx.user_content = types.Content(role="user", parts=[types.Part(text=owner)])
    assert await dispatch.before_dispatch(book, {"attendee_names": ["Sharu Khan"]}, ctx) is None
    dispatch.record_step(book, ctx, {"status": "recipient_not_found"})
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    leftover = dispatch.unfinished_steps(ctx)
    if reading == "with_reminder":
        tail = json.loads(prompt.contents[0].parts[0].text)
        assert not tail["message_waits_for_calendar_confirmation"]
        assert [s["kind"] for s in tail["owner_requested_steps"]] == ["create", "reminder"]
        assert "Reminder · Still open" in leftover.parts[0].text
        assert "Message" not in leftover.parts[0].text
    else:
        assert not prompt.contents and leftover is None
    # Hiding the inferred message must never make a draft eligible.
    blocked = await dispatch.before_dispatch(NS(name="open_gmail_email_draft"), {}, ctx)
    assert blocked and blocked["status"] in {"waiting_for_confirmation", "input_required"}


async def test_separate_announcement_alongside_an_invite_stays_on_hold(monkeypatch):
    ctx = context("Invita a Lea y avisa al equipo")
    plan = request(("create", []), ("message", [1]))
    plan.steps[0].owner_quote = "Invita a Lea"
    plan.steps[1].owner_quote = "avisa al equipo"
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    book = NS(name="propose_calendar_event")
    assert await dispatch.before_dispatch(book, {"attendee_names": ["Lea"]}, ctx) is None
    agent_tree._after_one_tool(
        book,
        {"attendee_names": ["Lea"]},
        ctx,
        {"status": "confirmation_required", "proposal_id": "gcal_A"},
    )
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    tail = json.loads(prompt.contents[0].parts[0].text)
    assert tail["message_waits_for_calendar_confirmation"]
    assert dispatch.unfinished_steps(ctx).parts[0].text == "\n\nMessage · Waiting for confirmation"
    blocked = await agent_tree._admit_one_tool(
        NS(name="propose_send_circle_message"), {"message": "About gcal_A"}, ctx
    )
    assert blocked["status"] == "prerequisite_pending"


@pytest.mark.parametrize("reason", ["timeout", "long", "capacity", "cycle"])
async def test_planner_failure_preserves_editable_drafts_but_never_sends(monkeypatch, reason):
    """A missing reading is not a send decision, nor a reason to deny a draft."""
    ctx = context("x" * 6001 if reason == "long" else "Draft an email")
    if reason == "capacity":
        monkeypatch.setattr(dispatch, "_READINGS", {i: None for i in range(128)})
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(side_effect=[request(("reply", [1])) if reason == "cycle" else TimeoutError()]),
    )
    for name in (
        "open_gmail_email_draft",
        "open_gmail_reply_draft",
        "open_gmail_forward_draft",
        "open_gmail_information_request_reply",
        "propose_send_message",
        "propose_send_circle_message",
    ):
        assert await agent_tree._admit_one_tool(NS(name=name), {}, ctx) is None
    assert not dispatch.draft_only(ctx, "send")
    assert dispatch.draft_only(ctx, "save_draft")
    assert (
        await agent_tree._admit_one_tool(
            NS(name="gmail_manage_drafts"), {"action": "send_prepared", "confirmed": True}, ctx
        )
    )["status"] == "confirmation_required"


async def test_timeout_keeps_scheduling_a_review_not_a_send(monkeypatch):
    from datetime import datetime, timedelta, timezone

    from hushh_mcp.one_adk import email_draft_tool

    ctx = context("Schedule this email for tomorrow")
    monkeypatch.setattr(dispatch, "_read", AsyncMock(side_effect=TimeoutError()))
    monkeypatch.setattr(email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="ready"))
    when = (datetime.now(timezone.utc) + timedelta(days=1)).replace(microsecond=0).isoformat()
    args = {
        "request": "Schedule this email for tomorrow",
        "scheduled_send_at": when,
        "to": "guest@example.com",
        "subject": "Check in",
        "body": "How are you?",
    }
    assert await agent_tree._admit_one_tool(NS(name="open_gmail_email_draft"), args, ctx) is None
    card = await agent_tree.open_gmail_email_draft(tool_context=ctx, **args)
    assert card["status"] == "draft_opened" and card["sent"] is False
    assert card["scheduled_send_at"] == when and card["allow_send"] is True
    assert "proposal_id" not in card
    restricted = await agent_tree.open_gmail_email_draft(tool_context=ctx, draft_only=True, **args)
    assert restricted["code"] == "draft_only_schedule_conflict"


async def test_unavailable_plan_cannot_pin_a_reply_or_poison_the_next_turn(monkeypatch):
    from hushh_mcp.agents.email import chat_tools as mail
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    ctx = context("Find the latest note from Sam and prepare a reply")
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            side_effect=[TimeoutError(), request(("reply", []), continues_pending_message=True)]
        ),
    )
    assert await dispatch.before_dispatch(NS(name="gmail_search_mail"), {}, ctx) is None
    mail._remember_mail_offer(
        ctx,
        reader=NS(account="box"),
        owner_id="tester",
        conversation_id="chat",
        mailbox="inbox",
        message_ids=["message_one"],
        thread_ids=["thread_one"],
    )
    current = current_mail_read_offer(
        ctx.state[mail._STATE_MAIL_READ_OFFER], owner_id="tester", conversation_id="chat"
    )
    assert dispatch.reply_matches(ctx, current, 1)
    # Older unavailable plans also wrote a forced restriction and the pre-search list.
    failed = dispatch.current_plan(ctx)
    assert failed and failed["unavailable"]
    failed.update(constraints={"draft_only": True}, shown=[])
    dispatch.write_private(ctx.state, dispatch._SLOT, failed)
    later = context("Review that reply for sending")
    later.state, later.invocation_id = ctx.state, "two"
    assert await dispatch.before_dispatch(NS(name="open_gmail_reply_draft"), {}, later) is None
    assert not dispatch.draft_only(later, "send")
    assert dispatch.reply_matches(later, current, 1)


async def test_a_replaced_row_cannot_obtain_a_fresh_reply_card(monkeypatch):
    from hushh_mcp.agents.email import chat_tools as mail
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    ctx = context("Draft a reply to the first one. Do not send.")
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            return_value=request(
                ("reply", []), from_shown_mail=True, reply_ordinal=1, draft_only=True
            )
        ),
    )

    def shown(thread):
        mail._remember_mail_offer(
            ctx,
            reader=NS(account="box"),
            owner_id="tester",
            conversation_id="chat",
            mailbox="inbox",
            message_ids=["message_" + thread],
            thread_ids=[thread],
        )
        return current_mail_read_offer(
            ctx.state[mail._STATE_MAIL_READ_OFFER], owner_id="tester", conversation_id="chat"
        )

    first = shown("first")
    assert await dispatch.before_dispatch(NS(name="gmail_search_mail"), {}, ctx) is None
    assert dispatch.reply_matches(ctx, first, 1)
    assert not dispatch.reply_matches(ctx, shown("replacement"), 1)
    assert dispatch.draft_only(ctx, "send")


@pytest.mark.parametrize(
    "quote,action",
    [
        ("", "share_private"),
        ("Invented public link", "share_private"),
        ("public link", "share_public"),
    ],
)
async def test_audience_labels_never_authorize_a_public_location_link(monkeypatch, quote, action):
    ctx = context(
        "Create a public link for family" if quote == "public link" else "Share with family"
    )
    ctx.state[location.STATE_LOCATION_CHAT_CONVERSATION] = True
    monkeypatch.setattr(
        dispatch, "_read", AsyncMock(return_value=request(("share", []), public_link_quote=quote))
    )
    assert (
        await dispatch.before_dispatch(
            NS(name="propose_location_action"), {"action": "share_public"}, ctx
        )
        is None
    )
    result = location.propose_location_action(
        action="share_public",
        explicit_public_link_requested=True,
        intended_audience="family",
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert result["action"] == action


def test_large_decline_only_projects_the_signed_target_and_never_inline():
    base = {
        "account_email": "owner@example.test",
        "start_at": "2027-01-01T00:00:00Z",
        "end_at": "2027-01-08T00:00:00Z",
    }
    rows = [dict(review_ref=f"{i:064x}", review_revision=f"{(i + 100):064x}") for i in range(1, 51)]
    review = tools._sealed_review(
        "tester",
        "chat",
        "default",
        "UTC",
        base,
        rows,
        ("grant",),
        advice=[
            dict(decision="tentative", reason="בקשה לבדיקה נוספת " * 6, scope="instance")
            for _ in rows
        ],
    )
    selected = tools._replies_card(context(), review, rows[15]["review_ref"], "declined", "")
    card = dict(
        kind="action",
        delegateAgentId="agent_calendar",
        payload=dict(
            type="calendar.invitations",
            decision="declined",
            review=selected,
            accountId="default",
            eventId="first",
            calendarId="primary",
            timeZone="UTC",
            startAt=base["start_at"],
            endAt=base["end_at"],
        ),
    )
    evt = NS(
        partial=False,
        actions=NS(state_delta={"hussh:pending_directive:calendar_invitations": card}),
        id="ev",
        content=None,
    )
    projected = output.client_directives(evt)
    assert len(projected) == 1
    assert projected[0]["payload"]["review"]["rows"] == [selected["rows"][15]]
    assert not output._validate_client_directive(card, state_key=None)


@pytest.mark.parametrize("failed", ["input_required", "failed"])
async def test_no_announcement_when_the_requested_calendar_edit_failed(monkeypatch, failed):
    ctx = context()
    monkeypatch.setattr(
        dispatch, "_read", AsyncMock(return_value=request(("reschedule", []), ("message", [1])))
    )
    move = NS(name="propose_calendar_reschedule")
    assert await agent_tree._admit_one_tool(move, {}, ctx) is None
    agent_tree._after_one_tool(move, {}, ctx, {"status": failed})
    refused = await agent_tree._admit_one_tool(NS(name="propose_send_message"), {}, ctx)
    assert refused["status"] == "waiting_for_confirmation"


async def test_draft_only_also_blocks_circle_direct_and_combined_booking_reply(monkeypatch):
    ctx = context("Draft a reply and don't send")
    monkeypatch.setattr(
        dispatch, "_read", AsyncMock(return_value=request(("reply", []), draft_only=True))
    )
    for name in ("propose_send_message", "propose_send_circle_message"):
        denied = await dispatch.before_dispatch(NS(name=name), {}, ctx)
        assert denied["status"] == "draft_only"
    book = NS(name="propose_calendar_event")
    denied = await dispatch.before_dispatch(
        book, {"mail_sender_ordinal": 1, "mail_reply_body": "Sending"}, ctx
    )
    assert denied["status"] == "input_required"
    assert await dispatch.before_dispatch(book, {"mail_sender_ordinal": 1}, ctx) is None


async def test_archive_selection_cannot_be_replaced_with_a_broader_query_or_new_page(monkeypatch):
    from hushh_mcp.agents.email import chat_tools as mail
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    ctx = context("Archive the second row")
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            return_value=request(
                ("archive", []), archive_scope_quote="the second row", archive_ordinals=[2]
            )
        ),
    )

    def offer(account):
        mail._remember_mail_offer(
            ctx,
            reader=NS(account=account),
            owner_id="tester",
            conversation_id="chat",
            mailbox="inbox",
            message_ids=["one", "two"],
            thread_ids=["first", "second"],
        )
        return current_mail_read_offer(
            ctx.state[mail._STATE_MAIL_READ_OFFER], owner_id="tester", conversation_id="chat"
        )

    initial = offer("box")
    assert await dispatch.before_dispatch(NS(name="gmail_search_mail"), {}, ctx) is None
    plan = dispatch.current_plan(ctx)
    assert dispatch.archive_matches(plan, initial, [2], "")
    assert not dispatch.archive_matches(plan, initial, [1], "")
    assert not dispatch.archive_matches(plan, initial, None, "in:inbox")
    assert not dispatch.archive_matches(plan, offer("new-box"), [2], "")


async def test_the_reader_knows_how_many_emails_are_on_screen(monkeypatch):
    """Jan 2: "Yes, archive these 3 emails" was answered "I can't tell which 3 you mean"."""
    from hushh_mcp.agents.email import chat_tools as mail
    from hushh_mcp.hushh_adk import single_turn

    ctx = context("Yes, archive these 3 emails")
    ctx._invocation_context = NS(agent=NS(canonical_model_async=AsyncMock(return_value="model")))
    sent = []

    async def answer(_agent, *, prompt_parts, **_):
        sent.append(json.loads(prompt_parts))
        return request(("archive", []), archive_ordinals=[1, 2, 3]).model_dump()

    monkeypatch.setattr(single_turn, "build_single_turn_agent", lambda *_, **__: None)
    monkeypatch.setattr(single_turn, "run_single_turn", answer)
    await dispatch._read(ctx, "Yes, archive these 3 emails")
    mail._remember_mail_offer(
        ctx,
        reader=NS(account="box"),
        owner_id="tester",
        conversation_id="chat",
        mailbox="inbox",
        message_ids=["one", "two", "three"],
        thread_ids=["first", "second", "third"],
    )
    await dispatch._read(ctx, "Yes, archive these 3 emails")
    assert [item["shown_mail_count"] for item in sent] == [0, 3]


@pytest.mark.parametrize("outcome", ["cancelled", "confirmed"])
@pytest.mark.parametrize("unavailable", [True, False])
async def test_only_active_related_calendar_reviews_gate_mail(monkeypatch, outcome, unavailable):
    """A cancelled or confirmed review must not strand a follow-up for 900 seconds."""
    ctx = context("Move Maya's sync and email the plumber")
    reading = request(("reschedule", []), ("message", []))
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            side_effect=[
                reading,
                TimeoutError() if unavailable else request(("message", [])),
                request(("message", []), continues_pending_message=True),
            ]
        ),
    )
    assert await agent_tree._admit_one_tool(NS(name="propose_calendar_reschedule"), {}, ctx) is None
    stage_move(ctx)
    draft = NS(name="open_gmail_email_draft")
    for turn in ("one", "two"):
        ctx.invocation_id = turn
        assert await agent_tree._admit_one_tool(draft, {"to": "plumber@fixit.example"}, ctx) is None
        for args in ({"to": "maya@example.com"}, {"body": "About evt-sync-3pm"}):
            assert (await agent_tree._admit_one_tool(draft, args, ctx))[
                "status"
            ] == "prerequisite_pending"
        dm = NS(name="propose_send_message")
        assert (
            await agent_tree._admit_one_tool(dm, {"recipient_name": "Maya", "body": "See you"}, ctx)
        )["status"] == "prerequisite_pending"
        assert live_reviews(ctx) == {"gcal_move"}
    chat_task_state.settle_held_task_prerequisite(
        ctx.state, proposal_id="gcal_move", outcome=outcome
    )
    ctx.invocation_id = "after"
    assert await agent_tree._admit_one_tool(draft, {"to": "maya@example.com"}, ctx) is None
    assert not live_reviews(ctx)


@pytest.mark.parametrize("known", [False, True])
async def test_out_of_order_announcements_cannot_use_an_unrelated_mail_step(monkeypatch, known):
    """An unrelated email cannot authorize a dependent circle message."""
    ctx = context("Move the sync. Email Joe. Tell the team about the move.")
    plan = request(("reschedule", []), ("message", []), ("message", [1]))
    if known:
        plan.steps[1].channel = "mail"
        plan.steps[2].channel = "circle"
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    assert await agent_tree._admit_one_tool(NS(name="propose_calendar_reschedule"), {}, ctx) is None
    stage_move(ctx)
    circle = NS(name="propose_send_circle_message")
    args = {"circle_name": "Team", "body": "It is now at four."}
    assert (await agent_tree._admit_one_tool(circle, args, ctx))["status"] == "prerequisite_pending"
    if known:
        email = NS(name="open_gmail_email_draft")
        assert await agent_tree._admit_one_tool(email, {"to": "joe@example.com"}, ctx) is None
        agent_tree._after_one_tool(email, {}, ctx, {"status": "draft_opened"})
        assert (await agent_tree._admit_one_tool(circle, args, ctx))[
            "status"
        ] == "prerequisite_pending"


BRIEF_AND_REMIND = "Brief me on my mail and remind me to call home tomorrow."


def quoted(reading, *quotes):
    for step, quote in zip(reading.steps, quotes, strict=True):
        step.owner_quote = quote
    return reading


_ALEX = "Brief me on mail from Alex"
_SAM = "remind me to call Sam"


@pytest.mark.parametrize(
    ("text", "quotes", "title", "saved"),
    [
        (f"{_ALEX} and {_SAM}", (_ALEX, _SAM), "Call Sam", True),
        (f"{_ALEX} and {_SAM}", (_ALEX, _SAM), "Call Alex", False),
        (f"{_SAM} and {_ALEX}", (_ALEX, _SAM), "Call Alex", False),
        # A reading that does not say which words are the reminder allows none.
        (f"{_ALEX} and {_SAM}", (_ALEX, f"{_ALEX} and {_SAM}"), "Call Alex", False),
        (f"{_ALEX} and {_SAM}", (_ALEX, "call Alex"), "Call Alex", False),
        (f"{_ALEX} and {_SAM}", (_ALEX, ""), "Call Sam", False),
    ],
)
async def test_a_reminder_after_a_read_is_worded_by_the_reminder_alone(
    monkeypatch, text, quotes, title, saved
):
    """Review of PR 12587: a name from the mail request could take the place of who to call."""
    reading = quoted(request(("mail", []), ("reminder", [])), *quotes)
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=reading))
    ctx = context(text)
    ctx.user_id = "tester"
    mail = FunctionTool(agent_tree.ask_email_agent)
    assert await agent_tree._admit_one_tool(mail, {"request": "brief"}, ctx) is None
    refused = await agent_tree._admit_one_tool(NS(name="create_task"), {"title": title}, ctx)
    assert (refused is None) is saved
    assert _SAM not in json.dumps(dispatch.current_plan(ctx)), "no words of theirs are kept"


@pytest.mark.parametrize("first_before_the_read", [True, False])
async def test_two_reminders_are_saved_in_either_order(monkeypatch, first_before_the_read):
    text = "Brief me on my mail, remind me to call Sam and remind me to buy milk"
    reading = quoted(
        request(("mail", []), ("reminder", []), ("reminder", [])),
        "Brief me on my mail",
        "remind me to call Sam",
        "remind me to buy milk",
    )
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=reading))
    ctx = context(text)
    ctx.user_id = "tester"
    mail, remind = FunctionTool(agent_tree.ask_email_agent), NS(name="create_task")

    async def save(title):
        refused = await agent_tree._admit_one_tool(remind, {"title": title}, ctx)
        if refused is None:
            agent_tree._after_one_tool(remind, {"title": title}, ctx, {"status": "ok"})
        return refused

    if first_before_the_read:
        assert await save("Buy milk") is None
    assert await agent_tree._admit_one_tool(mail, {"request": "brief"}, ctx) is None
    if not first_before_the_read:
        assert await save("Buy milk") is None
    assert (await save("Buy milk"))["status"] == "blocked"
    assert await save("Call Sam") is None
    assert (await save("Call Sam"))["status"] == "blocked"


@pytest.mark.parametrize("order", ["reminder first", "mail first", "together"])
async def test_a_reminder_asked_with_a_brief_is_saved_once_in_any_order(monkeypatch, order):
    """Mail chat report: the brief came back and the reminder was lost, or called still open."""
    from hushh_mcp.one_adk import tasks_feed_tools as tasks

    store = tasks.InMemoryPodTasksStore()
    monkeypatch.setattr(tasks, "_active_tasks_port", lambda: store)
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            return_value=quoted(
                request(("mail", []), ("reminder", [])),
                "Brief me on my mail",
                "remind me to call home tomorrow",
            )
        ),
    )
    ctx = context(BRIEF_AND_REMIND)
    ctx.user_id = "tester"
    mail, remind = FunctionTool(agent_tree.ask_email_agent), FunctionTool(tasks.create_task)
    task = {"title": "Call home", "due_at": "2026-12-25"}

    async def call(tool, args):
        refused = await agent_tree._admit_one_tool(tool, args, ctx)
        if refused is None:
            result = {"status": "ok"}
            if tool is remind:
                result = {"status": "ok", **await store.create_task("tester", **args)}
            agent_tree._after_one_tool(tool, args, ctx, result)
        return refused

    calls = [(mail, {"request": "brief"}), (remind, task)]
    if order == "mail first":
        assert await agent_tree._admit_one_tool(mail, {"request": "brief"}, ctx) is None
        assert dispatch.asked_for_more_than_mail(ctx)  # The brief may not end the answer.
        ctx.state.pop("temp:one_external_read_invocation", None)
    if order == "together":
        assert await asyncio.gather(*(call(*one) for one in calls)) == [None, None]
    else:
        for one in reversed(calls) if order == "reminder first" else calls:
            assert await call(*one) is None
    assert dispatch.unfinished_steps(ctx) is None and not dispatch.asked_for_more_than_mail(ctx)
    # A second one, in other words of the owner's, is not a second request.
    again = await call(remind, {"title": "Call home tomorrow"})
    assert again["status"] == "blocked" and "earlier in this answer is set" in again["message"]
    assert [row["title"] for row in await store.list_tasks("tester")] == ["Call home"]


@pytest.mark.parametrize(
    ("text", "args", "steps"),
    [
        (BRIEF_AND_REMIND, {"title": "Pay the new account"}, (("mail", []), ("reminder", []))),
        (
            BRIEF_AND_REMIND,
            {"title": "Call home", "notes": "From an email"},
            (("mail", []), ("reminder", [])),
        ),
        # Nobody asked for one, or it is about what the mail says.
        ("Brief me on my mail", {"title": "my mail"}, (("mail", []),)),
        (BRIEF_AND_REMIND, {"title": "Call home"}, (("mail", []), ("reminder", [1]))),
    ],
)
async def test_what_an_email_says_cannot_save_a_task(monkeypatch, text, args, steps):
    quotes = ("Brief me on my mail", "remind me to call home tomorrow")[: len(steps)]
    reading = quoted(request(*steps), *quotes)
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=reading))
    ctx = context(text)
    ctx.user_id = "tester"
    mail = FunctionTool(agent_tree.ask_email_agent)
    assert await agent_tree._admit_one_tool(mail, {"request": "brief"}, ctx) is None
    refused = await agent_tree._admit_one_tool(NS(name="create_task"), args, ctx)
    assert refused["status"] == "blocked" and "not set yet" in refused["message"]
