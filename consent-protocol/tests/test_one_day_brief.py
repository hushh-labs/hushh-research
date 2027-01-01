"""One look at the owner's day: every calendar and mailbox together, and what was not checked."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.agents.email import chat_tools
from hushh_mcp.one_adk import day_brief
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_MISSING_WORKSPACE_PROVIDERS as MISSING,
)
from hushh_mcp.services.email_delegated_read import current_mail_read_offer
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox

NOW = datetime.now(UTC).replace(microsecond=0)


def at(hours: float) -> dict[str, str]:
    return {"dateTime": (NOW + timedelta(hours=hours)).isoformat()}


def event(title, start, end, **facts):
    return {"title": title, "start": at(start), "end": at(end), "status": "confirmed", **facts}


@pytest.fixture
def day(monkeypatch):
    """An owner with two calendars and three mailboxes, none of them real."""
    guests = [
        {"email": "ari@example.com", "display_name": "Ari Vale", "response_status": "declined"},
        {"email": "me@example.com", "self": True, "response_status": "accepted"},
    ]
    events = [
        event("Finished", -2, -1),
        event("Launch review", 0.5, 1.5, ical_uid="shared", attendees=guests),
        # The same meeting on the owner's second calendar is one meeting.
        event("Launch review", 0.5, 1.5, ical_uid="shared"),
        event("Growth sync (host kim@vendor.example)", 1, 2, self_response_status="needsAction"),
        event("Not going", 1, 2, self_response_status="declined"),
    ]
    held = SimpleNamespace(
        calendar=AsyncMock(
            return_value={
                "status": "ok",
                "accounts": [{"status": "checked"}, {"status": "checked"}],
                "events": events,
            }
        ),
        mail=AsyncMock(
            return_value={
                "status": "ok",
                "untrusted_external_content": [
                    {
                        "subject": "Invoice due today",
                        "sender": "billing@vendor.example",
                        "sender_email": "billing@vendor.example",
                        "snippet": "Please confirm",
                    }
                ],
            }
        ),
        tasks=AsyncMock(return_value={"status": "ok", "tasks": [{"title": "Pay rent"}]}),
    )
    monkeypatch.setattr(calendar_tools, "day_events", held.calendar)
    monkeypatch.setattr(chat_tools, "gmail_search_mail", held.mail)
    monkeypatch.setattr(chat_tools, "_admitted_owner", AsyncMock(return_value=("owner", "chat")))
    monkeypatch.setattr("hushh_mcp.one_adk.tasks_feed_tools.list_tasks", held.tasks)
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    held.context = SimpleNamespace(state={"hussh:timezone": "UTC"}, user_id="owner")
    held.read = lambda: day_brief.read_my_day(held.context)
    return held


async def test_a_clash_a_decline_and_a_waiting_invitation_are_facts(day):
    day.context.state[chat_tools._STATE_MAIL_READ_OFFER] = {"message_ids": ["old"]}
    result = await day.read()
    launch, growth = result["calendar"]["events"]
    assert launch["title"] == "Launch review" and launch["same_time_as"] == [growth["title"]]
    assert growth["title"] == "Growth sync (host k… (vendor.example))"
    assert launch["declined_by"] == ["Ari Vale"]
    assert growth["waiting_for_your_reply"] is True
    assert result["tasks"]["open"] == [{"title": "Pay rent"}]
    [mail] = result["mail"]["untrusted_external_content"]
    assert mail["from"] == "b… (vendor.example)"
    # No address reaches the answer, and an older list can no longer be picked from by number.
    assert "@" not in json.dumps(result)
    assert day.context.state[chat_tools._STATE_MAIL_READ_OFFER] is None


async def test_only_typed_chat_is_asked_for_buttons(day):
    from hushh_mcp.agents.calendar.open_times import STATE_EXECUTION_SURFACE

    assert "[[next:" not in (await day.read())["next_step"]
    day.context.state[STATE_EXECUTION_SURFACE] = "typed_chat"
    typed = (await day.read())["next_step"]
    assert "one button for each item" in typed
    # The next turn sees the answer and not this result, so the link has to carry the number.
    assert "(#one-mail-read-N)" in typed


async def test_the_reads_run_together_and_a_slow_one_costs_nobody_the_rest(day, monkeypatch):
    monkeypatch.setattr(day_brief, "_SOURCE_SECONDS", 0.05)
    started = []

    async def slow(*_args, **_kwargs):
        started.append("calendar")
        await asyncio.sleep(5)

    async def mail(*_args, **_kwargs):
        started.append("mail")
        return {"status": "no_match"}

    monkeypatch.setattr(calendar_tools, "day_events", slow)
    monkeypatch.setattr(chat_tools, "gmail_search_mail", mail)
    result = await asyncio.wait_for(day.read(), 1)
    assert started == ["calendar", "mail"]
    assert result["calendar"] == {
        "status": "not_checked",
        "reason": "could not be read just now",
    }
    # Looked at and empty is not the same as not looked at.
    assert result["mail"]["status"] == "checked"


async def test_what_is_missing_or_lost_is_said_and_never_read(day):
    day.context.state[MISSING] = ["gmail"]
    day.calendar.return_value = {"status": "reconnect_required"}
    result = await day.read()
    assert result["mail"] == {"status": "not_connected"}
    day.mail.assert_not_awaited()
    assert result["calendar"]["reason"] == "needs to be connected again"
    # An account the owner's session may not use is not read either.
    day.context.state[MISSING] = []
    chat_tools._admitted_owner.return_value = None
    assert (await day.read())["mail"]["status"] == "not_checked"
    day.mail.assert_not_awaited()


async def test_every_mailbox_answers_from_what_mail_already_found(day, monkeypatch):
    from hushh_mcp.one_adk.request_secrets import store_request_secret
    from hushh_mcp.services import pod_gmail_local, pod_owner_cloud
    from hushh_mcp.services.mail_source_identity import seal_source_id
    from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

    key = b"k" * 32

    def box(name, *titles):
        cards = [
            {
                "id": title,
                "title": title,
                "person": {"name": "Ari Vale"},
                "reason": "Asked for an answer",
                "actor": "owner",
                "on": NOW.date().isoformat(),
                "action": {
                    "source_id": seal_source_id(
                        key=key,
                        owner_user_id="owner",
                        account=name,
                        message_id=title.replace(" ", "-"),
                    )
                },
                "due": {"date": NOW.date().isoformat()},
            }
            for title in titles
        ]
        coverage = {"initial_bootstrap_completed": True, "covered_since": None, "window_days": 7}
        picture = {"attention": cards, "updates": [], "coverage": coverage} if titles else {}
        address = f"me@{name}.example"
        return SavedMailbox(name, name, name, address, name, picture=picture, current=True)

    boxes = [box("home", "Sign the form"), box("work", "Send the deck"), box("old")]
    seen = {}

    async def saved(self, **asked):
        self.require_owner_session()
        await asked["require_access"]()
        seen.update(asked)
        return boxes, key

    monkeypatch.setattr(pod_gmail_local.PodLocalEmailReadPort, "saved_mailboxes", saved)
    monkeypatch.setattr(pod_owner_cloud, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr("hushh_mcp.services.mail_saved_brief.owner_acts", lambda _card: True)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value="owner")
    )
    session = LOCAL_TOKEN_PREFIX + "synthetic"
    day.context.state["hussh:consent_token"] = store_request_secret(session)
    mail = (await day.read())["mail"]
    subjects = [one["about"] for one in mail["untrusted_external_content"]]
    assert sorted(subjects) == ["Send the deck", "Sign the form"]
    assert mail["mailboxes_checked"] == 2
    assert mail["mailboxes_not_checked"] == ["m… (old.example)"]
    assert "@" not in json.dumps(mail) and seen["wait"] == day_brief._NEW_MAIL_SECONDS
    day.mail.assert_not_awaited()
    # Dev 1 Jan: "reply to Ari" after the day answer had to search, and opened another thread. Each
    # email now opens by its own number, which no place in a list the owner sees can be.
    assert mail["covers"] == f"mail since {(NOW - timedelta(days=7)).date().isoformat()}"
    offer = current_mail_read_offer(
        day.context.state[chat_tools._STATE_MAIL_READ_OFFER],
        owner_id="owner",
        conversation_id="chat",
    )
    opened = {
        one["about"]: (
            offer.message_id_at(one["email_number"]),
            offer.account_id_at(one["email_number"]),
        )
        for one in mail["untrusted_external_content"]
    }
    assert opened == {
        "Sign the form": ("Sign-the-form", "home"),
        "Send the deck": ("Send-the-deck", "work"),
    }
    assert [offer.message_id_at(place) for place in (1, 2, 9, 40, 43)] == [None] * 5
    # A turn the hub admitted never opens the saved findings.
    seen.clear()
    day.context.state["hussh:consent_token"] = store_request_secret("a hub token")
    await day.read()
    assert not seen
    day.mail.assert_awaited_once()


async def test_open_tasks_are_a_few_and_a_count(day):
    """Dev 1 Jan: the day answer listed ten tasks with no due date in a table of their own."""
    undated = [{"title": f"Later {n}", "priority": "normal"} for n in range(9)]
    call = {"title": "Call home", "due_at": NOW.isoformat()}
    day.tasks.return_value = {"status": "ok", "tasks": [*undated, call]}
    tasks = (await day.read())["tasks"]
    assert tasks["open"][0]["title"] == "Call home" and len(tasks["open"]) == 5
    assert tasks["more_open_tasks"] == 5
    # Old overdue tasks never push out today's, and a full page is not the whole count.
    old = [{"title": f"Old {n}", "due_at": f"2020-01-{n + 1:02}"} for n in range(6)]
    day.tasks.return_value = {"status": "ok", "tasks": [*old, call, *undated * 5][:50]}
    tasks = (await day.read())["tasks"]
    assert tasks["open"][0]["title"] == "Call home" and tasks["more_open_tasks"] == "45 or more"
