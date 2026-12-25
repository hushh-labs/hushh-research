"""Owner-approved public booking on the private agent's existing Calendar grants."""

from __future__ import annotations

import secrets
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime, timedelta
from hmac import compare_digest
from typing import Any, Literal

from pydantic import AwareDatetime, Field

from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.calendar_availability_rules import (
    AvailabilitySchedule,
    EventType,
    Key,
    Model,
    candidate_slots,
    zone,
)
from hushh_mcp.services.calendar_booking_links import Guest
from hushh_mcp.services.calendar_booking_store import refusal
from hushh_mcp.services.calendar_link_provider import GoogleLinkProvider, incomplete, resolve
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.pod_commit_log import PodLogConflict
from hushh_mcp.services.pod_log_fold import FoldStillRunning, fold_kinds
from hushh_mcp.services.pod_sync_proof import body_digest

GRANT_KIND = "calendar_booking_grant_v1"
CLAIM_KIND = "calendar_booking_claim_v1"
MACHINE_PATH = "/api/one/pod/calendar/booking"
OPERATIONS = frozenset({"check", "slots", "redeem"})


def proof_audience(pod_id: str, operation: str, body: dict) -> str:
    if not pod_id or operation not in OPERATIONS:
        raise ValueError("Unknown private booking operation")
    return f"hussh-pod-booking:{pod_id}:{operation}:{body_digest(body)}"


class AccountProjection(Model):
    google_email: str | None = Field(default=None, max_length=254)
    access_level: Literal["read", "manage"]
    calendar_list_access: bool
    grant_generation: str = Field(pattern=r"^[0-9a-f]{64}$")


class Approval(Model):
    link_id: Key
    revision: Key
    previous_revision: Key | None = None
    event: EventType
    schedule: AvailabilitySchedule
    grants: dict[Key, str] = Field(min_length=1, max_length=3)

    def link(self) -> dict:
        return {
            "id": self.link_id,
            "revision": self.revision,
            "event": self.event.model_dump(mode="json"),
            "grants": self.grants,
        }


class GrantAccess(Model):
    link_id: Key
    revision: Key
    capability: str = Field(min_length=43, max_length=43, pattern=r"^[A-Za-z0-9_-]+$")


class SlotQuery(GrantAccess):
    start_at: AwareDatetime
    end_at: AwareDatetime
    time_zone: str
    reserved: list[tuple[AwareDatetime, AwareDatetime]] = Field(
        default_factory=list, max_length=180
    )


class Redemption(GrantAccess):
    reservation_id: Key
    start_at: AwareDatetime
    end_at: AwareDatetime
    until: AwareDatetime
    guest: Guest
    operation: Literal["create", "receipt"] = "create"

    def identity(self) -> str:
        return body_digest(self.model_dump(mode="json", exclude={"operation", "capability"}))


class PrivateCalendarProvider(GoogleLinkProvider):
    """The provider adapter has no path to a Hub-held credential."""

    def __init__(self, owner: str):
        from hushh_mcp.services.pod_google_connections import PodGoogleConnections

        self.connections = PodGoogleConnections(owner_user_id=owner, local_only=True)

    def schedule(self, account_id):
        from hushh_mcp.services.pod_google_connections import (
            PodCalendarProposalStore,
            PodCalendarService,
        )

        connections = self.connections.for_calendar_account(account_id)
        return CalendarScheduleService(
            calendar=PodCalendarService(
                connections=connections,
                proposals=PodCalendarProposalStore(connections=connections),
            )
        )

    async def inventory(self, owner):
        from hushh_mcp.services import pod_connector_credentials as credentials
        from hushh_mcp.services.pod_mail_accounts import public_account_id

        if not await credentials.ensure_loaded(force=True):
            raise incomplete()
        rows = {}
        try:
            held_credentials = credentials.connector_account_credentials(
                "calendar", include_hub_bridge=False
            )
        except credentials.ConnectorCredentialsUnavailable:
            raise incomplete() from None
        for held in held_credentials:
            access = credentials.connector_permissions(held, connector_id="calendar")
            if held.status != credentials.STATUS_CONNECTED or not access["capabilities"]["read"]:
                continue
            account_id = public_account_id(held) if held.account_id else "default"
            binding = await self.connections.for_calendar_account(account_id).read_grant_binding(
                user_id=owner, service="calendar"
            )
            if not binding or binding[2] != held.credential_id or account_id in rows:
                raise incomplete()
            rows[account_id] = {
                "google_email": held.account_email,
                "access_level": access["accessLevel"],
                "calendar_list_access": access["capabilities"]["calendarList"],
                "grant_generation": body_digest({"binding": binding}),
            }
        if len(rows) > 3:
            raise incomplete()
        return rows


