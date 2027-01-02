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
from hushh_mcp.services.mail_brief_reconcile import Target
from hushh_mcp.services.mail_source_identity import seal_source_id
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
    assert result["tasks"]["open"] == []  # Undated tasks stay in Goals.
    [mail] = result["mail"]["untrusted_external_content"]
    assert mail["from"] == "b… (vendor.example)"
    # No address reaches the answer, and an older list can no longer be picked from by number.
    assert "@" not in json.dumps(result)
    assert day.context.state[chat_tools._STATE_MAIL_READ_OFFER] is None


async def test_only_typed_chat_is_asked_for_buttons(day):
    from hushh_mcp.agents.calendar.open_times import STATE_EXECUTION_SURFACE

    assert "[[next:" not in (await day.read())["next_step"]
    day.context.state[STATE_EXECUTION_SURFACE] = "typed_chat"
    assert "one button for each item" in (await day.read())["next_step"]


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
    """A mixed day answer retires the prior mail selection even if no mailbox can open."""
    day.context.state[chat_tools._STATE_MAIL_READ_OFFER] = {"message_ids": ["old"]}
    day.context.state[MISSING] = ["gmail"]
    day.calendar.return_value = {"status": "reconnect_required"}
    result = await day.read()
    assert result["mail"] == {"status": "not_connected"}
    assert day.context.state[chat_tools._STATE_MAIL_READ_OFFER] is None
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
    from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

    def box(name, *titles):
        source = seal_source_id(key=b"key", owner_user_id="owner", account=name, message_id=name)
        cards = [
            {
                "id": title,
                "title": title,
                "person": {"name": "Ari Vale"},
                "reason": "Asked for an answer",
                "actor": "owner",
                "on": NOW.date().isoformat(),
                "action": {"source_id": source},
                "kind": "reply",
                "due": {"date": NOW.date().isoformat()},
            }
            for title in titles
        ]
        picture = {"attention": cards, "updates": []} if titles else {}
        address = f"me@{name}.example"
        return SavedMailbox(
            name,
            name,
            name,
            address,
            name,
            picture=picture,
            current=True,
            targets={source: Target("thread", name, True)},
        )

    boxes = [box("home", "Sign the form"), box("work", "Send the deck"), box("old")]
    seen = {}

    async def saved(self, **asked):
        self.require_owner_session()
        await asked["require_access"]()
        seen.update(asked)
        return boxes, b"key"

    monkeypatch.setattr(pod_gmail_local.PodLocalEmailReadPort, "saved_mailboxes", saved)
    monkeypatch.setattr(pod_owner_cloud, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value="owner")
    )
    session = LOCAL_TOKEN_PREFIX + "synthetic"
    day.context.state["hussh:consent_token"] = store_request_secret(session)
    mail = (await day.read())["mail"]
    subjects = [one["subject"] for one in mail["untrusted_external_content"]]
    assert sorted(subjects) == ["Send the deck", "Sign the form"]
    assert mail["mailboxes_checked"] == 2
    assert mail["mailboxes_not_checked"] == ["m… (old.example)"]
    assert "@" not in json.dumps(mail) and seen["wait"] == day_brief._NEW_MAIL_SECONDS
    day.mail.assert_not_awaited()
    # A turn the hub admitted never opens the saved findings.
    seen.clear()
    day.context.state["hussh:consent_token"] = store_request_secret("a hub token")
    await day.read()
    assert not seen
    day.mail.assert_awaited_once()


async def test_day_facts_use_local_dates_and_active_scheduled_occurrences(day):
    """Day read contract: no undated or synthetic work before an owner-local due item."""
    from zoneinfo import ZoneInfo

    now = datetime(2027, 1, 1, 19, tzinfo=ZoneInfo("Asia/Kolkata"))
    tasks = [{"title": "Backlog"}] * 11 + [
        {"title": "Due today", "due_at": "2026-12-31T20:00:00Z"},
        {"title": "Later", "due_at": "2027-01-01T22:00:00Z"},
        {"title": "Sample", "due_at": "2027-01-01", "is_test": True},
    ]
    scheduled = [{"title": "Reminder", "schedule_id": "a", "next_run_at": int(now.timestamp())}]
    day.tasks.return_value = {"status": "ok", "tasks": tasks, "scheduled_tasks": scheduled}
    result = await day_brief._tasks(day.context, now)
    assert [item["title"] for item in result["open"]] == ["Due today", "Reminder"]
    assert result["open"][1]["scheduled"] is True


async def test_day_uses_only_real_scheduled_work_for_the_current_owner(monkeypatch):
    """The owner check and exclusion of synthetic schedules survive the production adapter."""
    from hushh_mcp.one_adk import tasks_feed_tools as tasks
    from hushh_mcp.services import pod_scheduled_runtime

    ctx = SimpleNamespace(
        state={tasks.STATE_USER_ID: "owner", tasks.STATE_EXECUTION_SURFACE: "typed_chat"},
        user_id="owner",
    )
    scheduled = {"title": "Reminder", "next_run_at": int(NOW.timestamp())}
    runtime = SimpleNamespace(
        access=SimpleNamespace(owner_id="owner"),
        list=AsyncMock(
            return_value=[{**scheduled, "id": str(i), "is_test": True} for i in range(50)]
            + [
                {**scheduled, "id": "synthetic", "synthetic": True},
                {**scheduled, "id": "real", "title": "Test launch"},
            ]
        ),
    )
    monkeypatch.setattr(pod_scheduled_runtime, "active_scheduled_tasks", lambda: runtime)
    with tasks.pod_tasks_feed_scope(tasks_port=tasks.InMemoryPodTasksStore()):
        result = await day_brief._tasks(ctx, NOW)
        assert [item["title"] for item in result["open"]] == ["Test launch"]
        runtime.access.owner_id = "other"
        assert not (await day_brief._tasks(ctx, NOW))["open"]
    runtime.list.assert_awaited_once()
