"""Core consent checks for conditional dispatch, source identity and live proposal projection."""

import asyncio
import json
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest
from google.genai import types

from hushh_mcp.agents.calendar import tools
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


async def test_parallel_announcement_waits_for_exact_owner_account_and_action_receipt(monkeypatch):
    ctx = context()
    read = AsyncMock(
        side_effect=[
            request(("reschedule", []), ("message", [])),
            request(("message", []), continues_pending_message=True),
        ]
    )
    monkeypatch.setattr(dispatch, "_read", read)
    move = NS(name="propose_calendar_reschedule")
    draft = NS(name="open_gmail_email_draft")
    denied, allowed = await asyncio.gather(
        *(dispatch.before_dispatch(tool, {}, ctx) for tool in (draft, move))
    )
    assert allowed is None and denied["status"] == "waiting_for_confirmation"
    management = NS(name="gmail_manage_drafts")
    for action in ("create", "update"):
        assert (await dispatch.before_dispatch(management, {"action": action}, ctx))[
            "status"
        ] == "waiting_for_confirmation"
    assert await dispatch.before_dispatch(management, {"action": "list"}, ctx) is None
    read.assert_awaited_once()
    dispatch.record_step(
        move,
        ctx,
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_exact",
            "plan": {"account_id": "secondary"},
        },
    )
    assert "Waiting for confirmation" in dispatch.unfinished_steps(ctx).parts[0].text
    assert (
        output._mail_draft_tool_response(
            draft.name,
            {
                "status": "draft_opened",
                "depends_on": "gcal_exact",
                "draft": {"body": "Moved", "to": "person@example.test"},
            },
        )
        is None
    )
    ctx.invocation_id = "two"
    verified = {"status": "confirmed", "action": "reschedule", "account_id": "secondary"}
    get = AsyncMock(
        side_effect=[
            None,
            dict(verified, account_id="default"),
            dict(verified, action="cancel"),
            verified,
        ]
    )
    monkeypatch.setattr(
        tools, "_calendar_service", lambda _: NS(proposals=NS(executed_receipt=get))
    )
    for _ in range(3):
        assert (await dispatch.before_dispatch(draft, {}, ctx))[
            "status"
        ] == "waiting_for_confirmation"
    assert await dispatch.before_dispatch(draft, {}, ctx) is None
    get.assert_awaited_with(user_id="tester", proposal_id="gcal_exact")
    ctx.state["hussh:conversation_id"] = "another"
    assert dispatch.current_plan(ctx) is None


@pytest.mark.parametrize("separate", [False, True])
async def test_calendar_edit_waits_for_only_the_live_related_reviews(monkeypatch, separate):
    """A superseded review cannot strand an announcement or release its siblings."""
    from tests.agents.test_calendar_guest_review import Chat

    chat = Chat(monkeypatch)
    book = NS(name="propose_calendar_event")
    draft = NS(name="open_gmail_email_draft")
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
    dispatch.record_step(book, ctx, first)
    ctx = chat.context("also book Cy at 6" if separate else "6 PM instead")
    assert await dispatch.before_dispatch(book, {}, ctx) is None
    args = {"attendee_names": ["Cy"], "new_meeting": True} if separate else {}
    second = await chat.call(ctx, hour=18, **args)
    dispatch.record_step(book, ctx, second)
    assert first["proposal_id"] != second["proposal_id"]
    confirmed = set()

    async def receipt(*, user_id, proposal_id):
        assert user_id == "owner"
        if proposal_id in confirmed:
            return {"status": "confirmed", "action": "create", "account_id": "default"}
        return None

    chat.service.proposals.executed_receipt = receipt
    ctx = chat.context("Now draft the message")
    assert (await dispatch.before_dispatch(draft, {}, ctx))["status"] == "waiting_for_confirmation"
    confirmed.add(second["proposal_id"])
    if separate:
        assert (await dispatch.before_dispatch(draft, {}, ctx))[
            "status"
        ] == "waiting_for_confirmation"
        confirmed.add(first["proposal_id"])
    assert await dispatch.before_dispatch(draft, {}, ctx) is None
    chat.service.execute.assert_not_awaited()


@pytest.mark.parametrize(
    "change", ["same", "event", "calendar", "grant", "executing", "owner", "chat"]
)
async def test_only_a_verified_cancellation_edit_retires_its_earlier_review(monkeypatch, change):
    """An edit releases a dependent draft only after its own confirmation."""
    from tests.agents.test_calendar_guest_review import Chat

    chat = Chat(monkeypatch)
    cancel = NS(name="propose_calendar_cancellation")
    draft = NS(name="open_gmail_email_draft")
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
    dispatch.record_step(cancel, ctx, first)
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
    dispatch.record_step(cancel, ctx, second)
    if change == "same":
        chat.supersede.assert_awaited_with(user_id="owner", proposal_id=first["proposal_id"])
    else:
        chat.supersede.assert_not_awaited()

    async def receipt(*, user_id, proposal_id):
        assert user_id == "owner"
        if proposal_id == second["proposal_id"]:
            return {"status": "confirmed", "action": "cancel", "account_id": "default"}
        return None

    chat.service.proposals.executed_receipt = receipt
    ctx = chat.context("Draft that message now")
    guard = await dispatch.before_dispatch(draft, {}, ctx)
    if change == "same":
        assert guard is None
    else:
        assert guard and guard["status"] == "waiting_for_confirmation"
    chat.service.execute.assert_not_awaited()


