"""Reviewed Gmail mailbox changes: archive, labels, read state and trash.

The Calendar proposal pattern, applied to Gmail. ``propose`` resolves the exact
messages under the owner's read grant and stores a short-lived proposal that
holds message IDs only. Nothing changes in Gmail until ``execute`` runs from the
owner's confirmation control, with the incrementally granted ``gmail.modify``
scope. Trash moves messages to Gmail's Trash (recoverable for 30 days); this
service has no permanent-delete path.
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
from collections.abc import Sequence
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, get_args

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from db.db_client import get_db
from hushh_mcp.services.gmail_mailbox_selected_proposal import SelectedMailboxProposalMixin
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataReader, RequireAccess
from hushh_mcp.services.gmail_receipts_service import (
    GmailApiError,
    GmailReceiptsService,
    get_gmail_receipts_service,
)
from hushh_mcp.services.google_provider_errors import RETRYABLE_403_REASONS
from hushh_mcp.services.pod_connector_credentials import read_login

MailboxAction = Literal["archive", "add_label", "remove_label", "mark_read", "mark_unread", "trash"]
logger = logging.getLogger(__name__)
MAILBOX_ACTIONS: frozenset[str] = frozenset(get_args(MailboxAction))
LABEL_ACTIONS = frozenset({"add_label", "remove_label"})
_BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
_TTL = timedelta(minutes=10)
_TRASH_TIMEOUT_SECONDS = 20
# (addLabelIds, removeLabelIds) for the actions whose labels are fixed.
_FIXED_LABEL_CHANGES: dict[str, tuple[list[str], list[str]]] = {
    "archive": ([], ["INBOX"]),
    "mark_read": ([], ["UNREAD"]),
    "mark_unread": (["UNREAD"], []),
}


def label_changes(action: str, label_id: str | None) -> tuple[list[str], list[str]]:
    """``(added, removed)`` labels for one reviewed change. Trash is its own Gmail call."""
    if action not in LABEL_ACTIONS:
        return _FIXED_LABEL_CHANGES[action]
    if label_id == "SPAM":
        return (["SPAM"], ["INBOX"]) if action == "add_label" else (["INBOX"], ["SPAM"])
    named = [str(label_id)]
    return (named, []) if action == "add_label" else ([], named)


def _error(code: str, message: str, status_code: int = 409) -> GmailApiError:
    return GmailApiError(message, status_code=status_code, code=code)


class GmailMailboxActions(SelectedMailboxProposalMixin):
    def __init__(
        self,
        *,
        gmail: GmailReceiptsService | None = None,
        db: Any | None = None,
        reader_factory: Any = GmailMetadataReader,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._gmail = gmail or get_gmail_receipts_service()
        self._db = db
        self._reader_factory = reader_factory
        self._transport = transport

    @property
    def db(self) -> Any:
        if self._db is None:
            self._db = get_db()
        return self._db

    async def _sql(self, sql: str, params: dict[str, Any]) -> Any:
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    async def _purge(self, *, user_id: str) -> None:
        """A confirmation hand-off, not an audit log: drop used and stale rows."""
        await self._sql(
            """DELETE FROM gmail_mailbox_action_proposals
               WHERE user_id = :user_id
                 AND (expires_at <= NOW() OR status IN ('executed', 'failed'))""",
            {"user_id": user_id},
        )

    async def assert_modify_ready(self, *, user_id: str) -> None:
        """Check the grant without a token refresh, before any provider work."""
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
        if not row or self._gmail._derive_connection_state(row) != "connected":
            raise _error("GMAIL_NOT_CONNECTED", "Connect Gmail first.")
        if not await read_login(self._gmail.modify_permission_granted, row):
            raise _error(
                "GMAIL_MODIFY_PERMISSION_REQUIRED", "Allow Gmail changes before organizing mail."
            )

    async def propose(
        self,
        *,
        user_id: str,
        action: str,
        query: str,
        mailbox: str,
        limit: int,
        label: str,
        require_access: RequireAccess,
        message_ids: Sequence[str] | None = None,
        expect_account: str | None = None,
        spare: bool = False,
        followups: Sequence[Any] | None = None,
        all_followups: bool = False,
    ) -> dict[str, Any]:
        if action not in MAILBOX_ACTIONS or (action in LABEL_ACTIONS) != bool(label.strip()):
            raise _error("GMAIL_MAILBOX_INVALID", "Choose one mailbox change.", 422)
        if spare:
            # Only the owner's own agent holds what is still open, so no email is picked here.
            return {"status": "followups_unchecked"}
        await self._purge(user_id=user_id)
        await self.assert_modify_ready(user_id=user_id)
        if action == "archive" and not (message_ids or query.strip()):
            raise _error("GMAIL_MAILBOX_INVALID", "Choose the messages to archive first.", 422)
        target_mailbox = "inbox" if action == "archive" else mailbox
        label_name = label.strip() if action in LABEL_ACTIONS else None
        if message_ids:
            reader = self._reader_factory(
                gmail=self._gmail,
                user_id=user_id,
                require_access=require_access,
                transport=self._transport,
                expect_account=expect_account,
            )
            targets = await reader.resolve_targets_by_ids(
                message_ids,
                mailbox=target_mailbox,
                label_name=label_name,
            )
        else:
            # Archiving removes the Inbox label, so its targets are Inbox messages.
            arguments: dict[str, Any] = {
                "limit": limit,
                "mailbox": target_mailbox,
            }
            if query.strip():
                arguments["query"] = query.strip()
            reader = self._reader_factory(
                gmail=self._gmail,
                user_id=user_id,
                require_access=require_access,
                transport=self._transport,
            )
            targets = await reader.resolve_targets(arguments, label_name=label_name)
        if not targets.message_ids:
            return {"status": "no_match", "preview": targets.preview}
        proposal_id, expires_at = await self._issue(
            user_id, action, targets.account, targets.message_ids, targets.label_id, _TTL
        )
        return {
            "status": "confirmation_required",
            "proposal_id": proposal_id,
            "action": action,
            "expires_at": expires_at.isoformat(),
            "preview": targets.preview,
        }

    async def _issue(
        self,
        user_id: str,
        action: str,
        account: str,
        message_ids: Sequence[str],
        label_id: str | None,
        ttl: timedelta,
    ) -> tuple[str, datetime]:
        proposal_id = f"gmod_{secrets.token_urlsafe(24)}"
        expires_at = datetime.now(UTC) + ttl
        await self._sql(
            """INSERT INTO gmail_mailbox_action_proposals
               (proposal_id, user_id, google_sub, action, message_ids, label_id, expires_at)
               VALUES (:proposal_id, :user_id, :google_sub, :action,
                       CAST(:message_ids AS jsonb), :label_id, :expires_at)""",
            {
                "proposal_id": proposal_id,
                "user_id": user_id,
                "google_sub": account,
                "action": action,
                "message_ids": json.dumps(list(message_ids)),
                "label_id": label_id,
                "expires_at": expires_at,
            },
        )
        return proposal_id, expires_at

    async def _restore_proposal(
        self, user_id: str, proposal: dict[str, Any], message_ids: list[str]
    ) -> dict[str, Any] | None:
        undo_id, expires = await self._issue(
            user_id,
            "add_label",
            proposal["google_sub"],
            message_ids,
            "INBOX",
            timedelta(seconds=120),
        )
        return {"proposal_id": undo_id, "expires_at": expires.isoformat()}

    async def _reserve_archive_undo(
        self, user_id: str, proposal: dict[str, Any], message_ids: list[str]
    ) -> dict[str, Any] | None:
        """Require a durable inverse before Gmail writes. Its opaque ID stays
        private until every reviewed change is confirmed. Unused IDs expire.
        """
        if proposal.get("action") != "archive" and not proposal.get("before"):
            return None
        if not 1 <= len(message_ids) <= 25 or len(set(message_ids)) != len(message_ids):
            raise _error("GMAIL_MAILBOX_INVALID", "Review the exact messages to change.", 422)
        try:
            return await self._restore_proposal(user_id, proposal, message_ids)
        except Exception:
            raise _error(
                "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
                "I couldn't prepare Undo. No emails were changed.",
                409,
            ) from None

    @staticmethod
    def _with_archive_undo(
        result: dict[str, Any], message_ids: list[str], inverse: dict[str, Any] | None
    ) -> dict[str, Any]:
        if (
            result.get("status") != "executed"
            or result.get("count") != len(message_ids)
            or inverse is None
        ):
            return result
        return {**result, "undo": inverse}

    async def execute(self, *, user_id: str, proposal_id: str) -> dict[str, Any]:
        await self._purge(user_id=user_id)
        claim = await self._sql(
            """UPDATE gmail_mailbox_action_proposals SET status = 'executing'
               WHERE proposal_id = :proposal_id AND user_id = :user_id
                 AND status = 'pending' AND expires_at > NOW()
               RETURNING action, message_ids, label_id, google_sub""",
            {"proposal_id": proposal_id, "user_id": user_id},
        )
        if not claim.data:
            raise _error(
                "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
                "That mailbox change is no longer available. Check Gmail before preparing another change.",
            )
        proposal = claim.data[0]
        raw_ids = proposal["message_ids"]
        message_ids = raw_ids if isinstance(raw_ids, list) else json.loads(raw_ids)
        try:
            row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
            # The IDs were resolved in one mailbox; never apply them to another.
            if not row or row.get("google_sub") != proposal["google_sub"]:
                raise _error(
                    "GMAIL_MAILBOX_CONNECTION_CHANGED",
                    "Your Gmail connection changed. Ask again to review this change.",
                )
            token = await self._gmail.get_modify_access_token(
                user_id=user_id, expected_google_sub=proposal["google_sub"]
            )
            inverse = await self._reserve_archive_undo(user_id, proposal, message_ids)
            outcome = await self._apply(
                token, proposal["action"], [str(i) for i in message_ids], proposal["label_id"]
            )
        except httpx.TransportError:
            with suppress(Exception):
                await self._mark_failed(user_id, proposal_id)
            raise _unknown_outcome() from None
        except Exception:
            # Preserve the original provider/authority error if the status write
            # also fails. The already-claimed row cannot execute a second time.
            with suppress(Exception):
                await self._mark_failed(user_id, proposal_id)
            raise
        if outcome["status"] != "executed":
            # The executing claim is intentionally retained: a provider POST
            # may have succeeded, so this exact review must never be replayed.
            return {"action": proposal["action"], "total": len(message_ids), **outcome}
        # A receipt/cleanup outage must not turn provider success into a
        # retryable write. The consumed proposal remains unavailable until TTL.
        try:
            await self._sql(
                """UPDATE gmail_mailbox_action_proposals SET status = 'executed'
                   WHERE proposal_id = :proposal_id AND user_id = :user_id
                     AND status = 'executing'""",
                {"proposal_id": proposal_id, "user_id": user_id},
            )
            await self._sql(
                """DELETE FROM gmail_mailbox_action_proposals
                   WHERE proposal_id = :proposal_id AND user_id = :user_id""",
                {"proposal_id": proposal_id, "user_id": user_id},
            )
        except Exception:
            logger.warning("gmail_mailbox.completed_receipt_cleanup_pending")
        return self._with_archive_undo(
            {"status": "executed", "action": proposal["action"], "count": len(message_ids)},
            message_ids,
            inverse,
        )

    async def untrash(
        self, *, user_id: str, message_ids: Sequence[str], account: str
    ) -> dict[str, Any]:
        """Take emails the owner just confirmed out of Trash, in the mailbox they were read from."""
        token = await self._gmail.get_modify_access_token(
            user_id=user_id, expected_google_sub=account
        )
        outcome = await self._apply(token, "untrash", list(message_ids), None)
        return {"total": len(message_ids), **outcome}

    async def _mark_failed(self, user_id: str, proposal_id: str) -> None:
        await self._sql(
            """UPDATE gmail_mailbox_action_proposals SET status = 'failed'
               WHERE proposal_id = :proposal_id AND user_id = :user_id""",
            {"proposal_id": proposal_id, "user_id": user_id},
        )

    async def _apply(
        self, token: str, action: str, message_ids: list[str], label_id: str | None
    ) -> dict[str, Any]:
        headers = {"Authorization": f"Bearer {token}"}
        async with httpx.AsyncClient(
            transport=self._transport, timeout=15, follow_redirects=False
        ) as client:
            # HTTPX spans would otherwise record message IDs from the URL.
            with suppress_instrumentation():
                if action in {"trash", "untrash"}:
                    # Gmail has no batch Trash endpoint. Bound fanout and the
                    # whole operation: each result is recorded separately, and
                    # a timed-out POST is unknown even if the local task stopped.
                    semaphore = asyncio.Semaphore(4)

                    async def trash(message_id: str) -> tuple[str, GmailApiError | None]:
                        async with semaphore:
                            try:
                                response = await client.post(
                                    f"{_BASE}/messages/{message_id}/{action}", headers=headers
                                )
                                _check(response)
                                return "confirmed", None
                            except GmailApiError as exc:
                                return ("unknown" if exc.status_code >= 500 else "rejected"), exc
                            except Exception as exc:
                                logger.warning(
                                    "gmail_mailbox_trash_unconfirmed error=%s", type(exc).__name__
                                )
                                return "unknown", None

                    tasks = [asyncio.create_task(trash(message_id)) for message_id in message_ids]
                    try:
                        await asyncio.wait_for(
                            asyncio.gather(*tasks), timeout=_TRASH_TIMEOUT_SECONDS
                        )
                    except TimeoutError:
                        await asyncio.gather(*tasks, return_exceptions=True)
                    outcomes = [
                        task.result() if task.done() and not task.cancelled() else ("unknown", None)
                        for task in tasks
                    ]
                    confirmed = sum(state == "confirmed" for state, _ in outcomes)
                    if confirmed == len(message_ids):
                        return {"status": "executed", "count": confirmed}
                    if any(state == "unknown" for state, _ in outcomes):
                        return {"status": "outcome_unknown", "count": confirmed}
                    if confirmed:
                        return {"status": "partially_executed", "count": confirmed}
                    rejection = next(error for _, error in outcomes if error is not None)
                    raise rejection
                add, remove = label_changes(action, label_id)
                return await self._relabel(client, headers, message_ids, add, remove)

    @staticmethod
    async def _relabel(
        client: httpx.AsyncClient,
        headers: dict[str, str],
        message_ids: list[str],
        add: list[str],
        remove: list[str],
    ) -> dict[str, Any]:
        try:
            response = await client.post(
                f"{_BASE}/messages/batchModify",
                headers=headers,
                json={"ids": message_ids, "addLabelIds": add, "removeLabelIds": remove},
            )
            _check(response)
        except GmailApiError as exc:
            if exc.status_code < 500:
                raise
            return {"status": "outcome_unknown", "count": 0}
        except httpx.RequestError:
            return {"status": "outcome_unknown", "count": 0}
        return {"status": "executed", "count": len(message_ids)}


def gmail_busy(response: httpx.Response) -> bool:
    """Whether Gmail refused only because this mailbox was asked too often. Nothing was changed."""
    if response.status_code != 403:
        return response.status_code == 429
    try:
        reasons = {row["reason"] for row in response.json()["error"]["errors"]}
    except (ValueError, KeyError, TypeError):
        return False
    return bool(reasons) and reasons <= RETRYABLE_403_REASONS


def busy_error() -> GmailApiError:
    return _error("GMAIL_BUSY", "Gmail is busy. Nothing was changed. Try again in a minute.")


def _check(response: httpx.Response) -> None:
    """Authored errors only; provider bodies never leave this module."""
    if response.status_code in {200, 204}:
        return
    if response.status_code == 401:
        raise _error("GMAIL_RECONNECT_REQUIRED", "Reconnect Gmail to continue.")
    if gmail_busy(response):
        raise busy_error()
    if response.status_code == 403:
        raise _error(
            "GMAIL_MODIFY_PERMISSION_REQUIRED", "Allow Gmail changes before organizing mail."
        )
    if response.status_code in {400, 404}:
        raise _error(
            "GMAIL_MAILBOX_SOURCE_CHANGED",
            "Some of those messages changed in Gmail. Ask again to review the change.",
        )
    raise _unknown_outcome()


def _unknown_outcome() -> GmailApiError:
    return _error(
        "GMAIL_MAILBOX_OUTCOME_UNKNOWN",
        "Gmail may have applied some or all of this change. Check Gmail before preparing another change.",
        502,
    )


_service: GmailMailboxActions | None = None


def get_gmail_mailbox_actions() -> GmailMailboxActions:
    """The hub's actions; inside an owner-cloud agent, the agent's own (``pod_gmail_mailbox``)."""
    from hushh_mcp.services.pod_gmail_mailbox import pod_mailbox_actions

    pod = pod_mailbox_actions()
    if pod is not None:
        return pod
    global _service
    if _service is None:
        _service = GmailMailboxActions()
    return _service
