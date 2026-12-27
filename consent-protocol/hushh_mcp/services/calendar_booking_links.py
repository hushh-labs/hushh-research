"""Calendar booking links. Public capabilities never convey owner authority."""

import logging
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from pydantic import AwareDatetime, Field, field_validator, model_validator

from hushh_mcp.services.calendar_availability_rules import (
    MAX_CALENDAR_ACCOUNTS,
    AvailabilitySchedule,
    EventType,
    Key,
    Model,
    Text,
    candidate_slots,
    default_link_title,
    zone,
)
from hushh_mcp.services.calendar_booking_store import (
    SHORT_CODE,
    BookingStore,
    capability,
    identifier,
    open_capability,
    refusal,
    short_code,
)
from hushh_mcp.services.calendar_link_provider import GoogleLinkProvider, incomplete, resolve
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

logger = logging.getLogger(__name__)
_CREATING_STALE_SECONDS = 300
_UNCERTAIN_CREATE = object()


class Guest(Model):
    guest_name: Text
    guest_email: str = Field(
        max_length=254,
        pattern=r"^[a-zA-Z0-9_+%-]+(?:\.[a-zA-Z0-9_+%-]+)*@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$",
    )
    guest_notes: str = Field(default="", max_length=1500)
    custom_answers: list[Annotated[str, Field(max_length=500)]] = Field(
        default_factory=list, max_length=8
    )

    @field_validator("guest_email")
    @classmethod
    def normalize(cls, v):
        if len(v.split("@")[0]) > 64:
            raise ValueError("Invalid email")
        return v.lower()


class OwnerRequest(Model):
    action: Literal[
        "schedules", "workspace", "preview", "review", "confirm", "approve", "decline"
    ] = "workspace"
    time_zone: str = "UTC"
    id: Key | None = None
    schedule: AvailabilitySchedule | None = None
    event: EventType | None = None
    destination_account_id: Key | None = None
    expected_destination_email: str | None = Field(default=None, max_length=254)
    private_capability: str | None = Field(default=None, min_length=43, max_length=43)
    conflict_account_ids: list[Key] | None = Field(
        default=None, max_length=MAX_CALENDAR_ACCOUNTS, min_length=1
    )
    _timezone = field_validator("time_zone")(zone)


class PublicAction(Model):
    action: Literal["hold", "submit", "cancel", "release"]
    hold_id: Key | None = None
    start_at: AwareDatetime | None = None
    guest: Guest | None = None

    @model_validator(mode="after")
    def validate_action(self):
        if self.action == "hold" and not self.start_at:
            raise ValueError("Choose a time")
        if self.action in {"release", "submit"} and not self.hold_id:
            raise ValueError("Missing hold")
        return self


def instant(value):
    return datetime.fromisoformat(value)


def span(r):
    return instant(r["start_at"]), instant(r["end_at"])


def project(link):
    from hushh_mcp.runtime_settings import get_app_runtime_settings
    from hushh_mcp.services.calendar_schedule_service import _recipient_origin

    try:
        origin = _recipient_origin(get_app_runtime_settings().app_frontend_origin)
    except GoogleConnectionError:
        origin = ""
    # A link made with a short code is shared as /b/<code>; older links keep their full address.
    path = (
        f"/b/{link['id']}"
        if SHORT_CODE.fullmatch(link["id"])
        else "/calendar/book#" + link["public_token"]
    )
    return {
        **{k: link[k] for k in ("id", "event", "public_token", "uses")},
        "url": origin + path,
    }


def confirmation_pending():
    return refusal(
        "calendar_booking_confirmation_pending",
        "Google Calendar has not confirmed the meeting yet. Check this booking again.",
        503,
    )


def revoked():
    return refusal("booking_revoked", "This booking link has been revoked.", 410)


def active(link, manage=False):
    event = EventType.model_validate(link["event"])
    if not event.is_active:
        # Revoking stores the same inactive state a paused link used, so older paused links read as revoked.
        raise revoked()
    if (event.expires_at and event.expires_at <= datetime.now(UTC)) or (
        not manage and event.max_uses and link["uses"] >= event.max_uses
    ):
        raise refusal("booking_unavailable", "This booking link is no longer available.", 410)
    return event


def receipt_code(row):
    """The short private address of a booking, ``<link code>.<booking code>``, for links with short ids."""
    link, booking = row.get("link"), row.get("id")
    if isinstance(link, str) and isinstance(booking, str):
        if SHORT_CODE.fullmatch(link) and SHORT_CODE.fullmatch(booking):
            return f"{link}.{booking}"
    return None


def receipt(row):
    event = row["snapshot"]["event"]
    return {
        "status": row["status"],
        "title": event["title"],
        "start_at": row["start_at"],
        "end_at": row["end_at"],
        "meet": row.get("provider", {}).get("meet"),
        "location": event["location_config"] if row["status"] == "confirmed" else None,
        "manage_token": row["manage_token"],
        **({"receipt_code": code} if (code := receipt_code(row)) else {}),
        **({"receipt_only": True} if row["snapshot"].get("private_booking") else {}),
    }