async def test_failed_correction_cannot_use_the_previous_confirmed_receipt(monkeypatch):
    ctx = context()
    move = NS(name="propose_calendar_reschedule")
    reader = AsyncMock(
        side_effect=[
            request(("reschedule", [])),
            request(("reschedule", []), ("message", [1]), continues_pending_message=True),
            request(("message", []), continues_pending_message=True),
        ]
    )
    monkeypatch.setattr(dispatch, "_read", reader)
    assert await dispatch.before_dispatch(move, {}, ctx) is None
    dispatch.record_step(move, ctx, {"status": "confirmation_required", "proposal_id": "gcal_a"})
    ctx.invocation_id = "edit"
    assert await dispatch.before_dispatch(move, {}, ctx) is None
    dispatch.record_step(move, ctx, {"status": "input_required"})
    ctx.invocation_id = "followup"
    old = AsyncMock(return_value={"status": "confirmed", "action": "reschedule"})
    monkeypatch.setattr(
        tools, "_calendar_service", lambda _: NS(proposals=NS(executed_receipt=old))
    )
    guard = await dispatch.before_dispatch(NS(name="open_gmail_email_draft"), {}, ctx)
    assert guard and guard["status"] == "waiting_for_confirmation"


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
    assert blocked and blocked["status"] == "waiting_for_confirmation"


async def test_separate_announcement_alongside_an_invite_stays_on_hold(monkeypatch):
    ctx = context("Invita a Lea y avisa al equipo")
    plan = request(("create", []), ("message", []))
    plan.steps[0].owner_quote = "Invita a Lea"
    plan.steps[1].owner_quote = "avisa al equipo"
    monkeypatch.setattr(dispatch, "_read", AsyncMock(return_value=plan))
    book = NS(name="propose_calendar_event")
    assert await dispatch.before_dispatch(book, {"attendee_names": ["Lea"]}, ctx) is None
    dispatch.record_step(book, ctx, {"status": "confirmation_required", "proposal_id": "gcal_A"})
    prompt = NS(contents=[])
    dispatch.steps_before_model(ctx, prompt)
    tail = json.loads(prompt.contents[0].parts[0].text)
    assert tail["message_waits_for_calendar_confirmation"]
    assert dispatch.unfinished_steps(ctx).parts[0].text == "\n\nMessage · Waiting for confirmation"
    lookup = AsyncMock(return_value=None)
    monkeypatch.setattr(
        tools, "_calendar_service", lambda _: NS(proposals=NS(executed_receipt=lookup))
    )
    blocked = await dispatch.before_dispatch(NS(name="propose_send_circle_message"), {}, ctx)
    assert blocked["status"] == "waiting_for_confirmation"
    lookup.assert_awaited_once_with(user_id="tester", proposal_id="gcal_A")


async def test_missing_or_cyclic_plan_and_model_send_never_dispatch(monkeypatch):
    ctx = context()
    reader = AsyncMock(side_effect=[TimeoutError(), request(("message", []), ("cancel", [1]))])
    monkeypatch.setattr(dispatch, "_read", reader)
    for turn in ("one", "two"):
        ctx.invocation_id = turn
        assert (await dispatch.before_dispatch(NS(name="open_gmail_reply_draft"), {}, ctx))[
            "status"
        ] == "input_required"
        assert dispatch.draft_only(ctx, "send")
        assert (
            await dispatch.before_dispatch(
                NS(name="gmail_manage_drafts"), {"action": "send_prepared", "confirmed": True}, ctx
            )
        )["status"] == "confirmation_required"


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
async def test_an_unresolved_change_cannot_be_announced_after_an_intervening_read(
    monkeypatch, failed
):
    ctx = context()
    reader = AsyncMock(
        side_effect=[
            request(("reschedule", []), ("message", [1])),
            request(("mail", [])),
            request(("message", []), continues_pending_message=True),
        ]
    )
    monkeypatch.setattr(dispatch, "_read", reader)
    move = NS(name="propose_calendar_reschedule")
    assert await dispatch.before_dispatch(move, {}, ctx) is None
    dispatch.record_step(move, ctx, {"status": failed})
    ctx.invocation_id = "two"
    assert await dispatch.before_dispatch(NS(name="ask_email_agent"), {}, ctx) is None
    ctx.invocation_id = "three"
    refused = await dispatch.before_dispatch(NS(name="propose_send_message"), {}, ctx)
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


