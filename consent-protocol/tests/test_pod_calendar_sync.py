"""A private owner's change feed: the pod's own Google login, its own index, names and times only."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from api.routes.one import pod_calendar_sync
from hushh_mcp.services import pod_calendar_sync as store_module
from hushh_mcp.services.pod_calendar_sync import PodSyncStore, reset_pod_sync_store
from tests import pod_connector_harness as h
from tests.test_pod_calendar_schedule import HEADERS, _serve

SYNC = "/api/one/pod/calendar/sync"
EVENTS = f"{h.CALENDAR}/calendars/primary/events"
HEAD = 10**15  # asks after a position nobody has, to learn where the feed stands
LIST_SCOPE = h.G + "calendar.calendarlist.readonly"


class _Feed:
    """Google's events.list with sync tokens, deletions as stubs and an invalid-token answer."""

    def __init__(self) -> None:
        self.version = 0
        self.events: dict[str, dict] = {}
        self.log: list[tuple[int, dict]] = []
        self.requests: list[dict[str, str]] = []

    def put(self, *events: dict) -> None:
        self.version += 1
        for event in events:
            self.events[event["id"]] = event
            self.log.append((self.version, event))

    def delete(self, identity: str) -> None:
        self.version += 1
        self.events.pop(identity, None)
        self.log.append((self.version, {"id": identity, "status": "cancelled"}))

    def __call__(self, request) -> dict:
        params = dict(request.url.params)
        self.requests.append(params)
        token = params.get("syncToken")
        if token:
            since = int(token.removeprefix("tok-"))
            items = [event for version, event in self.log if version > since]
        else:
            items = list(self.events.values())
        return {"items": items, "nextSyncToken": f"tok-{self.version}", "timeZone": "UTC"}


def _event(identity: str, hour: int = 10, **extra) -> dict:
    return {
        "id": identity,
        "etag": f'"{identity}-1"',
        "status": "confirmed",
        "summary": "Private planning",
        "description": "private meeting body",
        "location": "private address",
        "attendees": [{"email": "private@example.com"}],
        "organizer": {"email": "organizer@example.com"},
        "htmlLink": "https://calendar.google.com/private-link",
        "iCalUID": f"{identity}@google.com",
        "updated": "2030-10-09T08:00:00.000Z",
        "start": {"dateTime": f"2030-10-14T{hour:02d}:00:00Z"},
        "end": {"dateTime": f"2030-10-14T{hour:02d}:30:00Z"},
        **extra,
    }


@pytest.fixture
def feed_app(monkeypatch, tmp_path):
    reset_pod_sync_store()
    served = _serve(monkeypatch, tmp_path, (*h.SCOPES["calendar"], LIST_SCOPE))
    served.client.app.include_router(pod_calendar_sync.router)
    feed = _Feed()
    served.google.on("GET", EVENTS, feed)
    served.feed = feed
    try:
        with served.client:
            yield served
    finally:
        h.uninstall()
        reset_pod_sync_store()


def _post(app, body):
    return app.client.post(SYNC, json=body, headers=HEADERS)


def test_the_first_answer_learns_the_position_and_names_changes_without_content(feed_app):
    feed_app.feed.put(_event("a"), _event("b", hour=11))

    response = _post(feed_app, {"since_seq": 0, "run": True})

    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    body = response.json()
    assert body["sync"]["state"] == "ready" and body["sync"]["changed"] == 2
    assert body["change_seq"] == 1 and body["complete"] is True
    assert len(body["changes"]) == 2
    for change in body["changes"]:
        assert set(change) == {
            "event_id",
            "status",
            "start_at",
            "end_at",
            "all_day",
            "recurring_event_id",
            "is_recurring_master",
            "change_seq",
        }
        assert re.fullmatch(r"[0-9a-f]{64}", change["event_id"]), (
            "an owner-bound hash, not a provider id"
        )
    text = json.dumps(body)
    for private in (
        "Private planning",
        "private meeting body",
        "private address",
        "private@example.com",
        "organizer@example.com",
        "calendar.google.com",
        "a@google.com",
        '"a"',
    ):
        assert private not in text


def test_a_position_nobody_has_reads_the_feed_head_without_replaying_it(feed_app):
    feed_app.feed.put(_event("a"), _event("b", hour=11))

    body = _post(feed_app, {"since_seq": HEAD, "run": True}).json()

    assert body["change_seq"] == 1 and body["changes"] == [] and body["complete"] is True


def test_the_next_run_asks_google_only_for_what_changed_and_reports_moves_and_cancellations(
    feed_app,
):
    feed_app.feed.put(_event("a"), _event("b", hour=11))
    _post(feed_app, {"since_seq": 0, "run": True})
    moved = _event("a", hour=15)
    moved["etag"] = '"a-2"'
    feed_app.feed.put(moved)
    feed_app.feed.delete("b")

    body = _post(feed_app, {"since_seq": 1, "run": True}).json()

    assert feed_app.feed.requests[-1].get("syncToken") == "tok-1"
    assert body["sync"]["full"] is False and body["change_seq"] == 2
    by_status = {change["status"]: change for change in body["changes"]}
    assert by_status["confirmed"]["start_at"].startswith("2030-10-14T15:00")
    assert by_status["cancelled"]["start_at"].startswith("2030-10-14T11:00"), (
        "a removal keeps its times"
    )


