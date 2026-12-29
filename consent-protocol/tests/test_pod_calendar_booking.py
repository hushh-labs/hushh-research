"""Private booking negative controls against the real sealed journal CAS."""

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.middlewares.pod_ingress import PodIngressPolicy, is_app_surface
from api.routes.one import calendar_booking_links as hub_routes
from api.routes.one import pod_calendar_booking as routes
from hushh_mcp.agents.calendar import booking_tools
from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule, EventType
from hushh_mcp.services.calendar_booking_links import BookingLinks
from hushh_mcp.services.calendar_link_provider import GoogleLinkProvider
from hushh_mcp.services.calendar_pod_booking import (
    MACHINE_PATH,
    Approval,
    GrantAccess,
    PodBookingGrants,
    PrivateCalendarProvider,
    Redemption,
    SlotQuery,
    proof_audience,
)
from hushh_mcp.services.calendar_pod_booking_relay import PrivateBookingRelay
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.scheduler_identity import SchedulerIdentity
from tests.test_calendar_booking_links_postgres import engine as engine
from tests.test_calendar_booking_links_postgres import owner as OWNER

POD = "pod-fixture"


class Calendar(GoogleLinkProvider):
    def __init__(self):
        self.generation = "connected-credential"
        self.read = AsyncMock(return_value=[])
        self.insert = AsyncMock(return_value={"id": "event-fixture", "meet": None})
        self.recover_create = AsyncMock(
            return_value={"id": "event-fixture", "meet": "https://meet.google.com/abc-defg-hij"}
        )

    async def inventory(self, owner):
        assert owner == OWNER
        if self.generation is None:
            return {}
        return {
            "default": {
                "grant_generation": self.generation,
                "access_level": "manage",
                "calendar_list_access": True,
                "google_email": "private@example.com",
            }
        }

    async def check_booking_access(self, owner, event, grants):
        await self.verify(owner, {"event": event, "grants": grants})

    async def busy(self, owner, link, start, end):
        await self.verify(owner, link)
        return await self.read()

    async def write(self, owner, link, record, operation, *, before_write=None):
        await before_write()
        await self.verify(owner, link)
        return await self.insert(record)


@pytest.fixture
def booking(tmp_path, monkeypatch):
    monkeypatch.setattr("hushh_mcp.services.pod_role.require_serving_role", AsyncMock())
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), seal_key=b"k" * 32)
    calendar = Calendar()
    service = PodBookingGrants(OWNER, log, calendar)
    schedule = AvailabilitySchedule.booking_default("UTC")
    noon = datetime.now(UTC).replace(hour=12, minute=0, second=0, microsecond=0)
    # Tomorrow may be closed. Use the next working day in the actual approval schedule.
    for days in range(1, 8):
        start = noon + timedelta(days=days)
        if schedule.weekly.get(start.weekday()):
            break
    else:
        pytest.fail("Default booking schedule has no open days")
    approval = Approval(
        link_id="link-one",
        revision="first-review",
        event=EventType(
            max_uses=1, destination_account_id="default", conflict_account_ids=["default"]
        ),
        schedule=schedule,
        grants={"default": calendar.generation},
    )
    return service, calendar, start, approval


async def approve(service, approval):
    return GrantAccess(
        link_id=approval.link_id,
        revision=approval.revision,
        capability=await service.approve(approval),
    )


def redeem_request(access, start, **overrides):
    return Redemption(
        **{
            **access.model_dump(),
            "reservation_id": "reservation-a",
            "guest": {"guest_name": "Guest", "guest_email": "guest@example.com"},
            "start_at": start,
            "end_at": start + timedelta(minutes=30),
            "until": datetime.now(UTC) + timedelta(minutes=10),
            **overrides,
        }
    )


def test_private_provider_uses_an_account_bound_pod_calendar_without_hub_sql(monkeypatch):
    from hushh_mcp.services import google_calendar_service
    from hushh_mcp.services.pod_google_connections import PodCalendarService

    def forbidden():
        pytest.fail("private Calendar booking tried to resolve a Hub database")

    monkeypatch.setattr(google_calendar_service, "get_db", forbidden)
    service = PrivateCalendarProvider(OWNER).schedule("second").calendar
    assert isinstance(service, PodCalendarService)
    assert service.connections.account_id == "second"
    assert service.db is None


