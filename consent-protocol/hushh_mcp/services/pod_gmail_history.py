"""Bounded Gmail history traversal over the authoritative doorbell checkpoint port.

Cursor publication and queued identifiers retain one sealed compare-and-swap.
No message bodies or model calls are admitted by provider notifications.
"""

from __future__ import annotations

import os
from typing import Any, Awaitable, Callable, Literal, Optional, Protocol

from hushh_mcp.services import pod_gmail_work as work_queue
from hushh_mcp.services.pod_connector_credentials import read_login

MAX_PAGES = 5
_EXCLUDED_LABELS = frozenset({"SPAM", "TRASH", "DRAFT"})
Listener = Callable[[list[str]], Awaitable[None]]


def watch_all_mail_enabled() -> bool:
    """Honor kill switch for all-mail Gmail watch (excluding SPAM/TRASH/DRAFT)."""
    raw = os.getenv("POD_GMAIL_WATCH_ALL_MAIL_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def watch_scope() -> Literal["all_mail", "inbox"]:
    return "all_mail" if watch_all_mail_enabled() else "inbox"


def watch_request_payload(topic: str) -> tuple[dict[str, Any], Literal["all_mail", "inbox"]]:
    if watch_all_mail_enabled():
        return (
            {
                "topicName": topic,
                "labelIds": ["SPAM", "TRASH", "DRAFT"],
                "labelFilterAction": "exclude",
            },
            "all_mail",
        )
    return (
        {"topicName": topic, "labelIds": ["INBOX"], "labelFilterBehavior": "INCLUDE"},
        "inbox",
    )


class GmailDoorbellUnavailable(RuntimeError):
    """Delivery retries; expired history remains pending for explicit recovery."""


class HistoryPort(Protocol):
    @property
    def history_sequence(self) -> int: ...
    async def stored_point(self, *, account_id: str = "") -> Optional[dict[str, Any]]: ...
    async def _store(
        self,
        history_id: int,
        email: str,
        *,
        expected_seq: int | None = None,
        account_id: str = "",
        **extra: Any,
    ) -> None: ...
    async def _call(
        self, method: str, path: str, token: str, **kwargs: Any
    ) -> tuple[int, dict[str, Any]]: ...
    async def _history_page(self, token: str, start: int, page: str = "") -> dict[str, Any]: ...
    def _watch_fields(self, point: dict[str, Any]) -> dict[str, Any]: ...


def history_id(value: Any) -> Optional[int]:
    text = str(value or "").strip()
    return int(text) if text.isascii() and text.isdigit() and len(text) <= 20 else None


async def read_page(
    doorbell: HistoryPort, token: str, start: int, page: str = ""
) -> dict[str, Any]:
    all_mail = watch_all_mail_enabled()
    params: dict[str, Any] = {
        "startHistoryId": str(start),
        "historyTypes": "messageAdded",
        "maxResults": 100,
    }
    if not all_mail:
        params["labelId"] = "INBOX"
    if page:
        params["pageToken"] = page
    status, body = await doorbell._call("GET", "/history", token, params=params)
    if status == 404:
        raise GmailDoorbellUnavailable("HISTORY_GAP_REQUIRES_RECOVERY")
    if status != 200 or history_id(body.get("historyId")) is None:
        raise GmailDoorbellUnavailable("HISTORY_UNAVAILABLE")
    ids: list[str] = []
    for entry in body.get("history") or []:
        for added in (entry or {}).get("messagesAdded") or []:
            msg_obj = (added or {}).get("message") or {}
            if all_mail:
                labels = {
                    str(lbl).upper()
                    for lbl in (msg_obj.get("labelIds") or [])
                    if isinstance(lbl, str)
                }
                if labels & _EXCLUDED_LABELS:
                    continue
            message_id = str(msg_obj.get("id") or "")
            if message_id and message_id not in ids:
                if len(message_id) > 256 or len(ids) >= 1000:
                    raise GmailDoorbellUnavailable("HISTORY_PAGE_TOO_LARGE")
                ids.append(message_id)
    next_page = str(body.get("nextPageToken") or "")
    if len(next_page) > 4096:
        raise GmailDoorbellUnavailable("HISTORY_PAGE_TOO_LARGE")
    return {"ids": ids, "next": next_page, "newest": str(body["historyId"])}


async def prepare_batch(
    doorbell: HistoryPort,
    token: str,
    start: int,
    email: str,
    point: dict[str, Any],
    pending: dict[str, Any],
    observed_seq: int,
    binding: dict[str, str],
    listeners: tuple[Listener, ...],
    *,
    account_id: str = "",
) -> tuple[dict[str, Any], dict[str, Any], int]:
    batch = pending.get("batch")
    if batch is None:
        try:
            batch = await doorbell._history_page(token, start, str(pending.get("page") or ""))
        except GmailDoorbellUnavailable as exc:
            pending["errorCode"] = str(exc)
            await doorbell._store(
                start,
                email,
                expected_seq=observed_seq,
                account_id=account_id,
                expected_binding=binding,
                **doorbell._watch_fields(point),
                pending=pending,
            )
            raise
        pending["batch"] = batch
        pending.pop("errorCode", None)
        await doorbell._store(
            start,
            email,
            expected_seq=observed_seq,
            account_id=account_id,
            expected_binding=binding,
            **doorbell._watch_fields(point),
            pending=pending,
        )
        observed_seq = doorbell.history_sequence
    # Sinks must commit durably before returning and dedupe replayed IDs.
    # A crash can repeat a page, but can never publish a cursor ahead of it.
    try:
        # The identifier consumer and cursor share one sealed CAS below.
        # Optional sinks must also be durable and idempotent before return.
        work = await read_login(
            work_queue.enqueue, point, list(batch["ids"]), binding, account_id=account_id
        )
        for listener in listeners:
            await listener(list(batch["ids"]))
        await read_login(work_queue.require_binding, binding, account_id)
    except Exception as exc:
        reason = str(exc)
        pending["errorCode"] = (
            reason
            if reason
            in {
                "OWNER_READ_BACKLOG_FULL",
                "MAILBOX_CHANGED_REQUIRES_RECOVERY",
                "MAILBOX_CONNECTION_UNAVAILABLE",
            }
            else "LISTENER_UNAVAILABLE"
        )
        await doorbell._store(
            start,
            email,
            expected_seq=observed_seq,
            account_id=account_id,
            expected_binding=binding,
            **doorbell._watch_fields(point),
            pending=pending,
        )
        raise
    return batch, work, observed_seq


async def advance(
    doorbell: HistoryPort,
    token: str,
    email: str,
    to: Optional[int],
    binding: dict[str, str],
    listeners: tuple[Listener, ...],
    *,
    account_id: str = "",
) -> dict[str, Any]:
    await read_login(work_queue.require_binding, binding, account_id)
    point = await doorbell.stored_point(account_id=account_id)
    observed_seq = doorbell.history_sequence
    start = history_id((point or {}).get("historyId"))
    if start is None:
        raise GmailDoorbellUnavailable("WATCH_BASELINE_REQUIRED")
    if (
        point.get("emailAddress") != email
        or point.get("accountSubject") != binding["accountSubject"]
    ):
        raise GmailDoorbellUnavailable("MAILBOX_CHANGED_REQUIRES_RECOVERY")
    if (point.get("work") or {}).get("messageIds"):
        await read_login(work_queue.require_binding, point["work"], account_id)
    pending = dict(point.get("pending") or {})
    if pending.get("batch") and not pending.get("binding"):
        raise GmailDoorbellUnavailable("MAILBOX_CHANGED_REQUIRES_RECOVERY")
    if pending.get("binding"):
        await read_login(work_queue.require_binding, pending["binding"], account_id)
    if to is not None and to <= start and not pending:
        return {"status": "duplicate", "new": 0}
    target = max(history_id(pending.get("target")) or start, to or start)
    if not pending or target != history_id(pending.get("target")):
        pending.update(target=str(target), binding=binding)
        await doorbell._store(
            start,
            email,
            account_id=account_id,
            expected_binding=binding,
            expected_seq=observed_seq,
            **doorbell._watch_fields(point),
            pending=pending,
        )
    count = 0
    for _ in range(MAX_PAGES):
        point = await doorbell.stored_point(account_id=account_id)
        observed_seq = doorbell.history_sequence
        if (
            not point
            or int(point["historyId"]) != start
            or not work_queue.matches_grant(point, binding)
        ):
            raise GmailDoorbellUnavailable("WORK_CHANGED_RETRY")
        pending = dict(point.get("pending") or {})
        batch, work, observed_seq = await prepare_batch(
            doorbell,
            token,
            start,
            email,
            point,
            pending,
            observed_seq,
            binding,
            listeners,
            account_id=account_id,
        )
        count += len(batch["ids"])
        fields = {**doorbell._watch_fields(point), "work": work}
        if batch["next"]:
            pending.pop("batch", None)
            pending.pop("errorCode", None)
            pending.update(
                page=batch["next"],
                newest=str(max(history_id(pending.get("newest")) or start, int(batch["newest"]))),
            )
            await doorbell._store(
                start,
                email,
                expected_seq=observed_seq,
                account_id=account_id,
                expected_binding=binding,
                **fields,
                pending=pending,
            )
            continue
        newest = max(start, int(batch["newest"]), history_id(pending.get("newest")) or start)
        # Only Gmail's fully drained history supplies the completed highwater.
        remaining = {"target": pending["target"], "binding": binding} if target > newest else {}
        await doorbell._store(
            newest,
            email,
            expected_seq=observed_seq,
            account_id=account_id,
            expected_binding=binding,
            **fields,
            pending=remaining,
        )
        return {"status": "pending" if remaining else "queued_for_owner_read", "new": count}
    return {"status": "pending", "new": count}


def watch_fields(point: dict[str, Any]) -> dict[str, Any]:
    return {
        key: point[key]
        for key in (
            "watchExpiresMs",
            "watchRenewedMs",
            "watchTopic",
            "watchConfigGeneration",
            "watchScope",
            "work",
            "accountSubject",
        )
        if key in point
    }


async def notification_status(doorbell: HistoryPort) -> dict[str, Any]:
    """Owner/operator projection; no mailbox address or message identifiers."""
    point = await doorbell.stored_point() or {}
    pending = point.get("pending") or {}
    queued = len((point.get("work") or {}).get("messageIds") or [])
    return {
        "status": "pending" if pending else "queued_for_owner_read" if queued else "idle",
        "errorCode": pending.get("errorCode"),
        "pagePending": bool(pending.get("page")),
        "batchCount": len((pending.get("batch") or {}).get("ids", [])),
        "queuedCount": queued,
        "watchExpiresMs": point.get("watchExpiresMs"),
        "configGeneration": point.get("watchConfigGeneration"),
    }


def build_receipt_sync_hint(
    point: dict[str, Any], *, expected_subject: str, now_ms: int
) -> dict[str, Any]:
    """Project one mailbox's watch point into a strictly content-free receipt sync hint."""
    pending_map = point.get("pending") if isinstance(point.get("pending"), dict) else {}
    work_map = point.get("work") if isinstance(point.get("work"), dict) else {}
    queued_ids = work_map.get("messageIds") if isinstance(work_map.get("messageIds"), list) else []
    batch_ids = (
        (pending_map.get("batch") or {}).get("ids")
        if isinstance(pending_map.get("batch"), dict)
        else []
    ) or []
    pending_count = len(set(queued_ids) | set(batch_ids))
    raw_history = history_id(point.get("historyId"))
    expires_val = history_id(point.get("watchExpiresMs"))
    error_code = str(pending_map.get("errorCode") or "")
    recovery_required = error_code in {
        "HISTORY_GAP_REQUIRES_RECOVERY",
        "MAILBOX_CHANGED_REQUIRES_RECOVERY",
        "OWNER_READ_BACKLOG_FULL",
    } or (bool(point.get("accountSubject")) and point.get("accountSubject") != expected_subject)
    stored_scope = point.get("watchScope")
    effective_scope = stored_scope if stored_scope in {"all_mail", "inbox"} else watch_scope()
    return {
        "pending_count": pending_count,
        "latest_history_id": str(raw_history) if raw_history is not None else None,
        "watch_active": expires_val is not None and expires_val > now_ms,
        "watch_expires_ms": expires_val,
        "recovery_required": recovery_required,
        "watch_scope": effective_scope,
    }