def test_without_run_it_only_reads_the_feed_and_never_calls_google(feed_app):
    feed_app.feed.put(_event("a"))
    _post(feed_app, {"since_seq": 0, "run": True})
    asked = len(feed_app.google.requests)

    body = _post(feed_app, {"since_seq": 0, "run": False}).json()

    assert body["sync"] is None and body["change_seq"] == 1 and len(body["changes"]) == 1
    assert len(feed_app.google.requests) == asked


def test_a_restarted_pod_starts_the_feed_over_and_the_next_answer_says_so(feed_app):
    feed_app.feed.put(_event("a"))
    for _ in range(2):
        _post(feed_app, {"since_seq": HEAD, "run": True})
        feed_app.feed.put(_event(f"x{_}", hour=12 + _))
    before = _post(feed_app, {"since_seq": HEAD, "run": False}).json()["change_seq"]
    assert before >= 2

    reset_pod_sync_store()  # the pod's index is disposable: a restart loses it
    after = _post(feed_app, {"since_seq": HEAD, "run": True}).json()

    assert after["sync"]["full"] is True and after["change_seq"] == 1 < before


@pytest.mark.parametrize(
    "body",
    [
        {"since_seq": 0, "run": True, "account_id": "someone-else"},
        {"since_seq": 0, "run": True, "user_id": "uid-other"},
        {"since_seq": -1, "run": True},
        {"since_seq": "0", "run": True},
        {"since_seq": 2**60, "run": True},
        {"run": True},
        {"since_seq": 0, "run": "yes"},
    ],
)
def test_malformed_or_selecting_requests_are_refused_without_echo_or_a_google_call(feed_app, body):
    response = _post(feed_app, body)

    assert response.status_code == 422
    assert "someone-else" not in response.text and "uid-other" not in response.text
    assert feed_app.google.requests == []


def test_an_oversized_body_is_refused_before_parsing(feed_app):
    response = feed_app.client.post(SYNC, content=b"x" * 2000, headers=HEADERS)

    assert response.status_code == 413 and feed_app.google.requests == []


@pytest.mark.parametrize(
    "headers", [{}, {"X-Consent-Token": "hub-token"}, {"Authorization": "Bearer foreign"}]
)
def test_a_non_owner_is_refused_before_the_body_or_google(feed_app, headers):
    response = feed_app.client.post(SYNC, content="{", headers=headers)

    assert response.status_code in {401, 403}
    assert feed_app.tokens.asks == [] and feed_app.google.requests == []


@pytest.mark.parametrize("kind", ["device", "status", "foreign", "fenced"])
def test_the_wrong_role_scope_owner_or_incarnation_is_refused(feed_app, kind):
    if kind == "device":
        feed_app.claims["role"] = "device"
    elif kind == "status":
        feed_app.claims["scopes"] = ["pod.status"]
    elif kind == "foreign":
        feed_app.state["owner"] = "different-owner"
    else:
        feed_app.state["held"] = False

    response = _post(feed_app, {"since_seq": 0, "run": True})

    assert response.status_code in {401, 403, 409}
    assert response.headers["cache-control"] == "private, no-store"
    assert feed_app.google.requests == []


def test_a_provider_that_refuses_the_grant_asks_to_reconnect_and_reveals_nothing(feed_app):
    feed_app.google.on("GET", EVENTS, {"error": {"message": "private provider text"}}, status=401)

    response = _post(feed_app, {"since_seq": 0, "run": True})

    assert response.status_code == 200, response.text
    assert "private provider text" not in response.text
    body = response.json()
    assert body["sync"]["state"] == "failed" and body["changes"] == []
    assert body["sync"]["reason"] == "calendar_reauthorization_required", (
        "the app can ask to reconnect"
    )


def test_the_local_index_is_column_for_column_the_hubs_migration():
    migration = (
        Path(__file__).resolve().parents[1] / "db/migrations/474_calendar_sync.sql"
    ).read_text()
    for table in ("calendar_sync_cursors", "calendar_event_index"):
        body = migration.split(f"CREATE TABLE IF NOT EXISTS {table} (", 1)[1].split("\n);", 1)[0]
        hub = [m.group(1) for m in re.finditer(r"^\s{2}([a-z_]+) [A-Z]", body, re.MULTILINE)]
        local_sql = store_module.SCHEMA.split(f"CREATE TABLE IF NOT EXISTS {table} (", 1)[1].split(
            "\n);", 1
        )[0]
        local = [m.group(1) for m in re.finditer(r"^\s{2}([a-z_]+) [A-Z]", local_sql, re.MULTILINE)]
        assert hub == local, table
    store = PodSyncStore()
    with pytest.raises(Exception, match="CHECK"):
        store.execute_raw(
            "INSERT INTO calendar_sync_cursors (user_id, calendar_id, state) VALUES ('u', 'primary', 'wedged')"
        )
    store.close()