@pytest.mark.asyncio
@pytest.mark.parametrize("new_credential", [None, "different-credential-with-same-account"])
async def test_unissued_disconnected_and_rotated_grants_never_reach_calendar(
    booking, new_credential
):
    service, calendar, start, approval = booking
    query = SlotQuery(
        link_id=approval.link_id,
        revision=approval.revision,
        capability="x" * 43,
        start_at=start,
        end_at=start + timedelta(hours=1),
        time_zone="UTC",
    )
    with pytest.raises(GoogleConnectionError) as denied:
        await service.slots(query)
    assert denied.value.status_code == 403
    access = await approve(service, approval)
    calendar.generation = new_credential
    with pytest.raises(GoogleConnectionError):
        await service.slots(query.model_copy(update={"capability": access.capability}))
    with pytest.raises(GoogleConnectionError):
        await service.redeem(redeem_request(access, start))
    calendar.read.assert_not_awaited()
    calendar.insert.assert_not_awaited()


@pytest.mark.asyncio
async def test_guest_only_gets_slots_and_pause_invalidates_existing_authority(booking):
    service, calendar, start, approval = booking
    access = await approve(service, approval)
    calendar.read.return_value = [(start, start + timedelta(minutes=30))]
    query = SlotQuery(
        **access.model_dump(),
        start_at=start,
        end_at=start + timedelta(hours=1),
        time_zone="UTC",
    )
    available = await service.slots(query)
    assert set(available) == {"slots", "day_counts", "first_available_date"}
    assert len(available["slots"]) == 1
    assert set(available["slots"][0]) == {"date", "start_at", "end_at"}
    assert "private@example.com" not in str(available)

    paused = approval.model_copy(
        update={
            "revision": "pause-review",
            "previous_revision": approval.revision,
            "event": approval.event.model_copy(update={"is_active": False}),
        }
    )
    paused_access = await approve(service, paused)
    with pytest.raises(GoogleConnectionError):
        await service.slots(query)
    with pytest.raises(GoogleConnectionError):
        await service.slots(query.model_copy(update=paused_access.model_dump()))
    with pytest.raises(GoogleConnectionError):
        await service.redeem(redeem_request(paused_access, start + timedelta(hours=2)))
    calendar.insert.assert_not_awaited()


@pytest.mark.asyncio
async def test_single_use_cas_survives_competing_runtime_and_recovers_delayed_meet(booking):
    service, calendar, start, approval = booking
    access = await approve(service, approval)
    peer = PodBookingGrants(OWNER, service.log, calendar)
    both_read = asyncio.Event()
    readers = 0

    async def free_busy():
        nonlocal readers
        readers += 1
        if readers >= 2:
            both_read.set()
        await both_read.wait()
        return []

    calendar.read.side_effect = free_busy
    first = redeem_request(access, start)
    second = redeem_request(access, start + timedelta(minutes=30), reservation_id="reservation-b")
    attempts = await asyncio.gather(
        service.redeem(first), peer.redeem(second), return_exceptions=True
    )
    assert sum(isinstance(x, GoogleConnectionError) for x in attempts) == 1
    assert {"meet": None} in attempts
    calendar.insert.assert_awaited_once()
    winner = first if isinstance(attempts[0], dict) else second
    receipt = await peer.redeem(winner.model_copy(update={"operation": "receipt"}))
    assert receipt == {"meet": "https://meet.google.com/abc-defg-hij"}
    calendar.insert.assert_awaited_once()
    with pytest.raises(GoogleConnectionError):
        await peer.redeem(winner.model_copy(update={"start_at": start - timedelta(hours=1)}))
    with pytest.raises(GoogleConnectionError):
        await peer.redeem(
            redeem_request(access, start + timedelta(hours=2), reservation_id="reservation-c")
        )


