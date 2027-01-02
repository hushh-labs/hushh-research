"""Direct Gmail REST API v1 tools for One's authenticated typed chat.

Mirrors the Calendar REST pattern (``hushh_mcp/agents/calendar/tools.py``):
typed ADK ``FunctionTool``s on ``agent_one`` so connected Mail turns run in
2 LLM calls with full chat history, ``Soul.md`` entity grounding, parallel
multi-query REST recall, transient in-RAM ``multilingual-e5-small`` re-ranking,
and zero plaintext inbox storage.

Credentials stay inside ``GmailReceiptsService``; provider message/thread IDs
stay in server-owned ``STATE_MAIL_READ_OFFER``; replies seal their routing
headers via ``gmail_reply_source_service`` so untrusted mail text can never
redirect a recipient.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
from collections import Counter
from datetime import datetime, timezone
from typing import Any

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.adk_bridge.contract import SpecialistReadResult, SpecialistReadSource
from hushh_mcp.agents.email.mail_rows import with_mail_rows
from hushh_mcp.services import gmail_reply_source_service as reply_source_service
from hushh_mcp.services.email_delegated_read import (
    _ERRORS as _READ_ERRORS,
)
from hushh_mcp.services.email_delegated_read import (
    _epoch_date_terms,
    _owner_zone,
    current_mail_read_offer,
    make_mail_read_offer,
)
from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
from hushh_mcp.services.gmail_metadata_reader import (
    MAIL_READ_ERROR_CODES,
    MAX_BODY_MESSAGES,
    MAX_HYBRID_LIMIT,
    GmailMetadataError,
    GmailMetadataReader,
    Mailbox,
    asks_for_files,
)
from hushh_mcp.services.gmail_receipt_scanner import (
    aggregate_receipt_scan,
    collapse_duplicate_deliveries,
    extract_receipt_record,
)
from hushh_mcp.services.gmail_receipts_service import (
    GmailApiError,
    GmailReceiptsService,
    get_gmail_receipts_service,
)
from hushh_mcp.services.gmail_sensitive_content import (
    normalize_sensitive_masking,
    redact_sensitive_mail_items,
)
from hushh_mcp.services.mail_search_pages import MORE_MAIL_NOTE, search_place
from hushh_mcp.services.owner_time import (
    ScheduleTimeError,
    format_schedule_echo,
    resolve_send_at,
)

logger = logging.getLogger(__name__)

_STATE_CONVERSATION_ID = "hussh:conversation_id"
_STATE_TIMEZONE = "hussh:timezone"
_STATE_MAIL_READ_OFFER = "hussh:mail_read_offer"
_STATE_REPLY_DRAFT_BINDING = "hussh:mail_reply_draft_binding"
_STATE_PENDING_DIRECTIVE = "hussh:pending_directive"

_ISO_DATE_RE = re.compile(r"^\d{4}[/-]\d{1,2}[/-]\d{1,2}$")
_VALID_MAILBOXES = frozenset({"inbox", "sent", "anywhere"})
_CLEAR_OFFER_STATUSES = frozenset(
    {"connect_required", "reconnect_required", "connection_changed", "source_changed"}
)
_HARD_NEEDS_REPLY_ERROR_CODES = frozenset(
    {
        "connect_required",
        "reconnect_required",
        "connection_changed",
        "permission_denied",
        "quota_exceeded",
        "domain_policy",
        "retryable",
        "invalid_argument",
    }
)
_RECEIPT_COLUMNS = {
    "source_ref": "source_ref",
    "kind": "type",
    "merchant": "from",
    "subject": "subject",
    "date_local": "date",
    "amount": "amount",
    "currency": "currency",
    "payment_method": "paid with",
    "due_date": "due",
    "tax_amount": "tax",
    "attachments": "attachments",
    "amount_candidates": "possible amounts",
    "account_email": "mailbox",
    "snippet": "snippet",
}
_RECEIPT_TYPES = {
    "paid_receipt": "Paid",
    "refund": "Refund",
    "pending_invoice": "Unpaid",
    "inward_credit": "Money received",
    "card_payment": "Card payment",
    "statement": "Statement",
    "order_update": "Order update",
}
_RECEIPTS_NOT_ALL_READ_NOTE = (
    "Not every matching email was read, so these totals and counts may be too low. Say that, and "
    "never give a count of 0 as none."
)
_NOTHING_WAITING_NOTE = (
    "Checked up to 25 recent inbox conversations per mailbox, from the last 30 days, without "
    "Gmail's Promotions, Social, Updates and Forums. In none of them is a person's message the "
    "latest. Say that much, not that nothing is pending."
)
_NEEDS_REPLY_FALLBACK_NOTE = (
    "Checked recent inbox messages for emails likely waiting on your reply; "
    "open a thread to confirm whether you have already responded."
)


def _classify_gmail_api_error(exc: GmailApiError) -> str:
    if exc.code == "GMAIL_NOT_CONNECTED":
        return "connect_required"
    if exc.code in {"GMAIL_READ_PERMISSION_REQUIRED", "GMAIL_REAUTH_REQUIRED"}:
        return "reconnect_required"
    if exc.status_code in {401, 403}:
        return "reconnect_required"
    if exc.status_code in {429, 500, 502, 503, 504} or exc.code == "GMAIL_PROVIDER_RETRYABLE":
        return "retryable"
    if exc.status_code == 409:
        return "connection_changed"
    return "internal_error"


def _classify_mail_exception(exc: BaseException) -> str:
    if isinstance(exc, GmailMetadataError):
        return exc.code
    if isinstance(exc, GmailApiError):
        return _classify_gmail_api_error(exc)
    return "internal_error"


def _preferred_failure_code(codes: list[str]) -> str:
    cleaned = [c for c in codes if c]
    if not cleaned:
        return "internal_error"
    for preferred in (
        "retryable",
        "quota_exceeded",
        "domain_policy",
        "reconnect_required",
        "connect_required",
        "connection_changed",
        "permission_denied",
        "internal_error",
    ):
        if preferred in cleaned:
            return preferred
    return cleaned[0]


async def _admitted_owner(tool_context: ToolContext) -> tuple[str, str] | None:
    from hushh_mcp.one_adk.workspace_mcp_tools import _owner

    user_id = await _owner(tool_context, "gmail")
    if user_id is None:
        return None
    conversation_id = str(tool_context.state.get(_STATE_CONVERSATION_ID) or "").strip() or "chat"
    return user_id, conversation_id


def _make_require_access(tool_context: ToolContext, user_id: str):
    async def require_access() -> None:
        from hushh_mcp.one_adk.workspace_mcp_tools import _owner

        if await _owner(tool_context, "gmail") != user_id:
            raise PermissionError("Mail owner authority is unavailable")

    return require_access


def _normalize_mailbox(raw: str, *, default: Mailbox = "anywhere") -> Mailbox:
    cleaned = str(raw or "").strip().lower()
    if cleaned in _VALID_MAILBOXES:
        return cleaned  # type: ignore[return-value]
    return default


def _pin_query(
    query: str,
    *,
    zone_name: str,
    after_date: str = "",
    before_date: str = "",
) -> str:
    """Apply owner-timezone epoch pinning so Gmail's PST default never skews local dates."""
    zone = _owner_zone(zone_name)
    parts: list[str] = []
    base = " ".join(str(query or "").split()).strip()
    if base:
        parts.append(base)
    cleaned_after = str(after_date or "").strip()
    if cleaned_after and _ISO_DATE_RE.fullmatch(cleaned_after):
        if "after:" not in base.lower() and "newer:" not in base.lower():
            parts.append(f"after:{cleaned_after.replace('-', '/')}")
    cleaned_before = str(before_date or "").strip()
    if cleaned_before and _ISO_DATE_RE.fullmatch(cleaned_before):
        if "before:" not in base.lower() and "older:" not in base.lower():
            parts.append(f"before:{cleaned_before.replace('-', '/')}")
    combined = " ".join(parts).strip()
    if not combined:
        return ""
    return _epoch_date_terms(combined, zone)


def _build_structured(
    *,
    status: str,
    items: list[dict[str, Any]],
    truncated: bool,
    metadata_only: bool,
) -> dict[str, Any]:
    sources: list[SpecialistReadSource] = []
    # Browser parseConnectorReadReceipt strictly enforces constant label="Mail"
    # and kind matching metadata_only across all structured sources; rich live
    # sender/subject metadata travels separately in live_sources (never durable).
    source_kind = "metadata" if metadata_only else "message"
    for item in items[:25]:
        ref = str(item.get("source_ref") or "").strip()
        if not ref:
            continue
        sources.append(
            SpecialistReadSource(
                source_ref=ref,
                label="Mail",
                kind=source_kind,
            )
        )
    mapped_status = status if status in MAIL_READ_ERROR_CODES or status == "ok" else "unavailable"
    return SpecialistReadResult(
        connector="mail",
        status=mapped_status,  # type: ignore[arg-type]
        sources=sources,
        truncated=bool(truncated),
        metadata_only=bool(metadata_only),
    ).model_dump(mode="json")


def _format_byte_size(size_bytes: Any) -> str:
    if not isinstance(size_bytes, int) or isinstance(size_bytes, bool) or size_bytes < 0:
        return "unknown size"
    if size_bytes < 1024:
        return f"{size_bytes} B"
    if size_bytes < 1024 * 1024:
        return f"{max(1, round(size_bytes / 1024))} KB"
    return f"{size_bytes / (1024 * 1024):.1f} MB"


async def _ensure_pod_mail_credentials_loaded() -> None:
    """Self-heal cold pod credential caches before reading Gmail."""
    try:
        from hushh_mcp.runtime_settings import pod_mode
        from hushh_mcp.services import pod_connector_credentials as pod_store

        if pod_mode():
            await pod_store.ensure_loaded()
    except Exception:  # noqa: BLE001 - safe no-op outside pod runtime
        pass


def _mark_attachments(items: list[dict[str, Any]], *, all_have_files: bool) -> str | None:
    """Say which emails were looked at for files, so one that was not is never counted as none."""
    unchecked = 0
    for item in items:
        if "body" in item:
            item.setdefault("attachments", [])
        elif all_have_files:
            item["has_attachment"] = True
        elif not item.get("attachments"):
            unchecked += 1
    if not unchecked:
        return None
    return (
        f"{unchecked} of these emails were not checked for attachments: the ones without an "
        "attachments list. If the owner asks about attachments, search again with has:attachment, "
        "or say they were not checked. Never say they have none."
    )