class BookingLinks:
    def __init__(self, store=None, provider=None, private_relay=None):
        self.store = store or BookingStore()
        self.provider = provider or GoogleLinkProvider()
        self._relay = private_relay
        self._discover_private = provider is None or private_relay is not None

    def private_relay(self):
        if self._relay is None:
            from hushh_mcp.services.calendar_pod_booking_relay import PrivateBookingRelay

            self._relay = PrivateBookingRelay()
        return self._relay

    def link_provider(self, link):
        return self.private_relay() if link.get("private_booking") else self.provider

    async def owner(self, owner, q: OwnerRequest, *, private_inventory=None):
        await self.provider.admit(owner)
        if q.action in {"approve", "decline"}:
            return await self.decide(owner, q.id, approve=q.action == "approve")

        # Phase 1: short read transaction to load existing review/link metadata without
        # holding any DB connection or advisory lock across external Google/Pod HTTP calls.
        async with self.store.session(owner) as db:
            previous_review = (
                await db.get("review", q.id) if q.action in {"preview", "confirm"} else None
            )
            if q.action == "preview":
                return {
                    k: v
                    for k, v in previous_review.items()
                    if k
                    not in {
                        "previous",
                        "grants",
                        "private_pod",
                        "target_link",
                        "target_revision",
                        "private_accounts",
                    }
                }
            old_peek = await db.get("link", q.id) if q.action == "review" and q.id else None
            if q.action == "confirm" and previous_review["link_id"]:
                old_peek = await db.get("link", previous_review["link_id"])
            if old_peek and not old_peek["event"].get("is_active", True):
                raise revoked()
            private_peek = old_peek and old_peek.get("private_booking")
            pod_id_peek = (
                previous_review.get("private_pod")
                if previous_review
                else private_peek and private_peek["pod_id"]
            )
            pausing_peek = pod_id_peek and (
                (q.action == "review" and q.event and not q.event.is_active)
                or (q.action == "confirm" and not previous_review["event"]["is_active"])
            )

        # Phase 2: external inventory/pod-target/access verification OUTSIDE any DB transaction.
        prefetched_accounts = None
        if not pausing_peek and not (pod_id_peek and previous_review) and private_inventory is None:
            prefetched_accounts = await self.provider.inventory(owner)
            if self._needs_private_review(q, old_peek, prefetched_accounts, pod_id_peek):
                target = await self.private_relay().target(owner)
                if target and (not pod_id_peek or pod_id_peek == target[0]):
                    return {"private_review_required": {"pod_id": target[0]}}
                if pod_id_peek:
                    raise refusal()

        prefetched_confirm_checked = False
        if q.action == "confirm" and "schedule" not in previous_review:
            accounts_for_check = (
                {}
                if pausing_peek
                else previous_review["private_accounts"]
                if (pod_id_peek and previous_review)
                else private_inventory[1]
                if private_inventory is not None
                else prefetched_accounts
            )
            data_peek = dict(previous_review["event"])
            for k_field in ("destination_account_id", "conflict_account_ids"):
                if getattr(q, k_field):
                    data_peek[k_field] = getattr(q, k_field)
            event_peek = EventType.model_validate(data_peek)
            if not pausing_peek:
                event_peek = resolve(event_peek, accounts_for_check)
            grants_peek = (
                old_peek["grants"]
                if pausing_peek
                else {
                    k: accounts_for_check[k]["grant_generation"]
                    for k in event_peek.conflict_account_ids
                }
            )
            settings_peek = event_peek.model_dump(mode="json")
            if pod_id_peek:
                if q.private_capability:
                    from hushh_mcp.services.calendar_pod_booking import Approval
                    from hushh_mcp.services.pod_sync_proof import body_digest

                    key_peek = previous_review.get("target_link") or previous_review["link_id"]
                    rev_peek = previous_review.get("target_revision")
                    if old_peek:
                        rev_peek = body_digest(
                            {
                                "previous": previous_review["revision"],
                                "event": settings_peek,
                                "schedule": previous_review["schedule_preview"],
                                "grants": grants_peek,
                            }
                        )
                    approval_peek = Approval(
                        link_id=key_peek,
                        revision=rev_peek,
                        previous_revision=previous_review["revision"],
                        event=event_peek,
                        schedule=previous_review["schedule_preview"],
                        grants=grants_peek,
                    )
                    await self.private_relay().check(
                        owner, pod_id_peek, approval_peek, q.private_capability
                    )
                    prefetched_confirm_checked = True
            elif event_peek.is_active:
                await self.provider.check_booking_access(owner, settings_peek, grants_peek)
                prefetched_confirm_checked = True

        # Phase 3: short write transaction with advisory lock (DB-only, zero external HTTP).
        async with self.store.session(owner, write=True) as db:
            return await self._owner(
                db,
                owner,
                q,
                private_inventory,
                prefetched_accounts=prefetched_accounts,
                prefetched_confirm_checked=prefetched_confirm_checked,
            )

    def _needs_private_review(self, q, old, accounts, pod_id):
        if pod_id:
            return True
        if (
            not self._discover_private
            or old
            or q.action not in {"workspace", "review"}
            or q.schedule
        ):
            return False
        if (
            q.event
            and q.event.destination_account_id
            and q.event.destination_account_id not in accounts
        ):
            return True
        return not any(
            row["access_level"] == "manage"
            and (
                q.expected_destination_email is None
                or (row.get("google_email") or "").casefold()
                == q.expected_destination_email.casefold()
            )
            for row in accounts.values()
        )

    async def _owner(
        self,
        db,
        owner,
        q,
        private_inventory,
        *,
        prefetched_accounts=None,
        prefetched_confirm_checked=False,
    ):
        previous_review = (
            await db.get("review", q.id) if q.action in {"preview", "confirm"} else None
        )
        if q.action == "preview":
            return {
                k: v
                for k, v in previous_review.items()
                if k
                not in {
                    "previous",
                    "grants",
                    "private_pod",
                    "target_link",
                    "target_revision",
                    "private_accounts",
                }
            }

        old = await db.get("link", q.id) if q.action == "review" and q.id else None
        if q.action == "confirm" and previous_review["link_id"]:
            old = await db.get("link", previous_review["link_id"])
        if old and not old["event"].get("is_active", True):
            # Revoking is permanent: a revoked (or older paused) link is never edited or reopened.
            raise revoked()
        private = old and old.get("private_booking")
        pod_id = (
            previous_review.get("private_pod") if previous_review else private and private["pod_id"]
        )
        pausing = pod_id and (
            (q.action == "review" and q.event and not q.event.is_active)
            or (q.action == "confirm" and not previous_review["event"]["is_active"])
        )
        if pausing:
            accounts = {}
        elif pod_id and previous_review:
            accounts = previous_review["private_accounts"]
        elif private_inventory is not None:
            actual, accounts = private_inventory
            if (pod_id and actual != pod_id) or (old and not pod_id):
                raise refusal()
            pod_id = actual
        else:
            accounts = (
                prefetched_accounts
                if prefetched_accounts is not None
                else await self.provider.inventory(owner)
            )
            if prefetched_accounts is None and self._needs_private_review(q, old, accounts, pod_id):
                target = await self.private_relay().target(owner)
                if target and (not pod_id or pod_id == target[0]):
                    return {"private_review_required": {"pod_id": target[0]}}
                if pod_id:
                    raise refusal()
        choices = [
            {
                "id": k,
                "label": v.get("google_email") or k,
                "email": v.get("google_email"),
                "writable": v["access_level"] == "manage",
            }
            for k, v in accounts.items()
        ]
        saved = await db.list("schedule", "default")
        if not saved:
            await db.put(
                "schedule",
                AvailabilitySchedule.booking_default(q.time_zone).model_dump(mode="json"),
            )
        elif AvailabilitySchedule.never_chosen(saved[0]) and not await self.private_links_live(db):
            # Owners who never chose hours were given wide every-day hours. Replace only those exact values.
            await db.put(
                "schedule",
                AvailabilitySchedule.booking_default(saved[0]["time_zone"]).model_dump(mode="json"),
            )
        if q.action == "schedules":
            return {"schedules": await db.list("schedule")}
        if q.action == "workspace":
            bookings = [
                {
                    "id": r["id"],
                    "status": r["status"],
                    "start_at": r["start_at"],
                    "title": r["snapshot"]["event"]["title"],
                    "untrusted_external_content": r["guest"],
                }
                for r in await db.list("reservation")
                if r["status"] in {"confirmed", "pending", "creating"}
            ]
            return {
                "accounts": choices,
                "links": [project(v) for v in await db.list("link")],
                "schedules": await db.list("schedule"),
                "bookings": bookings,
            }
        if q.action == "review":
            review = {
                "id": identifier(),
                "accounts": choices,
                "link_id": q.id,
                "revision": old and old["revision"],
                "private_pod": pod_id,
                "private_accounts": accounts if pod_id else None,
                "target_link": q.id or await self.new_link_code(),
                "target_revision": identifier(),
            }
            if q.schedule:
                current = await db.list("schedule", q.schedule.id)
                review.update(
                    schedule=q.schedule.as_chosen().model_dump(mode="json"), previous=current
                )
            else:
                draft = q.event or EventType()
                if not old and "title" not in draft.model_fields_set:
                    # One source for the words and the length: an untitled new link is named by its duration.
                    draft = draft.model_copy(
                        update={"title": default_link_title(draft.duration_minutes)}
                    )
                if old:
                    draft = EventType.model_validate(
                        {**old["event"], **draft.model_dump(exclude_unset=True, mode="json")}
                    )
                event = draft if pausing else resolve(draft, accounts)
                current_email = (
                    accounts.get(event.destination_account_id, {}).get("google_email") or ""
                )
                if q.expected_destination_email is not None and (
                    current_email.casefold() != q.expected_destination_email.casefold()
                ):
                    raise refusal(
                        "calendar_destination_unavailable",
                        "The selected Calendar account changed.",
                    )
                settings = event.model_dump(mode="json")
                # Confirm proves Calendar access right before the link is saved. Proving it here as well
                # repeated every Google read once per save without protecting anything.
                review.update(
                    event=settings,
                    schedule_preview=await db.get("schedule", event.schedule_id or "default"),
                )
            review["grants"] = (
                old["grants"]
                if pausing
                else {k: v["grant_generation"] for k, v in accounts.items()}
            )
            await db.put("review", review, datetime.now(UTC) + timedelta(minutes=10))
            return {
                k: v
                for k, v in review.items()
                if k
                not in {
                    "previous",
                    "grants",
                    "private_pod",
                    "target_link",
                    "target_revision",
                    "private_accounts",
                }
            }
        review = previous_review
        if "schedule" in review:
            schedule = review["schedule"]
            if await db.list("schedule", schedule["id"]) != review["previous"]:
                raise refusal()
            await db.put("schedule", schedule)
            await db.remove("review", q.id)
            return {"schedule": schedule}
        data = review["event"]
        for key in ("destination_account_id", "conflict_account_ids"):
            if getattr(q, key):
                data[key] = getattr(q, key)
        event = EventType.model_validate(data)
        if not pausing:
            event = resolve(event, accounts)
        if review["schedule_preview"] != await db.get("schedule", event.schedule_id or "default"):
            raise refusal()
        grants = (
            old["grants"]
            if pausing
            else {k: accounts[k]["grant_generation"] for k in event.conflict_account_ids}
        )
        if any(review["grants"].get(k) != v for k, v in grants.items()):
            raise refusal()
        settings = event.model_dump(mode="json")
        key = review.get("target_link") or review["link_id"] or await self.new_link_code()
        revision = review.get("target_revision") or identifier()
        if old and old["revision"] != review["revision"]:
            raise refusal()
        private_booking = None
        if pod_id:
            from hushh_mcp.services.calendar_pod_booking import Approval
            from hushh_mcp.services.pod_sync_proof import body_digest

            if old:
                # Repeating the same edit recovers a Pod approval whose Hub
                # publication failed, without changing the grant a second time.
                revision = body_digest(
                    {
                        "previous": review["revision"],
                        "event": settings,
                        "schedule": review["schedule_preview"],
                        "grants": grants,
                    }
                )
            approval = Approval(
                link_id=key,
                revision=revision,
                previous_revision=review["revision"],
                event=event,
                schedule=review["schedule_preview"],
                grants=grants,
            )
            if not q.private_capability:
                return {
                    "private_approval": {
                        "pod_id": pod_id,
                        "grant": approval.model_dump(mode="json"),
                    }
                }
            if not prefetched_confirm_checked:
                await self.private_relay().check(owner, pod_id, approval, q.private_capability)
            private_booking = {
                "pod_id": pod_id,
                "capability": q.private_capability,
                "schedule": review["schedule_preview"],
            }
        elif event.is_active and not prefetched_confirm_checked:
            await self.provider.check_booking_access(owner, settings, grants)
        link = {
            "id": key,
            "event": settings,
            "revision": revision,
            "grants": grants,
            **({"private_booking": private_booking} if private_booking else {}),
            "uses": old["uses"] if old else 0,
            "public_token": old["public_token"] if old else capability(owner, key),
        }
        await db.put("link", link)
        await db.remove("review", q.id)
        return project(link)

    @staticmethod
    def _is_active_reservation(row: dict, now: datetime) -> bool:
        status = row.get("status")
        if status == "held":
            until = row.get("until")
            if isinstance(until, str) and until:
                try:
                    if instant(until) <= now:
                        return False
                except ValueError:
                    pass
            return True
        if status in {"pending", "confirmed"}:
            return True
        if status == "creating":
            creating_at = row.get("creating_at")
            if isinstance(creating_at, str) and creating_at:
                try:
                    if (now - instant(creating_at)).total_seconds() > _CREATING_STALE_SECONDS:
                        return False
                except ValueError:
                    pass
            return True
        return False

    async def _fetch_busy_for_openings(
        self, owner, link, rows, start, end, tz, exclude=(), manage=False, approval=False
    ):
        """Fetch external Google busy / private pod openings OUTSIDE any DB transaction."""
        event = active(link, manage)
        if approval:
            event = event.model_copy(update={"minimum_notice_minutes": 0})
        now = datetime.now(UTC)
        if link.get("private_booking"):
            return (
                "private",
                await self.private_relay().openings(
                    owner,
                    link,
                    start,
                    end,
                    tz,
                    [
                        span(row)
                        for row in rows
                        if row["id"] not in exclude
                        and row["status"] == "held"
                        and instant(row["start_at"]) < end
                        and instant(row["end_at"]) > start
                    ],
                ),
            )
        clamped_end = min(end, now + timedelta(days=event.booking_window_days))
        clamped_start = max(start, now + timedelta(minutes=event.minimum_notice_minutes))
        if clamped_start >= clamped_end:
            return ("empty", {"slots": [], "day_counts": {}, "first_available_date": None})
        pad = timedelta(hours=4)
        busy = await self.provider.busy(owner, link, clamped_start - pad, clamped_end + pad)
        return ("busy", (busy, clamped_start, clamped_end))

    def _compute_slots_from_busy(
        self, link, schedule, rows, busy_result, tz, exclude=(), manage=False, approval=False
    ):
        event = active(link, manage)
        if approval:
            event = event.model_copy(update={"minimum_notice_minutes": 0})
        kind, payload = busy_result
        if kind == "empty":
            return payload
        now = datetime.now(UTC)
        reserved = [
            span(r) for r in rows if r["id"] not in exclude and self._is_active_reservation(r, now)
        ]
        if kind == "private":
            sched_tz = ZoneInfo(schedule.time_zone)
            guest_tz = ZoneInfo(zone(tz))
            before = timedelta(minutes=event.before_buffer_minutes)
            after = timedelta(minutes=event.after_buffer_minutes)
            blocked = [(a - before, b + after) for a, b in reserved]
            limits = Counter(a.astimezone(sched_tz).date() for a, _ in reserved)
            counts: Counter[str] = Counter()
            filtered_slots = []
            for slot in payload.get("slots") or []:
                point = instant(slot["start_at"])
                finish = instant(slot["end_at"])
                if any(b_start < finish and b_end > point for b_start, b_end in blocked):
                    continue
                if (
                    event.daily_booking_limit
                    and limits[point.astimezone(sched_tz).date()] >= event.daily_booking_limit
                ):
                    continue
                day = slot.get("date") or point.astimezone(guest_tz).date().isoformat()
                counts[day] += 1
                filtered_slots.append(slot)
            return {
                **payload,
                "slots": filtered_slots,
                "day_counts": dict(counts),
                "first_available_date": next(iter(counts), None),
            }
        busy, clamped_start, clamped_end = payload
        return candidate_slots(schedule, event, clamped_start, clamped_end, now, busy, reserved, tz)

    async def decide(self, owner, reservation_id, *, approve):
        # Short read tx to inspect reservation & link before external Google/Pod busy checks.
        async with self.store.session(owner) as db:
            row_peek = await db.get("reservation", reservation_id)
            link_peek = await db.get("link", row_peek["link"])
            if approve and row_peek["status"] == "creating":
                need_reconcile = True
            else:
                need_reconcile = False
                if row_peek["status"] != "pending":
                    raise refusal()
                if approve:
                    rows_peek = await db.list("reservation")
                    if link_peek.get("private_booking") and not await self.private_schedule_current(
                        db, link_peek
                    ):
                        raise refusal(
                            "booking_unavailable", "This booking link is no longer available.", 410
                        )
        if need_reconcile:
            return await self.reconcile_create(owner, row_peek)

        busy_result = None
        if approve:
            start = instant(row_peek["start_at"])
            if start > datetime.now(UTC) + timedelta(days=365):
                raise refusal()
            end = start + timedelta(minutes=link_peek["event"]["duration_minutes"])
            busy_result = await self._fetch_busy_for_openings(
                owner,
                link_peek,
                rows_peek,
                start,
                end,
                "UTC",
                (row_peek["id"], row_peek.get("original")),
                manage=True,
                approval=True,
            )

        # Phase 1 write tx: lock, validate against fresh DB rows, claim `creating`, release lock.
        async with self.store.session(owner, write=True) as db:
            row = await db.get("reservation", reservation_id)
            link = await db.get("link", row["link"])
            if approve and row["status"] == "creating":
                reconcile_now = row
            else:
                reconcile_now = None
                if row["status"] != "pending":
                    raise refusal()
                if not approve:
                    await self.release_use(db, link, row)
                    await db.remove("reservation", row["id"])
                    return {"status": "declined"}
                if link["revision"] != link_peek["revision"] or row["revision"] != link["revision"]:
                    raise refusal()
                if link.get("private_booking") and not await self.private_schedule_current(
                    db, link
                ):
                    raise refusal(
                        "booking_unavailable", "This booking link is no longer available.", 410
                    )
                schedule = AvailabilitySchedule.model_validate(
                    await db.get("schedule", link["event"]["schedule_id"] or "default")
                )
                rows = await db.list("reservation")
                results = self._compute_slots_from_busy(
                    link,
                    schedule,
                    rows,
                    busy_result,
                    "UTC",
                    (row["id"], row.get("original")),
                    manage=True,
                    approval=True,
                )
                if not results["slots"]:
                    raise refusal()
                row["status"] = "creating"
                row["creating_at"] = datetime.now(UTC).isoformat()
                await db.put("reservation", row)

        if reconcile_now is not None:
            return await self.reconcile_create(owner, reconcile_now)
        return await self.dispatch_first_create(owner, link["id"], row["id"], approval=True)

    async def openings(self, db, link, start, end, tz, exclude=(), manage=False, approval=False):
        event = active(link, manage)
        schedule = AvailabilitySchedule.model_validate(
            await db.get("schedule", event.schedule_id or "default")
        )
        if approval:
            event = event.model_copy(update={"minimum_notice_minutes": 0})
        now = datetime.now(UTC)
        rows = await db.list("reservation")
        reserved = [
            span(r) for r in rows if r["id"] not in exclude and self._is_active_reservation(r, now)
        ]
        if link.get("private_booking"):
            if not await self.private_schedule_current(db, link):
                raise refusal(
                    "booking_unavailable", "This booking link is no longer available.", 410
                )
            return await self.private_relay().openings(
                db.owner,
                link,
                start,
                end,
                tz,
                [
                    span(row)
                    for row in rows
                    if row["id"] not in exclude
                    and row["status"] == "held"
                    and instant(row["start_at"]) < end
                    and instant(row["end_at"]) > start
                ],
            )
        end = min(end, now + timedelta(days=event.booking_window_days))
        start = max(start, now + timedelta(minutes=event.minimum_notice_minutes))
        if start >= end:
            return {"slots": [], "day_counts": {}, "first_available_date": None}
        pad = timedelta(hours=4)
        busy = await self.provider.busy(db.owner, link, start - pad, end + pad)
        return candidate_slots(schedule, event, start, end, datetime.now(UTC), busy, reserved, tz)

    async def managed_receipt(self, owner, row):
        result = receipt(row)
        if (
            result["status"] == "confirmed"
            and result["location"]["kind"] == "google_meet"
            and not result["meet"]
        ):
            # Conference creation can finish after the event insert. A read failure
            # must not make an already confirmed reservation look unconfirmed.
            try:
                result["meet"] = await self.link_provider(row["snapshot"]).meet(owner, row)
            except GoogleConnectionError:
                pass
        return result

    async def new_booking_code(self, db, link):
        """A booking id for this link. Links with short ids get short ones, so the receipt has a short address."""
        if not SHORT_CODE.fullmatch(link["id"]):
            return identifier()
        for _ in range(5):
            code = short_code()
            if not await db.list("reservation", code):
                return code
        raise refusal()

    async def new_link_code(self):
        """A short code no owner's link already uses. The unique index is the final guard."""
        for _ in range(5):
            code = short_code()
            if await self.store.link_owner(code) is None:
                return code
        raise refusal()

    async def capability_for(self, value: str) -> str:
        """The sealed capability a guest holds: pass one through, or mint it for a short /b/<code>."""
        link_code, _, booking_code = value.partition(".")
        if booking_code and not (
            SHORT_CODE.fullmatch(link_code) and SHORT_CODE.fullmatch(booking_code)
        ):
            raise refusal(status=410)
        if not SHORT_CODE.fullmatch(link_code):
            return value
        owner = await self.store.link_owner(link_code)
        if owner is None:
            raise refusal("booking_unavailable", "This booking link is no longer available.", 410)
        if not booking_code:
            sealed: str = capability(owner, link_code)
            return sealed
        # A short receipt address names the booking inside its own link. Both halves must agree.
        async with self.store.session(owner) as db:
            row = await db.get("reservation", booking_code)
        if row.get("link") != link_code:
            raise refusal("booking_unavailable", "This booking link is no longer available.", 410)
        sealed = capability(owner, link_code, booking_code)
        return sealed

    async def page(self, token, tz, month=None, *, receipt_only=False):
        claims = open_capability(token)
        owner = claims["owner"]
        await self.provider.admit(owner)
        if month and (len(month) != 7 or not "1970-01" <= month <= "9998-12"):
            raise ValueError("Invalid month")
        local = datetime.now(ZoneInfo(zone(tz)))
        first = (
            datetime.strptime(month, "%Y-%m").replace(tzinfo=local.tzinfo)
            if month
            else local.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        )
        end = (first + timedelta(days=32)).replace(day=1)
        # Short read tx: load link, reservation, schedule, and current rows, then release DB connection.
        async with self.store.session(owner) as db:
            link = await db.get("link", claims["link"])
            booking = claims["booking"]
            row = await self.managed(db, link, booking) if booking else None
            if receipt_only:
                if not row:
                    raise refusal()
                need_receipt_only = True
            else:
                need_receipt_only = False
                if row:
                    booking = row["id"]
                event = link["event"]
                cancel_only = bool(
                    row
                    and (
                        row["snapshot"].get("private_booking")
                        or row["status"] != "confirmed"
                        or row["revision"] != link["revision"]
                        or not event["is_active"]
                        or (
                            event["expires_at"]
                            and instant(event["expires_at"]) <= datetime.now(UTC)
                        )
                    )
                )
                if not cancel_only:
                    if link.get("private_booking") and not await self.private_schedule_current(
                        db, link
                    ):
                        raise refusal(
                            "booking_unavailable", "This booking link is no longer available.", 410
                        )
                    schedule = AvailabilitySchedule.model_validate(
                        await db.get("schedule", event["schedule_id"] or "default")
                    )
                    rows = await db.list("reservation")

        if need_receipt_only:
            return await self.managed_receipt(owner, row)

        event = link["event"]
        result = {
            "month": first.strftime("%Y-%m"),
            "event": {
                k: event[k]
                for k in (
                    "title",
                    "description",
                    "duration_minutes",
                    "custom_questions",
                    "requires_owner_confirmation",
                )
            },
            "location_kind": event["location_config"]["kind"],
            "booking": await self.managed_receipt(owner, row) if row else None,
        }
        if cancel_only:
            return {
                **result,
                "slots": [],
                "day_counts": {},
                "first_available_date": None,
                "cancel_only": True,
            }
        busy_result = await self._fetch_busy_for_openings(
            owner,
            link,
            rows,
            first.astimezone(UTC),
            end.astimezone(UTC),
            tz,
            (booking,),
            bool(row),
        )
        return {
            **result,
            **self._compute_slots_from_busy(
                link, schedule, rows, busy_result, tz, (booking,), bool(row)
            ),
        }

    async def managed(self, db, link, key):
        r = await db.get("reservation", key)
        if r["link"] == link["id"] and r["status"] == "moved":
            r = await db.get("reservation", r["original"])
        if r["link"] != link["id"] or r["status"] not in {"confirmed", "pending"}:
            raise refusal()
        return r

    async def validate_slot(self, db, link, start, r=None, approval=False, booking=None):
        if r and r["revision"] != link["revision"]:
            raise refusal()
        booking = booking or (r and r.get("original"))
        if start > datetime.now(UTC) + timedelta(days=365):
            raise refusal()
        end = start + timedelta(minutes=link["event"]["duration_minutes"])
        results = await self.openings(
            db,
            link,
            start,
            end,
            "UTC",
            (r and r["id"], booking),
            bool(booking or approval),
            approval,
        )
        if not results["slots"]:
            raise refusal()
        return results["slots"][0]

    async def private_links_live(self, db):
        """A private agent approved each of its links with exact hours; changing those would close the link."""
        return any(
            link.get("private_booking") and link["event"].get("is_active", True)
            for link in await db.list("link")
        )

    async def private_schedule_current(self, db, link):
        current = await db.get("schedule", link["event"]["schedule_id"] or "default")
        return current == link["private_booking"]["schedule"]

    async def expire_unclaimed(self, db, row):
        link = await db.get("link", row["link"])
        await self.release_use(db, link, row)
        await db.remove("reservation", row["id"])
        return {"status": "expired"}

    async def release_use(self, db, link, r):
        if not r.get("original"):
            link["uses"] -= 1
            await db.put("link", link)

    async def finish(self, db, link, row):
        original = row.get("original")
        if original:
            source = await self.managed(db, link, original)
            if source["status"] != "confirmed" or source["version"] != row["source_version"]:
                raise refusal()
            row["provider"] = source["provider"]
            row["manage_token"] = source["manage_token"]
        row["provider"] = await self.link_provider(link).write(
            db.owner, row["snapshot"], row, "move" if original else "create"
        )
        if link.get("private_booking") and row["provider"].get("expired_unclaimed"):
            return await self.expire_unclaimed(db, row)
        row.update(status="confirmed", version=identifier())
        if original:
            await db.put(
                "reservation",
                {"id": row["id"], "status": "moved", "link": link["id"], "original": original},
            )
            row = {**row, "id": original, "original": None}
        await db.put("reservation", row)
        return receipt(row)

    async def act(self, token, q: PublicAction):
        ctx = open_capability(token)
        owner, booking = ctx["owner"], ctx["booking"]
        await self.provider.admit(owner)

        # Short read tx to inspect current state & gather inputs for external provider HTTP I/O
        # without holding a DB connection or advisory lock during Google/Pod calls.
        async with self.store.session(owner) as db:
            link_peek = await db.get("link", ctx["link"])
            source_peek = await self.managed(db, link_peek, booking) if booking else None
            if source_peek:
                if source_peek["snapshot"].get("private_booking"):
                    raise refusal()
                booking = source_peek["id"]
            if q.action == "cancel":
                if not source_peek:
                    raise refusal()
                cancel_source = source_peek
            else:
                cancel_source = None
                r_peek = await db.get("reservation", q.hold_id) if q.hold_id else None
                if r_peek and (
                    r_peek["link"] != link_peek["id"] or r_peek.get("original") != booking
                ):
                    raise refusal()
                if r_peek and r_peek["status"] != "held":
                    if q.action != "submit":
                        raise refusal()
                    if r_peek["status"] == "moved":
                        return receipt(source_peek)
                    if not booking and (not q.guest or q.guest.model_dump() != r_peek["guest"]):
                        raise refusal()
                    if r_peek["status"] == "creating":
                        reconcile_row = r_peek
                    else:
                        return receipt(r_peek)
                else:
                    reconcile_row = None
                    rows_peek = await db.list("reservation")
                    if q.action in {"hold", "submit"} and link_peek.get("private_booking"):
                        if not await self.private_schedule_current(db, link_peek):
                            raise refusal(
                                "booking_unavailable",
                                "This booking link is no longer available.",
                                410,
                            )

        if cancel_source is not None:
            if cancel_source["status"] == "creating":
                raise refusal()
            cancelled_provider = False
            # Perform Google Calendar cancel OUTSIDE any DB transaction/lock.
            if cancel_source["status"] == "confirmed":
                await self.provider.write(owner, cancel_source["snapshot"], cancel_source, "cancel")
                cancelled_provider = True
            while True:
                late_confirmed = None
                async with self.store.session(owner, write=True) as db:
                    link = await db.get("link", ctx["link"])
                    source = await self.managed(db, link, booking)
                    if source["status"] == "creating":
                        # Never delete a reservation while create/approve I/O is in flight.
                        raise refusal()
                    if source["status"] == "confirmed" and not cancelled_provider:
                        # A concurrent approval confirmed a Google event after our read peek;
                        # release the DB lock and cancel that Google event before removing the row.
                        late_confirmed = dict(source)
                    else:
                        if source["status"] != "confirmed":
                            await self.release_use(db, link, source)
                        for item in await db.list("reservation"):
                            if item.get("original") == booking:
                                await db.remove("reservation", item["id"])
                        await db.remove("reservation", booking)
                        return {"status": "cancelled"}
                if late_confirmed is not None:
                    await self.provider.write(
                        owner, late_confirmed["snapshot"], late_confirmed, "cancel"
                    )
                    cancelled_provider = True

        if reconcile_row is not None:
            return await self.reconcile_create(owner, reconcile_row)

        # Fetch external busy windows OUTSIDE any DB transaction for hold/submit.
        busy_result = None
        if q.action == "hold":
            if source_peek and (
                source_peek["status"] != "confirmed"
                or source_peek["revision"] != link_peek["revision"]
            ):
                raise refusal()
            start = q.start_at.astimezone(UTC)
            if start > datetime.now(UTC) + timedelta(days=365):
                raise refusal()
            end = start + timedelta(minutes=link_peek["event"]["duration_minutes"])
            busy_result = await self._fetch_busy_for_openings(
                owner,
                link_peek,
                rows_peek,
                start,
                end,
                "UTC",
                (r_peek and r_peek["id"], booking),
                manage=bool(booking),
            )
        elif q.action == "submit":
            if source_peek and (
                source_peek["status"] != "confirmed"
                or source_peek["revision"] != link_peek["revision"]
            ):
                raise refusal()
            start = instant(r_peek["start_at"])
            if start > datetime.now(UTC) + timedelta(days=365):
                raise refusal()
            end = start + timedelta(minutes=link_peek["event"]["duration_minutes"])
            busy_result = await self._fetch_busy_for_openings(
                owner,
                link_peek,
                rows_peek,
                start,
                end,
                "UTC",
                (r_peek["id"], r_peek.get("original") or booking),
                manage=bool(booking or r_peek.get("original")),
            )

        # Phase 1 write tx: acquire advisory lock ONLY for fast DB checks & reservation mutation.
        async with self.store.session(owner, write=True) as db:
            link = await db.get("link", ctx["link"])
            source = await self.managed(db, link, booking) if booking else None
            if source:
                if source["snapshot"].get("private_booking"):
                    raise refusal()
                booking = source["id"]
            r = await db.get("reservation", q.hold_id) if q.hold_id else None
            if r and (r["link"] != link["id"] or r.get("original") != booking):
                raise refusal()
            if r and r["status"] != "held":
                if q.action != "submit":
                    raise refusal()
                if r["status"] == "moved":
                    return receipt(source)
                if not booking and (not q.guest or q.guest.model_dump() != r["guest"]):
                    raise refusal()
                if r["status"] == "creating":
                    late_reconcile = r
                else:
                    return receipt(r)
            else:
                late_reconcile = None
                if q.action == "release":
                    await db.remove("reservation", r["id"])
                    return {"status": "released"}
                if source and (
                    source["status"] != "confirmed" or source["revision"] != link["revision"]
                ):
                    raise refusal()
                if q.action == "hold":
                    if source and any(
                        x.get("original") == booking and x["status"] == "pending"
                        for x in await db.list("reservation")
                    ):
                        raise refusal()
                    if link["revision"] != link_peek["revision"]:
                        raise refusal()
                    if r and r["revision"] != link["revision"]:
                        raise refusal()
                    if link.get("private_booking") and not await self.private_schedule_current(
                        db, link
                    ):
                        raise refusal(
                            "booking_unavailable",
                            "This booking link is no longer available.",
                            410,
                        )
                    schedule = AvailabilitySchedule.model_validate(
                        await db.get("schedule", link["event"]["schedule_id"] or "default")
                    )
                    rows = await db.list("reservation")
                    results = self._compute_slots_from_busy(
                        link,
                        schedule,
                        rows,
                        busy_result,
                        "UTC",
                        (r and r["id"], booking),
                        manage=bool(booking),
                    )
                    if not results["slots"]:
                        raise refusal()
                    slot = results["slots"][0]
                    if r:
                        await db.remove("reservation", r["id"])
                    until = datetime.now(UTC) + timedelta(minutes=10)
                    hold = {
                        **slot,
                        "id": await self.new_booking_code(db, link),
                        "status": "held",
                        "link": link["id"],
                        "revision": link["revision"],
                        "original": booking,
                        "source_version": source and source["version"],
                        "until": until.isoformat(),
                    }
                    await db.put("reservation", hold, until)
                    return {"hold_id": hold["id"], "expires_at": hold["until"]}
                guest = source["guest"] if booking else q.guest and q.guest.model_dump()
                if not guest or len(guest["custom_answers"]) != len(
                    link["event"]["custom_questions"]
                ):
                    raise refusal(status=422)
                if link["revision"] != link_peek["revision"] or r["revision"] != link["revision"]:
                    raise refusal()
                if link.get("private_booking") and not await self.private_schedule_current(
                    db, link
                ):
                    raise refusal(
                        "booking_unavailable", "This booking link is no longer available.", 410
                    )
                schedule = AvailabilitySchedule.model_validate(
                    await db.get("schedule", link["event"]["schedule_id"] or "default")
                )
                rows = await db.list("reservation")
                results = self._compute_slots_from_busy(
                    link,
                    schedule,
                    rows,
                    busy_result,
                    "UTC",
                    (r["id"], r.get("original") or booking),
                    manage=bool(booking or r.get("original")),
                )
                if not results["slots"]:
                    raise refusal()
                if instant(r["until"]) <= datetime.now(UTC):
                    raise refusal()
                r.update(
                    guest=guest,
                    snapshot=link,
                    time_zone=schedule.time_zone,
                    manage_token=capability(owner, link["id"], r["id"]),
                )
                if not booking:
                    link["uses"] += 1
                    await db.put("link", link)
                if link["event"]["requires_owner_confirmation"]:
                    r["status"] = "pending"
                    await db.put("reservation", r)
                    return receipt(r)
                # Claim the slot & commit `creating` BEFORE crossing into Google/Pod HTTP I/O
                # for BOTH single-use and reusable links so no DB lock is held across external I/O.
                r["status"] = "creating"
                r["creating_at"] = datetime.now(UTC).isoformat()
                await db.put("reservation", r)

        if late_reconcile is not None:
            return await self.reconcile_create(owner, late_reconcile)
        return await self.dispatch_first_create(owner, ctx["link"], q.hold_id)

    async def _compensate_orphaned_create(self, owner, link, write_row, provider_result) -> None:
        if not isinstance(provider_result, dict) or provider_result.get("expired_unclaimed"):
            return
        try:
            await self.link_provider(link).write(
                owner,
                write_row["snapshot"],
                {**write_row, "provider": provider_result},
                "cancel",
            )
        except Exception as cleanup_exc:  # noqa: BLE001
            logger.warning(
                "calendar_booking.compensating_cleanup_failed owner=%s link=%s err=%s",
                owner,
                link["id"],
                type(cleanup_exc).__name__,
            )

    async def _rollback_creating(self, owner, link_id, hold_id, *, approval: bool) -> None:
        try:
            async with self.store.session(owner, write=True) as db:
                cur_row = await db.get("reservation", hold_id)
                cur_link = await db.get("link", link_id)
                if cur_row["status"] == "creating":
                    if approval:
                        cur_row["status"] = "pending"
                        cur_row.pop("creating_at", None)
                        await db.put("reservation", cur_row)
                    elif cur_row.get("original"):
                        if cur_row.get("until") and instant(cur_row["until"]) > datetime.now(UTC):
                            cur_row["status"] = "held"
                            cur_row.pop("creating_at", None)
                            await db.put("reservation", cur_row)
                        else:
                            await db.remove("reservation", cur_row["id"])
                    else:
                        await self.release_use(db, cur_link, cur_row)
                        await db.remove("reservation", cur_row["id"])
        except Exception:  # noqa: BLE001
            pass

    async def reconcile_create(self, owner, row):
        snapshot = row["snapshot"]
        original = row.get("original")
        retry = False
        original_provider_id: str | None = None
        source_manage_token: str | None = None
        if original:
            async with self.store.session(owner) as db:
                current_row = await db.get("reservation", row["id"])
                current_link = await db.get("link", row["link"])
                if current_row["status"] == "moved":
                    return receipt(await db.get("reservation", original))
                source = await self.managed(db, current_link, original)
                if source["status"] != "confirmed" or source["version"] != row.get(
                    "source_version"
                ):
                    raise refusal()
                original_provider_id = source["provider"]["id"]
                source_manage_token = source["manage_token"]
        elif snapshot.get("private_booking"):
            async with self.store.session(owner) as db:
                current = await db.get("link", row["link"])
                retry = current["revision"] == row[
                    "revision"
                ] and await self.private_schedule_current(db, current)

        found_none = False
        try:
            if original:
                recover_move_fn = getattr(self.provider, "recover_move", None)
                find_fn = getattr(self.provider, "find_created", None)
                if callable(recover_move_fn) and original_provider_id:
                    found = await recover_move_fn(owner, row, original_provider_id)
                elif callable(find_fn) and original_provider_id:
                    found = await find_fn(owner, row, original_provider_id)
                else:
                    raise incomplete()
                if found is None:
                    found_none = True
                    provider_result = None
                else:
                    provider_result = found
            elif snapshot.get("private_booking"):
                provider_result = await self.private_relay().recover_create(
                    owner, row, retry_create=retry
                )
            else:
                provider_result = await self.provider.recover_create(owner, row)
        except GoogleConnectionError as exc:
            raise confirmation_pending() from exc

        if found_none:
            await self._rollback_creating(
                owner,
                row["link"],
                row["id"],
                approval=bool(snapshot["event"].get("requires_owner_confirmation")),
            )
            raise incomplete()

        compensate = False
        try:
            async with self.store.session(owner, write=True) as db:
                current_row = await db.get("reservation", row["id"])
                if original and current_row["status"] == "moved":
                    return receipt(await db.get("reservation", original))
                if current_row["status"] == "confirmed":
                    return receipt(current_row)
                if current_row["status"] != "creating":
                    compensate = not original
                else:
                    current_row["provider"] = provider_result
                    if original:
                        current_row["manage_token"] = source_manage_token
                    if snapshot.get("private_booking") and provider_result.get("expired_unclaimed"):
                        return await self.expire_unclaimed(db, current_row)
                    current_row.update(status="confirmed", version=identifier())
                    if original:
                        await db.put(
                            "reservation",
                            {
                                "id": current_row["id"],
                                "status": "moved",
                                "link": current_row["link"],
                                "original": original,
                            },
                        )
                        current_row = {**current_row, "id": original, "original": None}
                    await db.put("reservation", current_row)
                    return receipt(current_row)
        except Exception:
            if not original:
                await self._compensate_orphaned_create(owner, snapshot, row, provider_result)
            raise
        if compensate:
            await self._compensate_orphaned_create(owner, snapshot, row, provider_result)
            raise refusal()
        raise refusal()

    async def dispatch_first_create(self, owner, link_id, hold_id, *, approval=False):
        # Phase 1: short DB tx to verify reservation & link and snapshot inputs, then release lock.
        async with self.store.session(owner, write=True) as db:
            row = await db.get("reservation", hold_id)
            if row["status"] == "confirmed":
                return receipt(row)
            if row["status"] != "creating":
                raise refusal()
            link = await db.get("link", link_id)
            valid = (
                link["revision"] == row["revision"]
                and (approval or instant(row["until"]) > datetime.now(UTC))
                and (
                    not link.get("private_booking") or await self.private_schedule_current(db, link)
                )
            )
            if not valid:
                # This request owns the first dispatch and has not sent it yet.
                if approval:
                    row["status"] = "pending"
                    row.pop("creating_at", None)
                    await db.put("reservation", row)
                else:
                    await self.release_use(db, link, row)
                    await db.remove("reservation", row["id"])
                raise refusal()
            original = row.get("original")
            write_row = dict(row)
            if original:
                source = await self.managed(db, link, original)
                if source["status"] != "confirmed" or source["version"] != row["source_version"]:
                    raise refusal()
                write_row["provider"] = source["provider"]
                write_row["manage_token"] = source["manage_token"]

        # Phase 2: external Google Calendar / Pod HTTP I/O OUTSIDE any DB transaction or lock.
        action = "move" if original else "create"
        provider_result = None
        try:
            provider_result = await self.link_provider(link).write(
                owner, write_row["snapshot"], write_row, action
            )
        except GoogleConnectionError as exc:
            # Definite non-write errors (including 429 rate limits) roll back cleanly so
            # neither creates nor moves are ever stranded permanently in `creating`.
            definite_non_write = {400, 401, 403, 404, 409, 410, 422, 429}
            if exc.status_code in definite_non_write:
                await self._rollback_creating(owner, link_id, hold_id, approval=approval)
                raise
            if exc.status_code == 503 and not link.get("private_booking"):
                # Probe Google using the original provider event ID for moves, or the
                # deterministic create key for new bookings.
                find_fn = getattr(self.provider, "find_created", None)
                key_fn = getattr(self.provider, "_create_key", None)
                probe_key = (
                    write_row["provider"]["id"]
                    if original
                    else (key_fn(write_row["snapshot"], write_row) if callable(key_fn) else None)
                )
                if callable(find_fn) and probe_key:
                    try:
                        found = await find_fn(owner, write_row, probe_key)
                    except GoogleConnectionError:
                        found = _UNCERTAIN_CREATE
                    if isinstance(found, dict):
                        provider_result = found
                    elif found is None:
                        await self._rollback_creating(owner, link_id, hold_id, approval=approval)
                        raise
                    else:
                        raise confirmation_pending() from exc
                elif not original and link["event"].get("max_uses") != 1:
                    await self._rollback_creating(owner, link_id, hold_id, approval=approval)
                    raise
                else:
                    raise confirmation_pending() from exc
            else:
                raise confirmation_pending() from exc

        # Phase 3: short DB tx to settle `confirmed` (or `expired`). Compensate if DB commit fails
        # or if a concurrent cancel/decline retired the `creating` reservation while Google I/O ran.
        compensate_raced = False
        try:
            async with self.store.session(owner, write=True) as db:
                settled = await db.get("reservation", hold_id)
                if original and settled["status"] == "moved":
                    return receipt(await db.get("reservation", original))
                if settled["status"] == "confirmed":
                    return receipt(settled)
                if settled["status"] != "creating":
                    compensate_raced = True
                else:
                    settled["provider"] = provider_result
                    if original:
                        settled["manage_token"] = write_row["manage_token"]
                    if link.get("private_booking") and provider_result.get("expired_unclaimed"):
                        return await self.expire_unclaimed(db, settled)
                    settled.update(status="confirmed", version=identifier())
                    if original:
                        await db.put(
                            "reservation",
                            {
                                "id": settled["id"],
                                "status": "moved",
                                "link": link["id"],
                                "original": original,
                            },
                        )
                        settled = {**settled, "id": original, "original": None}
                    await db.put("reservation", settled)
                    return receipt(settled)
        except Exception:
            # DB commit failed (or reservation was deleted mid-flight) AFTER Google created a new event:
            # execute compensating cleanup so no orphaned ghost Google Calendar event is left behind.
            if action == "create":
                await self._compensate_orphaned_create(owner, link, write_row, provider_result)
            raise
        if compensate_raced:
            if action == "create":
                await self._compensate_orphaned_create(owner, link, write_row, provider_result)
            raise refusal()
