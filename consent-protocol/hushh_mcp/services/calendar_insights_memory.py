"""Owner and provider-subject bound notes and change receipts for Calendar Insights."""

from __future__ import annotations

import copy
import hashlib
import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.calendar_booking_store import BookingStore, Seal
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_log_fold import FoldStillRunning, fold_kinds

_POD_KIND = "calendar.insights.v1"
_POD_KINDS = frozenset({_POD_KIND})
_ID_PREFIX = "calendar-insights-v1-"
_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024
# How long a page waits for a first read of saved history before showing without it.
_HISTORY_WAIT_SECONDS = 4.0
HISTORY_LOADING = "calendar_history_loading"
CHANGE_PROPERTY = "husshInsightsChange"
FOCUS_PROPERTY = "husshFocusBlock"


def confirmed_change(row: dict[str, Any], revision: str | None, event: dict[str, Any]) -> bool:
    if row.get("kind") != "change" or not revision:
        return False
    if row.get("after") == revision:
        return True
    # A successful Google PATCH can outlive its response or the local settlement.
    # Match the marked occurrence and the requested times before publishing Undo.
    if (
        not row.get("pending")
        or row.get("marker") != event.get("insights_change_marker")
        or row.get("before") == revision
    ):
        return False
    try:
        return all(
            datetime.fromisoformat(event[field]["dateTime"])
            == datetime.fromisoformat(row[f"target_{field}"])
            for field in ("start", "end")
        )
    except (KeyError, TypeError, ValueError):
        return False


def event_revision(etag: object) -> str | None:
    return hashlib.sha256(etag.encode()).hexdigest() if isinstance(etag, str) and etag else None


@dataclass(frozen=True)
class CalendarInsightsMemory:
    owner: str
    account: str
    subject: str
    private: bool

    @property
    def _prefix(self) -> str:
        digest = hashlib.sha256(json.dumps([self.account, self.subject]).encode()).hexdigest()
        return f"{_ID_PREFIX}{digest}-"

    @staticmethod
    def _pod_log() -> Any:
        from hushh_mcp.services.pod_memory_service import _resolve_log

        log = _resolve_log()
        if log is None:
            raise GoogleConnectionError("Calendar history storage is unavailable.", status_code=503)
        return log

    async def read(self) -> list[dict[str, Any]]:
        prefix = self._prefix
        if self.private:
            # Fold only records added since the last read instead of decrypting
            # the whole history on every Calendar activity request.
            owner = self.owner
            log = self._pod_log()

            # Every account's notes are folded together, so one checkpoint serves all.
            def reduce(
                base: dict[str, dict[str, Any]], records: Sequence[dict[str, Any]]
            ) -> dict[str, dict[str, Any]]:
                entries = dict(base)
                for record in records:
                    value = record.get("payload") or {}
                    key = value.get("id")
                    if (
                        value.get("owner") == owner
                        and isinstance(key, str)
                        and key.startswith(_ID_PREFIX)
                    ):
                        entries[key] = value
                return entries

            def decode(saved: Any, _cursor: Any) -> dict[str, dict[str, Any]]:
                if not isinstance(saved, dict) or any(
                    not isinstance(value, dict)
                    or value.get("id") != key
                    or value.get("owner") != owner
                    for key, value in saved.items()
                ):
                    raise ValueError("Calendar history checkpoint")
                return saved

            folded: dict[str, dict[str, Any]]
            try:
                folded, _ = await fold_kinds(
                    log,
                    kinds=_POD_KINDS,
                    key=("calendar_insights_memory", owner),
                    initial={},
                    reducer=reduce,
                    checkpoint=pod_fold_checkpoint.FoldCheckpoint(
                        log,
                        key=pod_fold_checkpoint.CALENDAR_INSIGHTS_KEY,
                        owner=owner,
                        hushh_id=getattr(log, "_owner_id", "") or "",
                        max_bytes=_CHECKPOINT_MAX_BYTES,
                        decode=decode,
                    ),
                    wait_seconds=_HISTORY_WAIT_SECONDS,
                )
            except FoldStillRunning:
                raise GoogleConnectionError(
                    "Calendar history is still loading. Try again in a minute.",
                    status_code=503,
                    reason_code=HISTORY_LOADING,
                ) from None
            # The fold is shared with later readers; hand out copies.
            return copy.deepcopy([value for key, value in folded.items() if key.startswith(prefix)])
        async with BookingStore().session(self.owner) as records:
            rows = await records.conn.fetch(
                """SELECT record_id, sealed FROM calendar_booking_records
                   WHERE user_id=$1 AND kind='review' AND starts_with(record_id,$2)
                     AND retire_at IS NULL""",
                self.owner,
                prefix,
            )
            return [
                Seal._open(
                    row["sealed"], records.purpose("review", row["record_id"]), max_length=262144
                )["value"]
                for row in rows
            ]

    async def put(
        self,
        kind: str,
        *,
        calendar_id: str,
        event_id: str,
        fields: dict[str, Any],
        operation_id: str = "",
    ) -> None:
        key = hashlib.sha256(
            json.dumps([kind, calendar_id, event_id, operation_id]).encode()
        ).hexdigest()
        record = {
            **fields,
            "id": self._prefix + key,
            "owner": self.owner,
            "kind": kind,
            "calendar_id": calendar_id,
            "event_id": event_id,
        }
        if self.private:
            await self._pod_log().append(_POD_KIND, record)
        else:
            async with BookingStore().session(self.owner, write=True) as records:
                await records.put("review", record)


async def insights_memory(
    calendar: Any, owner: str, account: str, binding: tuple[str, ...] | None = None
) -> CalendarInsightsMemory:
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections

    connections = calendar.connections
    private = isinstance(connections, PodGoogleConnections)
    if private:
        identity = await connections.read_calendar_grant_identity(user_id=owner, account_id=account)
    else:
        source = getattr(connections, "owner", connections)
        identity = await source.read_calendar_grant_identity(user_id=owner, account_id=account)
    if (
        identity is None
        or identity.account_id != account
        or (binding is not None and identity.binding != binding)
    ):
        raise GoogleConnectionError(
            "The selected Calendar account is unavailable.", status_code=409
        )
    return CalendarInsightsMemory(owner, account, identity.provider_subject, private)
