"""Direct Gmail notification processing for either owner cloud.

Gmail publishes identifiers to an owner-specific topic in its OAuth developer
project. A subscription pushes directly to the owner's configured pod origin.
Pending highwater, page token and identifier batch use the existing sealed owner
log. Bounded pages are retried by Pub/Sub; a completed cursor is committed only
after registered idempotent sinks return from durable processing. Expired history
requires explicit recovery. Daily authenticated maintenance renews the watch.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from typing import Any, Awaitable, Callable, Optional

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services import pod_gmail_history as history
from hushh_mcp.services import pod_gmail_work as work_queue
from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError, google_token_source
from hushh_mcp.services.pod_gmail_history import (
    GmailDoorbellUnavailable as GmailDoorbellUnavailable,
)
from hushh_mcp.services.pod_gmail_history import history_id as _history_id
from hushh_mcp.services.pod_gmail_history import watch_all_mail_enabled, watch_scope

logger = logging.getLogger(__name__)

WATCH_KIND = "pod_gmail_watch_v1"
RENEW_WATCH = "renew-watch"
_CHECKPOINT_MAX_BYTES = 4 * 1024 * 1024
_BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
Listener = Callable[[list[str]], Awaitable[None]]
_LISTENERS: list[Listener] = []


def on_new_mail(listener: Listener) -> None:
    """Register an idempotent sink; return only after durable identifier processing.

    Delivery may repeat a page after a crash or another sink's failure. Deduplicate
    by connected mailbox and message ID. A listener must not call a model here.
    """
    if listener not in _LISTENERS:
        _LISTENERS.append(listener)


def _decode_points(state: Any, hushh_id: str) -> dict[str, dict[str, Any]]:
    if not isinstance(state, dict):
        raise ValueError("state")
    for slot, point in state.items():
        if (
            not isinstance(point, dict)
            or point.get("hushh_id") != hushh_id
            or str(point.get("accountId") or "") != slot
        ):
            raise ValueError("state")
    return state


def mail_topic() -> str:
    """Explicit topic in the OAuth developer project, on either owner cloud."""
    topic = (os.environ.get("POD_GMAIL_TOPIC") or "").strip()
    return (
        topic
        if re.fullmatch(r"projects/[a-z0-9-]+/topics/[A-Za-z][A-Za-z0-9_.~+%-]{2,254}", topic)
        else ""
    )


def _connected_gmail_slots() -> list[str]:
    """Return all connected Gmail account slots (preserving default '' first when present)."""
    slots: list[str] = []
    for cred in credentials.mail_account_credentials():
        if cred.status != credentials.STATUS_CONNECTED:
            continue
        slot = str(cred.account_id or "")
        if slot not in slots:
            slots.append(slot)
    return slots or [""]


class PodGmailDoorbell:
    """One agent's mail doorbell: verified rings in, new message ids out."""

    def __init__(
        self,
        *,
        token_source: Any = None,
        log_resolver: Optional[Callable[[], Any]] = None,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._source = token_source
        self._log_resolver = log_resolver
        self._transport = transport
        self._clock = clock
        self._lock = asyncio.Lock()
        self._cursor: Any = None
        self._point: Optional[dict[str, Any]] = None
        self._points: dict[str, dict[str, Any]] = {}
        self._projection_log: Any = None

    def _log(self) -> Any:
        if self._log_resolver is not None:
            return self._log_resolver()
        from hushh_mcp.services.pod_memory_service import _resolve_log  # noqa: PLC0415

        return _resolve_log()

    async def _require_authority(self) -> None:
        from hushh_mcp.services.pod_role import require_serving_role
        from hushh_mcp.services.pod_session_authority import active_session_authority

        await require_serving_role()
        authority = active_session_authority()
        if authority is None:
            raise GmailDoorbellUnavailable("POD_AUTHORITY_UNAVAILABLE")
        await authority.require_held()

    async def _token(self, *, account_id: str = "") -> str:
        await self._require_authority()
        source = self._source if self._source is not None else google_token_source()
        try:
            if account_id:
                held = credentials.active_mail_account(account_id)
                if held is None or held.status != credentials.STATUS_CONNECTED:
                    raise GmailDoorbellUnavailable("MAILBOX_CONNECTION_UNAVAILABLE")
                if held.account_id:
                    return str(
                        await source.access_token("gmail", "read", account_id=held.account_id)
                    )
            return str(await source.access_token("gmail", "read"))
        except ConnectorTokenError as exc:
            raise GmailDoorbellUnavailable(exc.code) from None

    async def _call(
        self, method: str, path: str, token: str, **kwargs: Any
    ) -> tuple[int, dict[str, Any]]:
        await self._require_authority()
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=15, follow_redirects=False
            ) as client:
                # HTTPX spans would otherwise record history ids from the URL.
                with suppress_instrumentation():
                    response = await client.request(
                        method, _BASE + path, headers={"Authorization": f"Bearer {token}"}, **kwargs
                    )
        except httpx.HTTPError:
            raise GmailDoorbellUnavailable("PROVIDER_UNREACHABLE") from None
        try:
            body = response.json()
        except ValueError:
            body = {}
        return response.status_code, body if isinstance(body, dict) else {}

    async def stored_point(self, *, account_id: str = "") -> Optional[dict[str, Any]]:
        log = self._log()
        if log is None:
            raise GmailDoorbellUnavailable("NO_STORE")
        hushh_id = (os.environ.get("HUSSH_ID") or "").strip()
        cursor, points, checkpoint = self._cursor, self._points, None
        if self._projection_log is not log:
            # Each call opens its own log, so in production this is every call. Start
            # from the sealed slot, never from the whole history (UAT: 328 s a call).
            checkpoint = pod_fold_checkpoint.FoldCheckpoint(
                log,
                key=pod_fold_checkpoint.GMAIL_WATCH_KEY,
                owner=getattr(log, "_owner_id", "") or "",
                hushh_id=hushh_id,
                max_bytes=_CHECKPOINT_MAX_BYTES,
                decode=lambda state, _cursor: _decode_points(state, hushh_id),
            )
            cursor, saved = await checkpoint.start()
            points = saved or {}
        latest_by_slot: dict[str, dict[str, Any]] = {}

        def visit(record: dict[str, Any]) -> None:
            payload = record.get("payload") or {}
            if record.get("kind") == WATCH_KIND and payload.get("hushh_id") == hushh_id:
                slot = str(payload.get("accountId") or "")
                if slot not in latest_by_slot:
                    latest_by_slot[slot] = dict(payload)

        # Only new verified records per invocation. State changes after the fold verifies.
        cursor = await log.fold_since(cursor, visit)
        points = {**points, **latest_by_slot}
        if checkpoint is not None:
            await checkpoint.save_if_due(cursor, lambda: points)
        self._cursor, self._points, self._projection_log = cursor, points, log
        self._point = points.get("")
        if account_id:
            if account_id in points:
                return dict(points[account_id])
            held = credentials.active_mail_account(account_id)
            default_point = points.get("")
            if (
                held is not None
                and default_point is not None
                and default_point.get("accountSubject") == held.account_subject
            ):
                return dict(default_point)
            return None
        return dict(points[""]) if points.get("") else None

    async def _store(
        self,
        history_id: int,
        email: str,
        *,
        expected_seq: int | None = None,
        expected_binding: dict[str, Any] | None = None,
        account_id: str = "",
        **extra: Any,
    ) -> None:
        # Pin the position the caller read its point at before anything here can yield.
        if expected_seq is None:
            expected_seq = self._cursor.seq if self._cursor else 0
        await self._require_authority()
        log = self._log()
        if log is None:
            raise GmailDoorbellUnavailable("NO_STORE")
        binding = await credentials.read_login(work_queue.current_binding, account_id)
        if expected_binding and any(expected_binding.get(k) != v for k, v in binding.items()):
            raise GmailDoorbellUnavailable("MAILBOX_CHANGED_REQUIRES_RECOVERY")
        payload: dict[str, Any] = {
            "hushh_id": (os.environ.get("HUSSH_ID") or "").strip(),
            "historyId": str(history_id),
            "emailAddress": email,
            **binding,
            "atMs": int(self._clock() * 1000),
            **({"accountId": account_id} if account_id else {}),
            **extra,
        }
        await credentials.read_login(work_queue.require_binding, payload, account_id)
        await log.append(
            WATCH_KIND,
            payload,
            expected_seq=expected_seq,
        )
        if await self.stored_point(account_id=account_id) != payload:
            raise GmailDoorbellUnavailable("WORK_CHANGED_RETRY")

    async def _profile(self, token: str) -> tuple[str, Optional[int]]:
        status, body = await self._call("GET", "/profile", token)
        if status != 200:
            raise GmailDoorbellUnavailable("PROFILE_UNAVAILABLE")
        email = str(body.get("emailAddress") or "").strip().lower()
        history = _history_id(body.get("historyId"))
        if not email or "@" not in email or history is None:
            raise GmailDoorbellUnavailable("PROFILE_UNAVAILABLE")
        return email, history

    async def _history_page(self, token: str, start: int, page: str = "") -> dict[str, Any]:
        return await history.read_page(self, token, start, page)

    @property
    def history_sequence(self) -> int:
        return self._cursor.seq if self._cursor else 0

    async def _advance(
        self,
        token: str,
        email: str,
        to: Optional[int],
        binding: dict[str, str],
        *,
        account_id: str = "",
    ) -> dict[str, Any]:
        return await history.advance(
            self, token, email, to, binding, tuple(_LISTENERS), account_id=account_id
        )

    @staticmethod
    def _watch_fields(point: dict[str, Any]) -> dict[str, Any]:
        return history.watch_fields(point)

    async def notification_status(self) -> dict[str, Any]:
        return await history.notification_status(self)

    async def get_receipt_sync_hint(self, account_id: str, credential_id: str) -> dict[str, Any]:
        """Content-free doorbell hint for one owner mailbox; zero email/message PII."""
        held = credentials.active_mail_account(account_id)
        if (
            held is None
            or held.credential_id != credential_id
            or held.status != credentials.STATUS_CONNECTED
        ):
            raise GmailDoorbellUnavailable("MAILBOX_CHANGED_REQUIRES_RECOVERY")
        try:
            point = await self.stored_point(account_id=account_id) or {}
        except GmailDoorbellUnavailable as exc:
            if str(exc) != "NO_STORE":
                raise
            point = {}
        return history.build_receipt_sync_hint(
            point, expected_subject=held.account_subject, now_ms=int(self._clock() * 1000)
        )

    async def queued_work(self, *, account_id: str = "") -> dict[str, Any] | None:
        """Private receipt used by the owner reader; never sent through the hub."""
        from copy import deepcopy

        point = await self.stored_point(account_id=account_id) or {}
        work = point.get("work")
        if not work or not work.get("messageIds"):
            return None
        await credentials.read_login(work_queue.require_binding, work, account_id)
        return deepcopy(work)

    async def reconcile_missing(
        self, delivery: dict, require_access: Callable, *, account_id: str = ""
    ) -> None:
        """An owner read may free IDs Google proves gone; no body or model read."""
        from urllib.parse import quote

        await require_access()
        await credentials.read_login(work_queue.require_binding, delivery, account_id)
        token = await self._token(account_id=account_id)
        gone: list[str] = []
        ids = delivery["messageIds"]
        offset = int(delivery.get("scanOffset") or 0) % len(ids)
        inspected = (ids[offset:] + ids[:offset])[:5]
        for message_id in inspected:
            await require_access()
            await credentials.read_login(work_queue.require_binding, delivery, account_id)
            status, _ = await self._call(
                "GET",
                "/messages/" + quote(message_id, safe=""),
                token,
                params={"format": "minimal", "fields": "id"},
            )
            if status == 404:
                gone.append(message_id)
            elif status != 200:
                raise GmailDoorbellUnavailable("PROVIDER_UNREACHABLE")
        await require_access()
        await self.acknowledge_read(
            delivery, tuple(gone), scan_advance=len(inspected), account_id=account_id
        )

    async def acknowledge_read(
        self,
        delivery: dict,
        returned: tuple[str, ...],
        *,
        scan_advance: int = 0,
        account_id: str = "",
    ) -> None:
        """Settle only this exact observed queue after a successful owner read."""
        async with self._lock:
            point = await self.stored_point(account_id=account_id) or {}
            observed_seq = self._cursor.seq if self._cursor else 0
            work = await credentials.read_login(
                work_queue.settle,
                point.get("work") or {},
                delivery,
                returned,
                account_id=account_id,
            )
            if work and scan_advance:
                work["scanOffset"] = (
                    int(work.get("scanOffset") or 0) + scan_advance - len(returned)
                ) % len(work["messageIds"])
            await self._store(
                int(point["historyId"]),
                point["emailAddress"],
                expected_seq=observed_seq,
                expected_binding=delivery,
                account_id=account_id,
                **{**self._watch_fields(point), "work": work},
                pending=point.get("pending", {}),
            )

    async def ring(self, message: dict[str, Any], *, account_id: str = "") -> dict[str, Any]:
        """One Gmail notification ``{emailAddress, historyId}``."""
        incoming = _history_id(message.get("historyId"))
        address = str(message.get("emailAddress") or "").strip().lower()
        if incoming is None or not address:
            return {"status": "ignored", "new": 0}
        async with self._lock:
            resolved_account_id = account_id
            if not resolved_account_id:
                for cred in credentials.mail_account_credentials():
                    if (
                        cred.status == credentials.STATUS_CONNECTED
                        and cred.account_id
                        and cred.account_email
                        and cred.account_email.strip().lower() == address
                    ):
                        resolved_account_id = cred.account_id
                        break
            binding = await credentials.read_login(work_queue.current_binding, resolved_account_id)
            token = await self._token(account_id=resolved_account_id)
            email, _current = await self._profile(token)
            if address != email:
                return {"status": "ignored", "new": 0}
            return await self._advance(
                token, email, incoming, binding, account_id=resolved_account_id
            )

    async def catch_up(self, *, account_id: str = "") -> dict[str, Any]:
        """Bounded startup or authenticated maintenance catch-up, on either cloud."""
        async with self._lock:
            binding = await credentials.read_login(work_queue.current_binding, account_id)
            token = await self._token(account_id=account_id)
            email, current = await self._profile(token)
            return await self._advance(token, email, current, binding, account_id=account_id)

    async def renew_watch(self, *, account_id: str = "") -> dict[str, Any]:
        """Re-arm Gmail on its OAuth-project topic; checkpoint on either owner cloud."""
        topic = mail_topic()
        if not topic:
            return {"status": "not_configured"}
        async with self._lock:
            binding = await credentials.read_login(work_queue.current_binding, account_id)
            token = await self._token(account_id=account_id)
            watch_payload, current_scope = history.watch_request_payload(topic)
            status, body = await self._call("POST", "/watch", token, json=watch_payload)
            if (
                status != 200
                or _history_id(body.get("historyId")) is None
                or _history_id(body.get("expiration")) is None
            ):
                raise GmailDoorbellUnavailable("WATCH_REFUSED")
            point = await self.stored_point(account_id=account_id)
            observed_seq = self._cursor.seq if self._cursor else 0
            await credentials.read_login(work_queue.require_binding, binding, account_id)
            # A different verified Google identity in a reused slot gets a fresh
            # baseline from its own successful watch. A ring cannot replace it.
            if point is None or point.get("accountSubject") != binding["accountSubject"]:
                email, _ = await self._profile(token)
                await credentials.read_login(work_queue.require_binding, binding, account_id)
                point = {"emailAddress": email, "historyId": body["historyId"]}
            # A confirmed watch may replace a grant for the same account. Drop obsolete
            # deliveries and restart unfinished history from its committed cursor.
            keep = work_queue.matches_grant(point, binding)
            await self._store(
                int(point["historyId"]),
                point["emailAddress"],
                expected_seq=observed_seq,
                expected_binding=binding,
                account_id=account_id,
                work=point.get("work", {}) if keep else {},
                pending=point.get("pending", {}) if keep else {},
                watchExpiresMs=str(body.get("expiration") or ""),
                watchRenewedMs=int(self._clock() * 1000),
                watchTopic=topic,
                watchConfigGeneration=os.getenv("POD_GMAIL_CONFIG_GENERATION", ""),
                watchScope=current_scope,
            )
            return {
                "status": "watching",
                "expiration": str(body.get("expiration") or ""),
                "watch_scope": current_scope,
            }

    async def renew_if_due(self, *, account_id: str | None = None) -> dict[str, Any]:
        """Daily maintenance calls this; no process-lifetime timer is required."""
        if not mail_topic():
            return {"status": "not_configured"}
        if account_id is not None:
            return await self._renew_one_if_due(account_id=account_id)
        slots = _connected_gmail_slots()
        if len(slots) == 1:
            return await self._renew_one_if_due(account_id=slots[0])
        any_watching = False
        first_error: Exception | None = None
        for slot in slots:
            try:
                outcome = await self._renew_one_if_due(account_id=slot)
                if outcome.get("status") == "watching":
                    any_watching = True
            except Exception as exc:  # noqa: BLE001 - continue renewing other connected accounts
                if first_error is None:
                    first_error = exc
        if first_error is not None:
            # Let maintenance continue to catch up every healthy account.
            return {"status": "watch_partial", "accounts": len(slots)}
        return {"status": "watching" if any_watching else "watch_current", "accounts": len(slots)}

    async def _renew_one_if_due(self, *, account_id: str = "") -> dict[str, Any]:
        point = await self.stored_point(account_id=account_id) or {}
        binding = await credentials.read_login(work_queue.current_binding, account_id)
        now = int(self._clock() * 1000)
        if (
            point.get("accountSubject") == binding["accountSubject"]
            and work_queue.matches_grant(point, binding)
            and point.get("watchTopic") == mail_topic()
            and point.get("watchConfigGeneration") == os.getenv("POD_GMAIL_CONFIG_GENERATION", "")
            and point.get("watchScope") == watch_scope()
            and now - int(point.get("watchRenewedMs") or 0) < 24 * 3600 * 1000
            and (_history_id(point.get("watchExpiresMs")) or 0) > now + 3600 * 1000
        ):
            return {"status": "watch_current"}
        return await self.renew_watch(account_id=account_id)

    async def renew_all_watches(self) -> dict[str, Any]:
        """Re-arm watches for every connected Gmail account on this pod."""
        if not mail_topic():
            return {"status": "not_configured"}
        slots = _connected_gmail_slots()
        if len(slots) == 1:
            return await self.renew_watch(account_id=slots[0])
        first_error: Exception | None = None
        for slot in slots:
            try:
                await self.renew_watch(account_id=slot)
            except Exception as exc:  # noqa: BLE001 - continue renewing other connected accounts
                if first_error is None:
                    first_error = exc
        if first_error is not None:
            raise first_error
        return {"status": "watching", "accounts": len(slots), "watch_scope": watch_scope()}

    async def catch_up_all(self) -> dict[str, Any]:
        """Run bounded durable catch-up across all connected Gmail accounts."""
        slots = _connected_gmail_slots()
        if len(slots) == 1:
            return await self.catch_up(account_id=slots[0])
        total_new = 0
        statuses: list[str] = []
        first_error: Exception | None = None
        for slot in slots:
            try:
                outcome = await self.catch_up(account_id=slot)
                total_new += int(outcome.get("new") or 0)
                statuses.append(str(outcome.get("status") or ""))
            except Exception as exc:  # noqa: BLE001 - continue catching up other connected accounts
                if first_error is None:
                    first_error = exc
        if first_error is not None:
            raise first_error
        if "pending" in statuses:
            status = "pending"
        elif "queued_for_owner_read" in statuses:
            status = "queued_for_owner_read"
        else:
            status = "duplicate"
        return {"status": status, "new": total_new, "accounts": len(slots)}


