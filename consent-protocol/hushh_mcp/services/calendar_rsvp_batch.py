"""Owner-tap replies. A sealed CAS reservation precedes every provider write."""

from __future__ import annotations

import asyncio
import hmac
import time
from datetime import datetime, timedelta
from typing import Literal
from urllib.parse import quote
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.services.calendar_invitation_review import digest, review_ref, sign_review
from hushh_mcp.services.calendar_invitations import can_reply, own_attendee
from hushh_mcp.services.calendar_series_reply import ANSWERED, NOT_CHECKED, SeriesReply, SeriesScope
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from hushh_mcp.services.pod_commit_log import PodLogConflict
from hushh_mcp.services.pod_log_fold import fold_kinds

KIND = "calendar_invitation_response_v1"
_HEX = r"^[a-f0-9]{64}$"
_MAX_WINDOW = timedelta(days=93)
_ACCOUNT = r"^(default|[a-f0-9]{32}|[A-Za-z0-9_-]{24})$"
_CARD_SECONDS = 1800
# One date is one write. More dates also read the series and write each later date.
_ONE_DATE_SECONDS = 9
_SERIES_SECONDS = 23


class Reply(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(pattern=_HEX)
    revision: str = Field(pattern=_HEX)
    proof: str = Field(pattern=_HEX)
    response: Literal["accepted", "declined", "tentative", "needsAction"]
    scope: SeriesScope
    note: str = Field(default="", max_length=500, pattern=r"^[^\r\n\x00-\x1f]*$")
    acknowledge_conflicts: bool = False
    attempt: int = Field(default=0, ge=0, le=8)


def _instant(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("offset required")
    return parsed


class InvitationWindow(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    account_id: str = Field(default="default", pattern=_ACCOUNT)
    time_zone: str = Field(min_length=1, max_length=128)
    start_at: str | None = Field(default=None, max_length=64)
    end_at: str | None = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def bounded(self) -> InvitationWindow:
        try:
            ZoneInfo(self.time_zone)
        except (ValueError, KeyError, OSError):
            raise ValueError("Choose a valid time zone") from None
        if (self.start_at is None) != (self.end_at is None):
            raise ValueError("Give both ends of the window or neither")
        if self.start_at and self.end_at:
            if not timedelta(0) < _instant(self.end_at) - _instant(self.start_at) <= _MAX_WINDOW:
                raise ValueError("Invitation window must be up to 93 days")
        return self


class InvitationList(InvitationWindow):
    review_card: str | None = Field(default=None, pattern=r"^[0-9]{10}\.[a-f0-9]{24}$")
    review_chat: str | None = Field(default=None, min_length=1, max_length=256)


class InvitationBatch(InvitationWindow):
    card: str = Field(pattern=r"^[0-9]{10}\.[a-f0-9]{24}$")
    chat: str = Field(min_length=1, max_length=256)
    items: list[Reply] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def distinct(self) -> InvitationBatch:
        if (
            not self.start_at
            or not self.end_at
            or len({i.ref for i in self.items}) != len(self.items)
        ):
            raise ValueError("Choose each invitation once in the reviewed window")
        return self


class ReviewRefused(Exception):
    def __init__(self, status=409):
        self.status = status


def reduce_records(state, records):
    # Keep a bounded projection. An expired proof can never dispatch again.
    if not records:
        return state
    recent, results = list(state[0]), dict(state[1])
    for record in records:
        item = record["payload"]
        stamp = item["time"]
        if item["claimed"]:
            recent.append((stamp, item["chat"], item["claimed"]))
        results.update({key: (stamp, row) for key, row in item["rows"].items()})
    recent = [v for v in recent if stamp - v[0] <= 60]
    kept = {k: v for k, v in results.items() if stamp - v[0] < 86400 * 30}
    if len(kept) > 4096:
        kept = dict(sorted(kept.items(), key=lambda pair: pair[1][0])[-4096:])
    return recent, kept


async def ledger(log, owner):
    if log is None:
        raise ReviewRefused(503)
    if isinstance(log, SqlReplyLedger):
        return await log.read()
    return await fold_kinds(
        log,
        kinds=frozenset({KIND}),
        key=(KIND, owner),
        initial=([], {}),
        reducer=reduce_records,
        wait_seconds=4,
    )


def row_key(owner, batch, ref):
    return digest(owner, batch.chat, batch.card, batch.account_id, ref)


def verify(batch, owner, binding, email):
    if not binding or not email:
        raise ReviewRefused(403)
    for item in batch.items:
        proof = sign_review(
            owner,
            batch.chat,
            batch.card,
            batch.account_id,
            email,
            batch.start_at,
            batch.end_at,
            batch.time_zone,
            item.ref,
            item.revision,
            binding,
        )
        if not hmac.compare_digest(proof, item.proof):
            raise ReviewRefused(403)


def _may_retry(previous, item):
    return (
        previous["status"] == "failed"
        and not previous.get("undoes")
        and previous["attempt"] + 1 == item.attempt
    )


def _outcome(row):
    """Preserve historical receipts without offering to withdraw a sent reply."""
    shown = {k: row[k] for k in ("status", "attempt", "response", "scope")}
    if row.get("undoes"):
        shown["undoes"] = row["undoes"]
    if row.get("dates"):
        shown["dates"] = row["dates"]
    return shown


async def claim(log, owner, batch):
    # An older card may still offer Undo. Reject the whole request before reserving any writes.
    if any(item.response == "needsAction" for item in batch.items):
        raise ReviewRefused()
    chat = digest(owner, batch.chat)
    for _ in range(4):
        (recent, results), seq = await ledger(log, owner)
        now = int(time.time())
        pending = {}
        known = {}
        for item in batch.items:
            key = row_key(owner, batch, item.ref)
            previous = results.get(key, (None, None))[1]
            request = digest(key, item.response, item.scope)
            if previous and not _may_retry(previous, item):
                known[item.ref] = previous
                continue
            if not previous and item.attempt:
                raise ReviewRefused()
            pending[key] = {
                "review": digest(owner, batch.chat, batch.card, batch.account_id),
                "ref": item.ref,
                "request": request,
                "attempt": item.attempt,
                "scope": item.scope,
                "status": "unknown",
                "response": item.response,
            }
        if not pending:
            return {}, known
        if not 0 <= now - int(batch.card.split(".")[0]) < _CARD_SECONDS:
            raise ReviewRefused()
        minute = [entry for entry in recent if now - entry[0] < 60]
        if (
            sum(n for _, _, n in minute) + len(pending) > 80
            or sum(n for _, c, n in minute if c == chat) + len(pending) > 50
        ):
            raise ReviewRefused(429)
        try:
            await log.append(
                KIND,
                {"rows": pending, "time": now, "chat": chat, "claimed": len(pending)},
                expected_seq=seq,
            )
            return pending, known
        except PodLogConflict:
            continue
    raise ReviewRefused(503)


def _batch_seconds(batch):
    """Room for every reply, inside the door's own 42 seconds."""
    return 19 if all(item.scope == "instance" for item in batch.items) else 24


async def write_one(schedule, owner, binding, email, event, item, before_write, dates=None):
    """Check the reviewed answer on this occurrence and, only for a series, its master.

    ``dates`` receives what a reply to more than one date did, once its first write is confirmed.
    """
    cal = schedule.calendar
    if not event or not event.get("can_respond"):
        return "changed"
    expected = event.get("response_status")
    if not can_reply(expected, item.response) or event.get("review_revision") != item.revision:
        return "changed"
    if item.response == "accepted" and event.get("conflicts") and not item.acknowledge_conflicts:
        return "changed"
    calendar_id = event["calendar_id"]
    path = f"/calendars/{quote(calendar_id, safe='')}/events/"

    async def read(target):
        fresh = await cal._request(
            user_id=owner,
            method="GET",
            path=path + quote(target, safe=""),
            access="manage",
            expected_binding=binding,
        )
        if (
            fresh.get("id") != target
            or not fresh.get("etag")
            or (own_attendee(fresh, email, raw=True) or {}).get("responseStatus") != expected
        ):
            raise ReviewRefused()
        return fresh

    target = event["id"]
    live = await read(target)
    if (
        live.get("recurrence")
        or live["etag"] != event.get("etag")
        or live.get("recurringEventId") != event.get("recurring_event_id")
    ):
        return "changed"
    occurrence, series = live, None
    if item.scope != "instance":
        if not live.get("recurringEventId") or not event.get("series_available"):
            return "changed"
        series = SeriesReply(
            schedule,
            user_id=owner,
            calendar_id=calendar_id,
            email=email,
            binding=binding,
            response=item.response,
            before_write=before_write,
        )
    if series and item.scope == "series":
        target = live["recurringEventId"]
        live = await read(target)
        if (
            not live.get("recurrence")
            or live.get("recurringEventId")
            or digest(live["etag"]) != event.get("master_revision")
        ):
            return "changed"
        try:
            await series.remember(live)
        except GoogleConnectionError as exc:
            # Nothing was sent. The owner can choose other dates and reply again.
            if dates is not None and exc.reason_code in (ANSWERED, NOT_CHECKED):
                why = "answered" if exc.reason_code == ANSWERED else "unchecked"
                dates.update({"scope": item.scope, "refused": why})
            return "failed"
    patch = schedule.attendance_patch(
        live, item.response, email, verified_series=item.scope == "series"
    )
    note = item.note.strip()
    if note:
        patch["attendees"][0]["comment"] = note
    try:
        async with asyncio.timeout(5):
            response = await cal._request(
                user_id=owner,
                method="PATCH",
                path=path + quote(target, safe=""),
                access="manage",
                params={"sendUpdates": "all"},
                headers={"If-Match": live["etag"]},
                payload=patch,
                expected_binding=binding,
                before_write=before_write,
            )
    except (GoogleConnectionError, TimeoutError) as exc:
        if isinstance(exc, GoogleConnectionError):
            if (
                exc.status_code in (400, 401, 403, 404, 429)
                or exc.reason_code == "calendar_unreadable"
            ):
                return "failed"
            if exc.status_code not in (503, 504):
                return "unknown"
        # The write may have landed. Read the exact target without the display cache.
        # Only an unchanged, answerable copy can offer an explicit conditional retry.
        async with asyncio.timeout(2):
            response = await cal._request(
                user_id=owner,
                method="GET",
                path=path + quote(target, safe=""),
                access="manage",
                expected_binding=binding,
            )
        if (
            response.get("id") == target
            and response.get("etag") == live["etag"]
            and (own_attendee(response, email, raw=True) or {}).get("responseStatus") == expected
        ):
            return "failed"
    mine = own_attendee(response, email, raw=True)
    if (
        response.get("id") != target
        or not mine
        or mine.get("responseStatus") != item.response
        or (note and mine.get("comment") != note)
    ):
        return "unknown"
    if series and dates is not None:
        dates.update(await series.finish(item.scope, occurrence))
        if not series.confirmed:
            return "unknown"
    return item.response


async def execute(
    log, owner: str, batch: InvitationBatch, schedule, before_write
) -> dict[str, list[dict[str, object]]]:
    binding = await schedule._read_binding(owner)
    status = await schedule.calendar.connections.status(user_id=owner, service="calendar")
    email = status.get("google_email")
    verify(batch, owner, binding, email)
    await before_write()
    pending, known = await claim(log, owner, batch)
    if pending:
        semaphore = asyncio.Semaphore(3)
        try:
            async with asyncio.timeout(16):
                snapshot = await schedule.invitations(
                    user_id=owner,
                    start_at=batch.start_at,
                    end_at=batch.end_at,
                    time_zone=batch.time_zone,
                )
            if (
                snapshot["account_email"].casefold() != email.casefold()
                or await schedule._read_binding(owner) != binding
            ):
                raise ReviewRefused()
            current = {e["review_ref"]: e for e in snapshot["events"] if e.get("review_ref")}
        except (GoogleConnectionError, TimeoutError, ReviewRefused):
            current = None

        async def apply(item):
            key = row_key(owner, batch, item.ref)
            if key not in pending:
                return
            row = pending[key].copy()
            sent = False
            dates: dict[str, object] = {}
            limit = _ONE_DATE_SECONDS if item.scope == "instance" else _SERIES_SECONDS

            async def check():
                nonlocal sent
                await before_write()
                sent = True

            try:
                async with semaphore, asyncio.timeout(limit):
                    if current is None:
                        result = "failed"
                    elif item.response == "accepted" and not snapshot["complete"]:
                        result = "changed"
                    else:
                        result = await write_one(
                            schedule,
                            owner,
                            binding,
                            email,
                            current.get(item.ref),
                            item,
                            check,
                            dates,
                        )
            except asyncio.CancelledError:
                # The overall deadline can expire while waiting for a worker.
                # Only replies which never crossed the write fence can retry.
                pending[key] = {**row, "status": "unknown" if sent else "failed"}
                raise
            except ReviewRefused:
                result = "changed"
            except Exception:
                result = "unknown" if sent else "failed"
            pending[key] = {**row, "status": result, **({"dates": dates} if dates else {})}

        tasks = [asyncio.create_task(apply(i)) for i in batch.items]
        try:
            await asyncio.wait(tasks, timeout=_batch_seconds(batch))
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        await before_write()
        await log.append(
            KIND,
            {
                "rows": pending,
                "time": int(time.time()),
                "chat": digest(owner, batch.chat),
                "claimed": 0,
            },
        )
        known.update(
            {
                i.ref: pending[row_key(owner, batch, i.ref)]
                for i in batch.items
                if i.ref not in known
            }
        )
    return {"results": [{"ref": ref, **_outcome(row)} for ref, row in known.items()]}


async def restore_receipts(log, owner, window, events):
    receipts = []
    (_, previous), _ = await ledger(log, owner)
    review = digest(owner, window.review_chat, window.review_card, window.account_id)
    by_ref = {review_ref(item): item for item in events}
    for stamp, row in previous.values():
        if row.get("review") == review and time.time() - stamp < 86400 * 30:
            ref = row["ref"]
            item = by_ref.get(ref, {})
            item["review_ref"] = ref
            status = row["status"]
            if (
                status == "unknown"
                and item.get("response_status") == row["response"]
                and row["scope"] == "instance"
            ):
                status = row["response"]
            receipts.append({"ref": ref, **_outcome({**row, "status": status})})
    return receipts


class SqlReplyLedger:
    """The shared Calendar attendance ledger. Only digests and outcomes, never invite content.

    Serialize reservations across replicas using one version per owner. Keep all
    live reviews (at most 80/minute for 30 minutes) plus bounded recent history.
    No transaction or lock spans a network request.
    """

    def __init__(self, schedule, owner):
        self.sql = schedule._sql
        self.key = {"id": "rsvp_v1_" + digest(owner), "owner": owner}

    async def read(self):
        query = await self.sql(
            """SELECT result_json FROM calendar_attendance_reviews
               WHERE review_id=:id AND user_id=:owner""",
            self.key,
        )
        if not query.data:
            return ([], {}), 0
        state = query.data[0]["result_json"]
        return (state["recent"], state["rows"]), state["version"]

    async def append(self, kind, payload, expected_seq=None):
        import json

        for _ in range(5):
            state, version = await self.read()
            if expected_seq is not None and version != expected_seq:
                raise PodLogConflict()
            recent, rows = reduce_records(state, [{"payload": payload}])
            params = {
                **self.key,
                "payload": json.dumps({"version": version + 1, "recent": recent, "rows": rows}),
            }
            if version:
                result = await self.sql(
                    """UPDATE calendar_attendance_reviews
                       SET result_json=CAST(:payload AS jsonb), expires_at=NOW()+INTERVAL '30 days'
                       WHERE review_id=:id AND user_id=:owner
                         AND CAST(result_json->>'version' AS bigint)=:version RETURNING review_id""",
                    {**params, "version": version},
                )
            else:
                result = await self.sql(
                    """INSERT INTO calendar_attendance_reviews
                       (review_id,user_id,state,result_json,expires_at)
                       VALUES (:id,:owner,'complete',CAST(:payload AS jsonb),NOW()+INTERVAL '30 days')
                       ON CONFLICT DO NOTHING RETURNING review_id""",
                    params,
                )
            if result.data:
                return
            if expected_seq is not None:
                raise PodLogConflict()
        raise ReviewRefused(503)