@pytest.mark.parametrize("lookup", ["list_circle_members", "list_recent_messages"])
@pytest.mark.parametrize("confirmed,related", [(False, True), (True, True), (False, False)])
async def test_later_message_after_a_single_move_requires_its_receipt_only_if_related(
    monkeypatch, confirmed, related, lookup
):
    ctx = context("Move the check-in")
    monkeypatch.setattr(
        dispatch,
        "_read",
        AsyncMock(
            side_effect=[
                request(("reschedule", [])),
                request(("message", []), continues_pending_message=related),
            ]
        ),
    )
    move = NS(name="propose_calendar_reschedule")
    assert await dispatch.before_dispatch(move, {}, ctx) is None
    dispatch.record_step(move, ctx, {"status": "confirmation_required", "proposal_id": "gcal_A"})
    ctx.invocation_id = "new"
    receipt = (
        {"status": "confirmed", "action": "reschedule", "account_id": "default"}
        if confirmed
        else None
    )
    read = AsyncMock(return_value=receipt)
    monkeypatch.setattr(
        tools, "_calendar_service", lambda _: NS(proposals=NS(executed_receipt=read))
    )
    assert await dispatch.before_dispatch(NS(name=lookup), {}, ctx) is None
    text = dispatch.unfinished_steps(ctx)
    blocked = await dispatch.before_dispatch(NS(name="open_gmail_email_draft"), {}, ctx)
    if related and not confirmed:
        assert text.parts[0].text == "\n\nMessage · Waiting for confirmation"
        assert blocked["status"] == "waiting_for_confirmation"
    else:
        assert text is None and blocked is None
    if not related:
        read.assert_not_awaited()


@pytest.mark.parametrize("initial", ["absent", "timeout", "omitted", "planned"])
async def test_timeout_on_message_keeps_the_exact_calendar_review(monkeypatch, initial):
    ctx = context("Move the meeting")
    move = NS(name="propose_calendar_reschedule")
    ref = {"kind": "reschedule", "proposal": "gcal_exact", "account": "second"}
    if initial != "absent":
        first = (
            TimeoutError()
            if initial == "timeout"
            else request(("reschedule", []))
            if initial == "planned"
            else request()
        )
        monkeypatch.setattr(dispatch, "_read", AsyncMock(side_effect=[first]))
        assert await dispatch.before_dispatch(move, {}, ctx) is None
    review = {
        "status": "confirmation_required",
        "proposal_id": "gcal_exact",
        "directive": {"payload": {"accountId": "second"}},
    }
    dispatch.record_step(move, ctx, review)
    if initial == "absent":
        dispatch.record_step(move, ctx, review)
    assert dispatch.current_plan(ctx)["waiting_on"] == [ref]

    ctx.invocation_id = "second"
    ctx.user_content = types.Content(
        role="user", parts=[types.Part(text="Message the team about that")]
    )
    monkeypatch.setattr(dispatch, "_read", AsyncMock(side_effect=TimeoutError()))
    receipt = AsyncMock(return_value=None)

    def service(account):
        assert account == "second"
        return NS(proposals=NS(executed_receipt=receipt))

    monkeypatch.setattr(tools, "_calendar_service", service)
    assert await dispatch.before_dispatch(NS(name="list_recent_messages"), {}, ctx) is None
    assert dispatch.unfinished_steps(ctx) is None
    receipt.assert_not_awaited()
    blocked = await dispatch.before_dispatch(NS(name="open_gmail_email_draft"), {}, ctx)
    assert blocked["status"] == "waiting_for_confirmation"
    assert dispatch.current_plan(ctx)["waiting_on"] == [ref]
    assert dispatch.unfinished_steps(ctx).parts[0].text == "\n\nMessage · Waiting for confirmation"
    receipt.assert_awaited_once_with(user_id="tester", proposal_id="gcal_exact")


@pytest.mark.parametrize("active", [True, False])
async def test_timeout_never_invents_a_dependency_on_a_settled_or_foreign_review(
    monkeypatch, active
):
    ctx = context("Move the meeting")
    move = NS(name="propose_calendar_reschedule")
    monkeypatch.setattr(
        dispatch, "_read", AsyncMock(side_effect=[request(("reschedule", [])), TimeoutError()])
    )
    assert await dispatch.before_dispatch(move, {}, ctx) is None
    dispatch.record_step(
        move, ctx, {"status": "confirmation_required", "proposal_id": "gcal_exact"}
    )
    ctx.invocation_id = "second"
    if not active:
        ctx.state["hussh:conversation_id"] = "another"
    receipt = AsyncMock(
        return_value={"status": "confirmed", "action": "reschedule", "account_id": "default"}
    )
    monkeypatch.setattr(
        tools, "_calendar_service", lambda _: NS(proposals=NS(executed_receipt=receipt))
    )
    refusal = await dispatch.before_dispatch(NS(name="open_gmail_email_draft"), {}, ctx)
    assert refusal["status"] == "input_required"
    assert dispatch.unfinished_steps(ctx) is None
    if active:
        receipt.assert_awaited_once_with(user_id="tester", proposal_id="gcal_exact")
    else:
        receipt.assert_not_awaited()
