"""Durable incremental Calendar sync.

One cursor per owner, account and calendar holds Google's sync token. The token moves
only after every page of a run has been applied, so an interrupted run simply repeats
(every write is an idempotent upsert) and never skips a change. An invalid token starts
a clean full resync into a new generation; the old generation stays readable until the
new one is complete.

The index keeps time facts and identifiers only: provider event id, etag, last-updated,
status, start and end instants, the all-day flag, the time zone, the recurring-series
link and the iCalendar uid digest. No titles, descriptions, attendees, locations or links.
Anything that needs content, and every mutation, reads the live provider again.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, time, timedelta
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

from hushh_mcp.services.google_connection_contract import GoogleConnectionError

logger = logging.getLogger(__name__)

PAGE_SIZE = 250
MAX_PAGES = 20
LEASE = timedelta(minutes=4)
FULL_SYNC_PAST = timedelta(days=90)
DUE_AFTER = timedelta(minutes=10)
_COLUMNS = (
    "etag",
    "provider_updated",
    "status",
    "start_at",
    "end_at",
    "all_day",
    "time_zone",
    "recurring_event_id",
    "original_start",
    "is_recurring_master",
    "transparency",
    "ical_uid_digest",
)

# Spelled out, not assembled: the statement is reviewed as written, and a test keeps its
# columns and placeholders in step with _COLUMNS. A cancelled stub has no times, so the
# four time columns keep what is already known.
_UPSERT_EVENT = (
    "INSERT INTO calendar_event_index (user_id, account_id, calendar_id, generation, "
    "event_id, change_seq, etag, provider_updated, status, start_at, end_at, all_day, "
    "time_zone, recurring_event_id, original_start, is_recurring_master, transparency, "
    "ical_uid_digest) VALUES (:user_id, :account, :calendar_id, :generation, :event_id, "
    ":seq, :etag, :provider_updated, :status, :start_at, :end_at, :all_day, :time_zone, "
    ":recurring_event_id, :original_start, :is_recurring_master, :transparency, "
    ":ical_uid_digest) "
    "ON CONFLICT (user_id, account_id, calendar_id, generation, event_id) DO UPDATE SET "
    "change_seq = excluded.change_seq, "
    "etag = excluded.etag, "
    "provider_updated = excluded.provider_updated, "
    "status = excluded.status, "
    "start_at = COALESCE(excluded.start_at, calendar_event_index.start_at), "
    "end_at = COALESCE(excluded.end_at, calendar_event_index.end_at), "
    "all_day = excluded.all_day, "
    "time_zone = COALESCE(excluded.time_zone, calendar_event_index.time_zone), "
    "recurring_event_id = excluded.recurring_event_id, "
    "original_start = COALESCE(excluded.original_start, calendar_event_index.original_start), "
    "is_recurring_master = excluded.is_recurring_master, "
    "transparency = excluded.transparency, "
    "ical_uid_digest = excluded.ical_uid_digest"
)
_FORGET_INDEX = (
    "DELETE FROM calendar_event_index WHERE user_id = :user_id AND account_id = :account"
)
_FORGET_CURSORS = (
    "DELETE FROM calendar_sync_cursors WHERE user_id = :user_id AND account_id = :account"
)


def _error(message: str, status: int, reason: str) -> GoogleConnectionError:
    return GoogleConnectionError(message, status_code=status, reason_code=reason)


def _instant(value: Any, zone: str | None = None) -> tuple[datetime | None, bool, str | None]:
    """One provider time as (UTC instant, all-day, zone)."""
    if not isinstance(value, dict):
        return None, False, None
    try:
        if value.get("dateTime"):
            parsed = datetime.fromisoformat(str(value["dateTime"]).replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                return None, False, None
            return parsed.astimezone(UTC), False, value.get("timeZone") or zone
        if value.get("date"):
            day = datetime.fromisoformat(str(value["date"]))
            name = value.get("timeZone") or zone or "UTC"
            try:
                local = datetime.combine(day.date(), time(), ZoneInfo(name))
            except Exception:  # noqa: BLE001 - an unknown zone degrades to UTC, never fails the sync
                local, name = datetime.combine(day.date(), time(), UTC), "UTC"
            return local.astimezone(UTC), True, name
    except (TypeError, ValueError):
        pass
    return None, False, None


def _digest(value: Any) -> str | None:
    return hashlib.sha256(str(value).encode()).hexdigest() if value else None


def index_row(item: dict[str, Any], page_zone: str | None) -> dict[str, Any]:
    """The time facts of one provider event. Cancelled stubs carry no times."""
    start, all_day, zone = _instant(item.get("start"), page_zone)
    end, _, _ = _instant(item.get("end"), page_zone)
    original, _, _ = _instant(item.get("originalStartTime"), page_zone)
    updated = None
    try:
        updated = datetime.fromisoformat(str(item.get("updated")).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        pass
    return {
        "etag": item.get("etag"),
        "provider_updated": updated,
        "status": str(item.get("status") or "confirmed"),
        "start_at": start,
        "end_at": end,
        "all_day": all_day,
        "time_zone": zone,
        "recurring_event_id": item.get("recurringEventId"),
        "original_start": original,
        "is_recurring_master": bool(item.get("recurrence")),
        "transparency": item.get("transparency"),
        "ical_uid_digest": _digest(item.get("iCalUID")),
    }


class CalendarSyncService:
    def __init__(
        self,
        *,
        calendar: Any,
        db: Any,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.calendar = calendar
        self.db = db
        self.clock = clock

    async def _sql(self, sql: str, params: dict[str, Any]) -> Any:
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    @property
    def _account(self) -> str:
        return str(getattr(self.calendar.connections, "account_id", "default") or "default")

    def _key(self, user_id: str, calendar_id: str) -> dict[str, str]:
        return {"user_id": user_id, "account": self._account, "calendar_id": calendar_id}

    # -- cursor lifecycle -----------------------------------------------------------

    async def _claim(self, user_id: str, calendar_id: str, digest: str) -> dict[str, Any] | None:
        """One runner per cursor. A lease that has run out is taken over."""
        now = self.clock()
        key = self._key(user_id, calendar_id)
        await self._sql(
            "INSERT INTO calendar_sync_cursors (user_id, account_id, calendar_id, grant_digest, "
            "created_at, updated_at) VALUES (:user_id, :account, :calendar_id, :digest, :now, :now) "
            "ON CONFLICT (user_id, account_id, calendar_id) DO NOTHING",
            {**key, "digest": digest, "now": now},
        )
        claimed = await self._sql(
            "UPDATE calendar_sync_cursors SET state = 'syncing', lease_until = :lease, "
            "last_attempt_at = :now, updated_at = :now WHERE user_id = :user_id AND "
            "account_id = :account AND calendar_id = :calendar_id AND state <> 'gone' AND "
            "(lease_until IS NULL OR lease_until <= :now) RETURNING *",
            {**key, "lease": now + LEASE, "now": now},
        )
        return dict(claimed.data[0]) if claimed.data else None

    async def _finish_failed(self, user_id: str, calendar_id: str, reason: str) -> None:
        await self._sql(
            "UPDATE calendar_sync_cursors SET state = 'failed', failure_reason = :reason, "
            "lease_until = NULL, updated_at = :now WHERE user_id = :user_id AND "
            "account_id = :account AND calendar_id = :calendar_id",
            {**self._key(user_id, calendar_id), "reason": reason, "now": self.clock()},
        )

    async def _finish_gone(self, user_id: str, calendar_id: str) -> None:
        key = self._key(user_id, calendar_id)
        await self._sql(
            "DELETE FROM calendar_event_index WHERE user_id = :user_id AND account_id = :account "
            "AND calendar_id = :calendar_id",
            key,
        )
        await self._sql(
            "UPDATE calendar_sync_cursors SET state = 'gone', sync_token = NULL, lease_until = NULL, "
            "failure_reason = 'calendar_not_found', updated_at = :now WHERE user_id = :user_id "
            "AND account_id = :account AND calendar_id = :calendar_id",
            {**key, "now": self.clock()},
        )

    # -- the run --------------------------------------------------------------------

    async def sync(
        self, *, user_id: str, calendar_id: str = "primary", binding: tuple[str, ...] | None = None
    ) -> dict[str, Any]:
        """Bring one calendar's index up to date. Never raises for a provider answer."""
        digest = hashlib.sha256(repr(binding).encode()).hexdigest()
        cursor = await self._claim(user_id, calendar_id, digest)
        if cursor is None:
            known = await self.status(user_id)
            gone = any(c["calendar_id"] == calendar_id and c["state"] == "gone" for c in known)
            return {"state": "gone" if gone else "busy", "changed": 0, "full": False}
        token = cursor["sync_token"]
        if cursor["grant_digest"] not in (None, digest):
            # Another Google login now owns this account: nothing indexed before is theirs.
            token = None
        full = token is None
        generation = int(cursor["generation"]) + (1 if full else 0)
        seq = int(cursor["change_seq"]) + 1
        changed = 0
        try:
            for _ in range(2):
                try:
                    changed, next_token = await self._pages(
                        user_id, calendar_id, token, binding, generation, seq
                    )
                    break
                except GoogleConnectionError as exc:
                    if exc.reason_code == "calendar_not_found" and not full:
                        # The provider no longer honours this token. Start over, cleanly.
                        token, full = None, True
                        generation = int(cursor["generation"]) + 1
                        continue
                    raise
            else:  # pragma: no cover - the loop either breaks or raises
                raise _error("Calendar sync could not complete.", 502, "calendar_sync_incomplete")
        except GoogleConnectionError as exc:
            if exc.reason_code == "calendar_not_found":
                await self._finish_gone(user_id, calendar_id)
                return {"state": "gone", "changed": 0, "full": full}
            reason = exc.reason_code or "calendar_unavailable"
            await self._finish_failed(user_id, calendar_id, reason)
            return {"state": "failed", "reason": reason, "changed": 0, "full": full}
        await self._commit(
            user_id, calendar_id, digest, next_token, generation, seq, changed=changed, full=full
        )
        return {
            "state": "ready",
            "changed": changed,
            "full": full,
            "change_seq": seq if changed else int(cursor["change_seq"]),
        }

    async def _pages(
        self,
        user_id: str,
        calendar_id: str,
        token: str | None,
        binding: tuple[str, ...] | None,
        generation: int,
        seq: int,
    ) -> tuple[int, str]:
        changed, page_token = 0, None
        for _ in range(MAX_PAGES):
            params: dict[str, Any] = {"maxResults": PAGE_SIZE, "singleEvents": "false"}
            if token:
                params["syncToken"] = token
            else:
                params["timeMin"] = (
                    (self.clock() - FULL_SYNC_PAST).isoformat().replace("+00:00", "Z")
                )
            if page_token:
                params["pageToken"] = page_token
            response = await self.calendar._request(
                user_id=user_id,
                method="GET",
                path=f"/calendars/{quote(calendar_id, safe='')}/events",
                access="read",
                params=params,
                expected_binding=binding,
            )
            items = response.get("items", [])
            if not isinstance(items, list) or any(
                not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]
                for item in items
            ):
                raise _error("Calendar changes are unavailable.", 502, "calendar_invalid_response")
            for item in items:
                await self._apply(
                    user_id, calendar_id, generation, seq, item, response.get("timeZone")
                )
                changed += 1
            page_token = response.get("nextPageToken")
            if not page_token:
                next_token = response.get("nextSyncToken")
                if not isinstance(next_token, str) or not next_token:
                    raise _error(
                        "Calendar changes are unavailable.", 502, "calendar_invalid_response"
                    )
                return changed, next_token
        # More pages than a run may take. The token must not move on a partial run.
        raise _error("Calendar has too many changes for one run.", 502, "calendar_sync_incomplete")

    async def _apply(
        self,
        user_id: str,
        calendar_id: str,
        generation: int,
        seq: int,
        item: dict[str, Any],
        page_zone: str | None,
    ) -> None:
        row = index_row(item, page_zone)
        values = {name: row[name] for name in _COLUMNS}
        await self._sql(
            _UPSERT_EVENT,
            {
                **self._key(user_id, calendar_id),
                "generation": generation,
                "event_id": item["id"],
                "seq": seq,
                **values,
            },
        )

    async def _commit(
        self,
        user_id: str,
        calendar_id: str,
        digest: str,
        token: str,
        generation: int,
        seq: int,
        *,
        changed: int,
        full: bool,
    ) -> None:
        key = self._key(user_id, calendar_id)
        now = self.clock()
        if full:
            await self._sql(
                "DELETE FROM calendar_event_index WHERE user_id = :user_id AND account_id = :account "
                "AND calendar_id = :calendar_id AND generation < :generation",
                {**key, "generation": generation},
            )
        await self._sql(
            "UPDATE calendar_sync_cursors SET sync_token = :token, generation = :generation, "
            "grant_digest = :digest, state = 'ready', failure_reason = NULL, lease_until = NULL, "
            "last_success_at = :now, updated_at = :now, "
            "last_full_sync_at = CASE WHEN :full THEN :now ELSE last_full_sync_at END, "
            "change_seq = CASE WHEN :changed THEN :seq ELSE change_seq END "
            "WHERE user_id = :user_id AND account_id = :account AND calendar_id = :calendar_id",
            {
                **key,
                "token": token,
                "generation": generation,
                "digest": digest,
                "now": now,
                "seq": seq,
                "full": bool(full),
                "changed": bool(changed),
            },
        )

    # -- reading --------------------------------------------------------------------

    async def status(self, user_id: str) -> list[dict[str, Any]]:
        result = await self._sql(
            "SELECT calendar_id, state, change_seq, last_success_at, last_full_sync_at, failure_reason "
            "FROM calendar_sync_cursors WHERE user_id = :user_id AND account_id = :account "
            "ORDER BY calendar_id",
            {"user_id": user_id, "account": self._account},
        )
        return [dict(row) for row in result.data]

    async def changes_since(
        self, *, user_id: str, calendar_id: str = "primary", since: int = 0, limit: int = 200
    ) -> dict[str, Any]:
        """Identifiers and times that changed after ``since``, up to the last complete run."""
        key = self._key(user_id, calendar_id)
        cursor = await self._sql(
            "SELECT generation, change_seq, state FROM calendar_sync_cursors WHERE "
            "user_id = :user_id AND account_id = :account AND calendar_id = :calendar_id",
            key,
        )
        if not cursor.data:
            return {"change_seq": 0, "changes": [], "complete": True}
        head = dict(cursor.data[0])
        rows = await self._sql(
            "SELECT event_id, status, start_at, end_at, all_day, recurring_event_id, "
            "is_recurring_master, change_seq FROM calendar_event_index WHERE user_id = :user_id "
            "AND account_id = :account AND calendar_id = :calendar_id AND generation = :generation "
            "AND change_seq > :since AND change_seq <= :head ORDER BY change_seq, event_id LIMIT :limit",
            {
                **key,
                "generation": head["generation"],
                "since": max(0, int(since)),
                "head": head["change_seq"],
                "limit": max(1, min(int(limit), 500)) + 1,
            },
        )
        changes = [dict(row) for row in rows.data]
        bound = max(1, min(int(limit), 500))
        return {
            "change_seq": int(head["change_seq"]),
            "changes": changes[:bound],
            "complete": len(changes) <= bound,
        }

    async def purge(self, user_id: str) -> None:
        """Forget everything for this account: the Google connection ended."""
        params = {"user_id": user_id, "account": self._account}
        for statement in (_FORGET_INDEX, _FORGET_CURSORS):
            await self._sql(statement, params)