_Ledger = tuple[dict[str, dict], dict[str, dict]]
_LEDGER_KINDS = frozenset({GRANT_KIND, CLAIM_KIND})
_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024
# How long one request waits for a first read of the booking ledger. Shorter than the
# relay's 25 second transport limit, so "still loading" arrives as an answer.
_LEDGER_WAIT_SECONDS = 18.0


def _encode_ledger(ledger: _Ledger) -> dict[str, Any]:
    return {"grants": ledger[0], "claims": ledger[1]}


class PodBookingGrants:
    """The grant and the use claim are persisted in the private agent's sealed log."""

    def __init__(self, owner: str, log, provider=None):
        self.owner = owner
        self.log = log
        self.provider = provider or PrivateCalendarProvider(owner)

    async def snapshot(self):
        if self.log is None:
            raise incomplete()
        owner = self.owner

        def reduce(base: _Ledger, records: Sequence[dict]) -> _Ledger:
            grants, claims = dict(base[0]), dict(base[1])
            for record in records:
                payload = record["payload"]
                if payload["owner"] != owner:
                    raise incomplete()
                if record["kind"] == GRANT_KIND:
                    grants[payload["link_id"]] = payload
                else:
                    claims[payload["reservation_id"]] = payload
            return grants, claims

        # Guests drive this from outside, twice per reservation. Fold only the
        # records added since the last read; the head is still the global log
        # head, so append(expected_seq=...) keeps fencing concurrent claims.
        def decode(saved: Any, _cursor: Any) -> _Ledger:
            # Anything malformed is a ValueError, which the checkpoint answers with a full fold.
            if not isinstance(saved, dict):
                raise ValueError("Calendar booking checkpoint")
            ledger = (saved.get("grants"), saved.get("claims"))
            for rows, identity in zip(ledger, ("link_id", "reservation_id"), strict=True):
                if not isinstance(rows, dict) or any(
                    not isinstance(value, dict)
                    or value.get("owner") != owner
                    or value.get(identity) != key
                    for key, value in rows.items()
                ):
                    raise ValueError("Calendar booking checkpoint")
            return dict(ledger[0] or {}), dict(ledger[1] or {})

        ledger: _Ledger
        try:
            ledger, sequence = await fold_kinds(
                self.log,
                kinds=_LEDGER_KINDS,
                key=("calendar_pod_booking", owner),
                initial=({}, {}),
                reducer=reduce,
                checkpoint=pod_fold_checkpoint.FoldCheckpoint(
                    self.log,
                    key=pod_fold_checkpoint.CALENDAR_BOOKING_KEY,
                    owner=owner,
                    hushh_id=getattr(self.log, "_owner_id", "") or "",
                    max_bytes=_CHECKPOINT_MAX_BYTES,
                    decode=decode,
                ),
                encode=_encode_ledger,
                wait_seconds=_LEDGER_WAIT_SECONDS,
            )
        except FoldStillRunning:
            raise refusal(
                "calendar_booking_loading",
                "Your booking links are still loading. Try again in a minute.",
                503,
            ) from None
        return dict(ledger[0]), dict(ledger[1]), sequence

    async def approve(
        self, approval: Approval, *, before_commit: Callable[[], Awaitable[None]] | None = None
    ) -> str:
        event = approval.event
        if event.requires_owner_confirmation:
            raise refusal(
                "calendar_booking_confirmation_required",
                "Private Calendar links must allow guests to book without a second approval.",
                422,
            )
        draft = approval.model_dump(mode="json")
        digest = body_digest(draft)
        grants, _, _ = await self.snapshot()
        existing = grants.get(approval.link_id)
        if existing and existing["revision"] == approval.revision:
            if existing["digest"] != digest:
                raise refusal()
            return existing["capability"]
        if (existing and existing["revision"]) != approval.previous_revision:
            raise refusal()
        if event.is_active:
            accounts = await self.provider.inventory(self.owner)
            resolved = resolve(event, accounts)
            if resolved != event:
                raise refusal()
            await self.provider.check_booking_access(
                self.owner, approval.link()["event"], approval.grants
            )
        latest, _, sequence = await self.snapshot()
        if latest.get(approval.link_id) != existing:
            raise refusal()
        if before_commit is not None:
            await before_commit()
        token = secrets.token_urlsafe(32)
        try:
            await self.log.append(
                GRANT_KIND,
                {**draft, "owner": self.owner, "digest": digest, "capability": token},
                expected_seq=sequence,
            )
        except PodLogConflict:
            raise refusal() from None
        return token

    @staticmethod
    def _grant(access: GrantAccess, grants: dict, *, active_only: bool = True) -> Approval:
        row = grants.get(access.link_id)
        if (
            not row
            or row["revision"] != access.revision
            or not compare_digest(row["capability"], access.capability)
        ):
            raise refusal(
                "calendar_booking_grant_required", "This booking grant is unavailable.", 403
            )
        approval = Approval.model_validate({key: row[key] for key in Approval.model_fields})
        if active_only and (
            not approval.event.is_active
            or (approval.event.expires_at and approval.event.expires_at <= datetime.now(UTC))
        ):
            raise refusal()
        return approval

    async def check(self, access: GrantAccess) -> str:
        grants, _, _ = await self.snapshot()
        approval = self._grant(access, grants, active_only=False)
        if approval.event.is_active:
            await self.provider.verify(self.owner, approval.link())
        return body_digest(approval.model_dump(mode="json"))

    @staticmethod
    def _remaining(approval: Approval, claims: dict) -> None:
        if approval.event.max_uses and any(
            row["link_id"] == approval.link_id for row in claims.values()
        ):
            raise refusal()

    async def _openings(
        self,
        approval: Approval,
        claims: dict,
        start: datetime,
        end: datetime,
        time_zone: str,
        restrictions: tuple = (),
    ) -> dict:
        now = datetime.now(UTC)
        start = max(start, now + timedelta(minutes=approval.event.minimum_notice_minutes))
        end = min(end, now + timedelta(days=approval.event.booking_window_days))
        if end <= start:
            return {"slots": [], "day_counts": {}, "first_available_date": None}
        reserved = [
            *restrictions,
            *(
                (datetime.fromisoformat(row["start_at"]), datetime.fromisoformat(row["end_at"]))
                for row in claims.values()
                if row["link_id"] == approval.link_id or set(row["accounts"]) & set(approval.grants)
            ),
        ]
        pad = timedelta(hours=4)
        busy = await self.provider.busy(self.owner, approval.link(), start - pad, end + pad)
        return candidate_slots(
            approval.schedule,
            approval.event,
            start,
            end,
            datetime.now(UTC),
            busy,
            reserved,
            time_zone,
        )

    async def slots(self, query: SlotQuery) -> dict:
        zone(query.time_zone)
        if not timedelta(0) < query.end_at - query.start_at <= timedelta(days=32):
            raise refusal()
        grants, claims, before = await self.snapshot()
        approval = self._grant(query, grants)
        self._remaining(approval, claims)
        await self.provider.verify(self.owner, approval.link())
        result = await self._openings(
            approval, claims, query.start_at, query.end_at, query.time_zone, tuple(query.reserved)
        )
        after_grants, after_claims, after = await self.snapshot()
        self._grant(query, after_grants)
        self._remaining(approval, after_claims)
        # A provider refresh can advance the head. Only booking changes make
        # the computed result stale.
        if before != after and claims != after_claims:
            raise refusal()
        return result

    async def redeem(
        self, request: Redemption, *, authorize: Callable[[], Awaitable[None]] | None = None
    ) -> dict:
        grants, claims, _ = await self.snapshot()
        approval = self._grant(request, grants)
        await self.provider.verify(self.owner, approval.link())
        identity = request.identity()
        existing = claims.get(request.reservation_id)
        record = {
            **request.model_dump(mode="json", include={"start_at", "end_at", "until", "guest"}),
            "id": request.reservation_id,
            "time_zone": approval.schedule.time_zone,
            "snapshot": approval.link(),
            "status": "creating",
        }
        if existing:
            if existing["digest"] != identity:
                raise refusal()
            result = await self.provider.recover_create(self.owner, record)
            return {"meet": result.get("meet")}
        if request.until <= datetime.now(UTC):
            return {"expired_unclaimed": True}
        if request.operation != "create":
            raise refusal()
        if request.end_at != request.start_at + timedelta(minutes=approval.event.duration_minutes):
            raise refusal()
        self._remaining(approval, claims)
        slots = await self._openings(approval, claims, request.start_at, request.end_at, "UTC")
        if not slots["slots"]:
            raise refusal()
        latest, fresh_claims, sequence = await self.snapshot()
        self._grant(request, latest)
        if request.until <= datetime.now(UTC) and request.reservation_id not in fresh_claims:
            return {"expired_unclaimed": True}
        if fresh_claims != claims:
            raise refusal()
        try:
            await self.log.append(
                CLAIM_KIND,
                {
                    "owner": self.owner,
                    "link_id": request.link_id,
                    "reservation_id": request.reservation_id,
                    "start_at": request.start_at.isoformat(),
                    "end_at": request.end_at.isoformat(),
                    "accounts": list(approval.grants),
                    "digest": identity,
                },
                expected_seq=sequence,
            )
        except PodLogConflict:
            raise refusal() from None

        async def still_authorized() -> None:
            from hushh_mcp.services.pod_role import require_serving_role

            if authorize is not None:
                await authorize()
            else:
                await require_serving_role()
            current, _, _ = await self.snapshot()
            self._grant(request, current)

        result = await self.provider.write(
            self.owner, approval.link(), record, "create", before_write=still_authorized
        )
        return {"meet": result.get("meet")}