def _live_source_cards(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Bounded display metadata for the live turn's ConnectorReadReceipt UI.

    Durable session projection (``redacted_read_receipt``) drops this field
    before encrypting ``one_adk_sessions`` so provider metadata stays live-only.
    """
    cards: list[dict[str, Any]] = []
    for ordinal, item in enumerate(items[:15], 1):
        account_email = str(item.get("account_email") or "").strip()[:120]
        raw_snippet = str(item.get("snippet") or "").strip()
        if not raw_snippet and isinstance(item.get("body"), str):
            raw_snippet = " ".join(str(item.get("body") or "").split())[:220]
        snippet = raw_snippet[:240]
        received_local = str(item.get("received_at_local") or "").strip()[:80]
        gmail_link = str(item.get("gmail_web_link") or "").strip()[:512]
        raw_links = item.get("extracted_links")
        extracted_links = (
            [
                {
                    "text": str(entry.get("text") or "")[:120],
                    "url": str(entry.get("url") or "")[:512],
                }
                for entry in raw_links[:4]
                if isinstance(entry, dict) and entry.get("url")
            ]
            if isinstance(raw_links, list)
            else []
        )
        cards.append(
            {
                "ordinal": ordinal,
                "source_ref": str(item.get("source_ref") or f"mail:{ordinal}"),
                "sender": str(item.get("sender") or "Unknown sender")[:120],
                "subject": str(item.get("subject") or "(no subject)")[:180],
                "received_at": item.get("received_at"),
                **({"received_at_local": received_local} if received_local else {}),
                **({"snippet": snippet} if snippet else {}),
                "unread": bool(item.get("unread", False)),
                "has_body": "body" in item,
                "attachments": list(item.get("attachments") or [])[:4],
                **({"gmail_web_link": gmail_link} if gmail_link else {}),
                **({"extracted_links": extracted_links} if extracted_links else {}),
                **({"account_email": account_email} if account_email else {}),
            }
        )
    return cards


async def _with_mail_rows(
    payload: dict[str, Any], tool_context: ToolContext, *, user_id: str, conversation_id: str
) -> dict[str, Any]:
    return await with_mail_rows(
        payload,
        owner=user_id,
        offer=current_mail_read_offer(
            tool_context.state.get(_STATE_MAIL_READ_OFFER),
            owner_id=user_id,
            conversation_id=conversation_id,
        ),
        service=get_gmail_receipts_service(),
        require_access=_make_require_access(tool_context, user_id),
    )


def _remember_mail_offer(
    tool_context: ToolContext,
    *,
    reader: GmailMetadataReader,
    owner_id: str,
    conversation_id: str,
    mailbox: Mailbox,
    selected_ordinal: int | None = None,
    message_ids: list[str] | None = None,
    thread_ids: list[str] | None = None,
    ordinal_accounts: list[str] | None = None,
    account_override: str | None = None,
    search: dict[str, Any] | None = None,
) -> None:
    msg_ids = list(message_ids) if message_ids is not None else list(reader.offered_message_ids())
    t_ids = list(thread_ids) if thread_ids is not None else list(reader.offered_thread_ids())
    account_label = str(account_override or reader.account or "").strip()
    if not msg_ids or not account_label:
        return
    raw_offer: dict[str, Any] = {
        "account": account_label,
        "mailbox": mailbox,
        "message_ids": msg_ids[:25],
        "selected_ordinal": selected_ordinal,
        "search": search,
    }
    if t_ids and len(t_ids) >= len(msg_ids[:25]):
        raw_offer["thread_ids"] = t_ids[: len(msg_ids[:25])]
    if ordinal_accounts and len(ordinal_accounts) >= len(msg_ids[:25]):
        raw_offer["ordinal_accounts"] = ordinal_accounts[: len(msg_ids[:25])]
    offer = make_mail_read_offer(raw_offer, owner_id=owner_id, conversation_id=conversation_id)
    if offer is not None:
        tool_context.state[_STATE_MAIL_READ_OFFER] = offer


def _keep_mail_offer(
    tool_context: ToolContext, offer: Any, opened: list[int], added: list[tuple[int, str, str]]
) -> None:
    """Opening an email keeps the list it came from, so the other numbers still name theirs.

    ``added`` are the further messages of an opened conversation: the row it was opened by, the
    message and its conversation. They are numbered after the list.
    """
    raw = offer.model_dump(mode="json", exclude={"created_at_ms"})
    for ordinal, message, thread in added[: 50 - len(offer.message_ids)]:
        raw["message_ids"].append(message)
        if raw["thread_ids"]:
            raw["thread_ids"].append(thread)
        for name in ("ordinal_accounts", "ordinal_connections", "brief_states"):
            if raw[name]:
                raw[name].append(raw[name][ordinal - 1])
    raw["selected_ordinal"] = opened[0] if len(opened) == 1 else None
    kept = make_mail_read_offer(raw, owner_id=offer.owner_id, conversation_id=offer.conversation_id)
    if kept is not None:
        tool_context.state[_STATE_MAIL_READ_OFFER] = kept


def _emit_gmail_read_connect_directive(
    tool_context: ToolContext,
    *,
    is_reauth: bool = False,
    account_email: str | None = None,
) -> None:
    if (
        tool_context.state.get("temp:one_execution_surface") == "typed_chat"
        and "hussh:pending_directive:gmail_mailbox" not in tool_context.state
    ):
        cleaned_email = str(account_email or "").strip()
        if is_reauth and cleaned_email:
            summary = f"Reconnect {cleaned_email} to check that mailbox."
        elif is_reauth:
            summary = "Reconnect Gmail to check your inbox."
        else:
            summary = "Connect Gmail to check your inbox."
        payload: dict[str, Any] = {
            "type": "gmail.connect",
            "purpose": "read",
            "summary": summary,
            "confirmLabel": "Reconnect Gmail" if is_reauth else "Connect Gmail",
        }
        if is_reauth and cleaned_email:
            payload["accountEmail"] = cleaned_email
        tool_context.state["hussh:pending_directive:gmail_mailbox"] = {
            "kind": "action",
            "delegateAgentId": "agent_email",
            "payload": payload,
        }


class _AdditionalHubGmailAccount(GmailReceiptsService):
    """Read-only Gmail adapter over an additional Google account grant (`gmail_read_enabled`)."""

    def __init__(self, *, account_id: str, account_email: str, scope_csv: str) -> None:
        super().__init__()
        self._account_id = account_id
        self._account_email = account_email
        self._scope_csv = scope_csv

    def is_configured(self) -> bool:
        return True

    def _fetch_connection_row(self, *, user_id: str) -> dict[str, Any] | None:
        del user_id
        return {
            "status": "connected",
            "revoked": False,
            "google_sub": f"additional:{self._account_id}",
            "google_email": self._account_email,
            "scope_csv": self._scope_csv or "https://www.googleapis.com/auth/gmail.readonly",
            "credential_id": f"additional:{self._account_id}",
            "generation": 1,
        }

    @staticmethod
    def _refresh_observation(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "observed_credential_id": row.get("credential_id"),
            "observed_generation": "g1",
        }

    async def _ensure_access_token(
        self, *, user_id: str, force_refresh: bool = False
    ) -> tuple[str, dict[str, Any]]:
        from hushh_mcp.services.google_connection_service import (
            GoogleConnectionError,
            get_google_connection_service,
        )

        row = self._fetch_connection_row(user_id=user_id)
        if row is None:
            raise GmailMetadataError("connect_required")
        try:
            token = await get_google_connection_service().access_token(
                user_id=user_id,
                service="gmail",
                access_level="read",
                account_id=self._account_id,
                force_refresh=force_refresh,
            )
        except GoogleConnectionError as exc:
            if exc.status_code == 401 or exc.reason_code == "google_permission_required":
                raise GmailMetadataError("reconnect_required") from None
            if exc.status_code == 429 or exc.status_code >= 500:
                # Google did not answer. The login is still good: never say "not connected".
                raise GmailMetadataError("retryable") from None
            if exc.status_code == 409:
                raise GmailMetadataError("connection_changed") from None
            raise GmailMetadataError("connect_required") from None
        return token, row


async def _resolve_offer_gmail_service(
    user_id: str, offer: Any, ordinal: int
) -> tuple[GmailReceiptsService, str | None] | None:
    acct_key = offer.account_id_at(ordinal) or "default"
    if acct_key == "default":
        gmail = get_gmail_receipts_service()
        return gmail, _held_account(gmail) if offer.ordinal_accounts else offer.account
    extra_by_id = {str(a["account_id"]): a for a in await _additional_gmail_accounts(user_id)}
    meta = extra_by_id.get(acct_key)
    if meta is None:
        return None
    gmail = _make_additional_gmail_service(user_id, meta)
    return gmail, _held_account(gmail)


def _held_account(gmail: Any) -> str | None:
    """The Google account behind a private agent's mailbox. A reply is refused without one."""
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection

    held = gmail._credential() if isinstance(gmail, PodGmailConnection) else None
    return held.account_subject if held else None


def _make_additional_gmail_service(user_id: str, acct: dict[str, Any]) -> GmailReceiptsService:
    """Build the appropriate Gmail reader service for an additional connected account."""
    pod_cred = acct.get("_pod_credential")
    if pod_cred is not None:
        from hushh_mcp.services.pod_gmail_local import PodGmailConnection

        return PodGmailConnection(user_id, local_grant=pod_cred)
    if acct.get("_pod_brokered") is True:
        from hushh_mcp.services.pod_gmail_local import PodGmailConnection

        return PodGmailConnection(user_id, account_id=str(acct.get("account_id") or ""))
    return _AdditionalHubGmailAccount(
        account_id=str(acct["account_id"]),
        account_email=str(acct.get("google_email") or "").strip(),
        scope_csv=str(acct.get("scope_csv") or ""),
    )


async def _additional_gmail_accounts(user_id: str) -> list[dict[str, Any]]:
    # Inside an owner-cloud / hosted-ACE pod, enumerate all connected non-default
    # Gmail grants directly from the pod's own credential store (and brokered accounts).
    await _ensure_pod_mail_credentials_loaded()
    try:
        from hushh_mcp.services import pod_connector_credentials as pod_store
        from hushh_mcp.services.pod_gmail_local import (
            PodGmailConnection,
            _brokered_gmail_accounts,
            _satisfies,
        )
        from hushh_mcp.services.pod_mail_accounts import public_account_id

        primary_svc = get_gmail_receipts_service()
        primary_cred_id = ""
        if isinstance(primary_svc, PodGmailConnection):
            try:
                held_primary = await pod_store.read_login(primary_svc._credential)
                primary_cred_id = str(getattr(held_primary, "credential_id", "") or "")
            except Exception:  # noqa: BLE001
                primary_cred_id = ""
        pod_creds = pod_store.mail_account_credentials()
        if isinstance(primary_svc, PodGmailConnection) or pod_creds:
            out: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for cred in pod_creds:
                if (
                    not cred.account_id
                    or (primary_cred_id and cred.credential_id == primary_cred_id)
                    or cred.status != pod_store.STATUS_CONNECTED
                    or not _satisfies(cred, "read")
                ):
                    continue
                pub_id = public_account_id(cred)
                if not pub_id or pub_id in seen_ids:
                    continue
                seen_ids.add(pub_id)
                out.append(
                    {
                        "account_id": pub_id,
                        "google_email": cred.account_email or "",
                        "connected": True,
                        "gmail_read_enabled": True,
                        "scope_csv": " ".join(cred.granted_scopes),
                        "_pod_credential": cred,
                    }
                )
            for item in await pod_store.read_login(_brokered_gmail_accounts):
                acct_id = str(item.get("accountId") or item.get("account_id") or "").strip()
                if not acct_id or acct_id == "default" or acct_id in seen_ids:
                    continue
                seen_ids.add(acct_id)
                out.append(
                    {
                        "account_id": acct_id,
                        "google_email": str(
                            item.get("accountEmail") or item.get("google_email") or ""
                        ).strip(),
                        "connected": True,
                        "gmail_read_enabled": True,
                        "scope_csv": "",
                        "_pod_brokered": True,
                    }
                )
            return out
    except Exception:  # noqa: BLE001 - fall back to hub discovery outside pod runtime
        pass

    try:
        from hushh_mcp.services.google_connection_service import get_google_connection_service

        status = await get_google_connection_service().calendar_accounts_status(
            user_id=user_id, include_pictures=False
        )
    except Exception:  # noqa: BLE001
        return []
    out = []
    for item in status.get("accounts", []):
        if (
            isinstance(item, dict)
            and item.get("account_id")
            and item.get("account_id") != "default"
            and item.get("connected") is True
            and item.get("gmail_read_enabled") is True
        ):
            out.append(item)
    return out


def _primary_gmail_account_info(user_id: str) -> tuple[str | None, str | None]:
    """Return ``(google_email, state)`` for the primary Gmail row, even when reauth is required."""
    cleaned = str(user_id or "").strip()
    if not cleaned:
        return None, None
    try:
        row = get_gmail_receipts_service()._fetch_connection_row(user_id=cleaned)
    except Exception:  # noqa: BLE001
        return None, None
    if not isinstance(row, dict):
        return None, None
    raw_email = str(row.get("google_email") or "").strip()
    email = raw_email if "@" in raw_email else None
    raw_status = str(row.get("status") or "").strip().lower()
    if raw_status == "connected" and row.get("revoked") is False:
        return email, "connected"
    if raw_status == "disconnected":
        return email, "disconnected"
    if raw_status or row.get("revoked") is True:
        return email, "needs_reauth"
    return email, None


def _record_reconnect_account(
    reauth_accounts: list[dict[str, Any]],
    *,
    account_id: str,
    account_email: str | None,
) -> None:
    cleaned_id = str(account_id or "").strip() or "default"
    cleaned_email = str(account_email or "").strip()
    email_key = cleaned_email.casefold() if "@" in cleaned_email else ""
    for existing in reauth_accounts:
        ex_email = str(existing.get("account_email") or "").strip().casefold()
        ex_id = str(existing.get("account_id") or "").strip()
        if email_key and ex_email == email_key:
            return
        if not email_key and not ex_email and ex_id == cleaned_id:
            return
    reauth_accounts.append(
        {
            "account_id": cleaned_id,
            "account_email": cleaned_email if "@" in cleaned_email else "",
            "reason": "reconnect_required",
        }
    )


def _record_unchecked_account(
    unchecked_accounts: list[dict[str, Any]],
    *,
    account_id: str,
    account_email: str | None,
    code: str,
) -> None:
    """Remember a mailbox this read could not check for a reason other than a lost login."""
    if code == "reconnect_required":
        return
    cleaned_email = str(account_email or "").strip()
    unchecked_accounts.append(
        {
            "account_id": str(account_id or "").strip() or "default",
            "account_email": cleaned_email if "@" in cleaned_email else "",
            "reason": code,
        }
    )


async def _known_reauth_gmail_accounts(user_id: str) -> list[dict[str, Any]]:
    """Collect Gmail accounts whose stored OAuth grant currently requires reconnect."""
    reauth: list[dict[str, Any]] = []
    primary_email, primary_state = _primary_gmail_account_info(user_id)
    if primary_state == "needs_reauth" and primary_email:
        _record_reconnect_account(reauth, account_id="default", account_email=primary_email)

    pod_checked = False
    try:
        from hushh_mcp.services import pod_connector_credentials as pod_store
        from hushh_mcp.services.pod_gmail_local import PodGmailConnection
        from hushh_mcp.services.pod_mail_accounts import public_account_id

        primary_svc = get_gmail_receipts_service()
        pod_creds = pod_store.mail_account_credentials()
        if isinstance(primary_svc, PodGmailConnection) or pod_creds:
            pod_checked = True
            for cred in pod_creds:
                if cred.status != pod_store.STATUS_NEEDS_REAUTH:
                    continue
                acct_id = public_account_id(cred) if cred.account_id else "default"
                _record_reconnect_account(
                    reauth,
                    account_id=acct_id,
                    account_email=cred.account_email or "",
                )
    except Exception:  # noqa: BLE001
        pass

    if not pod_checked:
        try:
            from hushh_mcp.services.google_connection_service import get_google_connection_service

            status = await get_google_connection_service().calendar_accounts_status(
                user_id=user_id, include_pictures=False
            )
            for item in status.get("accounts", []):
                if not isinstance(item, dict):
                    continue
                acct_id = str(item.get("account_id") or "").strip()
                item_status = str(item.get("status") or "").strip().lower()
                gmail_status = str(item.get("gmail_status") or "").strip().lower()
                needs_reauth = item_status == "needs_reauth" or gmail_status == "needs_reauth"
                is_gmail_acct = (
                    acct_id == "default"
                    or item.get("gmail_read_enabled") is True
                    or gmail_status == "needs_reauth"
                    or item.get("service") == "gmail"
                )
                if acct_id and needs_reauth and is_gmail_acct:
                    _record_reconnect_account(
                        reauth,
                        account_id=acct_id,
                        account_email=str(item.get("google_email") or "").strip(),
                    )
        except Exception:  # noqa: BLE001
            pass

    return reauth


def _mailbox_name(email: Any, account_id: Any) -> str:
    """A mailbox in words the owner knows, also when its address is not known yet."""
    return str(email or "").strip() or (
        "your main mailbox" if account_id == "default" else "another mailbox"
    )


def _merge_account_auth_metadata(
    payload: dict[str, Any],
    *,
    checked_emails: list[str],
    reauth_accounts: list[dict[str, Any]],
    unchecked_accounts: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Attach which mailboxes were not checked, and why, without blaming healthy ones.

    A mailbox that lost its login and one Gmail did not answer for are both missing from the
    result, so an empty or partial answer must name them instead of standing for every account.
    """
    dedup_checked: list[str] = []
    checked_keys: set[str] = set()
    for raw_email in checked_emails:
        cleaned = str(raw_email or "").strip()
        if cleaned and cleaned.casefold() not in checked_keys:
            checked_keys.add(cleaned.casefold())
            dedup_checked.append(cleaned)

    if len(dedup_checked) + len(reauth_accounts) + len(unchecked_accounts or []) > 1:
        payload["accounts_checked"] = dedup_checked

    filtered_reauth: list[dict[str, Any]] = []
    seen_reauth: set[str] = set()
    for entry in reauth_accounts:
        email = str(entry.get("account_email") or "").strip()
        acct_id = str(entry.get("account_id") or "").strip() or "default"
        key = email.casefold() if email else acct_id
        if email and email.casefold() in checked_keys:
            continue
        if key in seen_reauth:
            continue
        seen_reauth.add(key)
        filtered_reauth.append(
            {
                "account_id": acct_id,
                "account_email": email,
                "reason": "reconnect_required",
            }
        )

    unread = [dict(entry) for entry in unchecked_accounts or []]
    if not filtered_reauth and not unread:
        return payload

    # The answer copies these, so a mailbox whose address is not known is never blank or an id.
    for entry in (*filtered_reauth, *unread):
        entry["account_email"] = _mailbox_name(entry["account_email"], entry["account_id"])
    named_reauth = [entry["account_email"] for entry in filtered_reauth]
    named_unread = [entry["account_email"] for entry in unread]
    notes: list[str] = []
    if named_reauth:
        verb = "account needs" if len(named_reauth) == 1 else "accounts need"
        notes.append(
            f"Could not check {', '.join(named_reauth)} because that {verb} to be reconnected in "
            "Connections."
        )
        payload["accounts_needing_reconnect"] = filtered_reauth
    if unread:
        notes.extend(
            f"Could not check {name}: {_READ_ERRORS.get(entry['reason'], _READ_ERRORS['retryable'])}"
            for name, entry in zip(named_unread, unread, strict=True)
        )
        payload["accounts_not_checked"] = unread
    if dedup_checked:
        notes.append(f"Showing results from {', '.join(dedup_checked)}.")
        payload["accounts_checked"] = dedup_checked
    payload["account_auth_note"] = " ".join(notes)
    payload["all_accounts_checked"] = False
    if payload.get("status") == "no_match":
        payload["recovery_hint"] = (
            "Nothing matched in the mailboxes that were checked. Name each mailbox that was not "
            "checked and why. Never say there are no such emails."
        )
    if isinstance(payload.get("coverage"), dict):
        payload["coverage"] = {
            **payload["coverage"],
            **({"accounts_needing_reconnect": named_reauth} if named_reauth else {}),
            **({"accounts_not_checked": named_unread} if named_unread else {}),
            **({"accounts_checked": dedup_checked} if dedup_checked else {}),
        }
    return payload


async def _resolve_gmail_account_scope(
    user_id: str,
    account: str,
    extra_accounts: list[dict[str, Any]],
    *,
    tool_context: ToolContext | None = None,
    reauth_accounts: list[dict[str, Any]] | None = None,
) -> tuple[bool, list[dict[str, Any]], dict[str, Any] | None]:
    """Resolve an optional Gmail account hint against primary + additional connected accounts.

    Returns ``(include_primary, selected_extra_accounts, error_payload)``.
    When ``account`` is blank, returns ``(True, extra_accounts, None)`` (graceful cross-account fan-out).
    """
    cleaned = str(account or "").strip()
    if not cleaned:
        return True, extra_accounts, None

    from hushh_mcp.services.connector_account_resolver import resolve_connector_account

    primary_email = resolve_owner_gmail_address(user_id)
    inventory: list[dict[str, Any]] = []
    if primary_email or not extra_accounts:
        inventory.append(
            {
                "account_id": "default",
                "google_email": primary_email or "",
                "connected": True,
                "status": "connected",
            }
        )
    for item in extra_accounts:
        inventory.append(
            {
                "account_id": str(item.get("account_id") or "").strip(),
                "google_email": str(item.get("google_email") or "").strip(),
                "label": str(item.get("label") or "").strip(),
                "connected": True,
                "status": "connected",
            }
        )

    resolved = resolve_connector_account(inventory, cleaned)
    if resolved.status == "matched" and resolved.account is not None:
        matched_id = str(resolved.account["account_id"])
        if matched_id == "default":
            return True, [], None
        picked = [a for a in extra_accounts if str(a.get("account_id") or "") == matched_id]
        return False, picked, None

    if resolved.status == "not_found" and reauth_accounts:
        reauth_inventory = [
            {
                "account_id": str(item.get("account_id") or "").strip() or "default",
                "google_email": str(item.get("account_email") or "").strip(),
                "connected": True,
                "status": "connected",
            }
            for item in reauth_accounts
            if item.get("account_email")
        ]
        reauth_resolved = resolve_connector_account(reauth_inventory, cleaned)
        if reauth_resolved.status == "matched" and reauth_resolved.account is not None:
            reauth_email = str(reauth_resolved.account.get("google_email") or "").strip()
            if tool_context is not None:
                return (
                    False,
                    [],
                    _error_payload("reconnect_required", tool_context, account_email=reauth_email),
                )
            return (
                False,
                [],
                {
                    "status": "reconnect_required",
                    "reason": "reconnect_required",
                    "account_email": reauth_email,
                    "message": f"Reconnect {reauth_email} in Connections to continue.",
                },
            )

    public_candidates = [
        {
            "account_id": str(c.get("account_id") or ""),
            "account_email": _mailbox_name(c.get("google_email"), c.get("account_id")),
        }
        for c in (resolved.candidates or inventory)
        if c.get("account_id")
    ]
    if resolved.status == "ambiguous":
        return (
            False,
            [],
            {
                "status": "input_required",
                "reason_code": "gmail_account_ambiguous",
                "accounts": public_candidates,
                "message": "More than one connected Gmail account matched that label. Which account should I check?",
            },
        )
    return (
        False,
        [],
        {
            "status": "input_required",
            "reason_code": "gmail_account_unavailable",
            "accounts": public_candidates,
            "message": "I couldn't match that Gmail account among your connected mailboxes.",
        },
    )


def _error_payload(
    code: str,
    tool_context: ToolContext,
    *,
    account_email: str | None = None,
) -> dict[str, Any]:
    if code in _CLEAR_OFFER_STATUSES:
        tool_context.state[_STATE_MAIL_READ_OFFER] = None
    mapped_status = code if code in MAIL_READ_ERROR_CODES else "unavailable"
    message = _READ_ERRORS.get(code, _READ_ERRORS["internal_error"])
    cleaned_email = str(account_email or "").strip()
    if mapped_status == "reconnect_required" and cleaned_email:
        message = f"Reconnect {cleaned_email} in Connections to continue."
    payload: dict[str, Any] = {
        "status": mapped_status,
        "reason": code,
        "message": message,
        "structured": _build_structured(
            status=mapped_status,
            items=[],
            truncated=False,
            metadata_only=True,
        ),
    }
    if mapped_status == "reconnect_required" and cleaned_email:
        payload["account_email"] = cleaned_email
    if mapped_status in {"connect_required", "reconnect_required"}:
        _emit_gmail_read_connect_directive(
            tool_context,
            is_reauth=(mapped_status == "reconnect_required"),
            account_email=cleaned_email or None,
        )
        payload["next_step"] = (
            f"The app is showing a Gmail permission control for {cleaned_email}. "
            "Ask the person to approve it."
            if mapped_status == "reconnect_required" and cleaned_email
            else "The app is showing a Gmail permission control. Ask the person to approve it."
        )
    return payload


def resolve_owner_gmail_address(user_id: str) -> str | None:
    """Return the owner's connected Gmail address (for explicit to_self drafts), or None."""
    cleaned = str(user_id or "").strip()
    if not cleaned:
        return None
    try:
        row = get_gmail_receipts_service()._fetch_connection_row(user_id=cleaned)
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(row, dict):
        return None
    if row.get("status") != "connected" or row.get("revoked") is not False:
        return None
    addr = str(row.get("google_email") or "").strip()
    return addr if "@" in addr else None


async def gmail_search_mail(
    intent: str,
    tool_context: ToolContext,
    queries: list[str] | None = None,
    mailbox: str = "anywhere",
    after_date: str = "",
    before_date: str = "",
    limit: int = 25,
    read_top_bodies: int = 3,
    include_spam: bool = False,
    sensitive_masking: str = "none",
    timezone: str = "",
    account: str = "",
    more: bool = False,
) -> dict[str, Any]:
    """Search or list the owner's Gmail directly over REST with hybrid semantic re-ranking.

    Use this directly (never call list_app_actions first) for mail lookups:
    recent emails, unread mail, sent mail, searching by sender/topic/concept,
    finding a specific ticket/PNR/OTP/confirmation email, or summarizing what
    recent emails say. Use the receipt functions for spending, and
    ``gmail_scan_receipts`` only for totals they cannot cover.

    Args:
        intent: Natural-language description of what the owner is looking for
            (used for in-RAM multilingual semantic re-ranking of candidates).
        queries: Optional list of 1 to 3 complementary Gmail REST ``q`` strings
            run in parallel and fused via RRF:
            - query 1: high-precision operators (e.g. ``from:ravi subject:contract``
              or names resolved from ``CONSENTED TURN INFORMATION``)
            - query 2: ``OR`` synonym net (e.g. ``(flight OR PNR OR IndiGo OR boarding)``)
            - query 3: broad recent-window recall fallback (e.g.
              ``in:inbox category:primary newer_than:14d``) for conceptual
              questions like "any investor replies?" or "anything urgent?"
            Leave empty (``[]``) to fetch the newest mail in ``mailbox``.
        mailbox: ``"anywhere"`` (default for search, covers archived/sent/inbox),
            ``"inbox"`` (for recent/unread inbox checks), or ``"sent"``.
        after_date: Optional inclusive local start date ``YYYY-MM-DD`` pinned
            to owner timezone midnight (avoids Gmail's Pacific Time bug).
        before_date: Optional exclusive local end date ``YYYY-MM-DD``.
        limit: Number of ranked messages to return (1 to 50, default 25).
        read_top_bodies: Number of top-ranked messages whose full sanitized
            body text is returned immediately in this call (0 to 5, default 3).
        include_spam: Set True ONLY when the owner explicitly asks to check
            their Spam folder (metadata-only; bodies are never hydrated from Spam).
        sensitive_masking: Pass ``"otp"`` when searching for verification/OTP
            codes or ``"credentials"`` when checking password/security emails so
            sensitive codes are masked before entering chat history and shown
            via a 1-tap ephemeral reveal card.
        timezone: Optional IANA timezone override (e.g. ``"Asia/Kolkata"``)
            for date-window boundaries and local display timestamps.
        account: Leave empty to search every connected mailbox. Pass one address
            only when the owner names that mailbox.
        more: Set True for the next emails of the list just shown ("show more").
            The server continues that same search, so leave ``queries`` empty.
    """
    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail chat reads are not available here."}
    user_id, conversation_id = owner
    place = None
    if more is True:
        listed = current_mail_read_offer(
            tool_context.state.get(_STATE_MAIL_READ_OFFER),
            owner_id=user_id,
            conversation_id=conversation_id,
        )
        place = listed.search if listed else None
        if listed is None or place is None:
            return {
                "status": "invalid_argument",
                "message": "No mail list is left to continue. Search again with queries.",
            }
        mailbox, account, include_spam = listed.mailbox, place.account, False
        after_date = before_date = ""
        limit, read_top_bodies = min(limit, 10) if type(limit) is int else 10, 0
    tz_name = (
        str(timezone or "").strip()
        or str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip()
        or "UTC"
    )
    target_mailbox = _normalize_mailbox(mailbox, default="inbox" if not queries else "anywhere")
    bounded_limit = max(1, min(limit, MAX_HYBRID_LIMIT)) if type(limit) is int else 25
    bounded_bodies = (
        max(0, min(read_top_bodies, MAX_BODY_MESSAGES)) if type(read_top_bodies) is int else 3
    )

    pinned_queries: list[str] = list(place.queries) if place else []
    raw_queries = pinned_queries if place else queries if isinstance(queries, list) else []
    has_user_queries = any(isinstance(q, str) and q.strip() for q in raw_queries)
    try:
        for raw_q in () if place else raw_queries[:3]:
            if not isinstance(raw_q, str):
                continue
            pinned = _pin_query(
                raw_q,
                zone_name=tz_name,
                after_date=after_date,
                before_date=before_date,
            )
            if pinned and pinned not in pinned_queries:
                pinned_queries.append(pinned)
        if not pinned_queries and (after_date or before_date):
            date_only = _pin_query(
                "", zone_name=tz_name, after_date=after_date, before_date=before_date
            )
            if date_only:
                pinned_queries.append(date_only)
    except GmailMetadataError as exc:
        return _error_payload(exc.code, tool_context)

    await _ensure_pod_mail_credentials_loaded()
    primary_svc = get_gmail_receipts_service()
    reader = GmailMetadataReader(
        gmail=primary_svc,
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expose_message_links=True,
        timezone_name=tz_name,
    )
    all_extra_accounts = await _additional_gmail_accounts(user_id)
    reauth_accounts = await _known_reauth_gmail_accounts(user_id)
    include_primary, extra_accounts, account_err = await _resolve_gmail_account_scope(
        user_id,
        account,
        all_extra_accounts,
        tool_context=tool_context,
        reauth_accounts=reauth_accounts,
    )
    if account_err is not None:
        return account_err

    primary_email_hint, _ = _primary_gmail_account_info(user_id)
    checked_emails: list[str] = []
    primary_succeeded = False
    primary_error_code: str | None = None
    unchecked_accounts: list[dict[str, Any]] = []
    result: dict[str, Any] = {"untrusted_external_content": [], "coverage": {}}
    searched: list[GmailMetadataReader] = []
    more_to_show = False
    if include_primary:
        try:
            # Ranked by Gmail's order fused with keywords. No embedding client
            # is passed: cloud agents never load a local model (2026-12-18).
            result = await reader.search_hybrid(
                intent=str(intent or "").strip()[:500],
                queries=tuple(pinned_queries),
                mailbox=target_mailbox,
                limit=bounded_limit,
                read_top_bodies=bounded_bodies,
                max_candidates=max(25, bounded_limit),
                include_spam=bool(include_spam),
                pure_recency=not has_user_queries,
                skip_ids=place.shown if place else (),
            )
            primary_succeeded = True
            searched.append(reader)
            more_to_show = bool(result["coverage"].get("more_to_show"))
            resolved_primary = resolve_owner_gmail_address(user_id) or primary_email_hint
            if resolved_primary:
                checked_emails.append(resolved_primary)
        except GmailMetadataError as exc:
            if exc.code == "reconnect_required":
                _record_reconnect_account(
                    reauth_accounts, account_id="default", account_email=primary_email_hint
                )
            if not extra_accounts:
                return _error_payload(
                    exc.code,
                    tool_context,
                    account_email=primary_email_hint if exc.code == "reconnect_required" else None,
                )
            primary_error_code = exc.code
            result = {"untrusted_external_content": [], "coverage": {}}
        except GmailApiError as exc:
            code = _classify_gmail_api_error(exc)
            if code == "reconnect_required":
                _record_reconnect_account(
                    reauth_accounts, account_id="default", account_email=primary_email_hint
                )
            if not extra_accounts:
                return _error_payload(
                    code,
                    tool_context,
                    account_email=primary_email_hint if code == "reconnect_required" else None,
                )
            primary_error_code = code
            result = {"untrusted_external_content": [], "coverage": {}}
        except PermissionError:
            return {"status": "unavailable", "message": "Mail chat reads are not available here."}
        except Exception:  # noqa: BLE001 - provider errors never leak into transcript
            logger.exception("one_adk.gmail_search_mail_failed reason=unexpected")
            if not extra_accounts:
                return _error_payload("internal_error", tool_context)
            primary_error_code = "internal_error"
            result = {"untrusted_external_content": [], "coverage": {}}

    raw_items = list(result.get("untrusted_external_content") or [])
    primary_mids = list(reader.offered_message_ids())
    primary_tids = list(reader.offered_thread_ids())
    merged_entries: list[tuple[dict[str, Any], str, str, str]] = []
    if raw_items:
        primary_email = (
            resolve_owner_gmail_address(user_id) if (extra_accounts or account) else None
        )
        for idx, item in enumerate(raw_items):
            if not isinstance(item, dict):
                continue
            tagged = dict(item)
            if primary_email and "account_email" not in tagged:
                tagged["account_email"] = primary_email
            mid = primary_mids[idx] if idx < len(primary_mids) else ""
            tid = primary_tids[idx] if idx < len(primary_tids) else ""
            merged_entries.append((tagged, mid, tid, "default"))

    offer_account_override: str | None = reader.account
    if extra_accounts:
        extra_tasks = []
        for acct in extra_accounts:
            acct_id = str(acct["account_id"])
            acct_email = str(acct.get("google_email") or "").strip()
            acct_reader = GmailMetadataReader(
                gmail=_make_additional_gmail_service(user_id, acct),
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expose_message_links=True,
                timezone_name=tz_name,
            )
            extra_tasks.append((acct_id, acct_email, acct_reader))

        extra_results = await asyncio.gather(
            *(
                r.search_hybrid(
                    intent=str(intent or "").strip()[:500],
                    queries=tuple(pinned_queries),
                    mailbox=target_mailbox,
                    limit=bounded_limit,
                    read_top_bodies=bounded_bodies,
                    include_spam=bool(include_spam),
                    skip_ids=place.shown if place else (),
                )
                for _, _, r in extra_tasks
            ),
            return_exceptions=True,
        )
        any_extra_succeeded = False
        extra_error_codes: list[str] = []
        extra_reauth_email: str | None = None
        for (acct_id, acct_email, acct_reader), extra_res in zip(
            extra_tasks, extra_results, strict=True
        ):
            if isinstance(extra_res, dict):
                any_extra_succeeded = True
                searched.append(acct_reader)
                more_to_show |= bool(extra_res["coverage"].get("more_to_show"))
                if acct_email:
                    checked_emails.append(acct_email)
                if not offer_account_override:
                    offer_account_override = acct_reader.account or f"additional:{acct_id}"
                e_mids = list(acct_reader.offered_message_ids())
                e_tids = list(acct_reader.offered_thread_ids())
                for idx, item in enumerate(extra_res.get("untrusted_external_content") or []):
                    if not isinstance(item, dict):
                        continue
                    tagged = dict(item)
                    if acct_email:
                        tagged["account_email"] = acct_email
                    mid = e_mids[idx] if idx < len(e_mids) else ""
                    tid = e_tids[idx] if idx < len(e_tids) else ""
                    merged_entries.append((tagged, mid, tid, acct_id))
            elif isinstance(extra_res, PermissionError):
                return {
                    "status": "unavailable",
                    "message": "Mail chat reads are not available here.",
                }
            elif isinstance(extra_res, BaseException):
                err_code = _classify_mail_exception(extra_res)
                extra_error_codes.append(err_code)
                _record_unchecked_account(
                    unchecked_accounts, account_id=acct_id, account_email=acct_email, code=err_code
                )
                if err_code == "reconnect_required":
                    _record_reconnect_account(
                        reauth_accounts, account_id=acct_id, account_email=acct_email
                    )
                    if acct_email and extra_reauth_email is None:
                        extra_reauth_email = acct_email
        if primary_error_code:
            _record_unchecked_account(
                unchecked_accounts,
                account_id="default",
                account_email=primary_email_hint,
                code=primary_error_code,
            )
        if primary_error_code and not any_extra_succeeded:
            chosen = _preferred_failure_code([primary_error_code, *extra_error_codes])
            # Name the mailbox that lost access, not a main one with another fault.
            lost_email = primary_email_hint if primary_error_code == chosen else extra_reauth_email
            return _error_payload(
                chosen,
                tool_context,
                account_email=lost_email if chosen == "reconnect_required" else None,
            )
        if not include_primary and not any_extra_succeeded:
            chosen = _preferred_failure_code(extra_error_codes)
            return _error_payload(
                chosen,
                tool_context,
                account_email=extra_reauth_email if chosen == "reconnect_required" else None,
            )
        if len(merged_entries) > bounded_limit or (primary_succeeded and any_extra_succeeded):
            merged_entries.sort(
                key=lambda entry: str(entry[0].get("received_at") or ""), reverse=True
            )
            more_to_show |= len(merged_entries) > bounded_limit
            merged_entries = merged_entries[:bounded_limit]
            for pos, (entry_item, _, _, _) in enumerate(merged_entries, start=1):
                entry_item["source_ref"] = f"mail:{pos}"

    raw_items = [entry[0] for entry in merged_entries]
    if not raw_items and place:
        return {"status": "ok", "message": "That was all of them. There is no more matching mail."}
    if not raw_items:
        no_match_payload: dict[str, Any] = {
            "status": "no_match",
            "mailbox": target_mailbox,
            "items": [],
            "coverage": result.get("coverage", {}),
            "recovery_hint": (
                "No emails matched those Gmail queries. You may broaden keywords with OR "
                "synonyms, drop strict sender/date filters, switch mailbox to 'anywhere', "
                "or include a recent-window query like 'newer_than:30d' and retry once."
            ),
            "structured": _build_structured(
                status="ok",
                items=[],
                truncated=False,
                metadata_only=True,
            ),
        }
        return _merge_account_auth_metadata(
            no_match_payload,
            checked_emails=checked_emails,
            reauth_accounts=reauth_accounts if not account else [],
            unchecked_accounts=unchecked_accounts,
        )

    items, reveal_experience, _ = await asyncio.to_thread(
        redact_sensitive_mail_items,
        raw_items,
        owner_user_id=user_id,
        conversation_id=conversation_id,
        sensitive_masking=normalize_sensitive_masking(sensitive_masking),
    )

    attachments_note = _mark_attachments(
        items, all_have_files=bool(pinned_queries) and all(map(asks_for_files, pinned_queries))
    )

    merged_mids = [entry[1] for entry in merged_entries if entry[1]]
    merged_tids = [entry[2] for entry in merged_entries if entry[1] and entry[2]]
    merged_accts = [entry[3] for entry in merged_entries if entry[1]]
    has_non_default = any(acct_id != "default" for acct_id in merged_accts)
    next_page = None
    if more_to_show and not include_spam:  # Spam is only ever listed when it is asked for.
        next_page = search_place(
            {"more_to_show": True},
            pinned_queries,
            str(account or "").strip(),
            [
                *(place.shown if place else ()),
                *merged_mids,
                *(i for r in searched for i in r.passed_ids(merged_mids)),
            ],
        )
    _remember_mail_offer(
        tool_context,
        reader=reader,
        owner_id=user_id,
        conversation_id=conversation_id,
        mailbox=target_mailbox,
        message_ids=merged_mids if (has_non_default or not include_primary) else None,
        thread_ids=(
            merged_tids
            if (has_non_default or not include_primary) and len(merged_tids) == len(merged_mids)
            else None
        ),
        ordinal_accounts=merged_accts if has_non_default else None,
        account_override=offer_account_override,
        search=next_page,
    )
    window_meta = {
        k: v
        for k, v in (("start_date", after_date.strip()), ("end_date", before_date.strip()))
        if v
    }
    response_payload: dict[str, Any] = {
        "status": "ok",
        "mailbox": target_mailbox,
        **({"window": window_meta} if window_meta else {}),
        "semantic_reranked": bool(result.get("semantic_reranked")),
        **({"attachments_note": attachments_note} if attachments_note else {}),
        "untrusted_external_content": items,
        "coverage": result.get("coverage", {}),
        "live_sources": _live_source_cards(items),
        "structured": _build_structured(
            status="ok",
            items=items,
            truncated=bool(result.get("truncated")),
            metadata_only=bool(result.get("metadata_only")),
        ),
        **({"more_mail": True, "list_note": MORE_MAIL_NOTE} if next_page else {}),
    }
    response_payload = await _with_mail_rows(
        response_payload, tool_context, user_id=user_id, conversation_id=conversation_id
    )
    if reveal_experience is not None:
        response_payload["sensitive_code_reveal"] = reveal_experience
    return _merge_account_auth_metadata(
        response_payload,
        checked_emails=checked_emails,
        reauth_accounts=reauth_accounts if not account else [],
        unchecked_accounts=unchecked_accounts,
    )


async def gmail_read_thread(
    tool_context: ToolContext,
    ordinals: list[int] | None = None,
    query: str = "",
    whole_thread: bool = True,
    mailbox: str = "anywhere",
    limit: int = 2,
    include_headers: bool = False,
    sensitive_masking: str = "none",
) -> dict[str, Any]:
    """Read full chronological email thread(s) or specific offered messages.

    Use ``ordinals`` (e.g. ``[2]`` for "the second one" or ``mail:2``) whenever
    referring to messages already returned in this conversation — the server
    resolves exact provider IDs securely from ``STATE_MAIL_READ_OFFER``. The list
    stays, and each email's ``source_ref`` is its number in it: reply to ``mail:2``
    with ordinal 2.
    Use ``query`` when starting a direct thread read without a prior list.
    ``to`` and ``cc`` say who each message was sent to, and a request belongs to
    the people it names: never give someone else's task to the owner. ``draft``
    marks a message that was never sent. Answer first in a sentence or two, give
    each email its link and time, and mention left-out mail once, only when
    ``coverage`` says so. Pass ``include_headers=True`` to inspect full email metadata, attachment
    sizes/MIME types, ``List-Unsubscribe``, SPF/DKIM/DMARC authentication,
    Reply-To/Return-Path fraud checks, and TLS/S-MIME encryption headers.
    """
    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail chat reads are not available here."}
    user_id, conversation_id = owner
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    target_mailbox = _normalize_mailbox(mailbox, default="anywhere")
    bounded_limit = max(1, min(limit, MAX_BODY_MESSAGES)) if type(limit) is int else 2

    clean_ordinals: list[int] = []
    if isinstance(ordinals, list):
        for value in ordinals[:MAX_BODY_MESSAGES]:
            if type(value) is int and value >= 1 and value not in clean_ordinals:
                clean_ordinals.append(value)

    if clean_ordinals:
        offer = current_mail_read_offer(
            tool_context.state.get(_STATE_MAIL_READ_OFFER),
            owner_id=user_id,
            conversation_id=conversation_id,
        )
        if offer is None:
            return {
                "status": "source_changed",
                "message": (
                    "That previous mail list expired or is no longer active. "
                    "Search mail again first."
                ),
            }
        grouped_ordinals: dict[str, tuple[list[str], list[str]]] = {}
        for ordinal in clean_ordinals:
            msg_id = offer.message_id_at(ordinal)
            if not msg_id:
                return {
                    "status": "invalid_argument",
                    "message": (
                        f"Only {len(offer.message_ids)} email(s) were shown. "
                        "Choose a position from that list."
                    ),
                }
            acct_key = offer.account_id_at(ordinal) or "default"
            mids, tids = grouped_ordinals.setdefault(acct_key, ([], []))
            if msg_id not in mids:
                mids.append(msg_id)
            tid = offer.thread_id_at(ordinal)
            if tid and tid not in tids:
                tids.append(tid)

        extra_by_id: dict[str, dict[str, Any]] = {}
        if any(k != "default" for k in grouped_ordinals):
            extra_by_id = {
                str(a["account_id"]): a for a in await _additional_gmail_accounts(user_id)
            }

        raw_items: list[dict[str, Any]] = []
        added: list[tuple[int, str, str]] = []
        last_result: dict[str, Any] = {"coverage": {}, "truncated": False, "metadata_only": False}
        for acct_key, (resolved_messages, resolved_threads) in grouped_ordinals.items():
            if acct_key == "default":
                svc: GmailReceiptsService = get_gmail_receipts_service()
                expect_acct: str | None = None if offer.ordinal_accounts else offer.account
                acct_email_tag = (
                    resolve_owner_gmail_address(user_id) if offer.ordinal_accounts else None
                )
            else:
                meta = extra_by_id.get(acct_key)
                if meta is None:
                    return _error_payload("reconnect_required", tool_context)
                acct_email_tag = str(meta.get("google_email") or "").strip() or None
                svc = _make_additional_gmail_service(user_id, meta)
                expect_acct = None
            reader = GmailMetadataReader(
                gmail=svc,
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expect_account=expect_acct,
                expose_message_links=True,
                timezone_name=tz_name,
            )
            try:
                use_threads = bool(whole_thread and resolved_threads and len(resolved_threads) > 0)
                result = await reader.read_threads(
                    thread_ids=tuple(resolved_threads) if use_threads else (),
                    message_ids=() if use_threads else tuple(resolved_messages),
                    mailbox=offer.mailbox,
                    whole_thread=bool(whole_thread),
                    include_headers=bool(include_headers),
                    long_thread=True,
                )
            except GmailMetadataError as exc:
                return _error_payload(
                    exc.code,
                    tool_context,
                    account_email=acct_email_tag if exc.code == "reconnect_required" else None,
                )
            except GmailApiError as exc:
                code = _classify_gmail_api_error(exc)
                return _error_payload(
                    code,
                    tool_context,
                    account_email=acct_email_tag if code == "reconnect_required" else None,
                )
            except PermissionError:
                return {
                    "status": "unavailable",
                    "message": "Mail chat reads are not available here.",
                }
            except Exception:  # noqa: BLE001
                logger.exception("one_adk.gmail_read_thread_failed reason=unexpected")
                return _error_payload("internal_error", tool_context)
            last_result = result
            # Each message is named by its number in the list, which a reply then uses.
            opened = zip(reader.offered_message_ids(), reader.offered_thread_ids(), strict=False)
            numbers = []
            for message, thread in opened:
                if message in offer.message_ids:
                    numbers.append(offer.message_ids.index(message) + 1)
                    continue
                row = next((n for n in clean_ordinals if offer.thread_id_at(n) == thread), None)
                added.append((row or clean_ordinals[0], message, thread))
                numbers.append(len(offer.message_ids) + len(added))
            for index, item in enumerate(result.get("untrusted_external_content") or []):
                if isinstance(item, dict):
                    tagged = dict(item)
                    if index < len(numbers):
                        tagged["source_ref"] = f"mail:{numbers[index]}"
                    if acct_email_tag and "account_email" not in tagged:
                        tagged["account_email"] = acct_email_tag
                    raw_items.append(tagged)

        items, reveal_experience, _ = await asyncio.to_thread(
            redact_sensitive_mail_items,
            raw_items,
            owner_user_id=user_id,
            conversation_id=conversation_id,
            sensitive_masking=normalize_sensitive_masking(sensitive_masking),
        )
        _keep_mail_offer(tool_context, offer, clean_ordinals, added)
        result = last_result
        out_payload: dict[str, Any] = {
            "status": "ok",
            "mailbox": offer.mailbox,
            "untrusted_external_content": items,
            "coverage": result.get("coverage", {}),
            "live_sources": _live_source_cards(items),
            "structured": _build_structured(
                status="ok",
                items=items,
                truncated=bool(result.get("truncated")),
                metadata_only=False,
            ),
        }
        if reveal_experience is not None:
            out_payload["sensitive_code_reveal"] = reveal_experience
        return out_payload

    cleaned_query = str(query or "").strip()
    try:
        pinned = _pin_query(cleaned_query, zone_name=tz_name) if cleaned_query else ""
    except GmailMetadataError as exc:
        return _error_payload(exc.code, tool_context)

    await _ensure_pod_mail_credentials_loaded()
    search_reader = GmailMetadataReader(
        gmail=get_gmail_receipts_service(),
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expose_message_links=True,
        timezone_name=tz_name,
    )
    try:
        located = await search_reader.search_hybrid(
            intent=cleaned_query[:500],
            queries=(pinned,) if pinned else (),
            mailbox=target_mailbox if pinned else "inbox",
            limit=bounded_limit,
            read_top_bodies=0,
            max_candidates=15,
        )
    except GmailMetadataError as exc:
        return _error_payload(exc.code, tool_context)
    except GmailApiError as exc:
        return _error_payload(_classify_gmail_api_error(exc), tool_context)
    except PermissionError:
        return {"status": "unavailable", "message": "Mail chat reads are not available here."}
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_read_thread_search_failed reason=unexpected")
        return _error_payload("internal_error", tool_context)

    located_threads = list(dict.fromkeys(search_reader.offered_thread_ids()))[:bounded_limit]
    located_msgs = list(search_reader.offered_message_ids())[:bounded_limit]
    if not located_msgs:
        return {
            "status": "no_match",
            "mailbox": target_mailbox,
            "items": [],
            "coverage": located.get("coverage", {}),
            "recovery_hint": (
                "No email threads matched that query. Try gmail_search_mail with broader OR "
                "keywords or a recent time window."
            ),
            "structured": _build_structured(
                status="ok", items=[], truncated=False, metadata_only=True
            ),
        }

    thread_reader = GmailMetadataReader(
        gmail=get_gmail_receipts_service(),
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expect_account=search_reader.account,
        expose_message_links=True,
        timezone_name=tz_name,
    )
    try:
        use_threads = bool(whole_thread and located_threads)
        result = await thread_reader.read_threads(
            thread_ids=tuple(located_threads) if use_threads else (),
            message_ids=() if use_threads else tuple(located_msgs),
            mailbox=target_mailbox if pinned else "inbox",
            whole_thread=bool(whole_thread),
            include_headers=bool(include_headers),
            long_thread=True,
        )
    except GmailMetadataError as exc:
        return _error_payload(exc.code, tool_context)
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_read_thread_hydrate_failed reason=unexpected")
        return _error_payload("internal_error", tool_context)

    raw_items = list(result.get("untrusted_external_content") or [])
    items, reveal_experience, _ = await asyncio.to_thread(
        redact_sensitive_mail_items,
        raw_items,
        owner_user_id=user_id,
        conversation_id=conversation_id,
        sensitive_masking=normalize_sensitive_masking(sensitive_masking),
    )
    _remember_mail_offer(
        tool_context,
        reader=thread_reader,
        owner_id=user_id,
        conversation_id=conversation_id,
        mailbox=target_mailbox if pinned else "inbox",
    )
    out_payload = {
        "status": "ok",
        "mailbox": target_mailbox if pinned else "inbox",
        "untrusted_external_content": items,
        "coverage": result.get("coverage", {}),
        "live_sources": _live_source_cards(items),
        "structured": _build_structured(
            status="ok",
            items=items,
            truncated=bool(result.get("truncated")),
            metadata_only=False,
        ),
    }
    if reveal_experience is not None:
        out_payload["sensitive_code_reveal"] = reveal_experience
    return out_payload


# Gmail's own purchase label, or money words in the subject. In the body, those words match most
# newsletters, which used up the scan limit within a few weeks of mail.
_DEFAULT_RECEIPT_QUERY = (
    "{category:purchases subject:(receipt OR invoice OR bill OR payment OR paid OR refund OR order OR "
    "purchase OR transaction OR charged OR debited OR subscription OR booking OR statement)} "
    "-in:spam -in:trash"
)
_INVOICE_FOCUSED_QUERY = (
    '(invoice OR bill OR "amount due" OR "payment due" OR overdue OR unpaid OR '
    '"balance due" OR "pay now" OR "payment failed" OR statement) -in:spam -in:trash'
)
_ORDER_FOCUSED_QUERY = (
    "(order OR shipped OR delivered OR tracking OR purchase OR receipt OR refund OR booking) "
    "-in:spam -in:trash"
)


async def gmail_scan_receipts(
    tool_context: ToolContext,
    query: str = "",
    focus: str = "all",
    merchant: str = "",
    after_date: str = "",
    before_date: str = "",
    newer_than: str = "",
    max_pages: int = 6,
    max_messages: int = 250,
    only_with_attachments: bool = False,
    timezone: str = "",
    account: str = "",
) -> dict[str, Any]:
    """Auto-paginating multi-page Gmail REST scanner for receipts, invoices & spend.

    Automatically scans multiple pages (up to 6 pages / 250 matching messages) in
    one turn without stopping at page 1 or asking the user to paginate manually.
    Computes exact currency-separated Decimal totals server-side, separates paid
    spend vs refunds vs pending/unpaid invoices vs inward credits, collapses
    duplicate notifications, groups by merchant/month/category, and never exposes
    raw provider message IDs.

    Args:
        query: Optional custom Gmail filter terms (leave empty for comprehensive
            receipt/invoice/bill/payment/order/refund coverage).
        focus: ``"all"`` (default — receipts + invoices + spending + refunds),
            ``"invoices"`` (pending/due/paid invoices & bills), or ``"orders"``.
        merchant: Optional merchant/sender filter (e.g. ``"Amazon"``, ``"Uber"``).
        after_date: Inclusive owner-local start date ``YYYY-MM-DD``.
        before_date: Exclusive owner-local end date ``YYYY-MM-DD``.
        newer_than: Optional Gmail relative window such as ``"30d"``, ``"6m"``,
            ``"1y"``, ``"7d"`` (ignored if ``after_date`` is provided).
        max_pages: Maximum Gmail pages to auto-fetch (1 to 8, default 6).
        max_messages: Maximum matching messages to scan (10 to 300, default 250).
        only_with_attachments: Set True only if user asked exclusively for
            receipts/invoices with attachments (e.g. PDFs).
        account: Leave empty to scan every connected mailbox. Pass one address
            only when the owner names that mailbox.

    Each item names its ``mailbox`` when there are several.
    """
    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail chat reads are not available here."}
    user_id, conversation_id = owner
    tz_name = (
        str(timezone or "").strip()
        or str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip()
        or "UTC"
    )

    base_parts: list[str] = []
    cleaned_q = str(query or "").strip()
    if cleaned_q:
        base_parts.append(cleaned_q)
    else:
        f = str(focus or "all").strip().lower()
        if f == "invoices":
            base_parts.append(_INVOICE_FOCUSED_QUERY)
        elif f == "orders":
            base_parts.append(_ORDER_FOCUSED_QUERY)
        else:
            base_parts.append(_DEFAULT_RECEIPT_QUERY)

    cleaned_merchant = str(merchant or "").strip()
    if cleaned_merchant:
        safe_m = cleaned_merchant.replace('"', "").strip()
        if " " in safe_m:
            base_parts.append(f'"{safe_m}"')
        else:
            base_parts.append(safe_m)

    if only_with_attachments:
        base_parts.append("has:attachment")

    cleaned_newer = str(newer_than or "").strip()
    if (
        cleaned_newer
        and not after_date
        and re.fullmatch(r"\d{1,3}[dmy]", cleaned_newer, re.IGNORECASE)
    ):
        base_parts.append(f"newer_than:{cleaned_newer.lower()}")

    try:
        pinned_query = _pin_query(
            " ".join(base_parts),
            zone_name=tz_name,
            after_date=after_date,
            before_date=before_date,
        )
    except GmailMetadataError as exc:
        return _error_payload(exc.code, tool_context)

    def needs_hydration(item: dict[str, Any]) -> bool:
        probe = extract_receipt_record(item, ordinal=1, timezone_name=tz_name)
        return bool(probe and probe.get("needs_body_hydration"))

    await _ensure_pod_mail_credentials_loaded()
    reader = GmailMetadataReader(
        gmail=get_gmail_receipts_service(),
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expose_message_links=True,
        timezone_name=tz_name,
    )
    all_extra_accounts = await _additional_gmail_accounts(user_id)
    reauth_accounts = await _known_reauth_gmail_accounts(user_id)
    include_primary, extra_accounts, account_err = await _resolve_gmail_account_scope(
        user_id,
        account,
        all_extra_accounts,
        tool_context=tool_context,
        reauth_accounts=reauth_accounts,
    )
    if account_err is not None:
        return account_err

    primary_email_hint, _ = _primary_gmail_account_info(user_id)
    checked_emails: list[str] = []
    primary_error_code: str | None = None
    unchecked_accounts: list[dict[str, Any]] = []
    scanned: dict[str, Any] = {
        "messages": [],
        "message_ids": [],
        "thread_ids": [],
        "pages_scanned": 0,
        "loaded_count": 0,
        "listed_count": 0,
        "all_matches_scanned": True,
    }
    if include_primary:
        try:
            scanned = await reader.scan_messages_multipage(
                query=pinned_query,
                mailbox="anywhere",
                max_pages=max_pages,
                max_messages=max_messages,
                hydrate_selector=needs_hydration,
                max_body_hydrations=120,
            )
            resolved_primary = resolve_owner_gmail_address(user_id) or primary_email_hint
            if resolved_primary:
                checked_emails.append(resolved_primary)
        except GmailMetadataError as exc:
            if exc.code == "reconnect_required":
                _record_reconnect_account(
                    reauth_accounts, account_id="default", account_email=primary_email_hint
                )
            if not extra_accounts:
                return _error_payload(
                    exc.code,
                    tool_context,
                    account_email=primary_email_hint if exc.code == "reconnect_required" else None,
                )
            primary_error_code = exc.code
        except GmailApiError as exc:
            code = _classify_gmail_api_error(exc)
            if code == "reconnect_required":
                _record_reconnect_account(
                    reauth_accounts, account_id="default", account_email=primary_email_hint
                )
            if not extra_accounts:
                return _error_payload(
                    code,
                    tool_context,
                    account_email=primary_email_hint if code == "reconnect_required" else None,
                )
            primary_error_code = code
        except PermissionError:
            return {"status": "unavailable", "message": "Mail chat reads are not available here."}
        except Exception:  # noqa: BLE001
            logger.exception("one_adk.gmail_scan_receipts_failed reason=unexpected")
            if not extra_accounts:
                return _error_payload("internal_error", tool_context)
            primary_error_code = "internal_error"

    raw_messages = list(scanned.get("messages") or [])
    if checked_emails and (extra_accounts or account):
        # The main mailbox is named like the others, so no receipt's origin is a guess.
        raw_messages = [
            {"account_email": checked_emails[0], **m} if isinstance(m, dict) else m
            for m in raw_messages
        ]
    raw_msg_ids = list(scanned.get("message_ids") or [])
    raw_thread_ids = list(scanned.get("thread_ids") or [])
    raw_msg_accounts = ["default"] * len(raw_messages)
    offer_account_override: str | None = reader.account

    if extra_accounts:
        extra_tasks = []
        for acct in extra_accounts:
            acct_id = str(acct["account_id"])
            acct_email = str(acct.get("google_email") or "").strip()
            acct_reader = GmailMetadataReader(
                gmail=_make_additional_gmail_service(user_id, acct),
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expose_message_links=True,
                timezone_name=tz_name,
            )
            extra_tasks.append((acct_id, acct_email, acct_reader))

        extra_scans = await asyncio.gather(
            *(
                r.scan_messages_multipage(
                    query=pinned_query,
                    mailbox="anywhere",
                    max_pages=max_pages,
                    max_messages=max_messages,
                    hydrate_selector=needs_hydration,
                    max_body_hydrations=120,
                )
                for _, _, r in extra_tasks
            ),
            return_exceptions=True,
        )
        any_extra_succeeded = False
        extra_error_codes: list[str] = []
        extra_reauth_email: str | None = None
        for (acct_id, acct_email, acct_reader), extra_scan in zip(
            extra_tasks, extra_scans, strict=True
        ):
            if isinstance(extra_scan, dict):
                any_extra_succeeded = True
                if acct_email:
                    checked_emails.append(acct_email)
                if not offer_account_override:
                    offer_account_override = acct_reader.account or f"additional:{acct_id}"
                e_msgs = list(extra_scan.get("messages") or [])
                e_mids = list(extra_scan.get("message_ids") or [])
                e_tids = list(extra_scan.get("thread_ids") or [])
                for i, msg in enumerate(e_msgs):
                    tagged = dict(msg) if isinstance(msg, dict) else msg
                    if isinstance(tagged, dict) and acct_email and "account_email" not in tagged:
                        tagged["account_email"] = acct_email
                    raw_messages.append(tagged)
                    raw_msg_accounts.append(acct_id)
                    if i < len(e_mids):
                        raw_msg_ids.append(e_mids[i])
                    if i < len(e_tids):
                        raw_thread_ids.append(e_tids[i])
                scanned["pages_scanned"] = int(scanned.get("pages_scanned", 0)) + int(
                    extra_scan.get("pages_scanned", 0)
                )
                scanned["loaded_count"] = int(scanned.get("loaded_count", 0)) + int(
                    extra_scan.get("loaded_count", 0)
                )
                scanned["listed_count"] = int(scanned.get("listed_count", 0)) + int(
                    extra_scan.get("listed_count", 0)
                )
                for count in ("failed_count", "estimated_total", "bodies_hydrated"):
                    scanned[count] = int(scanned.get(count, 0)) + int(extra_scan.get(count, 0))
                scanned["has_more_pages"] = bool(
                    scanned.get("has_more_pages") or extra_scan.get("has_more_pages")
                )
                scanned["all_matches_scanned"] = bool(
                    scanned.get("all_matches_scanned", True)
                ) and bool(extra_scan.get("all_matches_scanned", True))
            elif isinstance(extra_scan, PermissionError):
                return {
                    "status": "unavailable",
                    "message": "Mail chat reads are not available here.",
                }
            elif isinstance(extra_scan, BaseException):
                err_code = _classify_mail_exception(extra_scan)
                extra_error_codes.append(err_code)
                _record_unchecked_account(
                    unchecked_accounts, account_id=acct_id, account_email=acct_email, code=err_code
                )
                if err_code == "reconnect_required":
                    _record_reconnect_account(
                        reauth_accounts, account_id=acct_id, account_email=acct_email
                    )
                    if acct_email and extra_reauth_email is None:
                        extra_reauth_email = acct_email
        if primary_error_code:
            _record_unchecked_account(
                unchecked_accounts,
                account_id="default",
                account_email=primary_email_hint,
                code=primary_error_code,
            )
        if primary_error_code and not any_extra_succeeded:
            chosen = _preferred_failure_code([primary_error_code, *extra_error_codes])
            # Name the mailbox that lost access, not a main one with another fault.
            lost_email = primary_email_hint if primary_error_code == chosen else extra_reauth_email
            return _error_payload(
                chosen,
                tool_context,
                account_email=lost_email if chosen == "reconnect_required" else None,
            )
        if not include_primary and not any_extra_succeeded:
            chosen = _preferred_failure_code(extra_error_codes)
            return _error_payload(
                chosen,
                tool_context,
                account_email=extra_reauth_email if chosen == "reconnect_required" else None,
            )

    # Collapse duplicate alias/mailing-list deliveries before extracting receipts
    kept_idx, delivery_dups = collapse_duplicate_deliveries(raw_messages)
    dedup_msgs = [raw_messages[i] for i in kept_idx]
    dedup_mids = [raw_msg_ids[i] for i in kept_idx] if len(raw_msg_ids) == len(raw_messages) else []
    dedup_tids = (
        [raw_thread_ids[i] for i in kept_idx] if len(raw_thread_ids) == len(raw_messages) else []
    )
    dedup_accts = [raw_msg_accounts[i] for i in kept_idx]

    extracted_records: list[dict[str, Any]] = []
    matched_mids: list[str] = []
    matched_tids: list[str] = []
    matched_accts: list[str] = []
    for idx, msg in enumerate(dedup_msgs):
        ordinal = len(extracted_records) + 1
        rec = extract_receipt_record(msg, ordinal=ordinal, timezone_name=tz_name)
        if rec is None:
            continue
        if isinstance(msg, dict) and msg.get("account_email") and "account_email" not in rec:
            rec["account_email"] = msg["account_email"]
        extracted_records.append(rec)
        if idx < len(dedup_mids):
            matched_mids.append(dedup_mids[idx])
        if idx < len(dedup_tids):
            matched_tids.append(dedup_tids[idx])
        if idx < len(dedup_accts):
            matched_accts.append(dedup_accts[idx])

    # Re-pin the offer to the matched receipt/invoice emails (top 25) so user can
    # immediately say "read #2", "open PDF on #4", "forward #1", or "label #1..5 Receipts".
    if matched_mids:
        reader._offered_message_ids = tuple(matched_mids[:25])
        reader._offered_thread_ids = tuple(matched_tids[:25])
        has_non_default = any(acct_id != "default" for acct_id in matched_accts[:25])
        _remember_mail_offer(
            tool_context,
            reader=reader,
            owner_id=user_id,
            conversation_id=conversation_id,
            mailbox="anywhere",
            message_ids=matched_mids[:25],
            thread_ids=matched_tids[:25] if len(matched_tids) >= len(matched_mids[:25]) else None,
            ordinal_accounts=matched_accts[:25] if has_non_default else None,
            account_override=offer_account_override,
        )

    summary = aggregate_receipt_scan(extracted_records)

    # Keep tool output comfortably bounded while preserving exact server-computed totals
    def compact(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # A quarter of receipts goes to the model at once, so each fact is sent one time.
        # An answer copies these names into its table, so they are words the owner can read.
        rows = []
        for item in items:
            facts = {name: item.get(key) for key, name in _RECEIPT_COLUMNS.items()}
            facts["type"] = _RECEIPT_TYPES.get(str(item.get("kind")), "Other")
            if item.get("amount"):
                facts.pop("snippet")
            rows.append({k: v for k, v in facts.items() if v not in (None, [], "")})
        return rows

    # Emails with an amount first, so the limit never drops one for an email without.
    compact_items = compact(sorted(summary["items"], key=lambda r: not r.get("amount"))[:150])
    live_cards = _live_source_cards(
        [
            {
                "source_ref": r.get("source_ref"),
                "subject": r.get("subject") or "",
                "sender": r.get("merchant") or r.get("sender") or "",
                "received_at": r.get("received_at"),
                "account_email": r.get("account_email"),
                "unread": False,
                "attachments": [
                    a["filename"] if isinstance(a, dict) else str(a)
                    for a in (r.get("attachments") or [])
                ],
            }
            for r in summary["items"][:12]
        ]
    )
    all_scanned = bool(scanned.get("all_matches_scanned"))
    window_meta = {
        k: v
        for k, v in (("start_date", after_date.strip()), ("end_date", before_date.strip()))
        if v
    }
    receipt_payload: dict[str, Any] = {
        "status": "ok" if extracted_records else "no_match",
        "owner_timezone": tz_name,
        **({"window": window_meta} if window_meta else {}),
        "scan_coverage": {
            "pages_scanned": scanned.get("pages_scanned", 0),
            "messages_scanned": scanned.get("loaded_count", 0),
            "messages_listed": scanned.get("listed_count", 0),
            "failed_to_load": scanned.get("failed_count", 0),
            "estimated_total_matches": scanned.get("estimated_total", 0),
            "all_matches_scanned": all_scanned,
            "has_more_pages": bool(scanned.get("has_more_pages")),
            "bodies_hydrated": scanned.get("bodies_hydrated", 0),
            "duplicate_deliveries_collapsed": delivery_dups,
        },
        **({} if all_scanned else {"coverage_note": _RECEIPTS_NOT_ALL_READ_NOTE}),
        "totals_by_currency": summary["totals_by_currency"],
        "counts": {
            "receipts_and_refunds": summary["receipt_count"],
            "paid": summary["paid_count"],
            "refunds": summary["refund_count"],
            "pending_invoices": summary["pending_invoice_count"],
            "inward_credits_excluded": summary["inward_credit_count"],
            "payment_not_confirmed": summary["unconfirmed_payment_count"],
            "amount_not_clear": summary["ambiguous_amount_count"],
            "duplicate_transactions_collapsed": summary["duplicate_transactions_collapsed"],
            "shown_items": len(compact_items),
            "total_financial_items": len(summary["items"]),
        },
        "pending_invoices": compact(summary["pending_invoices"]),
        "inward_credits_excluded": compact(summary["inward_credits"]),
        "by_merchant": summary["by_merchant"],
        "by_month": summary["by_month"],
        "by_category": summary["by_category"],
        "duplicates": summary["duplicates"],
        "unresolved_pdf_attachments": summary["unresolved_attachments"],
        "items": compact_items,
        "live_sources": live_cards,
        "structured": _build_structured(
            status="ok",
            items=[
                {
                    "source_ref": r.get("source_ref"),
                    "subject": r.get("subject") or "",
                    "sender": r.get("merchant") or r.get("sender") or "",
                    "received_at": r.get("received_at"),
                }
                for r in summary["items"][:12]
            ],
            truncated=not all_scanned,
            metadata_only=scanned.get("bodies_hydrated", 0) == 0,
        ),
    }
    return _merge_account_auth_metadata(
        receipt_payload,
        checked_emails=checked_emails,
        reauth_accounts=reauth_accounts if not account else [],
        unchecked_accounts=unchecked_accounts,
    )


async def gmail_read_attachment(
    ordinal: int,
    tool_context: ToolContext,
    filename: str = "",
    attachment_index: int = 1,
    start_page: int = 1,
    end_page: int = 0,
) -> dict[str, Any]:
    """Scan and parse a PDF or CSV attachment on an email already shown in this chat.

    Uses the server-side ``STATE_MAIL_READ_OFFER`` ordinal (never raw provider
    IDs), scans bytes via ClamAV, and extracts text via the isolated parser.
    """
    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail attachment reads are not available here."}
    user_id, conversation_id = owner
    if type(ordinal) is not int or ordinal < 1:
        return {
            "status": "invalid_argument",
            "message": "Choose the email position from the latest list shown in this chat.",
        }
    offer = current_mail_read_offer(
        tool_context.state.get(_STATE_MAIL_READ_OFFER),
        owner_id=user_id,
        conversation_id=conversation_id,
    )
    if offer is None:
        return {
            "status": "source_changed",
            "message": "That email list expired. Search for the email again first.",
        }
    message_id = offer.message_id_at(ordinal)
    if not message_id:
        return {
            "status": "invalid_argument",
            "message": f"Only {len(offer.message_ids)} email(s) were shown.",
        }

    await _ensure_pod_mail_credentials_loaded()
    resolved_svc = await _resolve_offer_gmail_service(user_id, offer, ordinal)
    if resolved_svc is None:
        return _error_payload("reconnect_required", tool_context)
    gmail_svc, expect_acct = resolved_svc
    reader = GmailMetadataReader(
        gmail=gmail_svc,
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expect_account=expect_acct,
        expose_message_links=True,
    )
    try:
        downloaded = await reader.get_attachment_bytes(
            message_id=message_id,
            filename=str(filename or "").strip(),
            attachment_index=attachment_index if type(attachment_index) is int else 1,
        )
    except GmailMetadataError as exc:
        if exc.code == "response_too_large":
            return {
                "status": "unresolved",
                "reason": "attachment_too_large",
                "filename": str(filename or "").strip(),
                "message": (
                    "This attachment exceeds the 4 MB in-chat reading limit. "
                    "Open the email in Gmail to view or download it."
                ),
            }
        return _error_payload(exc.code, tool_context)
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_read_attachment_download_failed reason=unexpected")
        return _error_payload("internal_error", tool_context)

    if downloaded.get("status") != "ok":
        return downloaded

    mime = str(downloaded.get("mime_type") or "").lower()
    fname = str(downloaded.get("filename") or "")
    size_bytes = downloaded.get("size_bytes")
    size_label = _format_byte_size(size_bytes)
    lower_name = fname.lower()
    if mime == "application/octet-stream":
        if lower_name.endswith(".pdf"):
            mime = "application/pdf"
        elif lower_name.endswith(".csv"):
            mime = "text/csv"
        elif lower_name.endswith((".txt", ".md", ".log")):
            mime = "text/plain"
        elif lower_name.endswith(".json"):
            mime = "application/json"
        elif lower_name.endswith(".ics"):
            mime = "text/calendar"

    content = downloaded["content"]
    if mime in {"text/plain", "text/markdown", "application/json", "text/calendar"}:
        decoded_text = content.decode("utf-8", errors="replace").strip()
        truncated = len(decoded_text) > 16000
        if not decoded_text:
            return {
                "status": "unresolved",
                "source_ref": f"mail:{ordinal}",
                "filename": fname,
                "mime_type": mime,
                "size_bytes": size_bytes,
                "size_label": size_label,
                "attachments": downloaded.get("attachments", []),
                "message": (
                    f"{fname or 'This attachment'} ({mime}, {size_label}) has no readable text. "
                    "Open the email in Gmail to inspect the original file."
                ),
            }
        return {
            "status": "ok",
            "source_ref": f"mail:{ordinal}",
            "filename": fname,
            "mime_type": mime,
            "size_bytes": size_bytes,
            "size_label": size_label,
            "page_count": 1,
            "text": decoded_text[:16000],
            "truncated": truncated,
            "attachments": downloaded.get("attachments", []),
            "structured": _build_structured(
                status="ok",
                items=[
                    {
                        "source_ref": f"mail:{ordinal}",
                        "subject": fname,
                        "sender": "Attachment",
                        "received_at": None,
                    }
                ],
                truncated=truncated,
                metadata_only=False,
            ),
        }

    if mime not in {"application/pdf", "text/csv", "application/csv"}:
        return {
            "status": "unsupported",
            "source_ref": f"mail:{ordinal}",
            "filename": fname,
            "mime_type": mime or "unknown",
            "size_bytes": size_bytes,
            "size_label": size_label,
            "message": (
                f"{fname or 'This attachment'} ({mime or 'binary file'}, {size_label}) cannot be "
                "read inline yet. Only PDF, CSV, and plain-text files can be read directly in "
                "Chat; open the email in Gmail to view or download this file."
            ),
            "attachments": downloaded.get("attachments", []),
        }

    parse_mime = "text/csv" if mime == "application/csv" else mime
    try:
        async with asyncio.timeout(15):
            from hushh_mcp.services.mail_attachment_parser import parse_mail_attachment

            parsed = await parse_mail_attachment(content, parse_mime)
    except TimeoutError:
        return {
            "status": "unresolved",
            "filename": fname,
            "mime_type": mime,
            "size_bytes": size_bytes,
            "size_label": size_label,
            "message": (
                f"Parsing {fname or 'this attachment'} ({size_label}) timed out. "
                "Open the email in Gmail to view it directly."
            ),
        }
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_read_attachment_parse_failed reason=unexpected")
        return {
            "status": "unresolved",
            "filename": fname,
            "mime_type": mime,
            "size_bytes": size_bytes,
            "size_label": size_label,
            "message": (
                f"{fname or 'This attachment'} ({mime}, {size_label}) could not be parsed cleanly "
                "(it may be scanned, password-protected, or malformed). Open the email in Gmail "
                "to view it directly."
            ),
        }

    raw_pages = [str(page or "").strip() for page in (getattr(parsed, "pages", []) or [])]
    total_pages = len(raw_pages)
    first_page = max(1, start_page) if type(start_page) is int else 1
    last_page = (
        min(total_pages, end_page)
        if type(end_page) is int and end_page >= first_page
        else total_pages
    )
    selected_pages = [
        (page_num, raw_pages[page_num - 1])
        for page_num in range(first_page, last_page + 1)
        if 1 <= page_num <= total_pages
    ]
    if total_pages > 1:
        text = "\n\n".join(
            f"[Page {page_num}]\n{page_text or '[no extractable text]'}"
            for page_num, page_text in selected_pages
        )
    else:
        text = selected_pages[0][1] if selected_pages else ""
    if not text.strip():
        return {
            "status": "unresolved",
            "source_ref": f"mail:{ordinal}",
            "filename": fname,
            "mime_type": mime,
            "size_bytes": size_bytes,
            "size_label": size_label,
            "page_count": total_pages,
            "attachments": downloaded.get("attachments", []),
            "message": (
                f"{fname or 'This attachment'} ({mime}, {size_label}) has no selectable text "
                "(it may be a scanned image). Open the email in Gmail to view it directly."
            ),
        }
    truncated = bool(
        getattr(parsed, "truncated", False)
        or len(text) > 16000
        or (total_pages > 0 and (first_page > 1 or last_page < total_pages))
    )
    return {
        "status": "ok",
        "source_ref": f"mail:{ordinal}",
        "filename": fname,
        "mime_type": mime,
        "size_bytes": size_bytes,
        "size_label": size_label,
        "page_count": total_pages,
        **(
            {"pages_returned": [first_page, last_page]}
            if total_pages > 1 and selected_pages
            else {}
        ),
        "text": text[:16000],
        "truncated": truncated,
        "attachments": downloaded.get("attachments", []),
        "structured": _build_structured(
            status="ok",
            items=[
                {
                    "source_ref": f"mail:{ordinal}",
                    "subject": fname,
                    "sender": "Attachment",
                    "received_at": None,
                }
            ],
            truncated=truncated,
            metadata_only=False,
        ),
    }


async def gmail_mailbox_insights(
    tool_context: ToolContext,
    mode: str = "status",
    start_history_id: str = "",
    newer_than: str = "30d",
    limit: int = 20,
) -> dict[str, Any]:
    """Instant Gmail connection status, sync history, unreplied sent & sender stats.

    Modes:
    - ``"status"``: Exact connection state, connected email, granted permissions
      (Read, Send, Drafts/Compose, Organize/Modify, Settings), watch status,
      plus live mailbox profile totals & current ``historyId``.
    - ``"counts"``: Exact unread conversations in the Inbox, as the Inbox
      screen shows, plus other unread counts (emails, all mail, and emails
      received today in the owner's local timezone).
    - ``"history"``: Current ``historyId`` and (when ``start_history_id`` is
      provided or saved) incremental mailbox changes (``messagesAdded``,
      ``messagesDeleted``, ``labelsAdded``, ``labelsRemoved``).
    - ``"unreplied_sent"``: Recent emails the owner sent that have no reply yet
      from the recipient ("who hasn't replied to me?").
    - ``"sender_stats"``: Top senders, storage/size estimate, and detected
      newsletters/subscriptions (via ``List-Unsubscribe`` header) over recent mail.
    """
    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail insights are not available here."}
    user_id, conversation_id = owner
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    cleaned_mode = str(mode or "status").strip().lower()
    if cleaned_mode not in {"status", "counts", "history", "unreplied_sent", "sender_stats"}:
        return {
            "status": "invalid_argument",
            "message": (
                "Unsupported mode. Choose one of: status, counts, history, "
                "unreplied_sent, sender_stats."
            ),
        }
    await _ensure_pod_mail_credentials_loaded()
    gmail = get_gmail_receipts_service()
    extra_accounts = await _additional_gmail_accounts(user_id)

    skipped_reauth: list[dict[str, Any]] = []
    skipped_unchecked: list[dict[str, Any]] = []

    def _skip_mailbox(svc: GmailReceiptsService, email: str | None, code: str) -> str:
        """This mailbox failed and the next one is read instead: the answer must say so."""
        account_id = "default" if svc is gmail else str(email or "additional")
        named = _primary_gmail_account_info(user_id)[0] if svc is gmail else email
        if code == "reconnect_required":
            _record_reconnect_account(skipped_reauth, account_id=account_id, account_email=named)
        else:
            _record_unchecked_account(
                skipped_unchecked, account_id=account_id, account_email=named, code=code
            )
        return code

    def _with_skipped_mailboxes(
        payload: dict[str, Any], svc: GmailReceiptsService, email: str | None
    ) -> dict[str, Any]:
        used = _primary_gmail_account_info(user_id)[0] if svc is gmail else email
        # The first mailbox that answers is the only one read. The rest were never asked.
        later = [str(acct.get("google_email") or "").strip() for acct in extra_accounts]
        if svc is not gmail:
            later = later[later.index(str(email or "")) + 1 :]
        if later:
            names = ", ".join(_mailbox_name(name, "additional") for name in later)
            payload["other_mailboxes_note"] = (
                f"This covers {_mailbox_name(used, 'default' if svc is gmail else 'additional')} "
                f"only. Not checked: {names}. Say so, and never count that mail as zero."
            )
        return _merge_account_auth_metadata(
            payload,
            checked_emails=[used] if used else [],
            reauth_accounts=skipped_reauth,
            unchecked_accounts=skipped_unchecked,
        )

    def _candidate_services() -> list[tuple[GmailReceiptsService, str | None]]:
        services: list[tuple[GmailReceiptsService, str | None]] = [(gmail, None)]
        for acct in extra_accounts:
            services.append(
                (
                    _make_additional_gmail_service(user_id, acct),
                    str(acct.get("google_email") or "").strip() or None,
                )
            )
        return services

    if cleaned_mode == "counts":
        last_error: str | None = None
        for svc, svc_email in _candidate_services():
            reader = GmailMetadataReader(
                gmail=svc,
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expose_message_links=True,
                timezone_name=tz_name,
            )
            try:
                counts = await reader.mailbox_counts()
            except GmailMetadataError as exc:
                last_error = _skip_mailbox(svc, svc_email, exc.code)
                continue
            except GmailApiError as exc:
                last_error = _skip_mailbox(svc, svc_email, _classify_gmail_api_error(exc))
                continue
            except PermissionError:
                return {"status": "unavailable", "message": "Mail insights are not available here."}
            except Exception:  # noqa: BLE001
                logger.exception("one_adk.gmail_mailbox_insights_counts_failed")
                last_error = _skip_mailbox(svc, svc_email, "internal_error")
                continue
            return _with_skipped_mailboxes(
                {
                    "status": "ok",
                    "mode": "counts",
                    # The number the Inbox screen shows. The others sit apart, named by what
                    # they count, so an email count is never given in its place.
                    "inbox_unread_conversations": counts["inbox_unread_threads"],
                    "other_unread_counts": {
                        "inbox_unread_emails": counts["inbox_unread_messages"],
                        "all_mail_unread_conversations": counts["total_unread_threads"],
                        "all_mail_unread_emails": counts["total_unread_messages"],
                        "today_unread_emails": counts["today_unread_count"],
                        "today_unread_exact": counts["today_unread_exact"],
                    },
                    "timezone": counts["timezone"],
                    **({"account_email": svc_email} if svc_email else {}),
                    "structured": _build_structured(
                        status="ok",
                        items=[],
                        truncated=False,
                        metadata_only=True,
                    ),
                },
                svc,
                svc_email,
            )
        return _error_payload(last_error or "connect_required", tool_context)

    if cleaned_mode == "status":
        reauth_accounts = await _known_reauth_gmail_accounts(user_id)
        try:
            status_payload = await gmail.get_status(user_id=user_id)
        except Exception:  # noqa: BLE001
            logger.exception("one_adk.gmail_mailbox_insights_status_failed")
            if not extra_accounts:
                return _error_payload("internal_error", tool_context)
            status_payload = {"connected": False, "connection_state": "not_connected"}
        connected = status_payload.get("connected") is True
        connected_accounts: list[dict[str, Any]] = []
        seen_emails: set[str] = set()
        if connected:
            primary_email = str(status_payload.get("google_email") or "").strip()
            if primary_email:
                seen_emails.add(primary_email.casefold())
            connected_accounts.append(
                {
                    "account_id": "default",
                    "google_email": status_payload.get("google_email"),
                    "primary": True,
                }
            )
        elif status_payload.get("connection_state") == "needs_reauth":
            _record_reconnect_account(
                reauth_accounts,
                account_id="default",
                account_email=str(status_payload.get("google_email") or "").strip(),
            )
        for acct in extra_accounts:
            acct_email = str(acct.get("google_email") or "").strip()
            if acct_email and acct_email.casefold() in seen_emails:
                continue
            if acct_email:
                seen_emails.add(acct_email.casefold())
            connected_accounts.append(
                {
                    "account_id": acct.get("account_id"),
                    "google_email": acct.get("google_email"),
                    "primary": not connected and len(connected_accounts) == 0,
                }
            )
        any_connected = connected or bool(extra_accounts)
        active_status_payload = status_payload
        active_svc: GmailReceiptsService = gmail
        if not connected and extra_accounts:
            active_svc = _make_additional_gmail_service(user_id, extra_accounts[0])
            try:
                active_status_payload = await active_svc.get_status(user_id=user_id)
            except Exception:  # noqa: BLE001
                active_status_payload = status_payload
        if not any_connected:
            sole_reauth_email = (
                reauth_accounts[0].get("account_email") if len(reauth_accounts) == 1 else None
            )
            _emit_gmail_read_connect_directive(
                tool_context,
                is_reauth=(
                    status_payload.get("connection_state") == "needs_reauth"
                    or bool(reauth_accounts)
                ),
                account_email=sole_reauth_email,
            )
        out: dict[str, Any] = {
            "status": "ok",
            "mode": "status",
            "connected": any_connected,
            "connection_state": "connected"
            if any_connected
            else status_payload.get("connection_state"),
            "google_email": status_payload.get("google_email")
            if connected
            else (extra_accounts[0].get("google_email") if extra_accounts else None),
            "accounts": connected_accounts,
            "permissions": {
                "read": any_connected,
                "send": bool(active_status_payload.get("send_permission_granted")),
                "compose_drafts": bool(active_status_payload.get("compose_permission_granted")),
                "modify_organize": bool(active_status_payload.get("modify_permission_granted")),
                "settings_filters_signatures_vacation": bool(
                    active_status_payload.get("settings_permission_granted")
                ),
            },
            "watch": {
                "status": active_status_payload.get("watch_status"),
                "expires_at": active_status_payload.get("watch_expires_at"),
            },
            "last_sync_at": active_status_payload.get("last_sync_at"),
            "last_sync_status": active_status_payload.get("last_sync_status"),
        }
        checked_status_emails = [
            str(acct.get("google_email") or "").strip()
            for acct in connected_accounts
            if str(acct.get("google_email") or "").strip()
        ]
        _merge_account_auth_metadata(
            out,
            checked_emails=checked_status_emails,
            reauth_accounts=reauth_accounts,
        )
        if any_connected:
            try:
                reader = GmailMetadataReader(
                    gmail=active_svc,
                    user_id=user_id,
                    require_access=_make_require_access(tool_context, user_id),
                    expose_message_links=True,
                    timezone_name=tz_name,
                )
                profile = await reader.get_profile_and_history()
                out["profile"] = {
                    "messages_total": profile.get("messages_total"),
                    "threads_total": profile.get("threads_total"),
                    "history_id": profile.get("history_id"),
                }
            except Exception:  # noqa: BLE001
                pass
        return out

    if cleaned_mode == "history":
        last_error = None
        for svc, svc_email in _candidate_services():
            reader = GmailMetadataReader(
                gmail=svc,
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expose_message_links=True,
                timezone_name=tz_name,
            )
            try:
                status_payload = await svc.get_status(user_id=user_id)
                hist = await reader.get_profile_and_history(
                    start_history_id=str(start_history_id or "").strip() or None,
                    max_results=max(1, min(int(limit), 100)),
                )
            except GmailMetadataError as exc:
                last_error = _skip_mailbox(svc, svc_email, exc.code)
                continue
            except GmailApiError as exc:
                last_error = _skip_mailbox(svc, svc_email, _classify_gmail_api_error(exc))
                continue
            except Exception:  # noqa: BLE001
                logger.exception("one_adk.gmail_mailbox_insights_history_failed")
                last_error = _skip_mailbox(svc, svc_email, "internal_error")
                continue
            hist["mode"] = "history"
            hist["last_sync_at"] = status_payload.get("last_sync_at")
            hist["watch_status"] = status_payload.get("watch_status")
            hist["watch_expires_at"] = status_payload.get("watch_expires_at")
            return _with_skipped_mailboxes(hist, svc, svc_email)
        return _error_payload(last_error or "connect_required", tool_context)

    if cleaned_mode == "unreplied_sent":
        window = str(newer_than or "30d").strip().lower()
        if not re.fullmatch(r"\d{1,3}[dmy]", window):
            window = "30d"
        last_error = None
        for svc, svc_email in _candidate_services():
            reader = GmailMetadataReader(
                gmail=svc,
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expose_message_links=True,
                timezone_name=tz_name,
            )
            try:
                scanned = await reader.scan_messages_multipage(
                    query=f"in:sent newer_than:{window} -in:drafts",
                    mailbox="sent",
                    max_pages=2,
                    max_messages=60,
                    max_body_hydrations=0,
                )
                break
            except PermissionError:
                return _error_payload("unavailable", tool_context)
            except GmailMetadataError as exc:
                last_error = _skip_mailbox(svc, svc_email, exc.code)
        else:
            return _error_payload(last_error or "connect_required", tool_context)

        if scanned.get("failed_count"):
            return _error_payload("unavailable", tool_context)

        # Check full-thread inbound replies in the same window so replied sent threads
        # are not falsely reported as unreplied.
        latest_inbound_by_thread: dict[str, str] = {}
        try:
            inbound_reader = GmailMetadataReader(
                gmail=svc,
                expect_account=reader.account,
                user_id=user_id,
                require_access=_make_require_access(tool_context, user_id),
                expose_message_links=True,
                timezone_name=tz_name,
            )
            inbound_scanned = await inbound_reader.scan_messages_multipage(
                query=f"-in:sent -in:drafts -in:trash newer_than:{window}",
                mailbox="anywhere",
                max_pages=2,
                max_messages=150,
                max_body_hydrations=0,
            )
            await reader.require_current()
            if inbound_scanned.get("all_matches_scanned") is not True:
                return {
                    **_error_payload("unavailable", tool_context),
                    "message": "I couldn’t check all replies. Try a shorter date range.",
                }
            for in_msg, in_tid in zip(
                list(inbound_scanned.get("messages") or []),
                list(inbound_scanned.get("thread_ids") or []),
                strict=False,
            ):
                if not in_tid:
                    continue
                in_ts = str(in_msg.get("received_at") or "")
                prev = latest_inbound_by_thread.get(in_tid)
                if prev is None or in_ts > prev:
                    latest_inbound_by_thread[in_tid] = in_ts
        except PermissionError:
            return _error_payload("unavailable", tool_context)
        except GmailMetadataError as exc:
            return _error_payload(exc.code, tool_context)

        msgs = list(scanned.get("messages") or [])
        tids = list(scanned.get("thread_ids") or [])
        mids = list(scanned.get("message_ids") or [])
        # Keep only the latest sent message per thread, then exclude any thread with
        # an inbound reply received at or after that sent timestamp.
        latest_sent_by_thread: dict[str, tuple[dict[str, Any], str, str]] = {}
        for msg, mid, tid in zip(msgs, mids, tids, strict=False):
            key = tid or mid
            sent_ts = str(msg.get("received_at") or "")
            existing = latest_sent_by_thread.get(key)
            if existing is None or sent_ts > str(existing[0].get("received_at") or ""):
                latest_sent_by_thread[key] = (msg, mid, tid)

        unreplied: list[dict[str, Any]] = []
        offer_mids: list[str] = []
        offer_tids: list[str] = []
        bounded = max(1, min(int(limit), 20))
        ordered_sent = sorted(
            latest_sent_by_thread.values(),
            key=lambda entry: str(entry[0].get("received_at") or ""),
            reverse=True,
        )
        for msg, mid, tid in ordered_sent:
            if len(unreplied) >= bounded:
                break
            sent_ts = str(msg.get("received_at") or "")
            inbound_ts = latest_inbound_by_thread.get(tid) if tid else None
            if inbound_ts is not None and (not sent_ts or not inbound_ts or inbound_ts >= sent_ts):
                continue
            offer_mids.append(mid)
            offer_tids.append(tid)
            unreplied.append(
                {
                    "source_ref": f"mail:{len(unreplied) + 1}",
                    "recipient": msg.get("recipient") or "Unknown recipient",
                    "subject": msg.get("subject"),
                    "sent_at_local": msg.get("received_at_local") or msg.get("received_at"),
                    "snippet": msg.get("snippet", ""),
                    **(
                        {"gmail_web_link": msg["gmail_web_link"]}
                        if msg.get("gmail_web_link")
                        else {}
                    ),
                }
            )
        if offer_mids:
            reader._offered_message_ids = tuple(offer_mids)
            reader._offered_thread_ids = tuple(offer_tids)
            _remember_mail_offer(
                tool_context,
                reader=reader,
                owner_id=user_id,
                conversation_id=conversation_id,
                mailbox="sent",
            )
        return _with_skipped_mailboxes(
            {
                "status": "ok",
                "mode": "unreplied_sent",
                "window": window,
                "sent_checked": len(msgs),
                "unreplied_count": len(unreplied),
                "items": unreplied,
                "structured": _build_structured(
                    status="ok",
                    items=[
                        {
                            "source_ref": u["source_ref"],
                            "subject": u["subject"],
                            "sender": u["recipient"],
                            "received_at": u["sent_at_local"],
                        }
                        for u in unreplied[:10]
                    ],
                    truncated=bool(scanned.get("has_more_pages")),
                    metadata_only=True,
                ),
            },
            svc,
            svc_email,
        )

    # Default / "sender_stats": top senders, newsletters & size breakdown
    window = str(newer_than or "30d").strip().lower()
    if not re.fullmatch(r"\d{1,3}[dmy]", window):
        window = "30d"
    last_error = None
    scanned = None
    for svc, svc_email in _candidate_services():
        reader = GmailMetadataReader(
            gmail=svc,
            user_id=user_id,
            require_access=_make_require_access(tool_context, user_id),
            expose_message_links=True,
            timezone_name=tz_name,
        )
        try:
            scanned = await reader.scan_messages_multipage(
                query=f"newer_than:{window} -in:spam -in:trash",
                mailbox="anywhere",
                max_pages=3,
                max_messages=150,
                max_body_hydrations=0,
            )
            break
        except GmailMetadataError as exc:
            last_error = _skip_mailbox(svc, svc_email, exc.code)
            continue
        except GmailApiError as exc:
            last_error = _skip_mailbox(svc, svc_email, _classify_gmail_api_error(exc))
            continue
        except Exception:  # noqa: BLE001
            last_error = _skip_mailbox(svc, svc_email, "internal_error")
            continue
    if scanned is None:
        return _error_payload(last_error or "connect_required", tool_context)

    msgs = list(scanned.get("messages") or [])
    sender_counts: Counter[str] = Counter()
    sender_bytes: Counter[str] = Counter()
    newsletter_counts: Counter[str] = Counter()
    unread_count = 0
    total_bytes = 0
    for msg in msgs:
        s = str(msg.get("sender") or "Unknown sender")
        sz = int(msg.get("size_bytes") or 0)
        sender_counts[s] += 1
        sender_bytes[s] += sz
        total_bytes += sz
        if msg.get("unread"):
            unread_count += 1
        if msg.get("has_list_unsubscribe"):
            newsletter_counts[s] += 1

    return _with_skipped_mailboxes(
        {
            "status": "ok",
            "mode": "sender_stats",
            "window": window,
            "messages_analyzed": len(msgs),
            "unread_in_window": unread_count,
            "total_size_mb": round(total_bytes / (1024 * 1024), 2),
            "has_more_pages": bool(scanned.get("has_more_pages")),
            "top_senders": [
                {
                    "sender": s,
                    "count": c,
                    "size_mb": round(sender_bytes[s] / (1024 * 1024), 2),
                }
                for s, c in sender_counts.most_common(15)
            ],
            "newsletters_detected": [
                {"sender": s, "count": c} for s, c in newsletter_counts.most_common(15)
            ],
            "structured": _build_structured(
                status="ok",
                items=[],
                truncated=bool(scanned.get("has_more_pages")),
                metadata_only=True,
            ),
        },
        svc,
        svc_email,
    )


def _looks_automated_sender(item: dict[str, Any], *, owner_email: str = "") -> bool:
    from hushh_mcp.services.gmail_nudges import is_automated_sender

    owner_norm = str(owner_email or "").strip().casefold()
    sender_email = str(item.get("sender_email") or "").strip().casefold()
    sender = str(item.get("sender") or "").strip()
    sender_norm = sender.casefold()
    if owner_norm and (sender_email == owner_norm or sender_norm == owner_norm):
        return True
    if sender_email:
        return bool(is_automated_sender(sender_email))
    if "@" in sender:
        return bool(is_automated_sender(sender))
    return any(
        marker in sender_norm
        for marker in (
            "no-reply",
            "noreply",
            "donotreply",
            "do-not-reply",
            "do not reply",
            "mailer-daemon",
        )
    )


async def _read_needs_reply_for_account(
    *,
    gmail: GmailReceiptsService,
    user_id: str,
    tool_context: ToolContext,
    tz_name: str,
    read_args: dict[str, Any],
    bounded_limit: int,
    bounded_age: int,
    owner_email: str = "",
) -> tuple[dict[str, Any], GmailMetadataReader, bool]:
    """Run ``list_needs_reply`` with an automatic same-turn recent-inbox fallback on internal errors.

    Auth failures and verified upstream Gmail outages (``retryable``, ``quota_exceeded``,
    ``domain_policy``) re-raise unchanged so callers handle them honestly.
    """
    reader = GmailMetadataReader(
        gmail=gmail,
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expose_message_links=True,
        timezone_name=tz_name,
    )
    fallback_reason: str | None = None
    try:
        result = await reader.read("list_needs_reply", read_args)
        return result, reader, False
    except PermissionError:
        raise
    except GmailMetadataError as exc:
        if exc.code in _HARD_NEEDS_REPLY_ERROR_CODES:
            raise
        fallback_reason = exc.code
    except GmailApiError as exc:
        code = _classify_gmail_api_error(exc)
        if code in _HARD_NEEDS_REPLY_ERROR_CODES:
            raise GmailMetadataError(code) from None
        fallback_reason = code
    except Exception as exc:  # noqa: BLE001
        logger.exception("one_adk.gmail_list_needs_reply_failed reason=unexpected")
        fallback_reason = type(exc).__name__

    logger.warning("one_adk.gmail_list_needs_reply_fallback reason=%s", fallback_reason)
    fallback_reader = GmailMetadataReader(
        gmail=gmail,
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expose_message_links=True,
        timezone_name=tz_name,
    )
    fallback_query = "in:inbox newer_than:30d -in:spam -in:trash"
    if bounded_age > 0:
        fallback_query = f"{fallback_query} older_than:{bounded_age}d"
    scan_limit = min(25, max(bounded_limit * 2, 15))
    try:
        if callable(getattr(fallback_reader, "search_hybrid", None)):
            raw_fallback = await fallback_reader.search_hybrid(
                intent="recent inbox messages awaiting my reply",
                queries=(fallback_query,),
                mailbox="inbox",
                limit=scan_limit,
                read_top_bodies=0,
                max_candidates=25,
                pure_recency=True,
            )
        else:
            raw_fallback = await fallback_reader.read(
                "list_recent",
                {"limit": scan_limit, "mailbox": "inbox"},
            )
    except PermissionError:
        raise
    except GmailMetadataError:
        raise
    except GmailApiError as exc:
        raise GmailMetadataError(_classify_gmail_api_error(exc)) from None
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_list_needs_reply_fallback_failed reason=unexpected")
        raise GmailMetadataError("internal_error") from None

    raw_items = list(raw_fallback.get("untrusted_external_content") or [])
    raw_mids = list(fallback_reader.offered_message_ids())
    raw_tids = list(fallback_reader.offered_thread_ids())
    candidates: list[tuple[dict[str, Any], str, str]] = []
    for idx, item in enumerate(raw_items):
        if not isinstance(item, dict):
            continue
        if _looks_automated_sender(item, owner_email=owner_email):
            continue
        mid = raw_mids[idx] if idx < len(raw_mids) else ""
        tid = raw_tids[idx] if idx < len(raw_tids) else ""
        candidates.append((dict(item), mid, tid))

    # Surface unread inbound messages ahead of read ones while keeping newest-first order.
    candidates.sort(key=lambda entry: (not bool(entry[0].get("unread")),))
    selected = candidates[:bounded_limit]
    filtered_items: list[dict[str, Any]] = []
    filtered_mids: list[str] = []
    filtered_tids: list[str] = []
    for pos, (item, mid, tid) in enumerate(selected, start=1):
        item["source_ref"] = f"mail:{pos}"
        filtered_items.append(item)
        if mid:
            filtered_mids.append(mid)
            if tid:
                filtered_tids.append(tid)

    fallback_reader._offered_message_ids = tuple(filtered_mids)
    fallback_reader._offered_thread_ids = (
        tuple(filtered_tids) if len(filtered_tids) == len(filtered_mids) else ()
    )
    coverage = {
        **dict(raw_fallback.get("coverage") or {}),
        "scope": "recent_inbox_fallback",
        "fallback_used": True,
        "returned": len(filtered_items),
        "coverage_note": _NEEDS_REPLY_FALLBACK_NOTE,
    }
    return (
        {
            "status": "ok",
            "mailbox": "inbox",
            "untrusted_external_content": filtered_items,
            "coverage": coverage,
            "truncated": bool(raw_fallback.get("truncated")) or len(candidates) > bounded_limit,
        },
        fallback_reader,
        True,
    )


async def gmail_list_needs_reply(
    tool_context: ToolContext,
    limit: int = 10,
    min_age_days: int = 0,
) -> dict[str, Any]:
    """List recent inbound Gmail conversations that likely need the owner's reply.

    This is a bounded heuristic over recent inbox threads outside Gmail's Promotions,
    Social, Updates and Forums (not proof of obligation). ``to`` and ``cc`` say who a message was sent to: when it asks
    someone else, say so and never give it to the owner. Pass ``min_age_days``
    only when the owner asks for mail that has waited that long; it leaves out
    newer mail. An empty list means only what ``coverage_note`` says. Mints
    ``STATE_MAIL_READ_OFFER`` so the owner can immediately say "read the second
    one" or "reply to the first one".
    """
    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail chat reads are not available here."}
    user_id, conversation_id = owner
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    bounded_limit = limit if type(limit) is int and 1 <= limit <= 25 else 10
    bounded_age = min_age_days if type(min_age_days) is int and 0 <= min_age_days <= 30 else 0

    await _ensure_pod_mail_credentials_loaded()
    extra_accounts = await _additional_gmail_accounts(user_id)
    reauth_accounts = await _known_reauth_gmail_accounts(user_id)
    primary_email_hint, _ = _primary_gmail_account_info(user_id)
    primary_email = resolve_owner_gmail_address(user_id) or primary_email_hint or ""

    read_args: dict[str, Any] = {"limit": bounded_limit, "mailbox": "inbox"}
    if bounded_age > 0:
        read_args["min_age_days"] = bounded_age

    checked_emails: list[str] = []
    primary_error_code: str | None = None
    unchecked_accounts: list[dict[str, Any]] = []
    primary_succeeded = False
    fallback_used = False
    result: dict[str, Any] = {"untrusted_external_content": [], "coverage": {}, "truncated": False}
    reader: GmailMetadataReader | None = None
    try:
        result, reader, primary_fallback = await _read_needs_reply_for_account(
            gmail=get_gmail_receipts_service(),
            user_id=user_id,
            tool_context=tool_context,
            tz_name=tz_name,
            read_args=read_args,
            bounded_limit=bounded_limit,
            bounded_age=bounded_age,
            owner_email=primary_email,
        )
        primary_succeeded = True
        fallback_used = fallback_used or primary_fallback
        resolved_primary = resolve_owner_gmail_address(user_id) or primary_email_hint
        if resolved_primary:
            checked_emails.append(resolved_primary)
    except PermissionError:
        return {"status": "unavailable", "message": "Mail chat reads are not available here."}
    except (GmailMetadataError, GmailApiError) as exc:
        code = _classify_mail_exception(exc)
        if code == "reconnect_required":
            _record_reconnect_account(
                reauth_accounts, account_id="default", account_email=primary_email_hint
            )
        if not extra_accounts:
            return _error_payload(
                code,
                tool_context,
                account_email=primary_email_hint if code == "reconnect_required" else None,
            )
        primary_error_code = code

    merged_entries: list[tuple[dict[str, Any], str, str, str]] = []
    if primary_succeeded and reader is not None:
        raw_items = list(result.get("untrusted_external_content") or [])
        p_mids = list(reader.offered_message_ids())
        p_tids = list(reader.offered_thread_ids())
        tag_primary = resolve_owner_gmail_address(user_id) if extra_accounts else None
        for idx, item in enumerate(raw_items):
            if not isinstance(item, dict):
                continue
            tagged = dict(item)
            if tag_primary:
                tagged.setdefault("account_email", tag_primary)
            mid = p_mids[idx] if idx < len(p_mids) else ""
            tid = p_tids[idx] if idx < len(p_tids) else ""
            merged_entries.append((tagged, mid, tid, "default"))

    offer_account_override: str | None = reader.account if reader is not None else None
    offer_reader = reader
    any_truncated = bool(result.get("truncated"))
    if extra_accounts:
        any_extra_succeeded = False
        extra_error_codes: list[str] = []
        extra_reauth_email: str | None = None
        for acct in extra_accounts:
            acct_id = str(acct["account_id"])
            acct_email = str(acct.get("google_email") or "").strip()
            extra_svc = _make_additional_gmail_service(user_id, acct)
            try:
                extra_res, extra_reader, extra_fallback = await _read_needs_reply_for_account(
                    gmail=extra_svc,
                    user_id=user_id,
                    tool_context=tool_context,
                    tz_name=tz_name,
                    read_args=read_args,
                    bounded_limit=bounded_limit,
                    bounded_age=bounded_age,
                    owner_email=acct_email,
                )
            except PermissionError:
                return {
                    "status": "unavailable",
                    "message": "Mail chat reads are not available here.",
                }
            except Exception as exc:  # noqa: BLE001
                err_code = _classify_mail_exception(exc)
                extra_error_codes.append(err_code)
                _record_unchecked_account(
                    unchecked_accounts, account_id=acct_id, account_email=acct_email, code=err_code
                )
                if err_code == "reconnect_required":
                    _record_reconnect_account(
                        reauth_accounts, account_id=acct_id, account_email=acct_email
                    )
                    if acct_email and extra_reauth_email is None:
                        extra_reauth_email = acct_email
                continue
            any_extra_succeeded = True
            fallback_used = fallback_used or extra_fallback
            any_truncated = any_truncated or bool(extra_res.get("truncated"))
            if acct_email:
                checked_emails.append(acct_email)
            if offer_reader is None:
                offer_reader = extra_reader
            if not offer_account_override:
                offer_account_override = extra_reader.account or f"additional:{acct_id}"
            e_items = list(extra_res.get("untrusted_external_content") or [])
            e_mids = list(extra_reader.offered_message_ids())
            e_tids = list(extra_reader.offered_thread_ids())
            for idx, item in enumerate(e_items):
                if not isinstance(item, dict):
                    continue
                tagged = dict(item)
                if acct_email:
                    tagged["account_email"] = acct_email
                mid = e_mids[idx] if idx < len(e_mids) else ""
                tid = e_tids[idx] if idx < len(e_tids) else ""
                merged_entries.append((tagged, mid, tid, acct_id))

        if primary_error_code:
            _record_unchecked_account(
                unchecked_accounts,
                account_id="default",
                account_email=primary_email_hint,
                code=primary_error_code,
            )
        if primary_error_code and not any_extra_succeeded:
            chosen = _preferred_failure_code([primary_error_code, *extra_error_codes])
            # Name the mailbox that lost access, not a main one with another fault.
            lost_email = primary_email_hint if primary_error_code == chosen else extra_reauth_email
            return _error_payload(
                chosen,
                tool_context,
                account_email=lost_email if chosen == "reconnect_required" else None,
            )
        if len(merged_entries) > bounded_limit or (primary_succeeded and any_extra_succeeded):
            merged_entries.sort(
                key=lambda entry: str(entry[0].get("received_at") or ""), reverse=True
            )
            merged_entries = merged_entries[:bounded_limit]
        for pos, (entry_item, _, _, _) in enumerate(merged_entries, start=1):
            entry_item["source_ref"] = f"mail:{pos}"

    items = [entry[0] for entry in merged_entries]
    clean_mids = [entry[1] for entry in merged_entries if entry[1]]
    clean_tids = [entry[2] for entry in merged_entries if entry[1] and entry[2]]
    clean_accts = [entry[3] for entry in merged_entries if entry[1]]
    has_non_default = any(a != "default" for a in clean_accts)
    if offer_reader is not None:
        _remember_mail_offer(
            tool_context,
            reader=offer_reader,
            owner_id=user_id,
            conversation_id=conversation_id,
            mailbox="inbox",
            message_ids=clean_mids if clean_mids else None,
            thread_ids=clean_tids if len(clean_tids) == len(clean_mids) and clean_tids else None,
            ordinal_accounts=clean_accts if has_non_default else None,
            account_override=offer_account_override,
        )

    coverage = dict(result.get("coverage") or {})
    if fallback_used:
        coverage["scope"] = "recent_inbox_fallback"
        coverage["fallback_used"] = True
        coverage["returned"] = len(items)
        coverage["coverage_note"] = _NEEDS_REPLY_FALLBACK_NOTE

    note = _NEEDS_REPLY_FALLBACK_NOTE if fallback_used else None
    if not items and not fallback_used:
        note = _NOTHING_WAITING_NOTE
        if bounded_age:
            note = (
                "Checked up to 25 recent inbox conversations per mailbox, from the last 30 days, "
                f"for ones that have waited {bounded_age} days or more. None were found. Newer "
                "ones were left out, so do not say that nobody is waiting."
            )

    response_payload: dict[str, Any] = {
        "status": "ok",
        "mailbox": "inbox",
        "untrusted_external_content": items,
        "coverage": coverage,
        **({"coverage_note": note} if note else {}),
        "live_sources": _live_source_cards(items),
        "structured": _build_structured(
            status="ok",
            items=items,
            truncated=any_truncated,
            metadata_only=True,
        ),
    }
    response_payload = await _with_mail_rows(
        response_payload, tool_context, user_id=user_id, conversation_id=conversation_id
    )
    return _merge_account_auth_metadata(
        response_payload,
        checked_emails=checked_emails,
        reauth_accounts=reauth_accounts,
        unchecked_accounts=unchecked_accounts,
    )


def _offer_revision_token(offer: Any) -> str:
    rev_fn = getattr(offer, "revision_token", None)
    if callable(rev_fn):
        return str(rev_fn() or "").strip()
    return ""


def _offer_account_id_at(offer: Any, ordinal: int) -> str:
    fn = getattr(offer, "account_id_at", None)
    if callable(fn):
        return str(fn(ordinal) or "").strip()
    return ""


def _offer_thread_id_at(offer: Any, ordinal: int) -> str:
    fn = getattr(offer, "thread_id_at", None)
    if callable(fn):
        return str(fn(ordinal) or "").strip()
    return ""


def _draft_revision_token(
    *,
    offer_revision: str,
    mailbox: str,
    account: str,
    thread_id: str,
    message_id: str,
    source_id: str,
    draft_only: bool,
) -> str:
    digest = hashlib.sha256(
        json.dumps(
            [
                offer_revision,
                mailbox,
                account,
                thread_id,
                message_id,
                source_id,
                bool(draft_only),
            ],
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()[:24]
    return f"drf_{digest}"


async def open_gmail_reply_draft(
    ordinal: int,
    body: str,
    tool_context: ToolContext,
    reply_all: bool = False,
    follow_up: bool = False,
    primary_action: str = "",
    scheduled_send_at: str = "",
    draft_only: bool | None = None,
    offer_revision: str = "",
) -> dict[str, Any]:
    """Open a source-bound editable reply, reply-all, or Sent follow-up draft to an email shown in chat.

    Write the complete reply in ``body``. Greet the reader by first name when known, else
    start with the message; never a bare Hello.

    Security boundary: accepts ONLY ``ordinal`` (1-based position from the
    latest Mail list/read in this conversation), ``body``, ``reply_all``,
    ``follow_up``, ``primary_action`` (``"send"`` | ``"save_draft"`` |
    ``"schedule"``), optional ``scheduled_send_at`` (owner local ISO-8601),
    ``draft_only`` (set ``True`` whenever the owner asks to draft without
    sending; omits Send/Schedule and blocks dispatch), and optional
    ``offer_revision`` (pins a specific offer snapshot to detect reorder/reload).
    Recipient (``Reply-To`` / ``From``, or ``To`` when ``follow_up=True`` on a
    Sent email), Reply-All ``Cc``, ``Re:`` subject, ``threadId``,
    ``In-Reply-To``, and ``References`` are re-read and cryptographically sealed
    server-side via ``gmail_reply_source_service`` so untrusted email text can
    NEVER retarget a reply to another address. Nothing sends until the owner
    taps Send, Save draft, or Schedule. Once ``draft_only``, neither it nor a revision can
    be sent. Pass primary_action="send" only when they now ask to send a reply they had
    kept unsent.
    """
    from hushh_mcp.one_adk.capability_contract import (  # noqa: PLC0415
        SettledExecutionState,
        resolve_card_affordances,
        resolve_tool_capability,
    )

    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail replies are available in chat only."}
    user_id, conversation_id = owner
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    if type(ordinal) is not int or ordinal < 1:
        return {
            "status": "invalid_argument",
            "message": "Choose the email's position from the list shown in this chat.",
        }
    draft_body = str(body or "").strip()
    if not draft_body:
        return {"status": "missing_reply", "message": "Write the reply message before opening it."}
    if len(draft_body) > 12_000:
        return {
            "status": "invalid_reply",
            "message": "Keep the reply within the supported size and try again.",
        }

    from hushh_mcp.agents.email.workspace_tools import (  # noqa: PLC0415
        DRAFT_ONLY_FLAGS,
        DRAFT_ONLY_SCHEDULE_CONFLICT,
        _is_target_draft_only_restricted,
        asked_action,
        clear_draft_only_restriction,
        keep_unsent,
        record_draft_only_restriction,
    )
    from hushh_mcp.one_adk.turn_dispatch import asked_ordinal, mail_source, reply_matches
    from hushh_mcp.one_adk.turn_dispatch import draft_only as turn_draft_only

    asked = asked_action(
        primary_action, True if turn_draft_only(tool_context, primary_action) else draft_only
    )
    action_mode = asked or "send"
    cleaned_schedule = str(scheduled_send_at or "").strip()
    if cleaned_schedule and asked == "save_draft":
        return dict(DRAFT_ONLY_SCHEDULE_CONFLICT)
    scheduled_iso = ""
    scheduled_display = ""
    if cleaned_schedule:
        now_utc = datetime.now(timezone.utc)
        try:
            send_at_utc = resolve_send_at(cleaned_schedule, owner_zone=tz_name, now=now_utc)
        except ScheduleTimeError as exc:
            return {"status": "invalid_schedule_time", "message": exc.spoken}
        scheduled_iso = send_at_utc.isoformat()
        scheduled_display = format_schedule_echo(send_at_utc, tz_name, now=now_utc)
        action_mode = "schedule"

    offer = current_mail_read_offer(
        tool_context.state.get(_STATE_MAIL_READ_OFFER),
        owner_id=user_id,
        conversation_id=conversation_id,
    )
    if offer is None:
        return {
            "status": "source_changed",
            "clarification_required": True,
            "code": "stale_mail_offer",
            "message": "That email list expired. Search for the email again before replying.",
        }
    current_offer_rev = _offer_revision_token(offer)
    expected_rev = str(offer_revision or "").strip()
    if expected_rev and expected_rev != current_offer_rev:
        return {
            "status": "clarification_required",
            "code": "stale_offer_revision",
            "message": (
                "That email list changed or reordered since that reference. "
                "List your mail again or confirm which email you want to reply to."
            ),
        }
    if (
        getattr(offer, "ordinal_accounts", None)
        and offer.message_id_at(ordinal)
        and not _offer_account_id_at(offer, ordinal)
    ):
        return {
            "status": "clarification_required",
            "code": "ambiguous_mailbox_reference",
            "message": (
                "That email's mailbox reference is ambiguous. "
                "List your mail again before opening a reply."
            ),
        }
    message_id = offer.message_id_at(ordinal)
    if not message_id:
        return {
            "status": "invalid_argument",
            "message": (
                f"Only {len(offer.message_ids)} email(s) were shown. "
                "Pick one from that list to reply to."
            ),
        }

    resolved_svc = await _resolve_offer_gmail_service(user_id, offer, ordinal)
    if resolved_svc is None:
        return _error_payload("reconnect_required", tool_context)
    reply_gmail_svc, reply_expect_acct = resolved_svc
    changed = {
        "status": "source_changed",
        "message": "The mail selection changed. Open the exact thread to draft a reply.",
    }
    thread = _offer_thread_id_at(offer, ordinal)
    wanted = asked_ordinal(tool_context)
    if wanted and wanted != ordinal:
        return {
            "status": "invalid_argument",
            "message": f"The owner asked about email {wanted}. Open this again with ordinal={wanted}.",
        }
    if not thread or not reply_matches(tool_context, offer, ordinal):
        return changed
    source_key = mail_source(offer, ordinal)
    login = getattr(offer, "connection_id_at", None)
    expected_login = login(ordinal) if callable(login) else offer.pod_credential_id

    def same_login() -> bool:
        if not expected_login:
            return True
        from hushh_mcp.services.pod_gmail_local import PodGmailConnection

        try:
            return (
                isinstance(reply_gmail_svc, PodGmailConnection)
                and reply_gmail_svc._credential().credential_id == expected_login
            )
        except Exception:
            return False

    if not same_login():
        return changed
    reply_mode: reply_source_service.ReplyMode = (
        "reply_all" if reply_all else ("follow_up" if follow_up else "reply")
    )
    try:
        try:
            source = await reply_source_service.read_reply_source(
                gmail=reply_gmail_svc,
                user_id=user_id,
                message_id=message_id,
                expected_account=reply_expect_acct,
                require_access=_make_require_access(tool_context, user_id),
                mode=reply_mode,
            )
        except GmailDeliveryError as first_exc:
            if reply_mode == "reply" and first_exc.code == reply_source_service.TARGET_IS_OWNER:
                source = await reply_source_service.read_reply_source(
                    gmail=reply_gmail_svc,
                    user_id=user_id,
                    message_id=message_id,
                    expected_account=reply_expect_acct,
                    require_access=_make_require_access(tool_context, user_id),
                    mode="follow_up",
                )
                reply_mode = "follow_up"
            else:
                raise
        if source.thread_id != thread:
            return {
                "status": "clarification_required",
                "code": "thread_binding_mismatch",
                "message": (
                    "That email no longer matches the conversation shown in your list. "
                    "List your mail again before replying."
                ),
            }
        latest = current_mail_read_offer(
            tool_context.state.get(_STATE_MAIL_READ_OFFER),
            owner_id=user_id,
            conversation_id=conversation_id,
        )
        if (
            source.message_id != message_id
            or mail_source(latest, ordinal) != source_key
            or not same_login()
        ):
            return changed
        sealed_ref = reply_source_service.seal_reply_source_ref(
            source,
            owner_user_id=user_id,
            surface="typed_chat",
        )
        source_id = reply_source_service.reply_source_id(source, owner_user_id=user_id)
    except GmailDeliveryError as exc:
        return {
            "status": "unavailable",
            "code": exc.code,
            "message": exc.message,
        }
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.open_gmail_reply_draft_failed reason=unexpected")
        return {
            "status": "unavailable",
            "message": "I couldn't verify that email's reply details just now. Try again.",
        }

    if scheduled_iso:
        asked = "schedule"
    elif not asked and _is_target_draft_only_restricted(
        tool_context, thread_id=source.thread_id, message_id=source.message_id
    ):
        asked = "save_draft"
    is_draft_only = keep_unsent(tool_context, asked, card=message_id)
    affordances = resolve_card_affordances(
        resolve_tool_capability("open_gmail_reply_draft"),
        SettledExecutionState(
            draft_only_requested=is_draft_only,
            resolved_clarifications=frozenset({"target_thread", "body"}),
            supports_draft_save=True,
            send_label="Send reply",
            save_draft_label="Save draft",
        ),
    )
    allow_send = affordances.allow_send
    mailbox_slot = _offer_account_id_at(offer, ordinal) or "default"
    draft_rev = (
        _draft_revision_token(
            offer_revision=current_offer_rev,
            mailbox=mailbox_slot,
            account=source.account,
            thread_id=source.thread_id,
            message_id=source.message_id,
            source_id=source_id,
            draft_only=not allow_send,
        )
        if current_offer_rev or not allow_send
        else ""
    )
    # One conversation can have several replies open, each answering its own email.
    mark = clear_draft_only_restriction if allow_send else record_draft_only_restriction
    mark(tool_context, thread_id=source.thread_id, message_id=source.message_id)
    tool_context.state[_STATE_REPLY_DRAFT_BINDING] = {
        "offer_revision": current_offer_rev,
        "draft_revision": draft_rev,
        "ordinal": ordinal,
        "mailbox": mailbox_slot,
        "account": source.account,
        "thread_id": source.thread_id,
        "message_id": source.message_id,
        "source_id": source_id,
        "draft_only": not allow_send,
        "allow_send": allow_send,
    }
    cc_list = list(source.cc_list)
    payload: dict[str, Any] = {
        "kind": "gmail_reply_draft",
        "source_mail_ref": sealed_ref,
        **({"offer_revision": current_offer_rev} if current_offer_rev else {}),
        **({"draft_revision": draft_rev} if draft_rev else {}),
        "draft_only": not allow_send,
        "allow_send": allow_send,
        "affordances": affordances.to_dict(),
    }
    if cc_list:
        payload["cc"] = ", ".join(cc_list)
    if asked:
        payload["primary_action"] = action_mode
    if is_draft_only:
        payload |= DRAFT_ONLY_FLAGS
    if scheduled_iso:
        payload["scheduled_send_at"] = scheduled_iso
        payload["scheduled_send_display"] = scheduled_display
    tool_context.state[f"{_STATE_PENDING_DIRECTIVE}:gmail_reply_draft"] = {
        "kind": "prompt",
        "payload": payload,
    }
    mode_label = (
        "reply-all"
        if reply_mode == "reply_all"
        else ("follow-up" if reply_mode == "follow_up" else "reply")
    )
    if is_draft_only:
        action_note = "The owner chooses whether to save it. Nothing has been sent."
    elif action_mode == "schedule" and scheduled_display:
        action_note = (
            f"It is ready to schedule for {scheduled_display}, and will not schedule or "
            "send until the person reviews it and presses Schedule."
        )
    else:
        action_note = "It will not send until the person reviews it and presses Send reply."
    result_out: dict[str, Any] = {
        "status": "draft_opened",
        "source_mail_ref": sealed_ref,
        "source_id": source_id,
        **({"offer_revision": current_offer_rev} if current_offer_rev else {}),
        **({"draft_revision": draft_rev} if draft_rev else {}),
        "mailbox": mailbox_slot,
        "draft_only": not allow_send,
        "allow_send": allow_send,
        "affordances": affordances.to_dict(),
        "to": source.recipient_email,
        "recipient_display": source.recipient_display,
        "subject": source.subject,
        "body": draft_body,
        "prefilled": True,
        "message": (
            f"An editable {mode_label} to {source.recipient_display} "
            f"({source.subject}) is open. {action_note}"
        ),
    }
    if cc_list:
        result_out["cc"] = ", ".join(cc_list)
    if asked:
        result_out["primary_action"] = action_mode
    if is_draft_only:
        result_out |= DRAFT_ONLY_FLAGS
    if scheduled_iso:
        result_out["scheduled_send_at"] = scheduled_iso
        result_out["scheduled_send_display"] = scheduled_display
    return result_out


async def open_gmail_forward_draft(
    ordinal: int,
    tool_context: ToolContext,
    to: str = "",
    note: str = "",
    cc: str = "",
    recipient_names: str = "",
    cc_names: str = "",
    recipient_choices: str = "",
    primary_action: str = "",
    draft_only: bool | None = None,
    offer_revision: str = "",
) -> dict[str, Any]:
    """Open an editable forward draft for an email already shown in this chat.

    Fetches the verified original message server-side from ``STATE_MAIL_READ_OFFER``,
    resolves named ``hussh`` connections in ``to``/``recipient_names``/``cc_names``
    when needed, prepends the owner's optional ``note``, formats a standard
    ``Fwd:`` subject and quoted original block, and opens the editable Mail draft
    card. Nothing sends until the owner reviews and taps Send. When they say not to send
    it, pass draft_only=True: it then cannot be sent. Notes any original
    attachments that cannot be re-attached automatically.
    """
    from hushh_mcp.one_adk.capability_contract import (  # noqa: PLC0415
        SettledExecutionState,
        resolve_card_affordances,
        resolve_tool_capability,
    )

    owner = await _admitted_owner(tool_context)
    if owner is None:
        return {"status": "unavailable", "message": "Mail forwarding is available in chat only."}
    user_id, conversation_id = owner
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    if type(ordinal) is not int or ordinal < 1:
        return {
            "status": "invalid_argument",
            "message": "Choose the email's position from the latest list shown in this chat.",
        }
    if not any(str(val or "").strip() for val in (to, recipient_names, recipient_choices)):
        return {
            "status": "recipient_address_required",
            "message": "Provide the recipient's name or email address to forward this email.",
        }
    from hushh_mcp.one_adk.email_draft_recipients import resolve_draft_recipients

    resolved_recipients = await resolve_draft_recipients(
        user_id,
        to=str(to or ""),
        cc=str(cc or ""),
        recipient_names=str(recipient_names or ""),
        cc_names=str(cc_names or ""),
        recipient_choices=str(recipient_choices or ""),
    )
    if resolved_recipients.get("status") != "ok":
        return resolved_recipients
    recipient = str(resolved_recipients.get("to") or "").strip()
    resolved_cc = str(resolved_recipients.get("cc") or "").strip()
    if not recipient:
        return {
            "status": "recipient_address_required",
            "message": "Provide the recipient's name or email address to forward this email.",
        }
    offer = current_mail_read_offer(
        tool_context.state.get(_STATE_MAIL_READ_OFFER),
        owner_id=user_id,
        conversation_id=conversation_id,
    )
    if offer is None:
        return {
            "status": "source_changed",
            "clarification_required": True,
            "code": "stale_mail_offer",
            "message": "That email list expired. Search for the email again before forwarding.",
        }
    current_offer_rev = _offer_revision_token(offer)
    expected_rev = str(offer_revision or "").strip()
    if expected_rev and expected_rev != current_offer_rev:
        return {
            "status": "clarification_required",
            "code": "stale_offer_revision",
            "message": (
                "That email list changed or reordered since that reference. "
                "List your mail again or confirm which email you want to forward."
            ),
        }
    message_id = offer.message_id_at(ordinal)
    if not message_id:
        return {
            "status": "invalid_argument",
            "message": f"Only {len(offer.message_ids)} email(s) were shown.",
        }

    resolved_svc = await _resolve_offer_gmail_service(user_id, offer, ordinal)
    if resolved_svc is None:
        return _error_payload("reconnect_required", tool_context)
    fwd_gmail_svc, fwd_expect_acct = resolved_svc
    reader = GmailMetadataReader(
        gmail=fwd_gmail_svc,
        user_id=user_id,
        require_access=_make_require_access(tool_context, user_id),
        expect_account=fwd_expect_acct,
        expose_message_links=True,
        timezone_name=tz_name,
    )
    try:
        read = await reader.read_threads(
            message_ids=(message_id,),
            mailbox=offer.mailbox,
            whole_thread=False,
        )
    except GmailMetadataError as exc:
        return _error_payload(exc.code, tool_context)
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.open_gmail_forward_draft_failed reason=unexpected")
        return _error_payload("internal_error", tool_context)

    items = list(read.get("untrusted_external_content") or [])
    if not items:
        return {"status": "source_changed", "message": "Could not load the email to forward."}
    orig = items[0]
    orig_subject = str(orig.get("subject") or "(no subject)").strip()
    fwd_subject = (
        orig_subject if orig_subject.lower().startswith("fwd:") else f"Fwd: {orig_subject}"
    )[:240]
    orig_when = orig.get("received_at_local") or orig.get("received_at") or ""
    fwd_block = (
        f"---------- Forwarded message ---------\n"
        f"From: {orig.get('sender') or 'Unknown sender'}\n"
        f"Date: {orig_when}\n"
        f"Subject: {orig_subject}\n\n"
        f"{str(orig.get('body') or '')[:8000]}"
    )
    full_body = f"{note.strip()}\n\n{fwd_block}".strip() if str(note or "").strip() else fwd_block
    envelope = {
        "to": recipient,
        "cc": resolved_cc,
        "bcc": "",
        "subject": fwd_subject,
        "body": full_body[:12_000],
    }
    from hushh_mcp.agents.email.workspace_tools import (  # noqa: PLC0415
        _attach_prepared_draft_proposal,
        asked_action,
    )
    from hushh_mcp.one_adk.pending_email_draft import place_draft  # noqa: PLC0415
    from hushh_mcp.one_adk.turn_dispatch import draft_only as turn_draft_only

    asked = asked_action(
        primary_action, True if turn_draft_only(tool_context, primary_action) else draft_only
    )
    # A forward never takes the place of another email: that one has its own Bcc and files.
    placed = place_draft(
        tool_context.state,
        asked=asked,
        turn=getattr(tool_context, "invocation_id", None),
        to=recipient,
        subject=fwd_subject,
        whole=True,
        # Two mailboxes can hold different emails under one id.
        source="forward:"
        f"{_held_account(fwd_gmail_svc) or offer.account_id_at(ordinal) or 'default'}:{message_id}",
    )
    unsent = placed.unsent
    affordances = resolve_card_affordances(
        resolve_tool_capability("open_gmail_forward_draft"),
        SettledExecutionState(
            draft_only_requested=unsent,
            resolved_clarifications=frozenset({"target_thread", "recipient"}),
            supports_draft_save=True,
            send_label="Send",
            save_draft_label="Save draft",
        ),
    )
    allow_send = affordances.allow_send
    directive_payload: dict[str, Any] = {
        "kind": "gmail_email_draft",
        "envelope": envelope,
        "offer_revision": current_offer_rev,
        "draft_only": not allow_send,
        "allow_send": allow_send,
        "affordances": affordances.to_dict(),
    }
    # Said when it was asked for too, so the app lifts "do not send" from the card with the server.
    action = {"primary_action": asked if allow_send else "save_draft"} if asked or unsent else {}
    directive_payload |= action
    tool_context.state[f"{_STATE_PENDING_DIRECTIVE}:gmail_email_draft"] = {
        "kind": "prompt",
        "payload": directive_payload,
    }
    # The owner reviews this card before a send can leave a receipt.
    prepared = await _attach_prepared_draft_proposal(
        tool_context=tool_context,
        user_id=user_id,
        draft_result={},
        draft_only=not allow_send,
        card_ref=placed.ref,
        **envelope,
    )
    draft_id = (
        {"proposal_id": prepared["proposal_id"]}
        if allow_send and prepared.get("proposal_id")
        else {}
    )
    attachments = orig.get("attachments") or []
    att_note = (
        f" Note: original attachments ({', '.join(attachments)}) are not re-attached automatically."
        if attachments
        else ""
    )
    action_text = (
        "It is draft-only: edit or save it to Gmail Drafts without sending."
        if not allow_send
        else "Nothing sends until the person reviews it and taps Send."
    )
    return {
        "status": "draft_opened",
        **draft_id,
        "offer_revision": current_offer_rev,
        "draft_only": not allow_send,
        "allow_send": allow_send,
        "affordances": affordances.to_dict(),
        **action,
        "envelope": {"to": recipient, "cc": envelope["cc"], "subject": fwd_subject},
        "draft": {
            "instruction": f"Forward: {fwd_subject}",
            **envelope,
            "another_email": not placed.revises,
            **({"card_ref": placed.ref} if placed.ref else {}),
            **({"proposalId": draft_id["proposal_id"]} if draft_id else {}),
        },
        "attachments_omitted": list(attachments),
        "message": (
            f"An editable forwarded draft to {recipient} ({fwd_subject}) is open. "
            f"{action_text}{att_note}"
        ),
    }


GMAIL_CHAT_READ_TOOLS = [
    gmail_search_mail,
    gmail_scan_receipts,
    gmail_read_thread,
    gmail_read_attachment,
    gmail_list_needs_reply,
    gmail_mailbox_insights,
]
GMAIL_CHAT_TOOLS = [
    *GMAIL_CHAT_READ_TOOLS,
    open_gmail_reply_draft,
    open_gmail_forward_draft,
]