async def drain_due_cursors(
    *,
    db: Any,
    service_for: Callable[[str, str], Awaitable[Any] | Any],
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    limit: int = 10,
) -> dict[str, int]:
    """Scheduler entry: refresh the cursors of owners who use Calendar. Isolated per cursor.

    Only an existing cursor is refreshed, so nothing starts syncing for an owner who has
    not opened Calendar. A cursor whose Google connection is gone is forgotten.
    """
    now = clock()
    due = await asyncio.to_thread(
        db.execute_raw,
        "SELECT user_id, account_id, calendar_id FROM calendar_sync_cursors WHERE "
        "state IN ('pending', 'ready', 'failed') AND (last_attempt_at IS NULL OR "
        "last_attempt_at <= :before) ORDER BY last_attempt_at LIMIT :limit",
        {"before": now - DUE_AFTER, "limit": limit},
    )
    counts = {"cursors": 0, "failed": 0, "forgotten": 0}
    for row in due.data:
        counts["cursors"] += 1
        try:
            calendar = service_for(row["user_id"], row["account_id"])
            if asyncio.iscoroutine(calendar):
                calendar = await calendar
            service = CalendarSyncService(calendar=calendar, db=db, clock=clock)
            binding = await calendar.connections.read_grant_binding(
                user_id=row["user_id"], service="calendar"
            )
            if binding is None:
                await service.purge(row["user_id"])
                counts["forgotten"] += 1
                continue
            outcome = await service.sync(
                user_id=row["user_id"], calendar_id=row["calendar_id"], binding=binding
            )
            counts["failed"] += int(outcome["state"] == "failed")
        except Exception:  # noqa: BLE001 - one cursor never stops the rest
            counts["failed"] += 1
            logger.warning("calendar.sync.drain_cursor_failed")
    return counts
