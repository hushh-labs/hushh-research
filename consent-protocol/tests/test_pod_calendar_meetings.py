"""Meeting files, notes and the Schedule brief for a private custody: owner session, own login, gated."""

import json

import httpx
import pytest

from api.middlewares.pod_ingress import is_app_surface
from api.routes.one import pod_calendar_meetings, pod_calendar_schedule
from hushh_mcp.services.calendar_read_runtime import read_flights
from tests import pod_connector_harness as h
from tests.test_pod_calendar_schedule import (
    DAY,
    EVENT,
    HEADERS,
    LIST_SCOPE,
    OWNER_CALENDAR,
    SECOND,
    TODAY,
    _event,
    _post,
    _serve,
)
from tests.test_pod_calendar_schedule import (
    two_accounts as two_accounts,
)


@pytest.fixture(autouse=True)
def _fresh_read_cache():
    """The short display-read copy is process-wide; every test starts without one."""
    read_flights().clear()
    yield
    read_flights().clear()


INSIGHTS = "/api/one/pod/calendar/insights"
LIBRARY = "/api/one/pod/calendar/meetings/library"
FILES = "/api/one/pod/calendar/meetings/files"
LINK = "/api/one/pod/calendar/meetings/file-link"
WORKSPACE = "/api/one/pod/calendar/meetings/workspace"
BRIEF = "/api/one/pod/calendar/schedule/brief"
FILE_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
OTHER_ID = "1ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210"


class _Resolver:
    """Stands in for the shared resolver: the doors, not Meet and Drive, are under test here."""

    def __init__(self, artifacts):
        self.artifacts = artifacts
        self.calls = []

    async def detail(self, **selection):
        self.calls.append(selection)
        return {
            "availability": {"recording": "available", "notes": "available"},
            "discovery": "checked",
            "complete": True,
            "event": {"title": "Planning meeting", "recurring_event_id": None},
            "artifacts": self.artifacts,
        }


def _file(kind, **over):
    return {
        "file_id": FILE_ID,
        "kind": kind,
        "state": "available",
        "title": "Planning recording" if kind == "recording" else "Notes by Gemini",
        "mime_type": "video/mp4" if kind == "recording" else "application/vnd.google-apps.document",
        "url": f"https://drive.google.com/file/d/{FILE_ID}/view",
        "can_download": False,
        "download_reason": "owner_restricted",
        "download_url": None,
        **over,
    }


@pytest.fixture
def served(monkeypatch, tmp_path):
    served = _serve(monkeypatch, tmp_path, (*h.SCOPES["calendar"], LIST_SCOPE))
    served.client.app.include_router(pod_calendar_meetings.router)
    served.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [_event()], "timeZone": "UTC"}
    )
    monkeypatch.setenv("ONE_PRIVATE_MEETING_FILES_ENABLED", "true")
    try:
        with served.client:
            yield served
    finally:
        h.uninstall()


def _resolver(monkeypatch, artifacts):
    resolver = _Resolver(artifacts)
    real = pod_calendar_meetings._artifacts

    def build(account_id="default"):
        calendar, schedule, _, account = real(account_id)
        return calendar, schedule, resolver, account

    monkeypatch.setattr(pod_calendar_meetings, "_artifacts", build)
    return resolver


def _digest(served):
    return _post(served, TODAY, {"date": DAY, "time_zone": "UTC"}).json()["events"][0]["id"]


@pytest.mark.parametrize(
    ("path", "body"),
    [
        (LIBRARY, {"date": DAY, "time_zone": "UTC"}),
        (FILES, {"id": "a" * 64, "date": DAY, "time_zone": "UTC"}),
        (LINK, {"id": "a" * 64, "date": DAY, "time_zone": "UTC", "artifact_ref": "a" * 16}),
        (WORKSPACE, {"id": "a" * 64, "date": DAY, "time_zone": "UTC"}),
    ],
)
def test_nothing_is_read_until_the_rollout_gate_is_on(served, monkeypatch, path, body):
    monkeypatch.delenv("ONE_PRIVATE_MEETING_FILES_ENABLED")
    response = _post(served, path, body)
    assert response.status_code == 404 and "NOT_ENABLED" in response.text
    assert served.google.requests == []