def test_guest_machine_identity_cannot_approve_and_proof_is_bound_to_body(monkeypatch, booking):
    service, _, start, approval = booking
    monkeypatch.setenv("HUSSH_ID", POD)
    monkeypatch.setattr(routes, "_service", lambda: service)
    monkeypatch.setattr(routes, "require_serving_role", AsyncMock())
    monkeypatch.setattr(routes, "_guest_access", AsyncMock())
    monkeypatch.setattr(
        routes,
        "resolve_pod_config",
        AsyncMock(return_value=type("P", (), {"session_only_lockdown": False})()),
    )

    async def owner_session(x_consent_token, authorization, **_kwargs):
        if x_consent_token or authorization != "Bearer owner-app":
            raise HTTPException(403)
        return {}

    def verify_proof(proof, *, audience):
        if proof != audience:
            raise HTTPException(403)

    monkeypatch.setattr(routes, "owner_local_door", owner_session)
    monkeypatch.setattr(routes, "admit_owner_local", AsyncMock(return_value={"user_id": OWNER}))
    monkeypatch.setattr(routes, "_require_hub_caller", verify_proof)
    monkeypatch.setattr(
        "api.middlewares.pod_ingress.verify_hub_identity",
        lambda scope: SchedulerIdentity("hub", "fixture"),
    )
    app = FastAPI()
    app.include_router(routes.router)
    app.add_middleware(PodIngressPolicy)
    with TestClient(app) as client:
        assert is_app_surface(f"{MACHINE_PATH}/owner-grant")
        assert not is_app_surface(f"{MACHINE_PATH}/slots")
        assert not is_app_surface(f"{MACHINE_PATH}/redeem")
        assert client.post(f"{MACHINE_PATH}/inventory", json={}).status_code == 404
        draft = approval.model_dump(mode="json")
        assert (
            client.post(
                f"{MACHINE_PATH}/owner-grant",
                json=draft,
                headers={"Authorization": "Bearer hub", "X-Consent-Token": "fixture"},
            ).status_code
            == 403
        )
        result = client.post(
            f"{MACHINE_PATH}/owner-grant", json=draft, headers={"Authorization": "Bearer owner-app"}
        )
        assert result.status_code == 200, result.text
        access = GrantAccess(link_id=approval.link_id, revision=approval.revision, **result.json())
        query = SlotQuery(
            **access.model_dump(),
            start_at=start,
            end_at=start + timedelta(hours=1),
            time_zone="UTC",
        ).model_dump(mode="json")
        proof = proof_audience(POD, "slots", query)
        auth = {"X-Hussh-Hub-Proof": proof}
        assert client.post(f"{MACHINE_PATH}/slots", json=query).status_code == 403
        assert (
            client.post(
                f"{MACHINE_PATH}/slots",
                json={**query, "time_zone": "America/Los_Angeles"},
                headers=auth,
            ).status_code
            == 403
        )
        forged = {**query, "capability": "x" * 43}
        assert (
            client.post(
                f"{MACHINE_PATH}/slots",
                json=forged,
                headers={"X-Hussh-Hub-Proof": proof_audience(POD, "slots", forged)},
            ).status_code
            == 403
        )
        assert client.post(f"{MACHINE_PATH}/slots", json=query, headers=auth).status_code == 200


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", ["calendar", "chat"])
async def test_public_booking_from_confirmed_owner_review(engine, booking, monkeypatch, surface):
    pod, calendar, start, _ = booking

    class Relay(PrivateBookingRelay):
        async def target(self, owner):
            assert owner == OWNER
            return POD, "unused"

        async def call(self, owner, operation, body, **_kwargs):
            assert owner == OWNER
            if operation == "check":
                return {"digest": await pod.check(GrantAccess.model_validate(body))}
            if operation == "slots":
                return await pod.slots(SlotQuery.model_validate(body))
            assert operation == "redeem"
            request = Redemption.model_validate(body)
            if surface == "calendar" and not attempts:
                attempts.append(request.identity())
                raise GoogleConnectionError("Pod warming", status_code=503)
            attempts.append(request.identity())
            return await pod.redeem(request)

    attempts = []
    engine.provider.accounts.clear()
    service = BookingLinks(engine.store, engine.provider, Relay())
    private_inventory = (POD, await pod.provider.inventory(OWNER))

    async def brokertest(owner, query, *, require_private=False):
        assert owner == OWNER
        return await service.owner(owner, query, private_inventory=private_inventory)

    async def owner_door(consent, authorization, *, scope, held):
        assert scope == "pod.act" and held
        if consent or authorization != "Bearer owner-app":
            raise HTTPException(403)
        return {}

    monkeypatch.setattr(routes, "_service", lambda: pod)
    monkeypatch.setattr(routes, "owner_local_door", owner_door)
    monkeypatch.setattr(routes, "admit_owner_local", AsyncMock(return_value={"user_id": OWNER}))
    monkeypatch.setattr(routes, "calendar_booking_request", brokertest)
    app_pod = FastAPI()
    app_pod.include_router(routes.router)
    app_pod.add_middleware(PodIngressPolicy)
    pod_headers = {"Authorization": "Bearer owner-app"}

    monkeypatch.setattr(hub_routes, "BookingLinks", lambda: service)
    app = FastAPI()
    app.include_router(hub_routes.router)
    app.dependency_overrides[hub_routes.hub_content_firebase] = lambda: OWNER

    async with (
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://example.test"
        ) as client,
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_pod), base_url="https://pod.example.test"
        ) as owner_pod,
    ):
        if surface == "calendar":
            workspace = await client.post("/booking/owner", json={"action": "workspace"})
            assert workspace.json() == {"private_review_required": {"pod_id": POD}}
            listed = await owner_pod.post(
                f"{MACHINE_PATH}/owner-review", json={"action": "workspace"}, headers=pod_headers
            )
            assert listed.status_code == 200, listed.text
            assert listed.json()["links"] == []
            response = await client.post(
                "/booking/owner",
                json={"action": "review", "event": {"max_uses": 1}, "time_zone": "UTC"},
            )
            assert response.status_code == 200, response.text
            assert response.json() == {"private_review_required": {"pod_id": POD}}
            review = await owner_pod.post(
                f"{MACHINE_PATH}/owner-review",
                json={"action": "review", "event": {"max_uses": 1}, "time_zone": "UTC"},
                headers=pod_headers,
            )
            assert review.status_code == 200, review.text
            review_id = review.json()["id"]
        else:
            monkeypatch.setattr(booking_tools, "calendar_booking_request", brokertest)
            monkeypatch.setattr(
                booking_tools, "calendar_turn_refusal", AsyncMock(return_value=None)
            )
            monkeypatch.setattr(booking_tools, "require_action", AsyncMock(return_value=None))
            ctx = SimpleNamespace(
                state={
                    "hussh:user_id": OWNER,
                    "hussh:timezone": "UTC",
                    "temp:one_execution_surface": "typed_chat",
                },
                invocation_id="booking-turn",
            )
            proposal = await booking_tools.propose_calendar_booking_link(
                ctx, settings=EventType(max_uses=1)
            )
            assert proposal["link"]["Uses"] == "Works for one booking"
            review_id = proposal["directive"]["payload"]["reviewId"]

        confirm = {"action": "confirm", "id": review_id}
        prepared = await client.post("/booking/owner", json=confirm)
        assert prepared.status_code == 200, prepared.text
        assert "public_token" not in prepared.json()
        approval = Approval.model_validate(prepared.json()["private_approval"]["grant"])
        forged = await client.post(
            "/booking/owner", json={**confirm, "private_capability": "x" * 43}
        )
        assert forged.status_code == 403, forged.text
        grant = await owner_pod.post(
            f"{MACHINE_PATH}/owner-grant",
            json=approval.model_dump(mode="json"),
            headers=pod_headers,
        )
        assert grant.status_code == 200, grant.text
        capability = grant.json()["capability"]
        confirmed = await client.post(
            "/booking/owner", json={**confirm, "private_capability": capability}
        )
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["event"]["max_uses"] == 1
        auth = {"Authorization": "Booking " + confirmed.json()["public_token"]}
        page = await client.get(
            "/booking/public",
            params={"time_zone": "UTC", "month": start.strftime("%Y-%m")},
            headers=auth,
        )
        assert page.status_code == 200, page.text
        assert "private@example.com" not in page.text
        slot = next(
            value
            for value in page.json()["slots"]
            if datetime.fromisoformat(value["start_at"]) == start
        )
        held = await client.post(
            "/booking/public", json={"action": "hold", "start_at": slot["start_at"]}, headers=auth
        )
        assert held.status_code == 200, held.text
        booked = await client.post(
            "/booking/public",
            json={
                "action": "submit",
                "hold_id": held.json()["hold_id"],
                "guest": {"guest_name": "Guest", "guest_email": "guest@example.com"},
            },
            headers=auth,
        )
        if surface == "calendar":
            assert booked.status_code == 503, booked.text
            assert booked.json()["detail"]["code"] == "calendar_booking_confirmation_pending"
            booked = await client.post(
                "/booking/public",
                json={
                    "action": "submit",
                    "hold_id": held.json()["hold_id"],
                    "guest": {"guest_name": "Guest", "guest_email": "guest@example.com"},
                },
                headers=auth,
            )
            assert len(set(attempts)) == 1
        assert booked.status_code == 200, booked.text
        assert booked.json()["status"] == "confirmed"
        assert booked.json()["meet"] is None
        assert booked.json()["receipt_only"]
        receipt = await client.get(
            "/booking/public",
            params={"time_zone": "UTC", "receipt_only": "true"},
            headers={"Authorization": "Booking " + booked.json()["manage_token"]},
        )
        assert receipt.status_code == 200, receipt.text
        assert receipt.json()["meet"] == "https://meet.google.com/abc-defg-hij"
        closed = await client.get("/booking/public", params={"time_zone": "UTC"}, headers=auth)
        assert closed.status_code == 410
        calendar.insert.assert_awaited_once()


