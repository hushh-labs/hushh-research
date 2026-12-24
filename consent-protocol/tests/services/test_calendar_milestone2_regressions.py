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


def test_sse_stream_worker_capacity_prevents_six_slot_dev_starvation() -> None:
    assert feed_stream.MAX_STREAMS_PER_WORKER >= 32
    assert 20 * 0.20 < feed_stream.MAX_STREAMS_PER_WORKER