def test_files_name_a_meeting_by_digest_and_return_states_and_links_without_provider_ids(
    served, monkeypatch
):
    resolver = _resolver(monkeypatch, [_file("recording"), _file("notes")])
    body = {"id": _digest(served), "date": DAY, "time_zone": "UTC"}
    response = _post(served, FILES, body)
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["availability"] == {"recording": "available", "notes": "available"}
    assert {a["kind"] for a in data["artifacts"]} == {"recording", "notes"}
    assert all(
        len(a["artifact_ref"]) == 16 and a["url"].startswith("https://drive.google.com/")
        for a in data["artifacts"]
    )
    for private in [
        "event-1",
        OWNER_CALENDAR,
        '"file_id"',
        "private meeting body",
        "private@example.com",
    ]:
        assert private not in response.text
    # The resolver was asked for the exact provider event the digest named, never for content.
    assert resolver.calls[0]["event_id"] == "event-1" and resolver.calls[0]["content"] is False
    # Another day's digest, or one that was never returned, opens nothing.
    assert _post(served, FILES, {**body, "id": "b" * 64}).status_code == 404
    other_day = {**body, "date": "2030-01-01"}
    assert _post(served, FILES, other_day).status_code == 404


def test_a_link_is_only_given_for_a_file_that_is_available_right_now(served, monkeypatch):
    _resolver(
        monkeypatch,
        [_file("recording"), _file("notes", file_id=OTHER_ID, state="resource_denied", url=None)],
    )
    digest = _digest(served)
    refs = {
        a["kind"]: a["artifact_ref"]
        for a in _post(served, FILES, {"id": digest, "date": DAY, "time_zone": "UTC"}).json()[
            "artifacts"
        ]
    }
    base = {"id": digest, "date": DAY, "time_zone": "UTC"}
    opened = _post(served, LINK, {**base, "artifact_ref": refs["recording"]})
    assert opened.status_code == 200 and opened.json() == {
        "url": f"https://drive.google.com/file/d/{FILE_ID}/view",
        "format": "open",
    }
    restricted = _post(served, LINK, {**base, "artifact_ref": refs["recording"], "download": True})
    assert restricted.status_code == 403
    denied = _post(served, LINK, {**base, "artifact_ref": refs["notes"]})
    assert denied.status_code == 403
    assert _post(served, LINK, {**base, "artifact_ref": "c" * 16}).status_code == 403