@pytest.mark.asyncio
async def test_real_private_provider_checks_two_local_accounts_without_hub_sql(
    monkeypatch, tmp_path
):
    from hushh_mcp.services import (
        google_calendar_service,
        pod_connector_credentials,
        pod_connector_tokens,
    )
    from tests import pod_connector_harness as harness

    scopes = (*harness.SCOPES["calendar"], harness.G + "calendar.calendarlist.readonly")
    primary = harness.credential("calendar", scopes)
    secondary = harness.credential(
        "calendar",
        scopes,
        account_id="second",
        subject="second-subject",
        credential_id="22222222-3333-4444-8555-666666666666",
    )
    _, tokens, google = harness.install(
        monkeypatch, tmp_path, connectors={"calendar": primary, "calendar:second": secondary}
    )
    monkeypatch.setattr(pod_connector_credentials, "ensure_loaded", AsyncMock(return_value=True))

    def forbidden():
        pytest.fail("private Calendar booking tried to resolve Hub SQL")

    class StrictTokens:
        async def access_token(self, service, level, *, account_id, local_only):
            assert local_only
            return await tokens.access_token(service, level, account_id=account_id)

    monkeypatch.setattr(google_calendar_service, "get_db", forbidden)
    monkeypatch.setattr(pod_connector_tokens, "_SOURCE", StrictTokens())
    google.on("GET", f"{harness.CALENDAR}/calendars/primary/events", {"timeZone": "UTC"})
    google.on(
        "GET",
        f"{harness.CALENDAR}/users/me/calendarList",
        {
            "items": [
                {
                    "id": "private@example.com",
                    "summary": "Private calendar",
                    "primary": True,
                    "accessRole": "owner",
                }
            ]
        },
    )
    google.on(
        "POST",
        f"{harness.CALENDAR}/freeBusy",
        {"calendars": {"primary": {"busy": [], "attendees": ["private@example.com"]}}},
    )
    try:
        provider = PrivateCalendarProvider(harness.OWNER_UID)
        inventory = await provider.inventory(harness.OWNER_UID)
        assert len(inventory) == 2
        grants = {key: entry["grant_generation"] for key, entry in inventory.items()}
        await provider.check_booking_access(
            harness.OWNER_UID,
            EventType(
                destination_account_id="default", conflict_account_ids=list(grants)
            ).model_dump(mode="json"),
            grants,
        )
        assert len(google.calls("POST", f"{harness.CALENDAR}/freeBusy")) == 2
        assert set(tokens.account_asks) == {"", "second"}
    finally:
        harness.uninstall()
