"""Regression tests for Calendar Milestone 2 (404s, N+1s, DB locks, storage, CORS, SSE)."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest

from api.middlewares.server_timing import is_display_read_path
from api.routes import document_feed_stream as feed_stream
from hushh_mcp.services import calendar_booking_links as booking_mod
from hushh_mcp.services import calendar_meeting_artifacts as artifacts_mod
from hushh_mcp.services import pod_role
from hushh_mcp.services.agent_sandbox import edge_gateway_app as edge
from hushh_mcp.services.calendar_read_runtime import (
    invalidate_calendar_reads,
    lookup_event_digest,
    remember_event_digest,
)
from hushh_mcp.services.pod_commit_log import _SharedRecordReads


class _MemoryRecords:
    def __init__(self, data: dict[tuple[str, str], dict], owner: str, fail_next_put: list[bool]):
        self._data = data
        self.owner = owner
        self._fail_next_put = fail_next_put

    async def get(self, kind: str, record_id: str) -> dict:
        row = self._data.get((kind, record_id))
        if row is None:
            raise booking_mod.refusal(status=404)
        return dict(row)

    async def list(self, kind: str, record_id: str | None = None) -> list[dict]:
        if record_id is not None:
            row = self._data.get((kind, record_id))
            return [dict(row)] if row is not None else []
        return [dict(v) for (k, _), v in self._data.items() if k == kind]

    async def put(self, kind: str, record: dict, retire_at=None) -> None:
        del retire_at
        if (
            self._fail_next_put
            and self._fail_next_put[0]
            and kind == "reservation"
            and record.get("status") == "confirmed"
        ):
            self._fail_next_put[0] = False
            raise RuntimeError("simulated db commit failure")
        self._data[(kind, record["id"])] = dict(record)

    async def remove(self, kind: str, record_id: str) -> None:
        self._data.pop((kind, record_id), None)


class _TrackingBookingStore:
    def __init__(self, initial: dict[tuple[str, str], dict]) -> None:
        self._data = initial
        self.in_session = False
        self.in_write_tx = False
        self.fail_next_confirm_put = [False]

    @asynccontextmanager
    async def session(self, owner: str, *, write: bool = False):
        self.in_session = True
        self.in_write_tx = write
        try:
            yield _MemoryRecords(self._data, owner, self.fail_next_confirm_put)
        finally:
            self.in_session = False
            self.in_write_tx = False


@pytest.mark.asyncio
async def test_booking_links_releases_db_lock_before_google_io_and_compensates_on_db_failure() -> (
    None
):
    now = datetime.now(UTC)
    start = (now + timedelta(days=2)).replace(hour=10, minute=0, second=0, microsecond=0)
    end = start + timedelta(minutes=30)
    link = {
        "id": "link1234",
        "revision": "rev-1",
        "uses": 0,
        "public_token": "tok",
        "grants": {"default": 1},
        "event": {
            "title": "Coffee chat",
            "description": "",
            "duration_minutes": 30,
            "location_config": {"kind": "in_person", "value": "Cafe"},
            "destination_account_id": "default",
            "conflict_account_ids": ["default"],
            "requires_owner_confirmation": False,
            "custom_questions": [],
            "schedule_id": "default",
            "max_uses": None,  # Reusable link!
            "expires_at": None,
            "before_buffer_minutes": 0,
            "after_buffer_minutes": 0,
            "minimum_notice_minutes": 0,
            "booking_window_days": 30,
            "daily_booking_limit": None,
            "slot_interval_minutes": None,
            "is_active": True,
        },
    }
    hold = {
        "id": "hold1234",
        "status": "creating",
        "link": "link1234",
        "revision": "rev-1",
        "start_at": start.isoformat(),
        "end_at": end.isoformat(),
        "until": (now + timedelta(minutes=10)).isoformat(),
        "creating_at": now.isoformat(),
        "snapshot": link,
        "time_zone": "UTC",
        "manage_token": "manage-tok",
        "guest": {
            "guest_name": "Alex",
            "guest_email": "alex@example.test",
            "guest_notes": "",
            "custom_answers": [],
        },
    }
    store = _TrackingBookingStore({("link", "link1234"): link, ("reservation", "hold1234"): hold})

    tx_during_write: list[bool] = []
    provider_actions: list[tuple[str, dict]] = []

    class FakeProvider:
        async def admit(self, owner: str) -> None:
            return None

        async def write(self, owner: str, snapshot: dict, row: dict, action: str) -> dict:
            tx_during_write.append(store.in_session or store.in_write_tx)
            provider_actions.append((action, dict(row)))
            return {"event_id": "google-evt-99", "calendar_id": "primary"}

    svc = booking_mod.BookingLinks(store=store, provider=FakeProvider())

    # 1) Normal reusable booking create: DB transaction MUST NOT be held during Google write.
    receipt = await svc.dispatch_first_create("owner-1", "link1234", "hold1234")
    assert receipt["status"] == "confirmed"
    assert tx_during_write == [False]
    assert [a for a, _ in provider_actions] == ["create"]

    # 2) DB commit fails AFTER Google creates an event on a reusable link -> compensating cancel runs!
    store._data[("reservation", "hold5678")] = {**hold, "id": "hold5678"}
    store.fail_next_confirm_put[0] = True
    provider_actions.clear()
    with pytest.raises(RuntimeError, match="simulated db commit failure"):
        await svc.dispatch_first_create("owner-1", "link1234", "hold5678")
    assert [a for a, _ in provider_actions] == ["create", "cancel"]
    assert provider_actions[1][1]["provider"]["event_id"] == "google-evt-99"


@pytest.mark.asyncio
async def test_guest_booking_submit_reads_schedule_time_zone_and_releases_db_lock() -> None:

    from hushh_mcp.services import calendar_booking_links as booking_mod
    from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule
    from hushh_mcp.services.calendar_booking_store import capability

    # Pick a future Monday 10:00-10:30 UTC inside default working hours.
    base = datetime.now(UTC).replace(hour=10, minute=0, second=0, microsecond=0) + timedelta(days=2)
    while base.weekday() >= 5:
        base += timedelta(days=1)
    end = base + timedelta(minutes=30)
    schedule = AvailabilitySchedule(
        time_zone="UTC",
        weekly={d: [{"start": "09:00", "end": "17:00"}] for d in range(5)},
    ).model_dump()
    link = {
        "id": "linksub1",
        "revision": "rev-1",
        "uses": 0,
        "public_token": "tok-1",
        "grants": {"default": 1},
        "event": {
            "title": "Intro Call",
            "description": "",
            "duration_minutes": 30,
            "location_config": {"kind": "in_person", "value": "Office"},
            "destination_account_id": "default",
            "conflict_account_ids": ["default"],
            "requires_owner_confirmation": False,
            "custom_questions": [],
            "schedule_id": "default",
            "max_uses": None,
            "expires_at": None,
            "before_buffer_minutes": 0,
            "after_buffer_minutes": 0,
            "minimum_notice_minutes": 0,
            "booking_window_days": 30,
            "daily_booking_limit": None,
            "slot_interval_minutes": None,
            "is_active": True,
        },
    }
    hold = {
        "id": "holdsub1",
        "status": "held",
        "link": "linksub1",
        "revision": "rev-1",
        "start_at": base.isoformat(),
        "end_at": end.isoformat(),
        "until": (datetime.now(UTC) + timedelta(minutes=10)).isoformat(),
    }
    store = _TrackingBookingStore(
        {
            ("link", "linksub1"): link,
            ("schedule", "default"): schedule,
            ("reservation", "holdsub1"): hold,
        }
    )
    tx_states: list[bool] = []

    class FakeProvider:
        async def admit(self, owner: str) -> None:
            return None

        async def busy(self, owner: str, link_obj: dict, start_dt, end_dt):
            tx_states.append(store.in_session or store.in_write_tx)
            return []

        async def write(self, owner: str, snapshot: dict, row: dict, action: str) -> dict:
            tx_states.append(store.in_session or store.in_write_tx)
            return {"id": "google-evt-sub-1", "calendar_id": "primary"}

    svc = booking_mod.BookingLinks(store=store, provider=FakeProvider())
    token = capability("owner-1", "linksub1")
    result = await svc.act(
        token,
        booking_mod.PublicAction(
            action="submit",
            hold_id="holdsub1",
            guest=booking_mod.Guest(guest_name="Sam", guest_email="sam@example.test"),
        ),
    )
    assert result["status"] == "confirmed"
    assert store._data[("reservation", "holdsub1")]["time_zone"] == schedule["time_zone"]
    assert tx_states == [False, False]


@pytest.mark.asyncio
async def test_transient_google_429_and_503_never_strand_reservation_in_creating() -> None:
    from hushh_mcp.services import calendar_booking_links as booking_mod
    from hushh_mcp.services.google_connection_contract import GoogleConnectionError

    now = datetime.now(UTC)
    link = {
        "id": "linkrate",
        "revision": "rev-1",
        "uses": 1,
        "public_token": "tok-1",
        "grants": {"default": 1},
        "event": {
            "title": "Rate Test",
            "description": "",
            "duration_minutes": 30,
            "location_config": {"kind": "in_person", "value": "Cafe"},
            "destination_account_id": "default",
            "conflict_account_ids": ["default"],
            "requires_owner_confirmation": False,
            "custom_questions": [],
            "schedule_id": "default",
            "max_uses": 1,
            "expires_at": None,
            "before_buffer_minutes": 0,
            "after_buffer_minutes": 0,
            "minimum_notice_minutes": 0,
            "booking_window_days": 30,
            "daily_booking_limit": None,
            "slot_interval_minutes": None,
            "is_active": True,
        },
    }
    base_hold = {
        "id": "hold429",
        "status": "creating",
        "link": "linkrate",
        "revision": "rev-1",
        "start_at": (now + timedelta(hours=2)).isoformat(),
        "end_at": (now + timedelta(hours=2, minutes=30)).isoformat(),
        "until": (now + timedelta(minutes=10)).isoformat(),
        "creating_at": now.isoformat(),
        "snapshot": link,
        "time_zone": "UTC",
        "manage_token": "manage-tok",
        "guest": {
            "guest_name": "Alex",
            "guest_email": "alex@example.test",
            "guest_notes": "",
            "custom_answers": [],
        },
    }

    # Case 1: Google 429 rate limit on guest submit rolls back reservation and releases link use.
    store_429 = _TrackingBookingStore(
        {("link", "linkrate"): dict(link), ("reservation", "hold429"): dict(base_hold)}
    )

    class Provider429:
        async def write(self, owner, snapshot, row, action):
            raise GoogleConnectionError("Rate limit exceeded", status_code=429)

    svc_429 = booking_mod.BookingLinks(store=store_429, provider=Provider429())
    with pytest.raises(GoogleConnectionError) as exc_429:
        await svc_429.dispatch_first_create("owner-1", "linkrate", "hold429")
    assert exc_429.value.status_code == 429
    assert ("reservation", "hold429") not in store_429._data
    assert store_429._data[("link", "linkrate")]["uses"] == 0

    # Case 2: Google 503 during owner approval with find_created returning None restores `pending`.
    store_503 = _TrackingBookingStore(
        {
            ("link", "linkrate"): dict(link),
            ("reservation", "hold503"): {**base_hold, "id": "hold503"},
        }
    )

    class Provider503NotCreated:
        async def write(self, owner, snapshot, row, action):
            raise GoogleConnectionError("Temporarily unavailable", status_code=503)

        def _create_key(self, snapshot, row):
            return "det-key-503"

        async def find_created(self, owner, row, key):
            return None

    svc_503 = booking_mod.BookingLinks(store=store_503, provider=Provider503NotCreated())
    with pytest.raises(GoogleConnectionError) as exc_503:
        await svc_503.dispatch_first_create("owner-1", "linkrate", "hold503", approval=True)
    assert exc_503.value.status_code == 503
    assert store_503._data[("reservation", "hold503")]["status"] == "pending"


@pytest.mark.asyncio
async def test_concurrent_cancel_and_approve_race_leaves_zero_orphaned_google_events() -> None:
    from hushh_mcp.services import calendar_booking_links as booking_mod
    from hushh_mcp.services.calendar_booking_store import capability
    from hushh_mcp.services.google_connection_contract import GoogleConnectionError

    now = datetime.now(UTC)
    link = {
        "id": "linkrace",
        "revision": "rev-1",
        "uses": 1,
        "public_token": "tok-1",
        "grants": {"default": 1},
        "event": {
            "title": "Race Test",
            "description": "",
            "duration_minutes": 30,
            "location_config": {"kind": "in_person", "value": "Cafe"},
            "destination_account_id": "default",
            "conflict_account_ids": ["default"],
            "requires_owner_confirmation": True,
            "custom_questions": [],
            "schedule_id": "default",
            "max_uses": 1,
            "expires_at": None,
            "before_buffer_minutes": 0,
            "after_buffer_minutes": 0,
            "minimum_notice_minutes": 0,
            "booking_window_days": 30,
            "daily_booking_limit": None,
            "slot_interval_minutes": None,
            "is_active": True,
        },
    }
    row_creating = {
        "id": "resrace1",
        "status": "creating",
        "link": "linkrace",
        "revision": "rev-1",
        "start_at": (now + timedelta(hours=2)).isoformat(),
        "end_at": (now + timedelta(hours=2, minutes=30)).isoformat(),
        "until": (now + timedelta(minutes=10)).isoformat(),
        "creating_at": now.isoformat(),
        "snapshot": link,
        "time_zone": "UTC",
        "manage_token": capability("owner-1", "linkrace", "resrace1"),
        "guest": {
            "guest_name": "Alex",
            "guest_email": "alex@example.test",
            "guest_notes": "",
            "custom_answers": [],
        },
    }

    # Ordering A: while approve's Google create is in flight, reservation status flips away from creating
    # -> Phase 3 must refuse AND issue compensating Google cancel so no orphaned event remains.
    store_a = _TrackingBookingStore(
        {("link", "linkrace"): dict(link), ("reservation", "resrace1"): dict(row_creating)}
    )
    actions_a: list[str] = []

    class ProviderA:
        async def write(self, owner, snapshot, row, action):
            actions_a.append(action)
            if action == "create":
                store_a._data[("reservation", "resrace1")]["status"] = "cancelled"
                return {"id": "orphan-evt-1", "calendar_id": "primary"}
            return {}

    svc_a = booking_mod.BookingLinks(store=store_a, provider=ProviderA())
    with pytest.raises(GoogleConnectionError):
        await svc_a.dispatch_first_create("owner-1", "linkrace", "resrace1", approval=True)
    assert actions_a == ["create", "cancel"]
    assert store_a._data[("reservation", "resrace1")]["status"] == "cancelled"

    # Ordering B: guest cancel peeks `pending`, then approve confirms a Google event before cancel's
    # write tx acquires the lock -> cancel MUST release lock, cancel Google event, then delete row.
    pending_row = {**row_creating, "id": "resrace2", "status": "pending"}
    confirmed_row = {
        **pending_row,
        "status": "confirmed",
        "provider": {"id": "raced-evt-2", "calendar_id": "primary"},
    }
    store_b = _TrackingBookingStore(
        {("link", "linkrace"): dict(link), ("reservation", "resrace2"): dict(pending_row)}
    )
    actions_b: list[tuple[str, bool]] = []
    flipped = [False]
    orig_session = store_b.session

    def flipping_session(owner: str, write: bool = False):
        if write and not flipped[0]:
            flipped[0] = True
            store_b._data[("reservation", "resrace2")] = dict(confirmed_row)
        return orig_session(owner, write=write)

    store_b.session = flipping_session  # type: ignore[method-assign]

    class ProviderB:
        async def admit(self, owner: str) -> None:
            return None

        async def write(self, owner, snapshot, row, action):
            actions_b.append((action, store_b.in_session or store_b.in_write_tx))
            return {}

    svc_b = booking_mod.BookingLinks(store=store_b, provider=ProviderB())
    manage_tok = capability("owner-1", "linkrace", "resrace2")
    cancelled = await svc_b.act(manage_tok, booking_mod.PublicAction(action="cancel"))
    assert cancelled == {"status": "cancelled"}
    assert actions_b == [("cancel", False)]
    assert ("reservation", "resrace2") not in store_b._data


@pytest.mark.asyncio
async def test_booking_move_429_and_503_recover_using_original_provider_id_with_zero_duplicate_create() -> (
    None
):

    from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule
    from hushh_mcp.services.calendar_booking_store import capability
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    now = datetime.now(UTC)
    orig_start = (now + timedelta(days=2)).replace(hour=10, minute=0, second=0, microsecond=0)
    while orig_start.weekday() >= 5:
        orig_start += timedelta(days=1)
    new_start = orig_start + timedelta(hours=2)
    schedule = AvailabilitySchedule(
        time_zone="UTC",
        weekly={d: [{"start": "09:00", "end": "17:00"}] for d in range(5)},
    ).model_dump()

    def _make_state(*, requires_owner_confirmation: bool):
        link = {
            "id": "linkmove",
            "revision": "rev-1",
            "uses": 1,
            "grants": {"default": "gen-1"},
            "event": {
                "title": "Coffee",
                "description": "",
                "duration_minutes": 30,
                "location_config": {"kind": "in_person", "value": "Cafe"},
                "destination_account_id": "default",
                "conflict_account_ids": ["default"],
                "requires_owner_confirmation": requires_owner_confirmation,
                "custom_questions": [],
                "schedule_id": "default",
                "max_uses": 1,
                "expires_at": None,
                "before_buffer_minutes": 0,
                "after_buffer_minutes": 0,
                "minimum_notice_minutes": 0,
                "booking_window_days": 30,
                "daily_booking_limit": None,
                "slot_interval_minutes": None,
                "is_active": True,
            },
        }
        orig_manage = capability("owner-1", "linkmove", "origres1")
        source_row = {
            "id": "origres1",
            "status": "confirmed",
            "version": "ver-orig-1",
            "link": "linkmove",
            "revision": "rev-1",
            "start_at": orig_start.isoformat(),
            "end_at": (orig_start + timedelta(minutes=30)).isoformat(),
            "snapshot": link,
            "time_zone": "UTC",
            "manage_token": orig_manage,
            "provider": {"id": "orig-provider-evt-1", "etag": '"etag-1"', "meet": None},
            "guest": {
                "guest_name": "Alex",
                "guest_email": "alex@example.test",
                "guest_notes": "",
                "custom_answers": [],
            },
        }
        move_row = {
            "id": "moveres1",
            "status": "pending" if requires_owner_confirmation else "held",
            "link": "linkmove",
            "revision": "rev-1",
            "original": "origres1",
            "source_version": "ver-orig-1",
            "start_at": new_start.isoformat(),
            "end_at": (new_start + timedelta(minutes=30)).isoformat(),
            "until": (now + timedelta(minutes=10)).isoformat(),
            "snapshot": link,
            "time_zone": "UTC",
            "manage_token": capability("owner-1", "linkmove", "moveres1"),
            "guest": source_row["guest"],
        }
        return link, orig_manage, source_row, move_row

    # Case 1: Definite 429 on owner-approved move restores `pending`; retry patches original event ID
    # with zero duplicate creation.
    link1, orig_manage1, source1, move1 = _make_state(requires_owner_confirmation=True)
    store1 = _TrackingBookingStore(
        {
            ("schedule", "default"): dict(schedule),
            ("link", "linkmove"): dict(link1),
            ("reservation", "origres1"): dict(source1),
            ("reservation", "moveres1"): dict(move1),
        }
    )
    writes1: list[tuple[str, str]] = []

    class Move429ThenOkProvider:
        def __init__(self) -> None:
            self.attempts = 0

        async def admit(self, owner: str) -> None:
            return None

        async def busy(self, owner, link, start, end):
            return []

        async def write(self, owner, snapshot, row, action):
            writes1.append((action, row["provider"]["id"]))
            self.attempts += 1
            if self.attempts == 1:
                raise GoogleConnectionError("Rate limit exceeded", status_code=429)
            return {"id": row["provider"]["id"], "etag": '"etag-2"', "meet": None}

    svc1 = booking_mod.BookingLinks(store=store1, provider=Move429ThenOkProvider())
    with pytest.raises(GoogleConnectionError) as exc_429:
        await svc1.decide("owner-1", "moveres1", approve=True)
    assert exc_429.value.status_code == 429
    assert store1._data[("reservation", "moveres1")]["status"] == "pending"
    assert "creating_at" not in store1._data[("reservation", "moveres1")]

    settled1 = await svc1.decide("owner-1", "moveres1", approve=True)
    assert settled1["status"] == "confirmed"
    assert settled1["start_at"] == new_start.isoformat()
    assert settled1["manage_token"] == orig_manage1
    assert store1._data[("reservation", "moveres1")]["status"] == "moved"
    assert store1._data[("reservation", "origres1")]["start_at"] == new_start.isoformat()
    assert writes1 == [("move", "orig-provider-evt-1"), ("move", "orig-provider-evt-1")]

    # Case 2: Uncertain 503 on move where PATCH landed before 503 and immediate probe also hits 503
    # -> row stays `creating`, then retry reconciles via the ORIGINAL provider event ID (never a
    # new-start create key) and settles with zero duplicate creation or second write.
    link2, orig_manage2, source2, move2 = _make_state(requires_owner_confirmation=True)
    store2 = _TrackingBookingStore(
        {
            ("schedule", "default"): dict(schedule),
            ("link", "linkmove"): dict(link2),
            ("reservation", "origres1"): dict(source2),
            ("reservation", "moveres1"): dict(move2),
        }
    )
    writes2: list[str] = []
    probed_keys2: list[str] = []

    class Move503DeferredRecoverProvider:
        def __init__(self) -> None:
            self.probe_calls = 0

        async def admit(self, owner: str) -> None:
            return None

        async def busy(self, owner, link, start, end):
            return []

        async def write(self, owner, snapshot, row, action):
            writes2.append(action)
            raise GoogleConnectionError("Backend 503 after patch", status_code=503)

        async def find_created(self, owner, record, key):
            probed_keys2.append(key)
            self.probe_calls += 1
            if self.probe_calls == 1:
                raise GoogleConnectionError("Transient probe 503", status_code=503)
            return {"id": key, "etag": '"etag-3"', "meet": None}

        async def recover_move(self, owner, record, provider_event_id: str):
            return await self.find_created(owner, record, provider_event_id)

        async def recover_create(self, owner, record):
            raise AssertionError("recover_create must not be called for a move")

    svc2 = booking_mod.BookingLinks(store=store2, provider=Move503DeferredRecoverProvider())
    with pytest.raises(GoogleConnectionError) as exc_503:
        await svc2.decide("owner-1", "moveres1", approve=True)
    assert exc_503.value.status_code == 503
    assert store2._data[("reservation", "moveres1")]["status"] == "creating"

    recovered2 = await svc2.decide("owner-1", "moveres1", approve=True)
    assert recovered2["status"] == "confirmed"
    assert recovered2["start_at"] == new_start.isoformat()
    assert recovered2["manage_token"] == orig_manage2
    assert store2._data[("reservation", "moveres1")]["status"] == "moved"
    assert store2._data[("reservation", "origres1")]["provider"]["etag"] == '"etag-3"'
    assert writes2 == ["move"]
    assert probed_keys2 == ["orig-provider-evt-1", "orig-provider-evt-1"]

    # Case 3: Uncertain 503 on move where PATCH did NOT apply -> find_created(original_id) returns
    # None -> restores `pending`, and subsequent retry patches original event with zero create.
    link3, orig_manage3, source3, move3 = _make_state(requires_owner_confirmation=True)
    store3 = _TrackingBookingStore(
        {
            ("schedule", "default"): dict(schedule),
            ("link", "linkmove"): dict(link3),
            ("reservation", "origres1"): dict(source3),
            ("reservation", "moveres1"): dict(move3),
        }
    )
    writes3: list[str] = []
    probed_keys3: list[str] = []

    class Move503NotAppliedProvider:
        def __init__(self) -> None:
            self.attempts = 0

        async def admit(self, owner: str) -> None:
            return None

        async def busy(self, owner, link, start, end):
            return []

        async def write(self, owner, snapshot, row, action):
            writes3.append(action)
            self.attempts += 1
            if self.attempts == 1:
                raise GoogleConnectionError("Transient 503", status_code=503)
            return {"id": row["provider"]["id"], "etag": '"etag-4"', "meet": None}

        async def find_created(self, owner, record, key):
            probed_keys3.append(key)
            return None

    svc3 = booking_mod.BookingLinks(store=store3, provider=Move503NotAppliedProvider())
    with pytest.raises(GoogleConnectionError) as exc_503_none:
        await svc3.decide("owner-1", "moveres1", approve=True)
    assert exc_503_none.value.status_code == 503
    assert store3._data[("reservation", "moveres1")]["status"] == "pending"
    assert probed_keys3 == ["orig-provider-evt-1"]

    retried3 = await svc3.decide("owner-1", "moveres1", approve=True)
    assert retried3["status"] == "confirmed"
    assert retried3["manage_token"] == orig_manage3
    assert writes3 == ["move", "move"]

    # Case 4: Direct guest move (`requires_owner_confirmation=False`) hitting 429 restores `held`
    # without altering link uses, and guest submit retry succeeds via `move` with zero `create`.
    link4, orig_manage4, source4, move4 = _make_state(requires_owner_confirmation=False)
    store4 = _TrackingBookingStore(
        {
            ("schedule", "default"): dict(schedule),
            ("link", "linkmove"): dict(link4),
            ("reservation", "origres1"): dict(source4),
            ("reservation", "moveres1"): dict(move4),
        }
    )
    writes4: list[str] = []

    class DirectMove429Provider:
        def __init__(self) -> None:
            self.attempts = 0

        async def admit(self, owner: str) -> None:
            return None

        async def busy(self, owner, link, start, end):
            return []

        async def write(self, owner, snapshot, row, action):
            writes4.append(action)
            self.attempts += 1
            if self.attempts == 1:
                raise GoogleConnectionError("Rate limit", status_code=429)
            return {"id": row["provider"]["id"], "etag": '"etag-5"', "meet": None}

    svc4 = booking_mod.BookingLinks(store=store4, provider=DirectMove429Provider())
    with pytest.raises(GoogleConnectionError) as exc_direct_429:
        await svc4.act(orig_manage4, booking_mod.PublicAction(action="submit", hold_id="moveres1"))
    assert exc_direct_429.value.status_code == 429
    assert store4._data[("reservation", "moveres1")]["status"] == "held"
    assert store4._data[("link", "linkmove")]["uses"] == 1

    retried4 = await svc4.act(
        orig_manage4, booking_mod.PublicAction(action="submit", hold_id="moveres1")
    )
    assert retried4["status"] == "confirmed"
    assert retried4["start_at"] == new_start.isoformat()
    assert retried4["manage_token"] == orig_manage4
    assert writes4 == ["move", "move"]

    # Case 5: Deferred reconcile_create on a `creating` move when original provider event proves
    # PATCH never landed (`recover_move` returns None) rolls back `creating -> pending` cleanly.
    link5, orig_manage5, source5, move5 = _make_state(requires_owner_confirmation=True)
    move5["status"] = "creating"
    move5["creating_at"] = now.isoformat()
    store5 = _TrackingBookingStore(
        {
            ("schedule", "default"): dict(schedule),
            ("link", "linkmove"): dict(link5),
            ("reservation", "origres1"): dict(source5),
            ("reservation", "moveres1"): dict(move5),
        }
    )
    writes5: list[str] = []
    probed5: list[str] = []

    class DeferredMoveNotAppliedProvider:
        async def admit(self, owner: str) -> None:
            return None

        async def busy(self, owner, link, start, end):
            return []

        async def recover_move(self, owner, record, provider_event_id: str):
            probed5.append(provider_event_id)
            return None

        async def write(self, owner, snapshot, row, action):
            writes5.append(action)
            return {"id": row["provider"]["id"], "etag": '"etag-6"', "meet": None}

    svc5 = booking_mod.BookingLinks(store=store5, provider=DeferredMoveNotAppliedProvider())
    with pytest.raises(GoogleConnectionError) as exc_deferred_none:
        await svc5.decide("owner-1", "moveres1", approve=True)
    assert exc_deferred_none.value.status_code == 503
    assert probed5 == ["orig-provider-evt-1"]
    assert store5._data[("reservation", "moveres1")]["status"] == "pending"

    retried5 = await svc5.decide("owner-1", "moveres1", approve=True)
    assert retried5["status"] == "confirmed"
    assert retried5["manage_token"] == orig_manage5
    assert writes5 == ["move"]


@pytest.mark.asyncio
async def test_private_booking_concurrent_hold_buffer_and_single_use_lock_rechecks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule
    from hushh_mcp.services.calendar_booking_store import capability
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    class LockedBookingStore(_TrackingBookingStore):
        def __init__(self, initial: dict[tuple[str, str], dict]) -> None:
            super().__init__(initial)
            self._write_lock = asyncio.Lock()

        @asynccontextmanager
        async def session(self, owner: str, *, write: bool = False):
            if write:
                async with self._write_lock:
                    async with super().session(owner, write=True) as db:
                        yield db
            else:
                async with super().session(owner, write=False) as db:
                    yield db

    now = datetime.now(UTC)
    slot_a = (now + timedelta(days=2)).replace(hour=10, minute=0, second=0, microsecond=0)
    while slot_a.weekday() >= 5:
        slot_a += timedelta(days=1)
    slot_b = slot_a + timedelta(minutes=30)
    slot_c = slot_a + timedelta(hours=4)

    schedule = AvailabilitySchedule(
        time_zone="UTC",
        weekly={d: [{"start": "09:00", "end": "17:00"}] for d in range(5)},
    ).model_dump()

    def _make_private_link(
        *,
        link_id: str,
        before_buffer_minutes: int = 0,
        after_buffer_minutes: int = 0,
        daily_booking_limit: int | None = None,
        max_uses: int | None = None,
    ) -> dict:
        return {
            "id": link_id,
            "revision": "rev-1",
            "uses": 0,
            "grants": {"default": "gen-1"},
            "private_booking": {"schedule": dict(schedule), "pod_id": "pod-1"},
            "event": {
                "title": "Private Coffee",
                "description": "",
                "duration_minutes": 30,
                "location_config": {"kind": "in_person", "value": "Cafe"},
                "destination_account_id": "default",
                "conflict_account_ids": ["default"],
                "requires_owner_confirmation": False,
                "custom_questions": [],
                "schedule_id": "default",
                "max_uses": max_uses,
                "expires_at": None,
                "before_buffer_minutes": before_buffer_minutes,
                "after_buffer_minutes": after_buffer_minutes,
                "minimum_notice_minutes": 0,
                "booking_window_days": 30,
                "daily_booking_limit": daily_booking_limit,
                "slot_interval_minutes": None,
                "is_active": True,
            },
        }

    class DummyProvider:
        async def admit(self, owner: str) -> None:
            return None

    class BarrierPrivateRelay:
        def __init__(self, expected_waiters: int) -> None:
            self.expected = expected_waiters
            self.arrived = 0
            self.barrier = asyncio.Event()
            self.write_calls = 0

        async def openings(self, owner, link, start, end, tz, restrictions):
            self.arrived += 1
            if self.arrived >= self.expected:
                self.barrier.set()
            await asyncio.wait_for(self.barrier.wait(), timeout=2.0)
            return {
                "slots": [
                    {
                        "date": start.date().isoformat(),
                        "start_at": start.isoformat(),
                        "end_at": end.isoformat(),
                    }
                ],
                "day_counts": {start.date().isoformat(): 1},
                "first_available_date": start.date().isoformat(),
            }

        async def write(self, owner, snapshot, row, action):
            self.write_calls += 1
            return {"id": f"pod-evt-{self.write_calls}", "etag": '"pod-etag-1"', "meet": None}

    # 1. Two concurrent `action="hold"` claimants on the exact same slot T: both cross the
    #    unlocked peek barrier before acquiring the write lock -> exactly 1 succeeds, 1 gets 409.
    link1 = _make_private_link(link_id="privhold1")
    store1 = LockedBookingStore(
        {("schedule", "default"): dict(schedule), ("link", "privhold1"): dict(link1)}
    )
    relay1 = BarrierPrivateRelay(expected_waiters=2)
    svc1 = booking_mod.BookingLinks(store=store1, provider=DummyProvider())
    monkeypatch.setattr(svc1, "private_relay", lambda: relay1)
    tok1 = capability("owner-1", "privhold1")

    res1 = await asyncio.gather(
        svc1.act(tok1, booking_mod.PublicAction(action="hold", start_at=slot_a)),
        svc1.act(tok1, booking_mod.PublicAction(action="hold", start_at=slot_a)),
        return_exceptions=True,
    )
    ok1 = [x for x in res1 if isinstance(x, dict)]
    err1 = [x for x in res1 if isinstance(x, GoogleConnectionError)]
    assert len(ok1) == 1 and "hold_id" in ok1[0]
    assert len(err1) == 1
    assert err1[0].status_code == 409 and err1[0].reason_code == "booking_conflict"

    # 2. Buffer enforcement under the write lock: slot_a (10:00-10:30) vs slot_b (10:30-11:00)
    #    with before_buffer_minutes=15 -> exactly 1 succeeds, 1 gets 409 booking_conflict.
    link2 = _make_private_link(link_id="privbuf1", before_buffer_minutes=15)
    store2 = LockedBookingStore(
        {("schedule", "default"): dict(schedule), ("link", "privbuf1"): dict(link2)}
    )
    relay2 = BarrierPrivateRelay(expected_waiters=2)
    svc2 = booking_mod.BookingLinks(store=store2, provider=DummyProvider())
    monkeypatch.setattr(svc2, "private_relay", lambda: relay2)
    tok2 = capability("owner-1", "privbuf1")

    res2 = await asyncio.gather(
        svc2.act(tok2, booking_mod.PublicAction(action="hold", start_at=slot_a)),
        svc2.act(tok2, booking_mod.PublicAction(action="hold", start_at=slot_b)),
        return_exceptions=True,
    )
    ok2 = [x for x in res2 if isinstance(x, dict)]
    err2 = [x for x in res2 if isinstance(x, GoogleConnectionError)]
    assert len(ok2) == 1
    assert len(err2) == 1
    assert err2[0].status_code == 409 and err2[0].reason_code == "booking_conflict"

    # 3. Daily booking limit enforcement under the write lock: non-overlapping slot_a vs slot_c
    #    same day with daily_booking_limit=1 -> exactly 1 succeeds, 1 gets 409 booking_conflict.
    link3 = _make_private_link(link_id="privlim1", daily_booking_limit=1)
    store3 = LockedBookingStore(
        {("schedule", "default"): dict(schedule), ("link", "privlim1"): dict(link3)}
    )
    relay3 = BarrierPrivateRelay(expected_waiters=2)
    svc3 = booking_mod.BookingLinks(store=store3, provider=DummyProvider())
    monkeypatch.setattr(svc3, "private_relay", lambda: relay3)
    tok3 = capability("owner-1", "privlim1")

    res3 = await asyncio.gather(
        svc3.act(tok3, booking_mod.PublicAction(action="hold", start_at=slot_a)),
        svc3.act(tok3, booking_mod.PublicAction(action="hold", start_at=slot_c)),
        return_exceptions=True,
    )
    ok3 = [x for x in res3 if isinstance(x, dict)]
    err3 = [x for x in res3 if isinstance(x, GoogleConnectionError)]
    assert len(ok3) == 1
    assert len(err3) == 1
    assert err3[0].status_code == 409 and err3[0].reason_code == "booking_conflict"

    # 4. Single-use (`max_uses=1`) concurrent submit lock recheck: two different held slots cross
    #    the unlocked peek barrier; `active(link, manage)` under write lock rejects the 2nd with 410.
    link4 = _make_private_link(link_id="privone1", max_uses=1)
    until = (now + timedelta(minutes=10)).isoformat()
    hold_a = {
        "id": "holdone1",
        "status": "held",
        "link": "privone1",
        "revision": "rev-1",
        "original": None,
        "source_version": None,
        "date": slot_a.date().isoformat(),
        "start_at": slot_a.isoformat(),
        "end_at": (slot_a + timedelta(minutes=30)).isoformat(),
        "until": until,
    }
    hold_c = {
        "id": "holdone2",
        "status": "held",
        "link": "privone1",
        "revision": "rev-1",
        "original": None,
        "source_version": None,
        "date": slot_c.date().isoformat(),
        "start_at": slot_c.isoformat(),
        "end_at": (slot_c + timedelta(minutes=30)).isoformat(),
        "until": until,
    }
    store4 = LockedBookingStore(
        {
            ("schedule", "default"): dict(schedule),
            ("link", "privone1"): dict(link4),
            ("reservation", "holdone1"): dict(hold_a),
            ("reservation", "holdone2"): dict(hold_c),
        }
    )
    relay4 = BarrierPrivateRelay(expected_waiters=2)
    svc4 = booking_mod.BookingLinks(store=store4, provider=DummyProvider())
    monkeypatch.setattr(svc4, "private_relay", lambda: relay4)
    tok4 = capability("owner-1", "privone1")
    guest_payload = {
        "guest_name": "Alex",
        "guest_email": "alex@example.test",
        "guest_notes": "",
        "custom_answers": [],
    }

    res4 = await asyncio.gather(
        svc4.act(
            tok4, booking_mod.PublicAction(action="submit", hold_id="holdone1", guest=guest_payload)
        ),
        svc4.act(
            tok4, booking_mod.PublicAction(action="submit", hold_id="holdone2", guest=guest_payload)
        ),
        return_exceptions=True,
    )
    ok4 = [x for x in res4 if isinstance(x, dict)]
    err4 = [x for x in res4 if isinstance(x, GoogleConnectionError)]
    assert len(ok4) == 1 and ok4[0]["status"] == "confirmed"
    assert len(err4) == 1 and err4[0].status_code == 410
    assert store4._data[("link", "privone1")]["uses"] == 1
    assert relay4.write_calls == 1

    # 5. Revision drift on fresh hold (`r is None`) between peek and write lock raises 409.
    link5 = _make_private_link(link_id="privrev1")
    store5 = LockedBookingStore(
        {("schedule", "default"): dict(schedule), ("link", "privrev1"): dict(link5)}
    )

    class RevBumpingRelay:
        async def openings(self, owner, link, start, end, tz, restrictions):
            store5._data[("link", "privrev1")]["revision"] = "rev-2"
            return {
                "slots": [
                    {
                        "date": start.date().isoformat(),
                        "start_at": start.isoformat(),
                        "end_at": end.isoformat(),
                    }
                ],
                "day_counts": {start.date().isoformat(): 1},
                "first_available_date": start.date().isoformat(),
            }

    svc5 = booking_mod.BookingLinks(store=store5, provider=DummyProvider())
    monkeypatch.setattr(svc5, "private_relay", lambda: RevBumpingRelay())
    tok5 = capability("owner-1", "privrev1")
    with pytest.raises(GoogleConnectionError) as rev_err:
        await svc5.act(tok5, booking_mod.PublicAction(action="hold", start_at=slot_a))
    assert rev_err.value.status_code == 409 and rev_err.value.reason_code == "booking_conflict"


@pytest.mark.asyncio
async def test_inspect_token_uses_pooled_httpx_client_not_sync_https(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_urls: list[str] = []

    class FakeClient:
        async def get(self, url: str, *, follow_redirects: bool = True):
            assert follow_redirects is False
            captured_urls.append(url)
            return SimpleNamespace(
                status_code=200,
                content=b'{"sub":"sub-123","expires_in":"3600","scope":"scope.a scope.b"}',
            )

    @asynccontextmanager
    async def fake_pool(*, reads: bool, timeout: float):
        assert reads is True
        assert timeout == 8
        yield FakeClient()

    monkeypatch.setattr(artifacts_mod, "calendar_http_client", fake_pool)
    scopes = await artifacts_mod.inspect_token("tok-abc", "sub-123")
    assert scopes == {"scope.a", "scope.b"}
    assert len(captured_urls) == 1
    assert captured_urls[0].startswith("https://oauth2.googleapis.com/tokeninfo?")


def test_digest_lookup_index_and_server_timing_display_paths() -> None:
    invalidate_calendar_reads("owner-digest")
    remember_event_digest(
        user_id="owner-digest",
        account_id="default",
        subject="subj-1",
        digest="a" * 64,
        calendar_id="primary",
        event_id="evt-42",
    )
    assert lookup_event_digest(
        user_id="owner-digest", account_id="default", subject="subj-1", digest="a" * 64
    ) == ("primary", "evt-42")
    # Invalidating calendar reads drops the digest cache immediately.
    invalidate_calendar_reads("owner-digest")
    assert (
        lookup_event_digest(
            user_id="owner-digest", account_id="default", subject="subj-1", digest="a" * 64
        )
        is None
    )

    assert is_display_read_path("/api/one/pod/calendar/schedule/event") is True
    assert is_display_read_path("/api/one/pod/calendar/invitations/decision") is True
    assert is_display_read_path("/api/one/pod/calendar/invitations/reply") is True
    assert is_display_read_path("/api/one/pod/calendar/invitations/offer") is True


@pytest.mark.asyncio
async def test_shared_record_reads_retains_immutable_record_blobs_in_lru() -> None:
    cache = _SharedRecordReads(retain_bytes=1024, max_entries=8, retain_across_walks=True)
    fetches = 0

    async def fetch(key: str) -> bytes:
        nonlocal fetches
        fetches += 1
        return f"sealed:{key}".encode()

    key = "records/000000000452-ab12cd34.bin"
    cache.begin()
    first = await cache.get(key, fetch)
    cache.end()
    assert first == f"sealed:{key}".encode()
    assert fetches == 1

    # Next walk reuses cached immutable record blob without re-fetching from storage-gateway.
    cache.begin()
    second = await cache.get(key, fetch)
    cache.end()
    assert second == first
    assert fetches == 1

    # Explicit clear (tamper / fence) drops all cached blobs.
    cache.clear()
    cache.begin()
    third = await cache.get(key, fetch)
    cache.end()
    assert third == first
    assert fetches == 2


@pytest.mark.asyncio
async def test_prefix_token_object_store_caches_immutable_record_bins_only() -> None:
    from hushh_mcp.services.pod_s3_object_store import PrefixTokenObjectStore

    calls: list[tuple[str, str]] = []

    class _FakeResp:
        def __init__(self, status_code: int, content: bytes, etag: str = '"e1"') -> None:
            self.status_code = status_code
            self.content = content
            self.headers = {"ETag": etag}

        def close(self) -> None:
            return None

    class _FakeSession:
        def get(self, url: str, headers=None, timeout=None, params=None, **kwargs):
            calls.append(("GET", url))
            if url.endswith("head.json"):
                return _FakeResp(200, b'{"seq":1}', '"h1"')
            return _FakeResp(200, b"sealed-record-blob", '"r1"')

        def delete(self, url: str, headers=None, timeout=None, **kwargs):
            calls.append(("DELETE", url))
            return _FakeResp(204, b"")

    store = PrefixTokenObjectStore(
        "https://storage-gateway.hussh.ai/pods/pod-1",
        bearer_token="tok-test",  # noqa: S106
        session=_FakeSession(),
    )
    rec_key = "records/000000000452-ab12cd34.bin"

    # First read hits HTTP; repeated reads reuse the bounded LRU cache.
    assert await store.get(rec_key) == b"sealed-record-blob"
    assert await store.get(rec_key) == b"sealed-record-blob"
    assert await store.get_with_generation(rec_key) == (b"sealed-record-blob", '"r1"')
    assert len([c for c in calls if c[0] == "GET" and c[1].endswith(rec_key)]) == 1

    # Mutable head.json is NEVER cached across reads.
    assert await store.get("head.json") == b'{"seq":1}'
    assert await store.get("head.json") == b'{"seq":1}'
    assert len([c for c in calls if c[0] == "GET" and c[1].endswith("head.json")]) == 2

    # Delete evicts the cached entry so a subsequent read hits storage-gateway.
    assert await store.delete(rec_key) is True
    assert await store.get(rec_key) == b"sealed-record-blob"
    assert len([c for c in calls if c[0] == "GET" and c[1].endswith(rec_key)]) == 2


@pytest.mark.asyncio
async def test_pod_role_negative_cache_avoids_30s_404_loop_and_invalidates_on_write(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pod_role.reset_role_cache()
    now = [1000.0]
    monkeypatch.setattr(pod_role.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(pod_role, "durable_storage_configured", lambda: True)

    reads = 0

    class FakeStore:
        async def get(self, key: str):
            nonlocal reads
            reads += 1
            return None

    monkeypatch.setattr(
        "hushh_mcp.services.pod_storage.resolve_pod_object_store",
        lambda: FakeStore(),
    )

    first = await pod_role.read_pod_role()
    assert first == pod_role.PRIMARY_AT_ZERO
    assert reads == 1

    # After 45s (> 30s positive TTL, < 300s absent TTL), still negative-cached!
    now[0] += 45.0
    second = await pod_role.read_pod_role()
    assert second == pod_role.PRIMARY_AT_ZERO
    assert reads == 1

    # Explicit role remember / reset invalidates immediately.
    pod_role.reset_role_cache()
    third = await pod_role.read_pod_role()
    assert third == pod_role.PRIMARY_AT_ZERO
    assert reads == 2
    pod_role.reset_role_cache()


@pytest.mark.asyncio
async def test_cors_static_allowlist_and_max_age_86400_on_pod_and_edge() -> None:
    import pod_server

    assert pod_server.POD_CORS_MAX_AGE_SECONDS == 86400
    allowed = {h.lower() for h in pod_server.POD_CORS_ALLOW_HEADERS}
    for required in (
        "authorization",
        "content-type",
        "x-consent-token",
        "x-request-id",
        "x-pod-session",
        "x-hussh-chat-key",
        "x-browser-pod-incarnation",
    ):
        assert required in allowed

    class DummyClaims:
        active_claims: dict = {}

    manager = edge.SandboxEdgeGatewayManager(
        claim_client=DummyClaims(),
        master_seed=b"C" * 32,
        allowed_app_origins="https://dev.one.hussh.ai",
    )
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://edge.test") as client:
        resp = await client.options(
            "/u/alice/api/one/pod/calendar/schedule/today",
            headers={
                "Origin": "https://dev.one.hussh.ai",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "X-Arbitrary-Evil-Echo",
            },
        )
    assert resp.status_code in (200, 204)
    assert resp.headers.get("access-control-max-age") == "86400"
    allow_hdr = resp.headers.get("access-control-allow-headers", "")
    assert "X-Arbitrary-Evil-Echo" not in allow_hdr
    assert "Authorization" in allow_hdr
    assert "X-Consent-Token" in allow_hdr
    assert "X-Request-Id" in allow_hdr


@pytest.mark.parametrize("workers", [1, 2])
def test_sse_stream_worker_capacity_prevents_six_slot_dev_starvation(workers: int) -> None:
    capacity = feed_stream.streams_per_worker(str(workers))
    assert 6 < capacity
    assert workers * capacity <= feed_stream.MAX_STREAMS_PER_INSTANCE <= 20 - 4