_DOORBELL: Optional[PodGmailDoorbell] = None


def pod_gmail_doorbell() -> PodGmailDoorbell:
    global _DOORBELL
    if _DOORBELL is None:
        _DOORBELL = PodGmailDoorbell()
    return _DOORBELL


def start_mail_poller() -> Optional["asyncio.Task[None]"]:
    """Compatibility entrypoint: direct provider push replaces warm polling."""
    return None


async def arm_watch_after_connect(*, account_id: str | None = None) -> None:
    """Call after a Gmail login is recorded: arm watches now rather than at 04:00 UTC."""
    from hushh_mcp.services.compute_backend import (  # noqa: PLC0415
        BACKEND_USER_AZURE,
        BACKEND_USER_GCP,
    )
    from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
        hosted_ace_runtime,
        owner_cloud_provider,
    )

    if (
        owner_cloud_provider() not in (BACKEND_USER_GCP, BACKEND_USER_AZURE)
        and not hosted_ace_runtime()
    ):
        return
    try:
        bell = pod_gmail_doorbell()
        if account_id is not None:
            await bell.renew_watch(account_id=account_id)
        else:
            await bell.renew_all_watches()
    except Exception as exc:  # noqa: BLE001 - the daily renewal retries
        logger.warning("pod_gmail_doorbell.arm_failed reason=%s", type(exc).__name__)


def decode_push(body: Any) -> Optional[Any]:
    """A Pub/Sub push body's message: ``RENEW_WATCH``, a notification dict, or None."""
    import base64  # noqa: PLC0415

    message = body.get("message") if isinstance(body, dict) else None
    data = message.get("data") if isinstance(message, dict) else None
    if not isinstance(data, str) or len(data) > 8192:
        return None
    try:
        text = base64.b64decode(data, validate=True).decode("utf-8").strip()
    except (ValueError, UnicodeDecodeError):
        return None
    if text == RENEW_WATCH:
        return RENEW_WATCH
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


__all__ = [
    "RENEW_WATCH",
    "WATCH_KIND",
    "GmailDoorbellUnavailable",
    "PodGmailDoorbell",
    "arm_watch_after_connect",
    "decode_push",
    "mail_topic",
    "on_new_mail",
    "pod_gmail_doorbell",
    "start_mail_poller",
    "watch_all_mail_enabled",
    "watch_scope",
]
