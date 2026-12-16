"""Calendar booking links. Public capabilities never convey owner authority."""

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
    zone,
)
from hushh_mcp.services.calendar_booking_store import (
    BookingStore,
    capability,
    identifier,
    open_capability,
    refusal,
)
from hushh_mcp.services.calendar_link_provider import GoogleLinkProvider, resolve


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
    from hushh_mcp.services.google_connection_contract import GoogleConnectionError

    try:
        origin = _recipient_origin(get_app_runtime_settings().app_frontend_origin)
    except GoogleConnectionError:
        origin = ""
    return {
        **{k: link[k] for k in ("id", "event", "public_token", "uses")},
        "url": origin + "/calendar/book#" + link["public_token"],
    }


def active(link, manage=False):
    event = EventType.model_validate(link["event"])
    if (
        not event.is_active
        or (event.expires_at and event.expires_at <= datetime.now(UTC))
        or (not manage and event.max_uses and link["uses"] >= event.max_uses)
    ):
        raise refusal("booking_unavailable", "This booking link is no longer available.", 410)
    return event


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
    }


class BookingLinks:
    def __init__(self, store=None, provider=None):
        self.store = store or BookingStore()
        self.provider = provider or GoogleLinkProvider()

    async def owner(self, owner, q: OwnerRequest):
        accounts = await self.provider.inventory(owner)
        choices = [
            {
                "id": k,
                "label": v.get("google_email") or k,
                "writable": v["access_level"] == "manage",
            }
            for k, v in accounts.items()
        ]
        async with self.store.session(owner, write=True) as db:
            saved = await db.list("schedule", "default")
            if not saved:
                await db.put(
                    "schedule",
                    AvailabilitySchedule.booking_default(q.time_zone).model_dump(mode="json"),
                )
            elif AvailabilitySchedule.is_first_provisioned(saved[0]):
                # Owners who never chose hours were given weekday office hours on dev. Widen only that value.
                await db.put(
                    "schedule",
                    AvailabilitySchedule.booking_default(saved[0]["time_zone"]).model_dump(
                        mode="json"
                    ),
                )
            if q.action == "schedules":
                return {"schedules": await db.list("schedule")}
            if q.action == "preview":
                review = await db.get("review", q.id)
                return {k: v for k, v in review.items() if k not in {"previous", "grants"}}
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
                    if r["status"] in {"confirmed", "pending"}
                ]
                return {
                    "accounts": choices,
                    "links": [project(v) for v in await db.list("link")],
                    "schedules": await db.list("schedule"),
                    "bookings": bookings,
                }
            if q.action in {"approve", "decline"}:
                r = await db.get("reservation", q.id)
                if r["status"] != "pending":
                    raise refusal()
                link = await db.get("link", r["link"])
                if q.action == "decline":
                    await self.release_use(db, link, r)
                    await db.remove("reservation", r["id"])
                    return {"status": "declined"}
                await self.validate_slot(db, link, instant(r["start_at"]), r, approval=True)
                return await self.finish(db, link, r)
            if q.action == "review":
                old = await db.get("link", q.id) if q.id else None
                review = {
                    "id": identifier(),
                    "accounts": choices,
                    "link_id": q.id,
                    "revision": old and old["revision"],
                }
                if q.schedule:
                    current = await db.list("schedule", q.schedule.id)
                    review.update(schedule=q.schedule.model_dump(mode="json"), previous=current)
                else:
                    draft = q.event or EventType()
                    if old:
                        draft = EventType.model_validate(
                            {**old["event"], **draft.model_dump(exclude_unset=True, mode="json")}
                        )
                    event = resolve(draft, accounts)
                    review.update(
                        event=event.model_dump(mode="json"),
                        schedule_preview=await db.get("schedule", event.schedule_id or "default"),
                    )
                review["grants"] = {k: v["grant_generation"] for k, v in accounts.items()}
                await db.put("review", review, datetime.now(UTC) + timedelta(minutes=10))
                return {k: v for k, v in review.items() if k not in {"previous", "grants"}}
            review = await db.get("review", q.id)
            await db.remove("review", q.id)
            if "schedule" in review:
                schedule = review["schedule"]
                if await db.list("schedule", schedule["id"]) != review["previous"]:
                    raise refusal()
                await db.put("schedule", schedule)
                return {"schedule": schedule}
            data = review["event"]
            for key in ("destination_account_id", "conflict_account_ids"):
                if getattr(q, key):
                    data[key] = getattr(q, key)
            event = resolve(EventType.model_validate(data), accounts)
            if review["schedule_preview"] != await db.get(
                "schedule", event.schedule_id or "default"
            ):
                raise refusal()
            grants = {k: accounts[k]["grant_generation"] for k in event.conflict_account_ids}
            if any(review["grants"].get(k) != v for k, v in grants.items()):
                raise refusal()
            key = review["link_id"] or identifier()
            old = await db.get("link", key) if review["link_id"] else None
            if old and old["revision"] != review["revision"]:
                raise refusal()
            link = {
                "id": key,
                "event": event.model_dump(mode="json"),
                "revision": identifier(),
                "grants": grants,
                "uses": old["uses"] if old else 0,
                "public_token": old["public_token"] if old else capability(owner, key),
            }
            await db.put("link", link)
            return project(link)

    async def openings(self, db, link, start, end, tz, exclude=(), manage=False, approval=False):
        event = active(link, manage)
        schedule = AvailabilitySchedule.model_validate(
            await db.get("schedule", event.schedule_id or "default")
        )
        if approval:
            event = event.model_copy(update={"minimum_notice_minutes": 0})
        now = datetime.now(UTC)
        end = min(end, now + timedelta(days=event.booking_window_days))
        start = max(start, now + timedelta(minutes=event.minimum_notice_minutes))
        if start >= end:
            return {"slots": [], "day_counts": {}, "first_available_date": None}
        pad = timedelta(hours=4)
        busy = await self.provider.busy(db.owner, link, start - pad, end + pad)
        rows = await db.list("reservation")
        reserved = [
            span(r)
            for r in rows
            if r["id"] not in exclude and r["status"] in {"held", "pending", "confirmed"}
        ]
        return candidate_slots(schedule, event, start, end, datetime.now(UTC), busy, reserved, tz)

    async def page(self, token, tz, month=None):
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
        async with self.store.session(owner) as db:
            link = await db.get("link", claims["link"])
            booking = claims["booking"]
            row = await self.managed(db, link, booking) if booking else None
            if row:
                booking = row["id"]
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
                "booking": receipt(row) if row else None,
            }
            if row and (
                row["status"] != "confirmed"
                or row["revision"] != link["revision"]
                or not event["is_active"]
                or (event["expires_at"] and instant(event["expires_at"]) <= datetime.now(UTC))
            ):
                return {
                    **result,
                    "slots": [],
                    "day_counts": {},
                    "first_available_date": None,
                    "cancel_only": True,
                }
            return {
                **result,
                **await self.openings(
                    db, link, first.astimezone(UTC), end.astimezone(UTC), tz, (booking,), bool(row)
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
        row["provider"] = await self.provider.write(
            db.owner, row["snapshot"], row, "move" if original else "create"
        )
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
        async with self.store.session(owner, write=True) as db:
            link = await db.get("link", ctx["link"])
            source = await self.managed(db, link, booking) if booking else None
            if source:
                booking = source["id"]
            if q.action == "cancel":
                if not source:
                    raise refusal()
                if source["status"] == "confirmed":
                    await self.provider.write(owner, source["snapshot"], source, "cancel")
                else:
                    await self.release_use(db, link, source)
                for item in await db.list("reservation"):
                    if item.get("original") == booking:
                        await db.remove("reservation", item["id"])
                await db.remove("reservation", booking)
                return {"status": "cancelled"}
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
                return receipt(r)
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
                slot = await self.validate_slot(
                    db, link, q.start_at.astimezone(UTC), r, booking=booking
                )
                if r:
                    await db.remove("reservation", r["id"])
                until = datetime.now(UTC) + timedelta(minutes=10)
                hold = {
                    **slot,
                    "id": identifier(),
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
            if not guest or len(guest["custom_answers"]) != len(link["event"]["custom_questions"]):
                raise refusal(status=422)
            await self.validate_slot(db, link, instant(r["start_at"]), r)
            if instant(r["until"]) <= datetime.now(UTC):
                raise refusal()
            schedule = await db.get("schedule", link["event"]["schedule_id"] or "default")
            r.update(
                guest=guest,
                snapshot=link,
                time_zone=schedule["time_zone"],
                manage_token=capability(owner, link["id"], r["id"]),
            )
            if not booking:
                link["uses"] += 1
                await db.put("link", link)
            if link["event"]["requires_owner_confirmation"]:
                r["status"] = "pending"
                await db.put("reservation", r)
                return receipt(r)
            return await self.finish(db, link, r)