def test_the_workspace_returns_notes_and_findings_from_the_shared_workspace_builder(
    served, monkeypatch
):
    _resolver(monkeypatch, [_file("notes")])
    seen = {}

    async def build(**options):
        seen.update(options)
        return {"original": {"text": "notes"}, "developments": {"followups": []}}

    monkeypatch.setattr("hushh_mcp.services.calendar_meeting_workspace.build_workspace", build)
    digest = _digest(served)
    response = _post(
        served,
        WORKSPACE,
        {
            "id": digest,
            "date": DAY,
            "time_zone": "UTC",
            "known": [{"ref": "r1", "text": "Send invites"}],
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["original"] == {"text": "notes"}
    assert seen["owner_id"] == h.OWNER_UID and seen["include_text"] is False
    assert seen["current"].event_id == "event-1" and seen["known"] == [
        {"ref": "r1", "text": "Send invites"}
    ]


@pytest.mark.parametrize("path", [INSIGHTS, LIBRARY, FILES, LINK, WORKSPACE, BRIEF])
@pytest.mark.parametrize(
    "headers", [{}, {"X-Consent-Token": "hub-token"}, {"Authorization": "Bearer foreign"}]
)
def test_every_door_refuses_a_non_owner_before_reading_the_body_or_google(served, path, headers):
    response = served.client.post(path, content="{", headers=headers)
    assert response.status_code in {401, 403}
    assert served.tokens.asks == [] and served.google.requests == []


@pytest.mark.parametrize("path", [INSIGHTS, LIBRARY, FILES, LINK, WORKSPACE, BRIEF])
@pytest.mark.parametrize("kind", ["device", "status", "foreign", "fenced"])
def test_every_door_refuses_wrong_role_scope_owner_or_a_stale_session(served, path, kind):
    if kind == "device":
        served.claims["role"] = "device"
    elif kind == "status":
        served.claims["scopes"] = ["pod.status"]
    elif kind == "foreign":
        served.state["owner"] = "different-owner"
    else:
        served.state["held"] = False
    response = _post(served, path, {"date": DAY, "time_zone": "UTC"})
    assert response.status_code in {401, 403, 409}
    assert served.google.requests == []


def test_the_brief_door_returns_only_verified_items_and_reports_an_unavailable_model(
    served, monkeypatch
):
    async def runner(_prompt):
        return {
            "items": [
                {
                    "kind": "overlap",
                    "headline": "Decide which to keep",
                    "meeting_refs": ["m1", "m2"],
                },
                {"kind": "focus", "headline": "Invented", "task_ref": "ghost", "slot_ref": "s1"},
            ]
        }

    real = __import__("hushh_mcp.services.calendar_schedule_brief", fromlist=["x"]).compose_brief

    async def compose(facts, prep, **options):
        return await real(facts, prep, runner=runner, **options)

    monkeypatch.setattr("hushh_mcp.services.calendar_schedule_brief.compose_brief", compose)
    facts = {
        "date": DAY,
        "time_zone": "UTC",
        "meetings": [
            {"ref": "m1", "title": "A", "phase": "upcoming"},
            {"ref": "m2", "title": "B", "phase": "upcoming"},
        ],
        "overlaps": [["m1", "m2"]],
        "tasks": [],
        "prep_sources": [],
    }
    response = _post(served, BRIEF, facts)
    assert response.status_code == 200, response.text
    assert [item["kind"] for item in response.json()["items"]] == ["overlap"]

    async def down(_prompt):
        raise RuntimeError("model down")

    async def failing(facts, prep, **options):
        return await real(facts, prep, runner=down, **options)

    monkeypatch.setattr("hushh_mcp.services.calendar_schedule_brief.compose_brief", failing)
    unavailable = _post(served, BRIEF, facts)
    assert unavailable.status_code == 503 and "CALENDAR_BRIEF_UNAVAILABLE" in unavailable.text
    assert json.loads(unavailable.text)["detail"]["code"] == "CALENDAR_BRIEF_UNAVAILABLE"


def test_the_event_door_and_the_day_read_still_work_beside_the_new_doors(served):
    digest = _digest(served)
    response = _post(served, EVENT, {"id": digest, "date": DAY, "time_zone": "UTC"})
    assert response.status_code == 200 and response.json()["event"]["id"] == digest
    assert pod_calendar_schedule.router is not pod_calendar_meetings.router
    assert HEADERS["Authorization"] == "Bearer owner-fixture"


async def test_the_shared_resolver_accepts_the_agents_own_login_as_its_calendar_grant(served):
    from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    calendar = pod_calendar_service()
    insights = CalendarInsightsService(
        schedule=CalendarScheduleService(calendar=calendar), account_id="default"
    )
    grant = await insights.grant(h.OWNER_UID)
    held = await calendar.connections.read_grant_binding(user_id=h.OWNER_UID, service="calendar")
    assert grant.account_id == "default" and grant.binding == held and grant.provider_subject
    # A different owner has no grant on this agent.
    with pytest.raises(Exception, match="Reconnect"):
        await insights.grant("someone-else")


def test_a_booked_event_is_recognised_on_the_next_read_by_the_same_keyed_ref(served):
    from types import SimpleNamespace

    from api.routes.one import pod_actions

    day = _post(served, TODAY, {"date": DAY, "time_zone": "UTC"}).json()["events"][0]
    assert len(day["event_ref"]) == 64 and "event-1" not in day["event_ref"]
    held = SimpleNamespace(account_subject="subject")
    ports = {"calendar": SimpleNamespace(connections=SimpleNamespace(require_current=lambda: held))}
    assert pod_actions._name_created_event is not None
    created = {"action": "create", "event": {"id": "event-1"}}
    # The pod's own login names both the same way, so a confirmed booking matches its later reads.
    from api.routes.one.pod_todo_sources import _key

    pod_actions._name_created_event(h.OWNER_UID, created, ports)
    assert created["event"]["event_ref"] == _key(h.OWNER_UID, "subject", "event:event-1")
    # A failure leaves a completed booking's result untouched.
    broken = {"action": "create", "event": {"id": "event-1"}}
    pod_actions._name_created_event(h.OWNER_UID, broken, {"calendar": SimpleNamespace()})
    assert "event_ref" not in broken["event"]


@pytest.mark.parametrize("mode", ["overview", "history"])
def test_calendar_insights_rejects_unheld_or_malformed_accounts(served, mode):
    for account, status in [("cd" * 16, 409), ("../default", 422)]:
        answer = served.client.post(
            "/api/one/pod/calendar/meetings/library",
            json={"date": DAY, "time_zone": "UTC", "mode": mode, "account_id": account},
            headers=HEADERS,
        )
        assert answer.status_code == status, answer.text
    assert served.google.requests == []


async def test_past_meetings_search_keeps_sealed_cancellations_when_google_drops_the_event(served):
    from datetime import UTC, datetime, timedelta

    from hushh_mcp.services.pod_action_proposals import pod_action_proposals

    store = pod_action_proposals()
    date = (datetime.now(UTC).date() - timedelta(days=46)).isoformat()
    reason = "Customer requested a different week"
    day = datetime.now(UTC).date().isoformat()
    event = {
        **_event(),
        "start": {"dateTime": f"{date}T10:00:00Z"},
        "end": {"dateTime": f"{date}T10:30:00Z"},
    }
    path = f"{h.CALENDAR}/calendars/{OWNER_CALENDAR}/events"
    served.google.on("GET", path, {"items": [event], "timeZone": "UTC"})
    issued = await store.issue(
        kind="calendar",
        owner_id=h.OWNER_UID,
        payload={
            "action": "cancel",
            "plan": {
                "account_id": "default",
                "calendar_id": "primary",
                "event_id": "gone-event",
                "current_event": {
                    "title": "Customer briefing",
                    "start": event["start"],
                    "end": event["end"],
                },
                "connection_binding": [h.OWNER_UID, "calendar", "fixture-grant", h.SUBJECT],
                "cancel_reason": reason,
            },
        },
    )
    assert await store.claim(
        proposal_id=issued["proposal_id"], owner_id=h.OWNER_UID, kind="calendar"
    )
    request = {"date": day, "time_zone": "UTC", "mode": "history"}
    before = _post(served, LIBRARY, request)
    assert before.status_code == 200, before.text
    assert all(item["cancel_reason"] is None for item in before.json()["meetings"])
    await store.settle(proposal_id=issued["proposal_id"], status="executed")
    after = _post(served, LIBRARY, {**request, "query": "Customer requested"})
    assert after.status_code == 200, after.text
    assert any(
        item["status"] == "cancelled" and item["cancel_reason"] == reason
        for item in after.json()["meetings"]
    )
    assert "gone-event" not in after.text
    assert h.query(served.google.calls("GET", path)[0])["showDeleted"] == ["true"]
    from hushh_mcp.services.calendar_insights_memory import CalendarInsightsMemory

    memory = CalendarInsightsMemory(h.OWNER_UID, "default", h.SUBJECT, True)
    await memory.put(
        "outcome", calendar_id="primary", event_id=event["id"], fields={"text": "Confirmed rollout"}
    )
    archive = _post(served, LIBRARY, {**request, "mode": "archive"})
    assert archive.status_code == 200, archive.text
    rows = archive.json()["events"]
    assert any(row.get("cancel_reason") == reason for row in rows)
    assert any(row.get("outcome") == "Confirmed rollout" for row in rows)


def test_activity_selects_each_grant_and_requests_deleted_only_for_history(
    two_accounts, monkeypatch
):
    two_accounts.client.app.include_router(pod_calendar_meetings.router)
    monkeypatch.setenv("ONE_PRIVATE_MEETING_FILES_ENABLED", "false")
    two_accounts.google.on(
        "GET",
        f"{h.CALENDAR}/calendars/{OWNER_CALENDAR}/events",
        {
            "items": [_event("owned"), {**_event("removed"), "status": "cancelled"}],
            "timeZone": "UTC",
        },
    )
    params = {"date": DAY, "time_zone": "UTC"}
    assert is_app_surface(INSIGHTS)
    denied = two_accounts.client.post(INSIGHTS, json={**params, "mode": "activity"})
    assert denied.status_code == 401
    unsupported = _post(two_accounts, INSIGHTS, {**params, "mode": "files"})
    assert unsupported.status_code == 422
    assert not two_accounts.google.requests
    first = _post(two_accounts, INSIGHTS, {**params, "mode": "activity"})
    other = _post(two_accounts, INSIGHTS, {**params, "mode": "archive", "account_id": SECOND})
    assert first.status_code == other.status_code == 200, (first.text, other.text)
    assert other.json()["account_id"] == SECOND
    assert first.json()["events"][0]["id"] != other.json()["events"][0]["id"]
    assert "removed" not in other.text
    assert any(event["status"] == "cancelled" for event in other.json()["events"])
    assert SECOND in two_accounts.tokens.account_asks
    calls = [
        request for request in two_accounts.google.requests if request.url.path.endswith("/events")
    ]
    assert [request.url.params.get("showDeleted") for request in calls] == [None, "true"]
    legacy = _post(two_accounts, LIBRARY, {**params, "mode": "archive", "account_id": SECOND})
    assert legacy.status_code == 200, legacy.text
    assert legacy.json() == other.json()


@pytest.mark.parametrize(
    ("account_id", "status"), [("7b" * 16, 409), ("../unheld", 422), ("all", 422)]
)
def test_activity_refuses_unheld_account_without_falling_back(two_accounts, account_id, status):
    two_accounts.client.app.include_router(pod_calendar_meetings.router)
    result = _post(
        two_accounts,
        INSIGHTS,
        {"date": DAY, "time_zone": "UTC", "account_id": account_id, "mode": "activity"},
    )
    assert result.status_code == status, result.text
    assert not two_accounts.google.requests


def test_activity_keeps_working_provider_calendars_when_another_fails(served):
    served.google.on(
        "GET",
        f"{h.CALENDAR}/users/me/calendarList",
        {
            "items": [
                {"id": OWNER_CALENDAR, "primary": True, "summary": "Owner", "accessRole": "owner"},
                {
                    "id": "work-calendar",
                    "summary": "Work",
                    "accessRole": "reader",
                    "selected": True,
                },
            ]
        },
    )
    served.google.on(
        "GET", f"{h.CALENDAR}/calendars/{OWNER_CALENDAR}/events", {"items": [_event()]}
    )
    served.google.on(
        "GET",
        f"{h.CALENDAR}/calendars/work-calendar/events",
        {"error": {"message": "Calendar unavailable"}},
        status=503,
    )
    result = _post(served, INSIGHTS, {"date": DAY, "time_zone": "UTC", "mode": "activity"})
    assert result.status_code == 200, result.text
    assert result.json()["complete"] is False
    assert [event["title"] for event in result.json()["events"]] == ["Planning meeting"]
    assert served.google.calls("GET", f"{h.CALENDAR}/calendars/work-calendar/events")


def test_archive_keeps_the_first_page_when_the_next_page_fails(served):
    from datetime import UTC, datetime, timedelta

    yesterday = (datetime.now(UTC) - timedelta(days=1)).date().isoformat()
    event = {
        **_event(),
        "start": {"dateTime": f"{yesterday}T10:00:00Z"},
        "end": {"dateTime": f"{yesterday}T10:30:00Z"},
    }
    path = f"{h.CALENDAR}/calendars/{OWNER_CALENDAR}/events"

    def list_events(request):
        if request.url.params.get("pageToken") == "page-two":
            return httpx.Response(503, json={"error": {"message": "Page unavailable"}})
        return httpx.Response(
            200,
            json={"items": [event], "nextPageToken": "page-two"},
        )

    served.google.routes["GET", path] = list_events
    result = _post(served, INSIGHTS, {"date": DAY, "time_zone": "UTC", "mode": "archive"})
    assert result.status_code == 200, result.text
    assert result.json()["complete"] is False
    assert [event["title"] for event in result.json()["events"]] == ["Planning meeting"]
    assert all(
        request.url.params.get("showDeleted") == "true"
        for request in served.google.calls("GET", path)
    )
