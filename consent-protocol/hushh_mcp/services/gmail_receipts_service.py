"""Gmail receipts connector service for Kai profile.

This service manages:
- OAuth connect/disconnect lifecycle
- encrypted token storage + refresh
- receipt sync runs (manual + scheduled)
- deterministic receipt classification/extraction with optional LLM fallback
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Literal
from urllib.parse import urlencode

import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2 import id_token as google_id_token

from db.connection import dedicated_connection, get_pool
from db.db_client import get_db
from hushh_mcp.agents.email.runtime import (
    EMAIL_RECEIPT_EXTRACTOR_SCHEMA,
    run_email_gene,
)
from hushh_mcp.runtime_settings import (
    APP_SIGNING_KEY_ENV,
    GMAIL_OAUTH_TOKEN_KEY_ENV,
    get_app_runtime_settings,
    get_core_security_settings,
    get_optional_gmail_oauth_token_key,
)
from hushh_mcp.services.actor_identity_service import ActorIdentityService
from hushh_mcp.services.gmail_cache_retention import (
    GMAIL_TERMINAL_RUN_RETENTION_DAYS,
)
from hushh_mcp.services.gmail_nudges import (
    MeetingEvent,
    NudgeMessage,
    NudgeThread,
    extract_meeting_datetime,
    extract_meeting_url,
    looks_like_meeting,
    parse_ics_event,
)
from hushh_mcp.services.gmail_receipt_cutover import (
    GMAIL_RECEIPT_CUTOVER_MESSAGE,
    receipt_storage_status,
    receipt_storage_writes_enabled,
    require_receipt_storage_write,
)
from hushh_mcp.services.kyc_debug_log import message_ref as kyc_message_ref
from hushh_mcp.services.kyc_debug_log import trace as trace_kyc_debug
from hushh_mcp.services.oauth_redirect_policy import (
    allowed_oauth_callback_uris,
    validated_frontend_callback,
)

logger = logging.getLogger(__name__)

_GOOGLE_OAUTH_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
_GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"  # noqa: S105
_GOOGLE_OAUTH_REVOKE_URL = "https://oauth2.googleapis.com/revoke"
_GMAIL_PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile"
_GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"
_GMAIL_MESSAGES_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages"
_GMAIL_THREADS_URL = "https://gmail.googleapis.com/gmail/v1/users/me/threads"
_GMAIL_HISTORY_URL = "https://gmail.googleapis.com/gmail/v1/users/me/history"
_GMAIL_WATCH_URL = "https://gmail.googleapis.com/gmail/v1/users/me/watch"
_GMAIL_STOP_URL = "https://gmail.googleapis.com/gmail/v1/users/me/stop"
# The origin remains environment-derived. Receipt sync and approved delivery
# share this one callback and canonical token store.
_GMAIL_OAUTH_RETURN_PATH = "/one/profile/gmail/oauth/return"
_GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
_GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send"
_GMAIL_COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose"
# Archive, labels, read state and trash. A Google restricted scope: requested
# incrementally on first reviewed use, never as part of a read-only connect.
_GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify"
# Filters, signatures, send-as display name & vacation responder. Requested
# incrementally via purpose="settings" on top of existing grants, strictly
# gated off until verified in Google Cloud Console Data Access.
_GMAIL_SETTINGS_BASIC_SCOPE = "https://www.googleapis.com/auth/gmail.settings.basic"
GmailConnectPurpose = Literal["read", "send", "compose", "modify", "settings", "full"]


def gmail_settings_scope_enabled() -> bool:
    """Gate undeclared Phase-2 gmail.settings.basic scope until Console verified."""
    explicit = str(os.getenv("GMAIL_SETTINGS_SCOPE_ENABLED") or "").strip().lower()
    return explicit in {"1", "true", "yes", "on"}


# Bounds for the inbox scan behind "Needs a reply" nudges: how far back to look,
# how many recent threads to inspect, and how many cards to return.
_NUDGE_INBOX_QUERY = "in:inbox category:primary newer_than:30d"
_NUDGE_MAX_THREADS = 25
_NUDGE_DEFAULT_LIMIT = 10
# Calendar invites carry an .ics attachment; scan recent ones for upcoming meetings.
_NUDGE_MEETING_QUERY = "filename:ics newer_than:45d"
# Plus body-text meeting mentions (emails proposing a meeting without a .ics).
_NUDGE_BODY_MEETING_QUERY = (
    "in:inbox newer_than:14d -category:promotions -category:social "
    '(meeting OR "let\'s meet" OR "meet up" OR "catch up" OR "sync up" OR '
    'zoom OR "google meet" OR "schedule a call" OR "schedule a meeting")'
)
_NUDGE_MAX_MEETINGS = 20
_NUDGE_MEETING_FETCH_CONCURRENCY = 5
# Meeting cards are supplementary to the inbox reply cards. Keep their live
# Gmail work bounded so a mailbox with many calendar invitations never turns
# the whole nudge response into a failed screen load.
_NUDGE_MEETING_FETCH_TIMEOUT_SECONDS = 8.0

_RECEIPT_SUBJECT_RE = re.compile(
    r"\b(receipt|invoice|order(?:\s+confirmation)?|payment|transaction|purchase|paid)\b",
    re.IGNORECASE,
)
_RECEIPT_SNIPPET_RE = re.compile(
    r"\b(thank you for your order|order total|amount paid|receipt|invoice|payment received)\b",
    re.IGNORECASE,
)
_ORDER_ID_RE = re.compile(
    r"\b(?:order|invoice|receipt|transaction)"
    r"(?:\s*(?:id|no|number)\s*[:#-]?\s*|\s*[#:.-]\s*)"
    r"([A-Z0-9-]{4,})\b",
    re.I,
)
_AMOUNT_RE = re.compile(
    r"(?<![A-Z0-9])(?:USD|\$|EUR|€|GBP|£|INR|₹)\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)"
)

_MERCHANT_HINTS = {
    "amazon",
    "apple",
    "uber",
    "lyft",
    "walmart",
    "target",
    "bestbuy",
    "airbnb",
    "booking",
    "expedia",
    "netflix",
    "spotify",
    "paypal",
    "stripe",
    "swiggy",
    "zomato",
    "flipkart",
}
_RUN_CANCELED_MESSAGE = "Gmail sync canceled because the connection was disconnected."
_RUN_STALE_MESSAGE = "Gmail sync expired before completion. Please start a new sync."
_RUN_ORPHANED_MESSAGE = "Gmail sync worker stopped before reporting a final status."
_RUN_INTERRUPTED_MESSAGE = "Gmail sync stopped before completion. You can start another sync."
_RUN_PREEMPTED_MESSAGE = "Older Gmail backfill was paused so a newer sync could run."
_RUN_HISTORY_GAP_MESSAGE = (
    "Gmail history cursor expired. Starting a recovery sync to rebuild the mailbox snapshot."
)
_RUN_MESSAGE_FAILED_LOG_LIMIT = 160
# Status is mounted by the Gmail workspace and can be re-read after OAuth or a
# foreground transition. It must fail before the browser proxy deadline rather
# than holding a shared database connection until the caller has gone away.
_STATUS_SNAPSHOT_TIMEOUT_SECONDS = 10.0
_PERSONAL_MONITOR_FETCH_CONCURRENCY = 6
_PERSONAL_MONITOR_FETCH_ATTEMPTS = 3
_PERSONAL_MONITOR_FETCH_BACKOFF_SECONDS = 0.25


@dataclass
class GmailApiError(RuntimeError):
    message: str
    status_code: int = 500
    payload: dict[str, Any] | None = None
    code: str | None = None
    provider_status_code: int | None = None

    def __str__(self) -> str:
        return self.message


class _HubGmailContentRefused(GmailApiError):
    """Current owner placement refuses hub provider work; never a provider error."""


@dataclass
class ReceiptCandidate:
    gmail_message_id: str
    gmail_thread_id: str | None
    gmail_internal_date: datetime | None
    gmail_history_id: str | None
    labels: list[str]
    subject: str
    snippet: str
    from_name: str | None
    from_email: str | None
    message_id_header: str | None


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _utcnow_iso() -> str:
    return _utcnow().isoformat().replace("+00:00", "Z")


def _int_history_id(value: Any) -> int | None:
    text = _clean_text(value)
    if not text.isdigit():
        return None
    try:
        return int(text)
    except Exception:
        return None


def _history_id_text(value: Any) -> str | None:
    numeric = _int_history_id(value)
    if numeric is None:
        return _clean_text(value) or None
    return str(numeric)


def _max_history_id_text(*values: Any) -> str | None:
    best_numeric: int | None = None
    best_text: str | None = None
    for value in values:
        numeric = _int_history_id(value)
        if numeric is not None:
            if best_numeric is None or numeric > best_numeric:
                best_numeric = numeric
                best_text = str(numeric)
            continue
        text = _clean_text(value) or None
        if text and best_text is None:
            best_text = text
    return best_text


def _google_epoch_ms_to_datetime(value: Any) -> datetime | None:
    text = _clean_text(value)
    if not text.isdigit():
        return None
    try:
        return datetime.fromtimestamp(int(text) / 1000.0, tz=timezone.utc)
    except Exception:
        return None


def _clean_text(value: Any, default: str = "") -> str:
    if not isinstance(value, str):
        return default
    text = value.strip()
    return text or default


def _to_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on", "enabled"}
    if isinstance(value, (int, float)):
        return bool(value)
    return default


def _parse_iso(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, date):
        dt = datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
    else:
        text = _clean_text(value)
        if not text:
            return None
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except Exception:
            try:
                dt = parsedate_to_datetime(text)
            except Exception:
                return None

    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _safe_json_load(raw: str | None) -> dict[str, Any]:
    text = _clean_text(raw)
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _safe_json_obj(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        return _safe_json_load(value)
    return {}


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("utf-8").rstrip("=")


def _b64url_decode(data: str) -> bytes:
    padded = data + "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(padded.encode("utf-8"))


def _email_domain(email: str | None) -> str | None:
    if not email or "@" not in email:
        return None
    return email.split("@", 1)[1].strip().lower() or None


def _currency_from_symbol(raw: str) -> str:
    if "$" in raw:
        return "USD"
    if "€" in raw:
        return "EUR"
    if "£" in raw:
        return "GBP"
    if "₹" in raw:
        return "INR"
    if "USD" in raw.upper():
        return "USD"
    if "EUR" in raw.upper():
        return "EUR"
    if "GBP" in raw.upper():
        return "GBP"
    if "INR" in raw.upper():
        return "INR"
    return "USD"


# The disconnect rotates the primary generation before cleanup. Preserve only
# monitors backed by their own additional-account Mail grant, including when
# recovering a disconnect that already removed the primary row.
_CLEAR_PRIMARY_FOLLOWUPS = """DELETE FROM calendar_email_followup_monitors m
    WHERE m.user_id = :user_id AND m.enabled=TRUE AND (
      m.account_id = 'default' OR NOT EXISTS (
        SELECT 1 FROM google_calendar_additional_accounts a
        WHERE a.user_id=m.user_id AND a.account_id=m.account_id
          AND a.gmail_read_generation=m.mail_generation
      )
    )"""


class GmailReceiptsService:
    def __init__(self) -> None:
        self._db = None
        self._http_timeout = float(os.getenv("GMAIL_RECEIPT_HTTP_TIMEOUT_SECONDS", "25") or "25")
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._sync_tasks_by_run_id: dict[str, asyncio.Task[Any]] = {}
        self._schedule_loop_task: asyncio.Task[Any] | None = None

    @property
    def db(self):
        if self._db is None:
            self._db = get_db()
        return self._db

    def _oauth_client_id(self) -> str:
        return _clean_text(os.getenv("GMAIL_OAUTH_CLIENT_ID"))

    def _oauth_client_secret(self) -> str:
        return _clean_text(os.getenv("GMAIL_OAUTH_CLIENT_SECRET"))

    def _oauth_redirect_uri(self) -> str:
        return _clean_text(os.getenv("GMAIL_OAUTH_REDIRECT_URI"))

    def _expected_oauth_redirect_uri(self) -> str:
        return validated_frontend_callback(
            get_app_runtime_settings().app_frontend_origin, _GMAIL_OAUTH_RETURN_PATH
        )

    def _resolve_oauth_redirect_uri(self, requested_redirect_uri: str | None) -> str:
        """Validate the caller echo against this environment's callback policy.

        OAuth state integrity alone does not make a caller-selected callback
        safe: a state token can faithfully preserve an untrusted origin. Keep
        the configured secret and APP_FRONTEND_ORIGIN in lockstep, then accept
        the canonical callback or its explicitly admitted domain alias.
        """

        configured_redirect = self._oauth_redirect_uri()
        expected_redirect = self._expected_oauth_redirect_uri()
        if not configured_redirect or not expected_redirect:
            raise GmailApiError("Gmail OAuth callback is not configured", status_code=503)
        if not hmac.compare_digest(configured_redirect, expected_redirect):
            logger.error("gmail.receipts.oauth_redirect_configuration_mismatch")
            raise GmailApiError(
                "Gmail OAuth callback configuration does not match this environment",
                status_code=503,
            )

        requested_redirect = _clean_text(requested_redirect_uri)
        if requested_redirect and requested_redirect not in allowed_oauth_callback_uris(
            configured_redirect
        ):
            raise GmailApiError("Gmail OAuth redirect URI is not allowed", status_code=400)
        return requested_redirect or configured_redirect

    def _state_secret(self) -> str:
        try:
            return get_core_security_settings().app_signing_key
        except ValueError:
            pass
        if self._allow_local_dev_fallback():
            logger.warning("gmail.receipts.state_secret_local_dev_fallback_enabled")
            return "gmail-receipts-local-dev-secret"
        raise RuntimeError(
            f"{APP_SIGNING_KEY_ENV} is required for Gmail OAuth state signing. "
            f"Set {APP_SIGNING_KEY_ENV} or enable GMAIL_ALLOW_LOCAL_DEV_FALLBACK only in local development."
        )

    def _allow_local_dev_fallback(self) -> bool:
        if not _to_bool(os.getenv("GMAIL_ALLOW_LOCAL_DEV_FALLBACK"), False):
            return False
        environment = _clean_text(os.getenv("ENVIRONMENT"), "development").lower()
        return environment in {"development", "dev", "local"}

    def _webhook_auth_enabled(self) -> bool:
        raw = os.getenv("GMAIL_WEBHOOK_AUTH_ENABLED")
        if raw is not None:
            return _to_bool(raw, True)
        environment = _clean_text(os.getenv("ENVIRONMENT"), "development").lower()
        return environment not in {"development", "dev", "local", "test"}

    def _webhook_audience(self) -> str:
        return _clean_text(os.getenv("GMAIL_WEBHOOK_AUDIENCE"))

    def _webhook_service_account_email(self) -> str:
        return _clean_text(os.getenv("GMAIL_WEBHOOK_SERVICE_ACCOUNT_EMAIL")).lower()

    def _verify_webhook_ingress_sync(self, *, headers: dict[str, str]) -> dict[str, Any]:
        if not self._webhook_auth_enabled():
            return {"verified": False, "auth_disabled": True}

        audience = self._webhook_audience()
        if not audience:
            raise GmailApiError(
                "Gmail webhook audience is not configured",
                status_code=503,
            )

        normalized_headers = {
            _clean_text(key).lower(): value for key, value in headers.items() if _clean_text(key)
        }
        authorization = _clean_text(normalized_headers.get("authorization"))
        if not authorization.startswith("Bearer "):
            raise GmailApiError(
                "Missing Gmail Pub/Sub bearer token",
                status_code=401,
            )

        token = authorization.removeprefix("Bearer ").strip()
        if not token:
            raise GmailApiError(
                "Missing Gmail Pub/Sub bearer token",
                status_code=401,
            )

        try:
            claims = google_id_token.verify_oauth2_token(
                token,
                GoogleAuthRequest(),
                audience=audience,
            )
        except Exception as exc:
            raise GmailApiError(
                "Gmail Pub/Sub webhook token validation failed",
                status_code=401,
            ) from exc

        if not isinstance(claims, dict):
            raise GmailApiError(
                "Gmail Pub/Sub webhook token payload is invalid",
                status_code=401,
            )

        expected_email = self._webhook_service_account_email()
        if expected_email:
            token_email = _clean_text(claims.get("email")).lower()
            if token_email != expected_email:
                raise GmailApiError(
                    "Gmail Pub/Sub webhook token subject is not authorized",
                    status_code=403,
                )

        if "email_verified" in claims and not _to_bool(claims.get("email_verified"), False):
            raise GmailApiError(
                "Gmail Pub/Sub webhook token email is not verified",
                status_code=403,
            )

        return claims

    async def verify_webhook_ingress(self, *, headers: dict[str, str]) -> dict[str, Any]:
        return await asyncio.to_thread(self._verify_webhook_ingress_sync, headers=headers)

    def _token_key(self) -> bytes:
        configured = _clean_text(get_optional_gmail_oauth_token_key())
        if configured:
            try:
                decoded = base64.urlsafe_b64decode(configured.encode("utf-8"))
                if len(decoded) in {16, 24, 32}:
                    return decoded
            except Exception:
                pass
            raw = configured.encode("utf-8")
            if len(raw) in {16, 24, 32}:
                return raw
        if self._allow_local_dev_fallback():
            fallback_secret = self._state_secret()
            logger.warning("gmail.receipts.token_key_local_dev_fallback_enabled")
            return hashlib.sha256(f"{fallback_secret}::gmail-token-dev".encode("utf-8")).digest()
        raise RuntimeError(
            f"{GMAIL_OAUTH_TOKEN_KEY_ENV} is required for Gmail token storage. "
            "Set a 16/24/32-byte key or enable GMAIL_ALLOW_LOCAL_DEV_FALLBACK only in local development."
        )

    def is_configured(self) -> bool:
        return bool(
            self._oauth_client_id()
            and self._oauth_client_secret()
            and self._oauth_redirect_uri()
            and self._expected_oauth_redirect_uri()
            and hmac.compare_digest(self._oauth_redirect_uri(), self._expected_oauth_redirect_uri())
        )

    def _sync_enabled(self) -> bool:
        raw = os.getenv("KAI_GMAIL_RECEIPTS_SYNC_ENABLED")
        if raw is not None:
            return _to_bool(raw, True)
        environment = _clean_text(os.getenv("ENVIRONMENT"), "development").lower()
        return environment not in {"development", "dev", "local", "local-uatdb", "test"}

    def _auto_interval_seconds(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_SYNC_LOOP_SECONDS"), "3600")
        try:
            return max(300, int(raw))
        except Exception:
            return 3600

    def _daily_sync_age_hours(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_DAILY_SYNC_HOURS"), "24")
        try:
            return max(6, int(raw))
        except Exception:
            return 24

    def _max_messages_per_sync(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_MAX_MESSAGES_PER_SYNC"), "300")
        try:
            return max(50, min(2000, int(raw)))
        except Exception:
            return 300

    def _metadata_batch_size(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_METADATA_BATCH_SIZE"), "20")
        try:
            return max(5, min(50, int(raw)))
        except Exception:
            return 20

    def _bootstrap_recent_days(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_BOOTSTRAP_RECENT_DAYS"), "30")
        try:
            return max(7, min(120, int(raw)))
        except Exception:
            return 30

    def _full_sync_days(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_FULL_SYNC_DAYS"), "365")
        try:
            return max(self._bootstrap_recent_days(), min(1095, int(raw)))
        except Exception:
            return 365

    def _backfill_chunk_days(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_BACKFILL_CHUNK_DAYS"), "60")
        try:
            return max(14, min(180, int(raw)))
        except Exception:
            return 60

    def _watch_topic_name(self) -> str:
        return _clean_text(os.getenv("GMAIL_PUBSUB_TOPIC_NAME"))

    def _watch_enabled(self) -> bool:
        return bool(self._watch_topic_name())

    def _webhook_subscription(self) -> str:
        return _clean_text(os.getenv("GMAIL_WEBHOOK_SUBSCRIPTION"))

    def _watch_label_ids(self) -> list[str]:
        raw = _clean_text(os.getenv("GMAIL_PUBSUB_LABEL_IDS"), "CATEGORY_PURCHASES")
        labels = [part.strip() for part in raw.split(",") if part.strip()]
        return labels or ["CATEGORY_PURCHASES"]

    def _watch_renew_before_seconds(self) -> int:
        raw = _clean_text(os.getenv("GMAIL_PUBSUB_RENEW_BEFORE_SECONDS"), "86400")
        try:
            return max(3600, int(raw))
        except Exception:
            return 86400

    def _watch_notification_stale_hours(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_NOTIFICATION_STALE_HOURS"), "24")
        try:
            return max(6, int(raw))
        except Exception:
            return 24

    def _sync_run_stale_ttl_seconds(self) -> int:
        raw = _clean_text(os.getenv("KAI_GMAIL_RECEIPTS_RUN_STALE_TTL_SECONDS"), "900")
        try:
            return max(60, int(raw))
        except Exception:
            return 900

    async def _execute_raw_async(self, sql: str, params: dict[str, Any] | None = None):
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    async def _refresh_receipt_total_cache(self, *, user_id: str) -> int:
        result = await self._execute_raw_async(
            "SELECT COUNT(*) AS total FROM kai_gmail_receipts WHERE user_id = :user_id",
            {"user_id": user_id},
        )
        total = int(result.data[0].get("total") or 0) if result.data else 0
        await self._execute_raw_async(
            """
            UPDATE kai_gmail_connections
            SET receipt_total = :receipt_total,
                updated_at = NOW()
            WHERE user_id = :user_id
            """,
            {"user_id": user_id, "receipt_total": total},
        )
        return total

    def _sync_run_activity_at(self, row: dict[str, Any] | None) -> datetime | None:
        if not row:
            return None
        for key in ("updated_at", "started_at", "requested_at", "created_at"):
            parsed = _parse_iso(row.get(key))
            if parsed is not None:
                return parsed
        return None

    def _is_stale_active_run(self, row: dict[str, Any] | None) -> bool:
        activity_at = self._sync_run_activity_at(row)
        if activity_at is None:
            return False
        return (_utcnow() - activity_at).total_seconds() >= self._sync_run_stale_ttl_seconds()

    def _sync_task_for_run(self, run_id: str) -> asyncio.Task[Any] | Any | None:
        task = self._sync_tasks_by_run_id.get(run_id)
        if task is None:
            return None
        done = getattr(task, "done", None)
        if callable(done) and done():
            self._sync_tasks_by_run_id.pop(run_id, None)
        return task

    def _cancel_local_sync_task(self, run_id: str) -> None:
        task = self._sync_task_for_run(run_id)
        if task is None:
            return
        try:
            task.cancel()
        except Exception:
            logger.warning("gmail.sync.cancel_local_task_failed run_id=%s", run_id)

    def _mark_run_terminal(self, *, run_id: str, status: str, error_message: str | None) -> None:
        self.db.execute_raw(
            """
            UPDATE kai_gmail_sync_runs
            SET status = :status,
                error_message = :error_message,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
            WHERE run_id = :run_id
              AND status IN ('queued', 'running')
            """,
            {
                "run_id": run_id,
                "status": status,
                "error_message": error_message,
            },
        )

    async def _mark_run_terminal_async(
        self,
        *,
        run_id: str,
        status: str,
        error_message: str | None,
    ) -> None:
        await self._execute_raw_async(
            """
            UPDATE kai_gmail_sync_runs
            SET status = :status,
                error_message = :error_message,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
            WHERE run_id = :run_id
              AND status IN ('queued', 'running')
            """,
            {
                "run_id": run_id,
                "status": status,
                "error_message": error_message,
            },
        )

    def _update_connection_sync_status(
        self,
        *,
        user_id: str,
        status: str,
        error_message: str | None,
    ) -> None:
        self.db.execute_raw(
            """
            UPDATE kai_gmail_connections
            SET last_sync_status = :status,
                last_sync_error = :error_message,
                updated_at = NOW()
            WHERE user_id = :user_id
            """,
            {
                "user_id": user_id,
                "status": status,
                "error_message": error_message,
            },
        )

    def _clear_interrupted_connection_sync_state(self, *, user_id: str) -> None:
        """Keep a server restart from becoming a permanent Gmail health error."""

        self.db.execute_raw(
            """
            UPDATE kai_gmail_connections
            SET last_sync_status = CASE
                    WHEN last_sync_status IN ('queued', 'running') THEN 'idle'
                    ELSE last_sync_status
                END,
                last_sync_error = CASE
                    WHEN last_sync_status IN ('queued', 'running') THEN NULL
                    ELSE last_sync_error
                END,
                bootstrap_state = CASE
                    WHEN bootstrap_state IN ('queued', 'running') THEN 'idle'
                    ELSE bootstrap_state
                END,
                updated_at = NOW()
            WHERE user_id = :user_id
            """,
            {"user_id": user_id},
        )

    @staticmethod
    async def _clear_interrupted_connection_sync_state_in_tx(*, conn: Any, user_id: str) -> None:
        await conn.execute(
            """
            UPDATE kai_gmail_connections
            SET last_sync_status = CASE
                    WHEN last_sync_status IN ('queued', 'running') THEN 'idle'
                    ELSE last_sync_status
                END,
                last_sync_error = CASE
                    WHEN last_sync_status IN ('queued', 'running') THEN NULL
                    ELSE last_sync_error
                END,
                bootstrap_state = CASE
                    WHEN bootstrap_state IN ('queued', 'running') THEN 'idle'
                    ELSE bootstrap_state
                END,
                updated_at = NOW()
            WHERE user_id = $1
            """,
            user_id,
        )

    async def _recover_active_run_in_tx(self, *, conn: Any, run: dict[str, Any]) -> bool:
        run_id = _clean_text(run.get("run_id"))
        user_id = _clean_text(run.get("user_id"))
        if not run_id or not user_id:
            return False

        task = self._sync_task_for_run(run_id)
        if task is not None:
            done = getattr(task, "done", None)
            if callable(done) and done():
                cancelled = False
                cancelled_fn = getattr(task, "cancelled", None)
                if callable(cancelled_fn):
                    cancelled = bool(cancelled_fn())
                status = "canceled"
                error_message = _RUN_CANCELED_MESSAGE if cancelled else _RUN_INTERRUPTED_MESSAGE
                await conn.execute(
                    """
                    UPDATE kai_gmail_sync_runs
                    SET status = $2,
                        error_message = $3,
                        completed_at = COALESCE(completed_at, NOW()),
                        updated_at = NOW()
                    WHERE run_id = $1
                      AND status IN ('queued', 'running')
                    """,
                    run_id,
                    status,
                    error_message,
                )
                await self._clear_interrupted_connection_sync_state_in_tx(
                    conn=conn,
                    user_id=user_id,
                )
                return True
            if self._is_stale_active_run(run):
                await conn.execute(
                    """
                    UPDATE kai_gmail_sync_runs
                    SET status = 'canceled',
                        error_message = $2,
                        completed_at = COALESCE(completed_at, NOW()),
                        updated_at = NOW()
                    WHERE run_id = $1
                      AND status IN ('queued', 'running')
                    """,
                    run_id,
                    _RUN_STALE_MESSAGE,
                )
                await self._clear_interrupted_connection_sync_state_in_tx(
                    conn=conn,
                    user_id=user_id,
                )
                self._cancel_local_sync_task(run_id)
                return True
            return False

        if not self._is_stale_active_run(run):
            return False

        await conn.execute(
            """
            UPDATE kai_gmail_sync_runs
            SET status = 'canceled',
                error_message = $2,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
            WHERE run_id = $1
              AND status IN ('queued', 'running')
            """,
            run_id,
            _RUN_STALE_MESSAGE,
        )
        await self._clear_interrupted_connection_sync_state_in_tx(
            conn=conn,
            user_id=user_id,
        )
        return True

    def _reconcile_active_runs(self, *, user_id: str, run_id: str | None = None) -> None:
        if not user_id:
            return
        sql = """
            SELECT run_id, user_id, status, requested_at, started_at, completed_at, updated_at
            FROM kai_gmail_sync_runs
            WHERE user_id = :user_id
              AND status IN ('queued', 'running')
        """
        params: dict[str, Any] = {"user_id": user_id}
        if run_id:
            sql += " AND run_id = :run_id"
            params["run_id"] = run_id
        rows = self.db.execute_raw(sql, params).data
        for row in rows:
            current = dict(row)
            current_run_id = _clean_text(current.get("run_id"))
            if not current_run_id:
                continue
            task = self._sync_task_for_run(current_run_id)
            if task is not None:
                done = getattr(task, "done", None)
                if callable(done) and done():
                    cancelled = False
                    cancelled_fn = getattr(task, "cancelled", None)
                    if callable(cancelled_fn):
                        cancelled = bool(cancelled_fn())
                    status = "canceled"
                    error_message = _RUN_CANCELED_MESSAGE if cancelled else _RUN_INTERRUPTED_MESSAGE
                    self._mark_run_terminal(
                        run_id=current_run_id,
                        status=status,
                        error_message=error_message,
                    )
                    self._clear_interrupted_connection_sync_state(user_id=user_id)
                elif self._is_stale_active_run(current):
                    self._mark_run_terminal(
                        run_id=current_run_id,
                        status="canceled",
                        error_message=_RUN_STALE_MESSAGE,
                    )
                    self._clear_interrupted_connection_sync_state(user_id=user_id)
                    self._cancel_local_sync_task(current_run_id)
                continue
            if not self._is_stale_active_run(current):
                continue
            self._mark_run_terminal(
                run_id=current_run_id,
                status="canceled",
                error_message=_RUN_STALE_MESSAGE,
            )
            self._clear_interrupted_connection_sync_state(user_id=user_id)

    def _llm_fallback_enabled(self) -> bool:
        return _to_bool(os.getenv("GMAIL_RECEIPT_LLM_FALLBACK_ENABLED"), False)

    def _build_state_token(
        self,
        *,
        user_id: str,
        redirect_uri: str,
        purpose: GmailConnectPurpose = "read",
    ) -> str:
        issued_at = _utcnow()
        payload = {
            "uid": user_id,
            "redirect_uri": redirect_uri,
            "purpose": purpose,
            "iat": int(issued_at.timestamp()),
            # Preserve sub-second ordering so a disconnect can invalidate an
            # OAuth popup opened just before it, without making a new attempt
            # in that same second wait for a retry.
            "iat_ms": int(issued_at.timestamp() * 1000),
            "exp": int((issued_at + timedelta(minutes=10)).timestamp()),
            "nonce": uuid.uuid4().hex,
        }
        encoded = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        signature = hmac.new(
            self._state_secret().encode("utf-8"),
            encoded.encode("utf-8"),
            hashlib.sha256,
        ).digest()
        return f"{encoded}.{_b64url_encode(signature)}"

    def _verify_state_token(
        self, *, state: str, user_id: str, redirect_uri: str | None
    ) -> dict[str, Any]:
        parts = state.split(".")
        if len(parts) != 2:
            raise GmailApiError("Invalid OAuth state token", status_code=400)
        payload_part, sig_part = parts
        expected = hmac.new(
            self._state_secret().encode("utf-8"),
            payload_part.encode("utf-8"),
            hashlib.sha256,
        ).digest()
        try:
            provided = _b64url_decode(sig_part)
        except Exception as exc:
            raise GmailApiError("Invalid OAuth state signature", status_code=400) from exc
        if not hmac.compare_digest(expected, provided):
            raise GmailApiError("OAuth state verification failed", status_code=400)

        try:
            payload = _safe_json_load(_b64url_decode(payload_part).decode("utf-8"))
        except Exception as exc:
            raise GmailApiError("Invalid OAuth state payload", status_code=400) from exc
        if _clean_text(payload.get("uid")) != user_id:
            raise GmailApiError("OAuth state user mismatch", status_code=403)
        signed_redirect = _clean_text(payload.get("redirect_uri"))
        if not signed_redirect or (redirect_uri is not None and signed_redirect != redirect_uri):
            raise GmailApiError("OAuth redirect mismatch", status_code=400)
        try:
            exp = int(payload.get("exp") or 0)
            issued_at = int(payload.get("iat") or 0)
            issued_at_ms = int(payload.get("iat_ms") or issued_at * 1000)
        except (TypeError, ValueError) as exc:
            raise GmailApiError("OAuth state is invalid", status_code=400) from exc
        if exp <= int(_utcnow().timestamp()):
            raise GmailApiError("OAuth state expired", status_code=400)
        if issued_at <= 0 or issued_at > int(_utcnow().timestamp()):
            raise GmailApiError("OAuth state is invalid", status_code=400)
        if issued_at_ms <= 0 or issued_at_ms > int(_utcnow().timestamp() * 1000):
            raise GmailApiError("OAuth state is invalid", status_code=400)
        if payload.get("purpose", "read") not in {
            "read",
            "send",
            "compose",
            "modify",
            "settings",
            "full",
        }:
            raise GmailApiError("Invalid Gmail OAuth purpose", status_code=400)
        return payload

    @staticmethod
    def _oauth_scopes_for_purpose(purpose: GmailConnectPurpose) -> tuple[str, ...]:
        if purpose == "full":
            # Google OAuth 2.0 Granular Consent renders individual checkboxes
            # (plus "Select all") for every Mail capability in one authorization
            # step. Partial checkbox grants remain valid and are reflected
            # verbatim via scope_csv on completion.
            return (
                "openid",
                "email",
                "profile",
                _GMAIL_READONLY_SCOPE,
                _GMAIL_SEND_SCOPE,
                _GMAIL_COMPOSE_SCOPE,
                _GMAIL_MODIFY_SCOPE,
            )
        if purpose == "settings":
            if not gmail_settings_scope_enabled():
                raise GmailApiError(
                    "Gmail settings permission is currently unavailable pending Google OAuth scope verification.",
                    status_code=403,
                    code="GMAIL_SETTINGS_SCOPE_DISABLED",
                )
            # Filters, signatures, and vacation responder (incremental add-on).
            return (
                "openid",
                "email",
                "profile",
                _GMAIL_READONLY_SCOPE,
                _GMAIL_SETTINGS_BASIC_SCOPE,
            )
        if purpose == "compose":
            # Provider-side draft creation is a distinct, explicitly selected
            # capability. It does not silently opt every Mail connection into
            # Gmail's broader draft-management permission.
            return ("openid", "email", "profile", _GMAIL_READONLY_SCOPE, _GMAIL_COMPOSE_SCOPE)
        if purpose == "modify":
            # Mailbox organization is likewise its own explicit capability; the
            # web connect adds it on top of existing grants (include_granted_scopes).
            return ("openid", "email", "profile", _GMAIL_READONLY_SCOPE, _GMAIL_MODIFY_SCOPE)
        if purpose == "send":
            # The reviewed send path requests this incrementally in Chat and
            # in the Gmail workspace's information-request flow.
            return ("openid", "email", "profile", _GMAIL_READONLY_SCOPE, _GMAIL_SEND_SCOPE)
        return ("openid", "email", "profile", _GMAIL_READONLY_SCOPE)

    @staticmethod
    def _token_aad(user_id: str | None, field: str) -> bytes | None:
        owner = _clean_text(user_id)
        if not owner:
            return None
        return f"gmail-oauth-token:v1:{owner}:{field}".encode("utf-8")

    def _encrypt_token(self, token: str, *, aad: bytes | None = None) -> dict[str, str]:
        aesgcm = AESGCM(self._token_key())
        nonce = os.urandom(12)
        encrypted = aesgcm.encrypt(nonce, token.encode("utf-8"), aad)
        cipher = encrypted[:-16]
        tag = encrypted[-16:]
        return {
            "ciphertext": base64.urlsafe_b64encode(cipher).decode("utf-8"),
            "iv": base64.urlsafe_b64encode(nonce).decode("utf-8"),
            "tag": base64.urlsafe_b64encode(tag).decode("utf-8"),
        }

    def _decrypt_token(
        self,
        ciphertext: str | None,
        iv: str | None,
        tag: str | None,
        *,
        aad: bytes | None = None,
    ) -> str | None:
        c = _clean_text(ciphertext)
        i = _clean_text(iv)
        t = _clean_text(tag)
        if not c or not i or not t:
            return None
        aesgcm = AESGCM(self._token_key())
        raw_iv = base64.urlsafe_b64decode(i.encode("utf-8"))
        raw_ct = base64.urlsafe_b64decode(c.encode("utf-8")) + base64.urlsafe_b64decode(
            t.encode("utf-8")
        )
        try:
            plaintext = aesgcm.decrypt(raw_iv, raw_ct, aad)
        except Exception:
            if aad is None:
                return None
            # Legacy pre-AAD rows decrypt cleanly with aad=None; rows encrypted
            # with a different owner's AAD still fail tag verification here.
            try:
                plaintext = aesgcm.decrypt(raw_iv, raw_ct, None)
            except Exception:
                return None
        return plaintext.decode("utf-8")

    def _seal_token(self, token: str, *, user_id: str | None, field: str) -> dict[str, str]:
        if getattr(self._encrypt_token, "__func__", None) is GmailReceiptsService._encrypt_token:
            return self._encrypt_token(token, aad=self._token_aad(user_id, field))
        return self._encrypt_token(token)

    def _unseal_token(
        self,
        ciphertext: str | None,
        iv: str | None,
        tag: str | None,
        *,
        user_id: str | None,
        field: str,
    ) -> str | None:
        if getattr(self._decrypt_token, "__func__", None) is GmailReceiptsService._decrypt_token:
            return self._decrypt_token(ciphertext, iv, tag, aad=self._token_aad(user_id, field))
        return self._decrypt_token(ciphertext, iv, tag)

    async def _http_post_form(
        self, url: str, data: dict[str, Any], headers: dict[str, str] | None = None
    ) -> dict[str, Any]:
        timeout = httpx.Timeout(self._http_timeout)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(url, data=data, headers=headers)
        try:
            parsed = response.json()
        except Exception:
            parsed = {}
        payload = parsed if isinstance(parsed, dict) else {}
        if response.status_code >= 400:
            message = _clean_text(payload.get("error_description")) or _clean_text(
                payload.get("error")
            )
            status_code = 401 if response.status_code in {400, 401, 403} else 502
            raise GmailApiError(
                message or f"Google request failed ({response.status_code})",
                status_code=status_code,
                payload=payload,
                provider_status_code=response.status_code,
            )
        return payload

    async def _http_post_json(
        self, url: str, *, token: str, payload: dict[str, Any], expected_status: int | None = None
    ) -> dict[str, Any]:
        timeout = httpx.Timeout(self._http_timeout)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(
                url,
                json=payload,
                headers={"Authorization": f"Bearer {token}"},
            )
        try:
            parsed = response.json()
        except Exception:
            parsed = {}
        if response.status_code >= 400 or (
            expected_status is not None and response.status_code != expected_status
        ):
            status_code = 401 if response.status_code in {400, 401, 403} else response.status_code
            raise GmailApiError(
                f"Gmail API request failed ({response.status_code})",
                status_code=status_code,
                payload=parsed if isinstance(parsed, dict) else {},
                provider_status_code=response.status_code,
            )
        return parsed if isinstance(parsed, dict) else {}

    async def _http_get_json(
        self, url: str, *, token: str, params: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        timeout = httpx.Timeout(self._http_timeout)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.get(
                url,
                params=params,
                headers={"Authorization": f"Bearer {token}"},
            )
        try:
            payload = response.json()
        except Exception:
            payload = {}
        if response.status_code >= 400:
            if response.status_code in {401, 403}:
                raise GmailApiError(
                    "Gmail authorization failed",
                    status_code=401,
                    payload=payload,
                    provider_status_code=response.status_code,
                )
            if response.status_code == 404:
                raise GmailApiError(
                    "Gmail resource was not found",
                    status_code=404,
                    payload=payload,
                    provider_status_code=response.status_code,
                )
            raise GmailApiError(
                f"Gmail API request failed ({response.status_code})",
                status_code=502,
                payload=payload,
                provider_status_code=response.status_code,
            )
        return payload if isinstance(payload, dict) else {}

    async def _register_watch(self, *, access_token: str) -> dict[str, Any]:
        if not self._watch_enabled():
            return {
                "watch_status": "not_configured",
                "watch_expiration_at": None,
                "history_id": None,
            }

        payload = {
            "topicName": self._watch_topic_name(),
            "labelIds": self._watch_label_ids(),
            "labelFilterAction": "include",
        }
        response = await self._http_post_json(_GMAIL_WATCH_URL, token=access_token, payload=payload)
        return {
            "watch_status": "active",
            "watch_expiration_at": _google_epoch_ms_to_datetime(response.get("expiration")),
            "history_id": _history_id_text(response.get("historyId")),
        }

    def _require_legacy_gmail_publication_sync(self, *, user_id: str) -> None:
        from hushh_mcp.services.google_connection_service import (  # noqa: PLC0415
            GoogleConnectionError,
            GoogleConnectionService,
        )
        from hushh_mcp.services.google_connector_transition_store import (  # noqa: PLC0415
            PRIVATE_AGENT_REQUIRED_REASON,
            legacy_publication_closed,
            require_legacy_publication,
        )

        if self._db is None and not os.getenv("DATABASE_URL"):
            return
        engine = getattr(self.db, "engine", None)
        if engine is not None:
            dialect = getattr(getattr(engine, "dialect", None), "name", "")
            if dialect == "postgresql":
                with engine.begin() as connection:
                    GoogleConnectionService._lock_google_owner(connection, user_id)
                    require_legacy_publication(connection, user_id)
                return
            from sqlalchemy import inspect as sa_inspect  # noqa: PLC0415
            from sqlalchemy import text as sa_text  # noqa: PLC0415

            with engine.begin() as connection:
                if not sa_inspect(connection).has_table("personal_agent_registry"):
                    return
                row = (
                    connection.execute(
                        sa_text(
                            "SELECT deployment_target, backend_metadata FROM personal_agent_registry WHERE user_id = :owner"
                        ),
                        {"owner": user_id},
                    )
                    .mappings()
                    .first()
                )
                if legacy_publication_closed(dict(row) if row else None):
                    raise GoogleConnectionError(
                        "Use your private agent to connect Google.",
                        status_code=409,
                        reason_code=PRIVATE_AGENT_REQUIRED_REASON,
                    )
            return
        execute_raw = getattr(self.db, "execute_raw", None)
        if callable(execute_raw):
            result = execute_raw(
                "SELECT deployment_target, backend_metadata FROM personal_agent_registry WHERE user_id = :owner",
                {"owner": user_id},
            )
            rows = getattr(result, "data", None) or []
            if rows and legacy_publication_closed(dict(rows[0])):
                raise GoogleConnectionError(
                    "Use your private agent to connect Google.",
                    status_code=409,
                    reason_code=PRIVATE_AGENT_REQUIRED_REASON,
                )

    async def start_connect(
        self,
        *,
        user_id: str,
        redirect_uri: str | None,
        login_hint: str | None,
        include_granted_scopes: bool,
        purpose: GmailConnectPurpose = "read",
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise GmailApiError("Gmail OAuth is not configured", status_code=503)

        resolved_redirect = self._resolve_oauth_redirect_uri(redirect_uri)
        await asyncio.to_thread(self._require_legacy_gmail_publication_sync, user_id=user_id)
        state = self._build_state_token(
            user_id=user_id,
            redirect_uri=resolved_redirect,
            purpose=purpose,
        )

        scope = " ".join(self._oauth_scopes_for_purpose(purpose))

        prompt = "consent"
        if not _clean_text(login_hint):
            prompt = "consent select_account"

        query = {
            "client_id": self._oauth_client_id(),
            "redirect_uri": resolved_redirect,
            "response_type": "code",
            "scope": scope,
            "access_type": "offline",
            "include_granted_scopes": "true" if include_granted_scopes else "false",
            "state": state,
            "prompt": prompt,
        }
        if _clean_text(login_hint):
            query["login_hint"] = _clean_text(login_hint)

        authorize_url = f"{_GOOGLE_OAUTH_AUTHORIZE_URL}?{urlencode(query)}"

        logger.info(
            "gmail.connect.start user_id=%s purpose=%s include_granted_scopes=%s has_login_hint=%s",
            user_id,
            purpose,
            include_granted_scopes,
            bool(_clean_text(login_hint)),
        )

        return {
            "configured": True,
            "authorize_url": authorize_url,
            "state": state,
            "redirect_uri": resolved_redirect,
            "expires_at": (_utcnow() + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
        }

    async def start_native_connect(
        self,
        *,
        purpose: GmailConnectPurpose = "read",
        user_id: str | None = None,
    ) -> dict[str, Any]:
        """Return the public server client ID for native Google Sign-In.

        Native clients obtain a short-lived ``serverAuthCode`` through the
        platform Google SDK. They never receive the client secret or durable
        Gmail credentials.
        """

        if not self.is_configured():
            raise GmailApiError("Gmail OAuth is not configured", status_code=503)
        self._resolve_oauth_redirect_uri(None)
        if user_id:
            await asyncio.to_thread(self._require_legacy_gmail_publication_sync, user_id=user_id)
        return {
            "configured": True,
            "server_client_id": self._oauth_client_id(),
            "purpose": purpose,
        }

    async def _exchange_code(self, *, code: str, redirect_uri: str) -> dict[str, Any]:
        data = {
            "code": code,
            "client_id": self._oauth_client_id(),
            "client_secret": self._oauth_client_secret(),
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
        }
        return await self._http_post_form(_GOOGLE_OAUTH_TOKEN_URL, data)

    async def _refresh_access_token(self, *, refresh_token: str) -> dict[str, Any]:
        data = {
            "client_id": self._oauth_client_id(),
            "client_secret": self._oauth_client_secret(),
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        }
        return await self._http_post_form(_GOOGLE_OAUTH_TOKEN_URL, data)

    def _decode_id_token_claims(self, id_token: str | None) -> dict[str, Any]:
        token = _clean_text(id_token)
        if not token:
            return {}
        try:
            claims = google_id_token.verify_oauth2_token(
                token, GoogleAuthRequest(), audience=self._oauth_client_id()
            )
        except Exception:  # Never publish a login if identity verification failed.
            return {}
        if not isinstance(claims, dict) or not _clean_text(claims.get("sub")):
            return {}
        return claims

    @staticmethod
    def _profile_name_from_claims(claims: dict[str, Any]) -> str:
        if claims.get("email_verified") is not True:
            return ""
        try:
            return ActorIdentityService.validate_display_name(_clean_text(claims.get("name")))
        except ValueError:
            return ""

    def _verified_profile_display_name(self, id_token: str | None) -> str:
        return self._profile_name_from_claims(self._decode_id_token_claims(id_token))

    async def _seed_verified_google_display_name(self, *, user_id: str, id_token: str) -> None:
        if not _clean_text(id_token):
            return
        display_name = await asyncio.to_thread(self._verified_profile_display_name, id_token)
        await self._fill_missing_google_display_name(user_id=user_id, display_name=display_name)

    async def _fill_missing_google_display_name(self, *, user_id: str, display_name: str) -> None:
        if not display_name:
            return
        try:
            await ActorIdentityService().fill_missing_display_name(
                user_id=user_id,
                display_name=display_name,
                source="google_gmail_profile",
            )
        except Exception:  # noqa: BLE001 - identity enrichment is non-critical
            logger.warning("gmail.connect.identity_enrichment_failed user_id=%s", user_id)

    def _fetch_connection_row(self, *, user_id: str) -> dict[str, Any] | None:
        result = self.db.execute_raw(
            """
            SELECT *
            FROM kai_gmail_connections
            WHERE user_id = :user_id
            LIMIT 1
            """,
            {"user_id": user_id},
        )
        return result.data[0] if result.data else None

    def _fetch_connection_row_by_email(self, *, google_email: str) -> dict[str, Any] | None:
        normalized = _clean_text(google_email).lower()
        if not normalized:
            return None
        result = self.db.execute_raw(
            """
            SELECT *
            FROM kai_gmail_connections
            WHERE LOWER(google_email) = :google_email
            LIMIT 1
            """,
            {"google_email": normalized},
        )
        return result.data[0] if result.data else None

    async def _execute_raw_async(self, sql: str, params: dict[str, Any] | None = None):
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    def _count_receipts(self, *, user_id: str) -> int:
        result = self.db.execute_raw(
            "SELECT COUNT(*) AS total FROM kai_gmail_receipts WHERE user_id = :user_id",
            {"user_id": user_id},
        ).data
        if not result:
            return 0
        return int(result[0].get("total") or 0)

    @staticmethod
    def _refresh_observation(row: dict[str, Any]) -> dict[str, Any]:
        # This is a conservative observation fence, not a dedicated generation.
        # Reconnect and ordinary refresh both change the encrypted envelope and
        # token timestamp. A stale result must not overwrite either one.
        return {
            "observed_" + name: row.get(name)
            for name in (
                "token_updated_at",
                "refresh_token_ciphertext",
                "refresh_token_iv",
                "refresh_token_tag",
            )
        }

    def _mark_connection_needs_reauth(
        self, *, user_id: str, message: str, observed: dict[str, Any]
    ) -> None:
        result = self.db.execute_raw(
            """
            UPDATE kai_gmail_connections
            SET status = 'error',
                revoked = TRUE,
                auto_sync_enabled = FALSE,
                watch_status = CASE
                    WHEN watch_status = 'not_configured' THEN watch_status
                    ELSE 'failed'
                END,
                last_sync_status = 'failed',
                last_sync_error = :message,
                status_refreshed_at = NOW(),
                updated_at = NOW()
            WHERE user_id = :user_id
              AND status = 'connected' AND revoked = FALSE
              AND token_updated_at IS NOT DISTINCT FROM :observed_token_updated_at
              AND refresh_token_ciphertext IS NOT DISTINCT FROM :observed_refresh_token_ciphertext
              AND refresh_token_iv IS NOT DISTINCT FROM :observed_refresh_token_iv
              AND refresh_token_tag IS NOT DISTINCT FROM :observed_refresh_token_tag
            RETURNING user_id
            """,
            {"user_id": user_id, "message": message, **observed},
        )
        if not result.data:
            raise GmailApiError(
                "Gmail connection changed. Retry the request.", status_code=409
            ) from None

    def _update_watch_snapshot(
        self,
        *,
        user_id: str,
        watch_status: str,
        watch_expiration_at: datetime | None,
        history_id: str | None = None,
    ) -> None:
        self.db.execute_raw(
            """
            UPDATE kai_gmail_connections
            SET watch_status = :watch_status,
                watch_expiration_at = :watch_expiration_at,
                last_watch_renewed_at = CASE
                    WHEN :watch_expiration_at IS NOT NULL THEN NOW()
                    ELSE last_watch_renewed_at
                END,
                history_id = COALESCE(:history_id, history_id),
                status_refreshed_at = NOW(),
                updated_at = NOW()
            WHERE user_id = :user_id
            """,
            {
                "user_id": user_id,
                "watch_status": watch_status,
                "watch_expiration_at": watch_expiration_at,
                "history_id": history_id,
            },
        )

    def _derive_watch_status(self, row: dict[str, Any] | None) -> str:
        if row is None:
            return "not_configured" if not self._watch_enabled() else "unknown"
        stored = _clean_text(row.get("watch_status"))
        expiration_at = _parse_iso(row.get("watch_expiration_at"))
        now = _utcnow()
        if not self._watch_enabled():
            return "not_configured"
        if stored == "failed":
            return "failed"
        if expiration_at is None:
            return stored or "unknown"
        if expiration_at <= now:
            return "expired"
        if expiration_at <= now + timedelta(seconds=self._watch_renew_before_seconds()):
            return "expiring"
        return stored or "active"

    def _derive_connection_state(self, row: dict[str, Any] | None) -> str:
        if not self.is_configured():
            return "not_configured"
        if not row:
            return "not_connected"
        status_text = _clean_text(row.get("status"), "disconnected")
        revoked = _to_bool(row.get("revoked"), False)
        if status_text == "connected" and not revoked:
            return "connected"
        if status_text == "error" or revoked:
            return "needs_reauth"
        return "not_connected"

    @staticmethod
    def _granted_scopes(row: dict[str, Any] | None) -> set[str]:
        """Normalize provider scopes without assuming legacy rows can send."""

        if not row:
            return set()
        return {value for value in re.split(r"[\s,]+", _clean_text(row.get("scope_csv"))) if value}

    def _send_permission_granted(self, row: dict[str, Any] | None) -> bool:
        return self._derive_connection_state(
            row
        ) == "connected" and _GMAIL_SEND_SCOPE in self._granted_scopes(row)

    async def assert_send_ready(self, *, user_id: str) -> None:
        """Check provider delivery admission without refreshing or returning tokens."""

        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        self._assert_send_row_ready(row)

    def _assert_send_row_ready(self, row: dict[str, Any] | None) -> None:
        """One admission check shared by observations and actual token rows."""
        if not row or self._derive_connection_state(row) != "connected":
            raise GmailApiError(
                "Gmail is not connected for this user",
                status_code=409,
                code="GMAIL_NOT_CONNECTED",
            )
        if _GMAIL_SEND_SCOPE not in self._granted_scopes(row):
            raise GmailApiError(
                "Reconnect Gmail to grant email sending permission.",
                status_code=409,
                code="GMAIL_SEND_PERMISSION_REQUIRED",
            )
        if not _to_bool(row.get("send_enabled"), False):
            raise GmailApiError(
                "Turn on Gmail sending before One can deliver an email.",
                status_code=409,
                code="GMAIL_SEND_DISABLED",
            )

    def _send_grant_identity(self, row: dict[str, Any]) -> dict[str, Any]:
        self._assert_send_row_ready(row)
        sub = _clean_text(row.get("google_sub"))
        label = _clean_text(row.get("google_email"))
        generation = row.get("send_grant_generation")
        if not sub or not label or type(generation) is not int or generation < 0:
            raise GmailApiError(
                "Review the connected Gmail account before sending.",
                status_code=409,
                code="GMAIL_SENDER_UNAVAILABLE",
            )
        return {"google_sub": sub, "grant_generation": generation, "account_label": label}

    async def send_grant_identity(self, *, user_id: str) -> dict[str, Any]:
        """Private review identity; stable across token refresh, not grant changes."""
        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        self._assert_send_row_ready(row)
        return self._send_grant_identity(row or {})

    def _assert_compose_row_ready(self, row: dict[str, Any] | None) -> None:
        """Compose admission shared by save-draft preparation and draft creation."""
        if not row or self._derive_connection_state(row) != "connected":
            raise GmailApiError(
                "Connect Gmail first",
                status_code=409,
                code="GMAIL_NOT_CONNECTED",
            )
        if _GMAIL_COMPOSE_SCOPE not in self._granted_scopes(row):
            raise GmailApiError(
                "Enable Gmail drafts before saving a draft.",
                status_code=409,
                code="GMAIL_COMPOSE_PERMISSION_REQUIRED",
            )

    def _compose_grant_identity(self, row: dict[str, Any]) -> dict[str, Any]:
        self._assert_compose_row_ready(row)
        sub = _clean_text(row.get("google_sub"))
        label = _clean_text(row.get("google_email"))
        raw_generation = row.get("send_grant_generation")
        generation = 0 if raw_generation is None else raw_generation
        if not sub or not label or type(generation) is not int or generation < 0:
            raise GmailApiError(
                "Review the connected Gmail account before saving a draft.",
                status_code=409,
                code="GMAIL_SENDER_UNAVAILABLE",
            )
        return {"google_sub": sub, "grant_generation": generation, "account_label": label}

    async def compose_grant_identity(self, *, user_id: str) -> dict[str, Any]:
        """Review identity for saving Gmail drafts using compose authority only."""
        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        self._assert_compose_row_ready(row)
        return self._compose_grant_identity(row or {})

    async def get_send_access_token(
        self, *, user_id: str, expected_sender: dict[str, Any] | None = None
    ) -> str:
        """Use the canonical receipt connector token only after provider admission."""

        await self.assert_send_ready(user_id=user_id)
        access_token, row = await self._ensure_access_token(user_id=user_id)
        # Admission checked before refresh is not authority for a different
        # connection returned by refresh. Bind the token's actual row itself.
        self._assert_send_row_ready(row)
        if expected_sender is not None:
            actual = self._send_grant_identity(row)
            current = await self.send_grant_identity(user_id=user_id)
            if actual != expected_sender or current != expected_sender:
                raise GmailApiError(
                    "The sending account or permission changed. Review the email again.",
                    status_code=409,
                    code="GMAIL_SENDER_CHANGED",
                )
        return access_token

    async def get_compose_access_token(
        self, *, user_id: str, expected_sender: dict[str, Any] | None = None
    ) -> str:
        from hushh_mcp.services.gmail_execution_grants import get_compose_access_token

        return await get_compose_access_token(
            self, user_id=user_id, expected_sender=expected_sender
        )

    async def get_modify_access_token(self, *, user_id: str, expected_google_sub: str) -> str:
        """Resolve a mailbox-organization token only for the connected owner."""
        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        if not row or self._derive_connection_state(row) != "connected":
            raise GmailApiError("Connect Gmail first", status_code=409, code="GMAIL_NOT_CONNECTED")
        if not expected_google_sub or row.get("google_sub") != expected_google_sub:
            raise GmailApiError(
                "Your Gmail connection changed. Review this change again.",
                status_code=409,
                code="GMAIL_MAILBOX_CONNECTION_CHANGED",
            )
        if _GMAIL_MODIFY_SCOPE not in self._granted_scopes(row):
            raise GmailApiError(
                "Allow Gmail changes before organizing mail.",
                status_code=409,
                code="GMAIL_MODIFY_PERMISSION_REQUIRED",
            )
        access_token, current = await self._ensure_access_token(user_id=user_id)
        if not expected_google_sub or current.get("google_sub") != expected_google_sub:
            raise GmailApiError(
                "Your Gmail connection changed. Review this change again.",
                status_code=409,
                code="GMAIL_MAILBOX_CONNECTION_CHANGED",
            )
        if _GMAIL_MODIFY_SCOPE not in self._granted_scopes(current):
            raise GmailApiError(
                "Allow Gmail changes before organizing mail.",
                status_code=409,
                code="GMAIL_MODIFY_PERMISSION_REQUIRED",
            )
        return access_token

    def modify_permission_granted(self, row: dict[str, Any] | None) -> bool:
        return self._derive_connection_state(
            row
        ) == "connected" and _GMAIL_MODIFY_SCOPE in self._granted_scopes(row)

    async def assert_read_ready(self, *, user_id: str) -> None:
        """Recheck read admission without decrypting or refreshing a token."""

        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        if not row or self._derive_connection_state(row) != "connected":
            raise GmailApiError(
                "Gmail is not connected for this user",
                status_code=409,
                code="GMAIL_NOT_CONNECTED",
            )
        if _GMAIL_READONLY_SCOPE not in self._granted_scopes(row):
            raise GmailApiError(
                "Reconnect Gmail to grant email reading permission.",
                status_code=409,
                code="GMAIL_READ_PERMISSION_REQUIRED",
            )

    async def preflight_mail_read_status(self, *, user_id: str) -> str | None:
        """Return authored connection refusal code without token decryption or LLM calls."""
        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        if not row or _clean_text(row.get("status"), "disconnected") == "disconnected":
            return "connect_required"
        if _clean_text(row.get("status")) != "connected" or _to_bool(row.get("revoked"), False):
            return "reconnect_required"
        if _GMAIL_READONLY_SCOPE not in self._granted_scopes(row):
            return "reconnect_required"
        return None

    async def read_grant_binding(self, *, user_id: str) -> tuple[str, ...] | None:
        """Observe the exact owner/account/row version before or after a private read.

        ``xmin`` also changes on unrelated token refresh or sync updates. Rejecting
        that in-flight result is intentionally conservative, not availability parity.
        """
        await self.assert_read_ready(user_id=user_id)
        result = await self._execute_raw_async(
            """SELECT google_sub, scope_csv, status, revoked, connected_at,
                      xmin::text AS grant_revision
               FROM kai_gmail_connections WHERE user_id = :user_id""",
            {"user_id": user_id},
        )
        row = result.data[0] if result.data else None
        if (
            not row
            or row.get("status") != "connected"
            or row.get("revoked") is not False
            or _GMAIL_READONLY_SCOPE not in self._granted_scopes(row)
            or not row.get("google_sub")
            or not row.get("connected_at")
            or not row.get("grant_revision")
        ):
            return None
        return (
            user_id,
            "gmail",
            str(row["google_sub"]),
            str(row["connected_at"]),
            str(row["grant_revision"]),
        )

    async def get_read_access_token(self, *, user_id: str, force_refresh: bool = False) -> str:
        from hushh_mcp.services.gmail_execution_grants import get_read_access_token

        return await get_read_access_token(self, user_id=user_id, force_refresh=force_refresh)

    def _execution_read_binding(
        self, user_id: str, row: dict[str, Any] | None
    ) -> tuple[str, ...] | None:
        from hushh_mcp.services.gmail_execution_grants import _execution_read_binding

        return _execution_read_binding(self, user_id, row)

    async def read_execution_grant_binding(self, *, user_id: str) -> tuple[str, ...] | None:
        from hushh_mcp.services.gmail_execution_grants import read_execution_grant_binding

        return await read_execution_grant_binding(self, user_id=user_id)

    async def get_bound_read_access_token(
        self, *, user_id: str, compose: bool = False
    ) -> tuple[str, tuple[str, ...]]:
        from hushh_mcp.services.gmail_execution_grants import get_bound_read_access_token

        return await get_bound_read_access_token(self, user_id=user_id, compose=compose)

    def _derive_sync_state(
        self, *, row: dict[str, Any] | None, latest_run: dict[str, Any] | None
    ) -> str:
        bootstrap_state = _clean_text(row.get("bootstrap_state"), "idle") if row else "idle"
        last_sync_status = _clean_text(row.get("last_sync_status"), "idle") if row else "idle"
        run_status = _clean_text(latest_run.get("status")) if latest_run else ""
        run_mode = _clean_text(latest_run.get("sync_mode")) if latest_run else ""
        if run_status in {"queued", "running"}:
            if run_mode in {"bootstrap", "recovery"} or bootstrap_state in {"queued", "running"}:
                return "bootstrap_running"
            if run_mode == "backfill":
                return "backfill_running"
            if run_mode == "incremental":
                return "incremental_running"
            return "syncing"
        if bootstrap_state == "failed" or last_sync_status == "failed":
            return "failed"
        if bootstrap_state == "queued":
            return "bootstrap_running"
        return "idle"

    def _serialize_status_payload(
        self,
        *,
        user_id: str,
        row: dict[str, Any] | None,
        latest_run: dict[str, Any] | None,
    ) -> dict[str, Any]:
        receipt_total = int(row.get("receipt_total") or 0) if row else 0
        connection_state = self._derive_connection_state(row)
        watch_status = self._derive_watch_status(row)
        connected = connection_state == "connected"
        status_text = "disconnected"
        if row:
            status_text = _clean_text(row.get("status"), "disconnected")
        if connection_state == "needs_reauth":
            status_text = "error"
        elif connection_state == "not_connected":
            status_text = "disconnected"
        elif connection_state == "connected":
            status_text = "connected"

        return {
            "configured": self.is_configured(),
            "connected": connected,
            "status": status_text,
            "google_email": (_clean_text(row.get("google_email")) or None) if row else None,
            "google_sub": (_clean_text(row.get("google_sub")) or None) if row else None,
            "mailbox_grant_revision": (
                str(row["followup_read_generation"])
                if connected and row and row.get("followup_read_generation")
                else None
            ),
            "scope_csv": _clean_text(row.get("scope_csv")) if row else "",
            "compose_permission_granted": connected
            and _GMAIL_COMPOSE_SCOPE in self._granted_scopes(row),
            "modify_permission_granted": self.modify_permission_granted(row),
            "settings_permission_granted": connected
            and _GMAIL_SETTINGS_BASIC_SCOPE in self._granted_scopes(row),
            "send_permission_granted": self._send_permission_granted(row),
            "send_reconnect_required": connected and not self._send_permission_granted(row),
            "last_sync_at": row.get("last_sync_at") if row else None,
            "last_sync_status": _clean_text(row.get("last_sync_status"), "idle") if row else "idle",
            "last_sync_error": (_clean_text(row.get("last_sync_error")) or None) if row else None,
            "auto_sync_enabled": _to_bool(row.get("auto_sync_enabled"), False) if row else False,
            "revoked": _to_bool(row.get("revoked"), False) if row else False,
            "connected_at": row.get("connected_at") if row else None,
            "disconnected_at": row.get("disconnected_at") if row else None,
            "latest_run": self._serialize_run(latest_run),
            "connection_state": connection_state,
            "sync_state": self._derive_sync_state(row=row, latest_run=latest_run),
            "bootstrap_state": _clean_text(row.get("bootstrap_state"), "idle") if row else "idle",
            "watch_status": watch_status,
            "watch_expires_at": row.get("watch_expiration_at") if row else None,
            "status_refreshed_at": row.get("status_refreshed_at") if row else None,
            "last_notification_at": row.get("last_notification_at") if row else None,
            "needs_reauth": connection_state == "needs_reauth",
            "receipt_counts": {"total": receipt_total},
            **receipt_storage_status(),
        }

    async def complete_connect(
        self,
        *,
        user_id: str,
        code: str,
        state: str,
        redirect_uri: str | None,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise GmailApiError("Gmail OAuth is not configured", status_code=503)

        requested = _clean_text(redirect_uri)
        resolved_redirect = self._resolve_oauth_redirect_uri(requested)
        state_payload = self._verify_state_token(
            state=state, user_id=user_id, redirect_uri=resolved_redirect if requested else None
        )
        if not requested:
            # Older clients omit the echo. Only a verified, owner-bound state
            # can choose its original callback, which must still be admitted.
            resolved_redirect = self._resolve_oauth_redirect_uri(state_payload.get("redirect_uri"))
        issued_at = int(state_payload["iat"])
        issued_at_ms = int(state_payload.get("iat_ms") or issued_at * 1000)
        oauth_started_at = datetime.fromtimestamp(issued_at_ms / 1000, timezone.utc)

        return await self._complete_authorized_connect(
            user_id=user_id,
            code=code,
            redirect_uri=resolved_redirect,
            oauth_started_at=oauth_started_at,
        )

    async def complete_native_connect(
        self,
        *,
        user_id: str,
        server_auth_code: str,
    ) -> dict[str, Any]:
        """Store a native Google Sign-In grant for an authenticated owner.

        Google binds this single-use server authorization code to the configured
        confidential Gmail client. The caller's Firebase identity remains the
        user binding; unlike web OAuth, no browser callback state is involved.
        """

        if not self.is_configured():
            raise GmailApiError("Gmail OAuth is not configured", status_code=503)

        code = _clean_text(server_auth_code)
        if not code:
            raise GmailApiError("Missing native Gmail authorization code", status_code=400)

        return await self._complete_authorized_connect(
            user_id=user_id,
            code=code,
            # Google documents an empty redirect URI for native serverAuthCode
            # exchange when the app does not have a browser callback of its own.
            redirect_uri="",
            oauth_started_at=_utcnow(),
        )

    async def _complete_authorized_connect(
        self,
        *,
        user_id: str,
        code: str,
        redirect_uri: str,
        oauth_started_at: datetime,
    ) -> dict[str, Any]:

        token_payload = await self._exchange_code(code=code, redirect_uri=redirect_uri)
        access_token = _clean_text(token_payload.get("access_token"))
        refresh_token = _clean_text(token_payload.get("refresh_token"))
        scope_csv = _clean_text(token_payload.get("scope"))
        expires_in = int(token_payload.get("expires_in") or 3600)
        id_token = _clean_text(token_payload.get("id_token"))

        if not access_token:
            raise GmailApiError("Google OAuth did not return an access token", status_code=502)

        claims = await asyncio.to_thread(self._decode_id_token_claims, id_token)
        new_sub = _clean_text(claims.get("sub"))
        if not new_sub:
            raise GmailApiError("Google did not verify this account.", status_code=409)
        granted = self._granted_scopes({"scope_csv": scope_csv})

        # The legacy SQLAlchemy client is synchronous. OAuth completion runs
        # in Uvicorn's event loop, so every connector read/write here must be
        # offloaded; a slow Cloud SQL query must never freeze OAuth, health
        # checks, or unrelated Agent One turns.
        # A compose reconnect must not swap another Google account into the
        # owner's Mail connector or silently drop an already granted scope.
        existing = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        active = self._derive_connection_state(existing) == "connected"
        # A provider error does not release the account binding or its history.
        # Only an explicit disconnect permits a different Google identity.
        if existing and existing.get("status") != "disconnected":
            old_sub = _clean_text(existing.get("google_sub"))
            if not old_sub or old_sub != new_sub:
                raise GmailApiError(
                    "Choose the Google account already connected to Mail.", status_code=409
                )
            if not self._granted_scopes(existing).issubset(granted):
                raise GmailApiError(
                    "Keep existing Mail permissions when enabling another capability.",
                    status_code=409,
                )
        if not granted.intersection({_GMAIL_READONLY_SCOPE, _GMAIL_MODIFY_SCOPE}):
            raise GmailApiError("Allow Gmail access to continue.", status_code=403)
        if not refresh_token and existing and active:
            refresh_token = (
                self._unseal_token(
                    existing.get("refresh_token_ciphertext"),
                    existing.get("refresh_token_iv"),
                    existing.get("refresh_token_tag"),
                    user_id=user_id,
                    field="refresh",
                )
                or ""
            )
        if not refresh_token:
            raise GmailApiError(
                "Google did not return a refresh token. Reconnect and grant consent again.",
                status_code=400,
            )

        refresh_env = self._seal_token(refresh_token, user_id=user_id, field="refresh")
        access_env = self._seal_token(access_token, user_id=user_id, field="access")
        expires_at = _utcnow() + timedelta(seconds=max(60, expires_in))
        watch_status = "not_configured" if not self._watch_enabled() else "unknown"
        send_enabled = _GMAIL_SEND_SCOPE in {
            value for value in re.split(r"[\s,]+", scope_csv) if value
        }

        connection_write = await self._publish_connection(
            """
            INSERT INTO kai_gmail_connections (
                user_id,
                google_email,
                google_sub,
                scope_csv,
                status,
                refresh_token_ciphertext,
                refresh_token_iv,
                refresh_token_tag,
                access_token_ciphertext,
                access_token_iv,
                access_token_tag,
                access_token_expires_at,
                auto_sync_enabled,
                send_enabled,
                revoked,
                history_id,
                watch_status,
                watch_expiration_at,
                last_watch_renewed_at,
                last_notification_at,
                bootstrap_state,
                bootstrap_completed_at,
                status_refreshed_at,
                connected_at,
                disconnected_at,
                token_updated_at,
                last_sync_status,
                last_sync_error,
                updated_at
            ) VALUES (
                :user_id,
                :google_email,
                :google_sub,
                :scope_csv,
                'connected',
                :refresh_token_ciphertext,
                :refresh_token_iv,
                :refresh_token_tag,
                :access_token_ciphertext,
                :access_token_iv,
                :access_token_tag,
                :access_token_expires_at,
                TRUE,
                :send_enabled,
                FALSE,
                :history_id,
                :watch_status,
                :watch_expiration_at,
                CASE WHEN :watch_expiration_at IS NOT NULL THEN NOW() ELSE NULL END,
                NULL,
                'queued',
                NULL,
                NOW(),
                NOW(),
                NULL,
                NOW(),
                'idle',
                NULL,
                NOW()
            )
            ON CONFLICT (user_id) DO UPDATE SET
                google_email = COALESCE(EXCLUDED.google_email, kai_gmail_connections.google_email),
                google_sub = COALESCE(EXCLUDED.google_sub, kai_gmail_connections.google_sub),
                scope_csv = EXCLUDED.scope_csv,
                status = 'connected',
                refresh_token_ciphertext = EXCLUDED.refresh_token_ciphertext,
                refresh_token_iv = EXCLUDED.refresh_token_iv,
                refresh_token_tag = EXCLUDED.refresh_token_tag,
                access_token_ciphertext = EXCLUDED.access_token_ciphertext,
                access_token_iv = EXCLUDED.access_token_iv,
                access_token_tag = EXCLUDED.access_token_tag,
                access_token_expires_at = EXCLUDED.access_token_expires_at,
                auto_sync_enabled = TRUE,
                send_enabled = EXCLUDED.send_enabled,
                send_grant_generation = kai_gmail_connections.send_grant_generation + 1,
                followup_read_generation = gen_random_uuid(),
                revoked = FALSE,
                history_id = COALESCE(EXCLUDED.history_id, kai_gmail_connections.history_id),
                watch_status = EXCLUDED.watch_status,
                watch_expiration_at = EXCLUDED.watch_expiration_at,
                last_watch_renewed_at = CASE
                    WHEN EXCLUDED.watch_expiration_at IS NOT NULL THEN NOW()
                    ELSE kai_gmail_connections.last_watch_renewed_at
                END,
                last_notification_at = NULL,
                bootstrap_state = 'queued',
                bootstrap_completed_at = NULL,
                status_refreshed_at = NOW(),
                connected_at = COALESCE(kai_gmail_connections.connected_at, NOW()),
                disconnected_at = NULL,
                token_updated_at = NOW(),
                last_sync_status = 'idle',
                last_sync_error = NULL,
                updated_at = NOW()
            WHERE (kai_gmail_connections.disconnected_at IS NULL
               OR kai_gmail_connections.disconnected_at <= :oauth_started_at)
              AND kai_gmail_connections.send_grant_generation = :observed_generation
            RETURNING user_id
            """,
            {
                "user_id": user_id,
                "google_email": _clean_text(claims.get("email")) or None,
                "google_sub": new_sub,
                "observed_generation": existing.get("send_grant_generation") if existing else None,
                "scope_csv": scope_csv,
                "refresh_token_ciphertext": refresh_env["ciphertext"],
                "refresh_token_iv": refresh_env["iv"],
                "refresh_token_tag": refresh_env["tag"],
                "access_token_ciphertext": access_env["ciphertext"],
                "access_token_iv": access_env["iv"],
                "access_token_tag": access_env["tag"],
                "access_token_expires_at": expires_at,
                "send_enabled": send_enabled,
                "history_id": existing.get("history_id") if existing else None,
                "watch_status": watch_status,
                "watch_expiration_at": None,
                "oauth_started_at": oauth_started_at,
            },
        )
        if not connection_write.data:
            raise GmailApiError(
                "This Gmail authorization was cancelled. Start a new connection to continue.",
                status_code=409,
            )

        # Re-consent replaces the provider grant. Cancel any earlier active
        # run before creating this connection's bootstrap job so an older scan
        # cannot keep the new connection in a misleading busy state.
        canceled_runs = await self._execute_raw_async(
            """
            UPDATE kai_gmail_sync_runs
            SET status = 'canceled',
                error_message = :error_message,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
            WHERE user_id = :user_id
              AND status IN ('queued', 'running')
            RETURNING run_id
            """,
            {"user_id": user_id, "error_message": _RUN_PREEMPTED_MESSAGE},
        )
        for canceled_run in canceled_runs.data or []:
            self._cancel_local_sync_task(_clean_text(canceled_run.get("run_id")))

        # Gmail already requests OpenID profile scope.  Historically its name
        # claim was discarded. Fill only a blank account identity from a
        # signature- and audience-verified token; never replace a chosen name
        # or write this provider value into encrypted PKM.
        await self._fill_missing_google_display_name(
            user_id=user_id, display_name=self._profile_name_from_claims(claims)
        )

        # Persist the first scan before replying to Google. The worker may be
        # accelerated in-process, but the sync-run row is the recovery source
        # of truth after a Cloud Run request ends or an instance restarts.
        bootstrap_window_end = _utcnow()
        bootstrap_window_start = bootstrap_window_end - timedelta(
            days=self._bootstrap_recent_days()
        )
        try:
            queued = await self.queue_sync(
                user_id=user_id,
                trigger_source="connect",
                sync_mode="bootstrap",
                window_start_at=bootstrap_window_start,
                window_end_at=bootstrap_window_end,
            )
        except Exception as exc:
            # The Gmail account is already durably connected above (the
            # connection_write commit already succeeded) -- a failure to
            # schedule the *first sync* is a separate, recoverable concern
            # and must not be reported to the caller as a failed OAuth
            # connection. Record it and return the real (connected, but
            # bootstrap-failed) status instead of raising, matching this
            # method's behavior before this queue_sync call started
            # re-raising on any transient scheduling failure.
            await self._record_connect_queue_failure(user_id=user_id, error=exc)
            return await self.get_status(user_id=user_id)
        latest_run = queued.get("run") if isinstance(queued, dict) else None

        logger.info(
            "gmail.connect.complete user_id=%s email=%s",
            user_id,
            _clean_text(claims.get("email"), "unknown"),
        )

        # Watch registration and profile enrichment can call Gmail and Cloud
        # SQL multiple times, so do not hold the OAuth callback open for them.
        # Bootstrap queueing is deliberately absent here: it is already a
        # durable sync run before this callback returns.
        self._track_background_task(
            asyncio.create_task(self._finish_connect_after_commit(user_id=user_id))
        )

        return self._serialize_status_payload(
            user_id=user_id,
            row={
                "status": "connected",
                "google_email": _clean_text(claims.get("email")) or None,
                "google_sub": new_sub,
                "scope_csv": scope_csv,
                "auto_sync_enabled": True,
                "send_enabled": send_enabled,
                "revoked": False,
                "connected_at": _utcnow(),
                "last_sync_status": _clean_text(
                    latest_run.get("status") if isinstance(latest_run, dict) else None,
                    "queued",
                ),
                "bootstrap_state": "queued",
                "watch_status": watch_status,
                "status_refreshed_at": _utcnow(),
            },
            latest_run=latest_run if isinstance(latest_run, dict) else None,
        )

    async def _finish_connect_after_commit(self, *, user_id: str) -> None:
        """Finish non-critical Gmail setup after the OAuth callback returns."""

        try:
            await self._refresh_connection_profile(user_id=user_id)
        except Exception as exc:
            # The ID-token claim is already persisted when available. A profile
            # refresh failure must not undo a durable OAuth connection.
            logger.warning(
                "gmail.connect.profile_refresh_failed user_id=%s reason=%s", user_id, exc
            )

        try:
            await self.reconcile_connection(user_id=user_id)
        except Exception as exc:
            # Reconciliation is best effort. A durable connection still gives
            # the owner a usable reconnect/sync path if Gmail watch setup is
            # temporarily unavailable.
            logger.warning("gmail.connect.reconcile_failed user_id=%s reason=%s", user_id, exc)

    async def _refresh_connection_profile(self, *, user_id: str) -> None:
        """Refresh Gmail-owned routing metadata from the committed grant."""

        access_token, _row = await self._ensure_access_token(user_id=user_id)
        profile = await self._http_get_json(_GMAIL_PROFILE_URL, token=access_token)
        google_email = _clean_text(profile.get("emailAddress")) or None
        history_id = _history_id_text(profile.get("historyId"))
        if google_email is not None or history_id is not None:
            await self._execute_raw_async(
                """
                UPDATE kai_gmail_connections
                SET google_email = COALESCE(:google_email, google_email),
                    history_id = COALESCE(:history_id, history_id),
                    status_refreshed_at = NOW(),
                    updated_at = NOW()
                WHERE user_id = :user_id
                  AND status = 'connected'
                  AND revoked = FALSE
                """,
                {
                    "user_id": user_id,
                    "google_email": google_email,
                    "history_id": history_id,
                },
            )
        # Existing connections predate profile-name enrichment.  The OpenID
        # userinfo response is authenticated by the owner-bound access token;
        # use it only to fill a blank local account label and never retain it
        # in the Gmail connector tables.
        try:
            userinfo = await self._http_get_json(_GOOGLE_USERINFO_URL, token=access_token)
            if isinstance(userinfo, dict) and _to_bool(userinfo.get("email_verified"), False):
                await self._fill_missing_google_display_name(
                    user_id=user_id,
                    display_name=_clean_text(userinfo.get("name")),
                )
        except Exception:  # noqa: BLE001 - profile metadata must not affect Gmail access
            logger.info("gmail.connect.userinfo_enrichment_unavailable user_id=%s", user_id)

    async def refresh_owner_identity_profile(self, *, user_id: str) -> None:
        """Best-effort legacy identity enrichment from the active Gmail grant."""

        await self._refresh_connection_profile(user_id=user_id)

    async def _record_connect_queue_failure(self, *, user_id: str, error: Exception) -> None:
        logger.warning("gmail.connect.queue_failed user_id=%s reason=%s", user_id, error)
        message = _clean_text(str(error)) or (
            "Gmail connected, but the first sync could not start. Try Sync now."
        )
        await self._execute_raw_async(
            """
            UPDATE kai_gmail_connections
            SET last_sync_status = 'failed',
                last_sync_error = :message,
                bootstrap_state = 'failed',
                updated_at = NOW()
            WHERE user_id = :user_id
              AND status = 'connected'
              AND revoked = FALSE
            """,
            {"user_id": user_id, "message": message},
        )

    async def _publish_connection(self, sql: str, params: dict) -> Any:
        from hushh_mcp.services.google_connector_transition_store import (
            publish_legacy_credential,  # noqa: PLC0415
        )

        return await asyncio.to_thread(
            publish_legacy_credential, self.db, sql, params, owner=params["user_id"]
        )

    async def _revoke_refresh_token(self, refresh_token: str) -> bool:
        from hushh_mcp.services.pod_google_oauth import revoke  # noqa: PLC0415

        return await revoke(refresh_token)

    async def stop_watch_for_account_cleanup(
        self, row: dict[str, Any], *, user_id: str, verified_access_token: str | None = None
    ) -> str:
        """Stop only the retained owner's watch; never revoke or publish a grant.

        The cleanup worker owns the exact inventory/dispatch claim. Missing or
        unreadable custody raises instead of masquerading as an absent watch.
        OAuth project/account verification remains the cleanup adapter's duty.
        """
        if row.get("user_id") != user_id:
            raise GmailApiError("Account cleanup owner changed", status_code=409)
        refresh = self._unseal_token(
            row.get("refresh_token_ciphertext"),
            row.get("refresh_token_iv"),
            row.get("refresh_token_tag"),
            user_id=user_id,
            field="refresh",
        )
        if not refresh:
            raise GmailApiError("Connection needs cleanup authorization", status_code=409)
        if verified_access_token:
            await self._http_post_json(
                _GMAIL_STOP_URL, token=verified_access_token, payload={}, expected_status=200
            )
            return "stopped"
        access = None
        if any(
            row.get(key)
            for key in ("access_token_ciphertext", "access_token_iv", "access_token_tag")
        ):
            access = self._unseal_token(
                row.get("access_token_ciphertext"),
                row.get("access_token_iv"),
                row.get("access_token_tag"),
                user_id=user_id,
                field="access",
            )
            if not access:
                raise GmailApiError("Connection needs cleanup authorization", status_code=409)
        expires_at = _parse_iso(row.get("access_token_expires_at"))
        if not access or not expires_at or expires_at <= _utcnow():
            refreshed = await self._refresh_access_token(refresh_token=refresh)
            access = _clean_text(refreshed.get("access_token"))
            if not access:
                raise GmailApiError("Connection needs cleanup authorization", status_code=409)
        await self._http_post_json(_GMAIL_STOP_URL, token=access, payload={}, expected_status=200)
        return "stopped"

    async def stop_watch_and_revoke_for_erasure(self, row: dict[str, Any]) -> dict[str, str]:
        """Release an erased account's Gmail grant at Google, best effort.

        ``row`` is the connection snapshot taken inside the committed account
        erasure, so no local state is read or written here. A live mailbox watch
        is stopped before the grant is revoked, because the stop call needs a
        valid access token. Failures are reported, never raised.
        """
        outcome = {"gmail_watch": "not_active", "gmail_grant": "none"}
        row_user_id = _clean_text(row.get("user_id"))
        refresh_token = self._unseal_token(
            row.get("refresh_token_ciphertext"),
            row.get("refresh_token_iv"),
            row.get("refresh_token_tag"),
            user_id=row_user_id,
            field="refresh",
        )
        watch_expires_at = _parse_iso(row.get("watch_expiration_at"))
        watch_live = _clean_text(row.get("watch_status")) in {"active", "expiring"} or bool(
            watch_expires_at and watch_expires_at > _utcnow()
        )
        if watch_live:
            outcome["gmail_watch"] = "failed"
            try:
                access_token = self._unseal_token(
                    row.get("access_token_ciphertext"),
                    row.get("access_token_iv"),
                    row.get("access_token_tag"),
                    user_id=row_user_id,
                    field="access",
                )
                expires_at = _parse_iso(row.get("access_token_expires_at"))
                if not (
                    access_token and expires_at and expires_at > _utcnow() + timedelta(seconds=60)
                ):
                    access_token = None
                    if refresh_token:
                        refreshed = await self._refresh_access_token(refresh_token=refresh_token)
                        access_token = _clean_text(refreshed.get("access_token")) or None
                if access_token:
                    await self._http_post_json(
                        _GMAIL_STOP_URL, token=access_token, payload={}, expected_status=200
                    )
                    outcome["gmail_watch"] = "stopped"
            except Exception as exc:
                logger.warning("gmail.erasure.watch_stop_failed error=%s", type(exc).__name__)
        if refresh_token:
            try:
                outcome["gmail_grant"] = (
                    "revoked" if await self._revoke_refresh_token(refresh_token) else "failed"
                )
            except Exception as exc:
                logger.warning("gmail.erasure.revoke_failed error=%s", type(exc).__name__)
                outcome["gmail_grant"] = "failed"
        return outcome

    async def disconnect(self, *, user_id: str) -> dict[str, Any]:
        from hushh_mcp.services.google_connector_transition_store import (  # noqa: PLC0415
            begin_gmail_disconnect,
            finish_legacy_revocation,
        )

        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        # Invalidate an outstanding sign-in even before the first saved login.
        # Disabling an existing row also fences in-flight receipt workers.
        claim = await asyncio.to_thread(
            begin_gmail_disconnect,
            self.db,
            """
                UPDATE kai_gmail_connections
                SET status = 'disconnected',
                    revoked = TRUE,
                    auto_sync_enabled = FALSE,
                    send_enabled = FALSE,
                    google_email = NULL,
                    scope_csv = '',
                    receipt_total = 0,
                    history_id = NULL,
                    watch_status = CASE
                        WHEN :watch_enabled THEN 'expired'
                        ELSE 'not_configured'
                    END,
                    watch_expiration_at = NULL,
                    last_watch_renewed_at = NULL,
                    last_notification_at = NULL,
                    bootstrap_state = 'idle',
                    bootstrap_completed_at = NULL,
                    last_sync_status = 'idle',
                    last_sync_error = NULL,
                    disconnected_at = NOW(),
                    status_refreshed_at = NOW(),
                    token_updated_at = NOW(),
                    updated_at = NOW()
                WHERE user_id = :user_id
            """,
            {"user_id": user_id, "watch_enabled": self._watch_enabled()},
            row,
            cleanup_sql=_CLEAR_PRIMARY_FOLLOWUPS,
        )
        if row:
            active_runs = await self._execute_raw_async(
                """
                SELECT run_id, user_id, status
                FROM kai_gmail_sync_runs
                WHERE user_id = :user_id
                  AND status IN ('queued', 'running')
                ORDER BY requested_at DESC
                """,
                {"user_id": user_id},
            )
            active_run_ids = [
                _clean_text(active_run.get("run_id")) for active_run in active_runs.data or []
            ]
            if active_run_ids:
                await self._execute_raw_async(
                    """
                    UPDATE kai_gmail_sync_runs
                    SET status = :status,
                        error_message = :error_message,
                        completed_at = COALESCE(completed_at, NOW()),
                        updated_at = NOW()
                    WHERE user_id = :user_id
                      AND status IN ('queued', 'running')
                    """,
                    {
                        "user_id": user_id,
                        "status": "canceled",
                        "error_message": _RUN_CANCELED_MESSAGE,
                    },
                )
            for run_id in active_run_ids:
                if not run_id:
                    continue
                self._cancel_local_sync_task(run_id)

        # These are provider-derived working records, not owner-approved
        # private-memory writes. Delete them even when an earlier failed run
        # left orphaned cache rows without a connector row to disable.
        await self._execute_raw_async(
            """
            WITH deleted_artifacts AS (
                DELETE FROM kai_receipt_memory_artifacts
                WHERE user_id = :user_id
                RETURNING 1
            ),
            deleted_receipts AS (
                DELETE FROM kai_gmail_receipts
                WHERE user_id = :user_id
                RETURNING 1
            ),
            deleted_runs AS (
                DELETE FROM kai_gmail_sync_runs
                WHERE user_id = :user_id
                RETURNING 1
            )
            SELECT
                (SELECT COUNT(*) FROM deleted_artifacts) AS deleted_artifacts,
                (SELECT COUNT(*) FROM deleted_receipts) AS deleted_receipts,
                (SELECT COUNT(*) FROM deleted_runs) AS deleted_runs
            """,
            {"user_id": user_id},
        )
        # Follow-up monitoring is a separate operational store. A primary
        # Mail disconnect withdraws its authority and erases its pending work;
        # additional Calendar accounts keep their independent Mail grants.
        if not row:
            # A prior partial disconnect or deleted connector row may leave
            # orphaned operational state. The grant is already absent here.
            await self._execute_raw_async(
                _CLEAR_PRIMARY_FOLLOWUPS,
                {"user_id": user_id},
            )
        confirmed = False
        if row:
            refresh_token = self._unseal_token(
                row.get("refresh_token_ciphertext"),
                row.get("refresh_token_iv"),
                row.get("refresh_token_tag"),
                user_id=user_id,
                field="refresh",
            )
            if refresh_token:
                confirmed = await self._revoke_refresh_token(refresh_token)
        await asyncio.to_thread(
            finish_legacy_revocation,
            self.db,
            owner=user_id,
            family="kai_gmail_connections",
            claim=claim,
            confirmed=confirmed,
        )

        logger.info("gmail.disconnect user_id=%s", user_id)
        return await self.get_status(user_id=user_id)

    def _is_connection_sync_active(self, *, user_id: str) -> bool:
        row = self._fetch_connection_row(user_id=user_id)
        if row is None:
            return False
        return _clean_text(row.get("status")) == "connected" and not _to_bool(
            row.get("revoked"), False
        )

    def _is_run_sync_active(self, *, run_id: str) -> bool:
        if not _clean_text(run_id):
            return False
        result = self.db.execute_raw(
            """
            SELECT status
            FROM kai_gmail_sync_runs
            WHERE run_id = :run_id
            LIMIT 1
            """,
            {"run_id": run_id},
        )
        if not result.data:
            return False
        return _clean_text(result.data[0].get("status")) in {"queued", "running"}

    async def _ensure_access_token(
        self, *, user_id: str, force_refresh: bool = False
    ) -> tuple[str, dict[str, Any]]:
        await self._require_hub_content(user_id, "gmail_provider_credential")
        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        if not row:
            raise GmailApiError("Gmail is not connected for this user", status_code=404)

        if _clean_text(row.get("status")) != "connected" or _to_bool(row.get("revoked"), False):
            raise GmailApiError("Gmail connection is not active", status_code=400)

        await self._require_hub_content(user_id, "gmail_provider_credential")
        observed = self._refresh_observation(row)
        access_token = self._unseal_token(
            row.get("access_token_ciphertext"),
            row.get("access_token_iv"),
            row.get("access_token_tag"),
            user_id=user_id,
            field="access",
        )
        expires_at = _parse_iso(row.get("access_token_expires_at"))

        if (
            not force_refresh
            and access_token
            and expires_at
            and expires_at > (_utcnow() + timedelta(seconds=90))
        ):
            return access_token, row

        refresh_token = self._unseal_token(
            row.get("refresh_token_ciphertext"),
            row.get("refresh_token_iv"),
            row.get("refresh_token_tag"),
            user_id=user_id,
            field="refresh",
        )
        if not refresh_token:
            message = "Stored Gmail refresh token is missing. Reconnect Gmail to continue."
            await asyncio.to_thread(
                self._mark_connection_needs_reauth,
                user_id=user_id,
                message=message,
                observed=observed,
            )
            raise GmailApiError(message, status_code=401, code="GMAIL_REAUTH_REQUIRED")

        try:
            refreshed = await self._refresh_access_token(refresh_token=refresh_token)
        except GmailApiError as exc:
            await self._require_hub_content(user_id, "gmail_provider_credential")
            provider_error = _clean_text((exc.payload or {}).get("error"))
            provider_status = exc.provider_status_code or exc.status_code
            if provider_error == "invalid_grant" and provider_status in {400, 401}:
                message = "Gmail token refresh failed. Reconnect Gmail to continue."
                await asyncio.to_thread(
                    self._mark_connection_needs_reauth,
                    user_id=user_id,
                    message=message,
                    observed=observed,
                )
                raise GmailApiError(
                    message, status_code=401, code="GMAIL_REAUTH_REQUIRED"
                ) from None
            # Rate limits, provider outages and OAuth client/configuration errors
            # do not prove that this owner's refresh grant is invalid.
            raise GmailApiError(
                "Gmail token refresh is unavailable. Retry the request.",
                status_code=503,
                code="GMAIL_PROVIDER_UNAVAILABLE",
            ) from None
        except httpx.RequestError:
            raise GmailApiError(
                "Gmail token refresh is unavailable. Retry the request.",
                status_code=503,
                code="GMAIL_PROVIDER_UNAVAILABLE",
            ) from None
        await self._require_hub_content(user_id, "gmail_provider_credential")
        next_access = _clean_text(refreshed.get("access_token"))
        next_expires = int(refreshed.get("expires_in") or 3600)
        next_refresh = _clean_text(refreshed.get("refresh_token")) or refresh_token
        if not next_access:
            # A malformed success response does not invalidate the stored grant.
            raise GmailApiError(
                "Gmail token refresh is unavailable. Retry the request.",
                status_code=503,
                code="GMAIL_PROVIDER_UNAVAILABLE",
            )

        access_env = self._seal_token(next_access, user_id=user_id, field="access")
        refresh_env = self._seal_token(next_refresh, user_id=user_id, field="refresh")
        expires_value = _utcnow() + timedelta(seconds=max(60, next_expires))

        result = await self._execute_raw_async(
            """
            UPDATE kai_gmail_connections
            SET access_token_ciphertext = :access_token_ciphertext,
                access_token_iv = :access_token_iv,
                access_token_tag = :access_token_tag,
                refresh_token_ciphertext = :refresh_token_ciphertext,
                refresh_token_iv = :refresh_token_iv,
                refresh_token_tag = :refresh_token_tag,
                access_token_expires_at = :access_token_expires_at,
                token_updated_at = NOW(),
                status_refreshed_at = NOW(),
                updated_at = NOW()
            WHERE user_id = :user_id
              AND status = 'connected' AND revoked = FALSE
              AND token_updated_at IS NOT DISTINCT FROM :observed_token_updated_at
              AND refresh_token_ciphertext IS NOT DISTINCT FROM :observed_refresh_token_ciphertext
              AND refresh_token_iv IS NOT DISTINCT FROM :observed_refresh_token_iv
              AND refresh_token_tag IS NOT DISTINCT FROM :observed_refresh_token_tag
            RETURNING *
            """,
            {
                "user_id": user_id,
                **observed,
                "access_token_ciphertext": access_env["ciphertext"],
                "access_token_iv": access_env["iv"],
                "access_token_tag": access_env["tag"],
                "refresh_token_ciphertext": refresh_env["ciphertext"],
                "refresh_token_iv": refresh_env["iv"],
                "refresh_token_tag": refresh_env["tag"],
                "access_token_expires_at": expires_value,
            },
        )
        if not result.data:
            raise GmailApiError(
                "Gmail connection changed. Retry the request.", status_code=409
            ) from None
        await self._require_hub_content(user_id, "gmail_provider_credential")
        return next_access, result.data[0]

    def _build_receipt_query(
        self, *, query_since: datetime, query_before: datetime | None = None
    ) -> str:
        since_unix = int(query_since.timestamp())
        query = (
            "("
            "category:purchases "
            "OR subject:(receipt OR invoice OR order OR payment OR transaction) "
            'OR ("thank you for your order" OR "order confirmation" OR "order total" '
            'OR "amount paid" OR "payment received")'
            ") "
            f"after:{since_unix} -category:spam"
        )
        if query_before is not None:
            query = f"{query} before:{int(query_before.timestamp())}"
        return query

    async def _list_messages(
        self,
        *,
        access_token: str,
        query_text: str,
        page_token: str | None,
        max_results: int,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "q": query_text,
            "maxResults": max_results,
            "includeSpamTrash": "false",
        }
        if _clean_text(page_token):
            params["pageToken"] = _clean_text(page_token)
        return await self._http_get_json(_GMAIL_MESSAGES_URL, token=access_token, params=params)

    async def _get_message_metadata(
        self, *, access_token: str, gmail_message_id: str
    ) -> dict[str, Any]:
        return await self._http_get_json(
            f"{_GMAIL_MESSAGES_URL}/{gmail_message_id}",
            token=access_token,
            params={
                "format": "metadata",
                "metadataHeaders": ["From", "Subject", "Date", "Message-ID"],
            },
        )

    async def _get_message_metadata_batch(
        self, *, access_token: str, gmail_message_ids: list[str]
    ) -> list[dict[str, Any]]:
        if not gmail_message_ids:
            return []
        results = await asyncio.gather(
            *[
                self._get_message_metadata(access_token=access_token, gmail_message_id=message_id)
                for message_id in gmail_message_ids
            ],
            return_exceptions=True,
        )
        payloads: list[dict[str, Any]] = []
        for message_id, result in zip(gmail_message_ids, results, strict=False):
            if isinstance(result, Exception):
                logger.warning(
                    "gmail.sync.message_batch_failed gmail_message_id=%s reason=%s",
                    message_id,
                    str(result)[:_RUN_MESSAGE_FAILED_LOG_LIMIT],
                )
                continue
            payloads.append(result)
        return payloads

    async def _get_thread_metadata(self, *, access_token: str, thread_id: str) -> dict[str, Any]:
        return await self._http_get_json(
            f"{_GMAIL_THREADS_URL}/{thread_id}",
            token=access_token,
            params={
                "format": "metadata",
                "metadataHeaders": ["From", "Subject", "Date"],
            },
        )

    def _message_received_at(self, raw: dict[str, Any], headers: dict[str, str]) -> datetime | None:
        internal = _clean_text(raw.get("internalDate"))
        if internal.isdigit():
            try:
                return datetime.fromtimestamp(int(internal) / 1000, tz=timezone.utc)
            except (ValueError, OverflowError, OSError):
                pass
        date_header = headers.get("date")
        if date_header:
            try:
                parsed = parsedate_to_datetime(date_header)
            except (TypeError, ValueError):
                parsed = None
            if parsed is not None:
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                return parsed
        return None

    def _nudge_thread_from_payload(self, payload: dict[str, Any]) -> NudgeThread | None:
        thread_id = _clean_text(payload.get("id"))
        raw_messages = payload.get("messages")
        if not thread_id or not isinstance(raw_messages, list):
            return None
        messages: list[NudgeMessage] = []
        for raw in raw_messages:
            if not isinstance(raw, dict):
                continue
            if "DRAFT" in (raw.get("labelIds") or []):
                continue  # Not sent, so the other person is still waiting.
            headers = self._extract_headers(raw)
            from_name, from_email = self._parse_from_header(headers.get("from", ""))
            messages.append(
                NudgeMessage(
                    message_id=_clean_text(raw.get("id")),
                    from_email=from_email or "",
                    from_name=from_name or "",
                    subject=_clean_text(headers.get("subject")),
                    received_at=self._message_received_at(raw, headers),
                )
            )
        if not raw_messages:
            return None
        messages.sort(key=lambda m: m.received_at or datetime.min.replace(tzinfo=timezone.utc))
        return NudgeThread(thread_id=thread_id, messages=tuple(messages))

    async def list_nudges(
        self, *, user_id: str, limit: int = _NUDGE_DEFAULT_LIMIT
    ) -> dict[str, Any]:
        """Derive inbox flashcard nudges ("Needs a reply") for the connected account.

        Reuses the receipts Gmail connection (``gmail.readonly`` — no new scope):
        scans recent primary-inbox threads and returns structured nudges. The
        intent logic is the pure ``derive_nudges`` so it stays unit-testable; the
        read itself is ``gmail_token_reads``, shared with the owner-cloud agent.
        """
        from hushh_mcp.services.gmail_token_reads import list_nudges_with_token

        access_token, _row = await self._ensure_access_token(user_id=user_id)
        return await list_nudges_with_token(
            self, access_token=access_token, user_id=user_id, limit=limit
        )

    async def _get_message_full(
        self, *, access_token: str, gmail_message_id: str
    ) -> dict[str, Any]:
        return await self._http_get_json(
            f"{_GMAIL_MESSAGES_URL}/{gmail_message_id}",
            token=access_token,
            params={"format": "full"},
        )

    def _find_calendar_part(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        """Depth-first search a message payload for a text/calendar (.ics) part."""
        stack: list[Any] = [payload]
        while stack:
            part = stack.pop()
            if not isinstance(part, dict):
                continue
            mime = _clean_text(part.get("mimeType")).lower()
            filename = _clean_text(part.get("filename")).lower()
            if mime == "text/calendar" or filename.endswith(".ics"):
                return part
            sub_parts = part.get("parts")
            if isinstance(sub_parts, list):
                stack.extend(sub_parts)
        return None

    async def _extract_ics_text(self, *, access_token: str, message: dict[str, Any]) -> str | None:
        payload = message.get("payload")
        if not isinstance(payload, dict):
            return None
        part = self._find_calendar_part(payload)
        if part is None:
            return None
        body = part.get("body") if isinstance(part.get("body"), dict) else {}
        data = _clean_text(body.get("data"))
        if not data:
            attachment_id = _clean_text(body.get("attachmentId"))
            message_id = _clean_text(message.get("id"))
            if attachment_id and message_id:
                attachment = await self._http_get_json(
                    f"{_GMAIL_MESSAGES_URL}/{message_id}/attachments/{attachment_id}",
                    token=access_token,
                )
                data = _clean_text(attachment.get("data"))
        if not data:
            return None
        try:
            return base64.urlsafe_b64decode(data + "===").decode("utf-8", errors="replace")
        except (ValueError, TypeError):
            return None

    async def _fetch_meeting_events(self, *, access_token: str, limit: int) -> list:
        """List recent calendar-invite emails and parse their .ics into events."""
        scan = min(max(int(limit), 1) * 2, _NUDGE_MAX_MEETINGS)
        listing = await self._list_messages(
            access_token=access_token,
            query_text=_NUDGE_MEETING_QUERY,
            page_token=None,
            max_results=scan,
        )
        raw_entries = listing.get("messages")
        raw_entries = raw_entries if isinstance(raw_entries, list) else []
        message_ids: list[str] = []
        for entry in raw_entries:
            if not isinstance(entry, dict):
                continue
            message_id = _clean_text(entry.get("id"))
            if message_id:
                message_ids.append(message_id)
            if len(message_ids) >= scan:
                break

        semaphore = asyncio.Semaphore(_NUDGE_MEETING_FETCH_CONCURRENCY)

        async def fetch_event(message_id: str):
            try:
                async with semaphore:
                    message = await self._get_message_full(
                        access_token=access_token, gmail_message_id=message_id
                    )
                    ics_text = await self._extract_ics_text(
                        access_token=access_token, message=message
                    )
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "gmail.nudges.meeting_fetch_failed id=%s reason=%s",
                    message_id,
                    str(exc)[:200],
                )
                return None
            if not ics_text:
                return None
            return parse_ics_event(
                ics_text,
                message_id=message_id,
                thread_id=_clean_text(message.get("threadId")),
            )

        events = await asyncio.gather(*(fetch_event(message_id) for message_id in message_ids))
        return [event for event in events if event is not None]

    async def _fetch_body_meeting_events(self, *, access_token: str, limit: int) -> list:
        """Scan recent meeting-language emails (no .ics) and build meeting events.

        A time is extracted from the subject/snippet when present; otherwise the
        event is an undated "mention" carrying the email's received time, which
        the deriver still surfaces so plain "let's meet" emails aren't lost."""
        scan = min(max(int(limit), 1) * 3, _NUDGE_MAX_MEETINGS)
        listing = await self._list_messages(
            access_token=access_token,
            query_text=_NUDGE_BODY_MEETING_QUERY,
            page_token=None,
            max_results=scan,
        )
        raw_entries = listing.get("messages")
        raw_entries = raw_entries if isinstance(raw_entries, list) else []
        message_ids: list[str] = []
        for entry in raw_entries:
            if not isinstance(entry, dict):
                continue
            message_id = _clean_text(entry.get("id"))
            if message_id:
                message_ids.append(message_id)
            if len(message_ids) >= scan:
                break

        metas = await self._get_message_metadata_batch(
            access_token=access_token, gmail_message_ids=message_ids
        )
        events: list = []
        for meta in metas:
            headers = self._extract_headers(meta)
            subject = _clean_text(headers.get("subject")) or "(no subject)"
            snippet = _clean_text(meta.get("snippet"))
            text = f"{subject}\n{snippet}"
            # The Gmail query is coarse; confirm meeting intent locally.
            if not looks_like_meeting(text):
                continue
            from_name, from_email = self._parse_from_header(headers.get("from", ""))
            received_at = self._message_received_at(meta, headers)
            events.append(
                MeetingEvent(
                    message_id=_clean_text(meta.get("id")),
                    thread_id=_clean_text(meta.get("threadId")),
                    summary=subject,
                    organizer_name=from_name or "",
                    organizer_email=from_email or "",
                    # Resolve relative times ("Monday 3pm") against the email's own
                    # date, not today — otherwise an old email is projected into a
                    # phantom future meeting.
                    starts_at=extract_meeting_datetime(text, now=received_at),
                    received_at=received_at,
                    source="email",
                    meeting_url=extract_meeting_url(text),
                )
            )
        return events

    async def search_inbox(
        self, *, user_id: str, query: str, limit: int = 10
    ) -> list[dict[str, Any]]:
        """Run a Gmail search and return lightweight message summaries.

        Reuses the receipts ``gmail.readonly`` connection. ``query`` is a raw Gmail
        search expression (e.g. ``from:ravi newer_than:7d``). Read-only.
        """
        from hushh_mcp.services.gmail_token_reads import search_inbox_with_token

        access_token, _row = await self._ensure_access_token(user_id=user_id)
        return await search_inbox_with_token(
            self, access_token=access_token, query=query, limit=limit
        )

    async def list_personal_inbox_messages_for_monitoring(
        self, *, user_id: str, mailbox_grant_revision: str, limit: int = 30
    ) -> list[dict[str, Any]]:
        """Return full messages only to an explicitly opted-in in-process monitor.

        This is intentionally not a general inbox-read API.  The personal
        information-request monitor consumes the returned values transiently,
        persists only its metadata-only workflow record, and is responsible for
        checking the owner's monitor preference before calling this method.
        Receipt sync must never call this path.
        """

        messages, _next_page_token = await self.list_personal_inbox_monitor_page(
            user_id=user_id,
            mailbox_grant_revision=mailbox_grant_revision,
            limit=limit,
        )
        return messages

    async def list_personal_inbox_monitor_page(
        self,
        *,
        user_id: str,
        mailbox_grant_revision: str,
        page_token: str | None = None,
        limit: int = 30,
    ) -> tuple[list[dict[str, Any]], str | None]:
        """Return one bounded inbox page for the opt-in monitor only.

        The opaque Gmail page token remains monitor metadata. Callers must not
        expose it to a browser or reuse it for receipt sync.
        """

        bounded_limit = max(1, min(int(limit or 30), 30))
        access_token, _subject = await self._personal_monitor_grant(
            user_id=user_id, mailbox_grant_revision=mailbox_grant_revision
        )
        listing = await self._list_messages(
            access_token=access_token,
            query_text="in:inbox",
            page_token=page_token,
            max_results=bounded_limit,
        )
        raw_entries = listing.get("messages")
        message_ids: list[str] = []
        for entry in raw_entries if isinstance(raw_entries, list) else []:
            if not isinstance(entry, dict):
                continue
            message_id = _clean_text(entry.get("id"))
            if message_id:
                message_ids.append(message_id)
        trace_kyc_debug(
            "gmail.fetch.listed",
            requested_count=bounded_limit,
            listed_count=len(message_ids),
            has_page_cursor=bool(page_token),
        )
        if not message_ids:
            return [], None
        results = await self._get_personal_monitor_messages(
            access_token=access_token,
            gmail_message_ids=message_ids,
        )
        messages: list[dict[str, Any]] = []
        missing_count = 0
        failed_count = 0
        filtered_count = 0
        for message_id, result in zip(message_ids, results, strict=False):
            if isinstance(result, Exception):
                if isinstance(result, GmailApiError) and result.status_code == 404:
                    logger.info("gmail.personal_information_request.message_gone_before_scan")
                    trace_kyc_debug(
                        "gmail.fetch.message_missing",
                        message_ref=kyc_message_ref(message_id),
                    )
                    missing_count += 1
                    continue
                # Unlike list_personal_inbox_monitor_history_page, this page
                # has no checkpoint to protect -- it is a one-shot scan over
                # Gmail's own nextPageToken pagination, not a resumable
                # cursor. Skip a message that failed to fetch (rate limit, a
                # transient 5xx, a timeout) instead of discarding this whole
                # page's other successfully-fetched messages: aborting here
                # previously meant a single transient failure among up to 30
                # concurrent fetches could permanently block the mandatory
                # initial scan from ever completing, since a failed attempt
                # never marks the scan done and every retry re-rolls the
                # same odds against the same 30-way concurrent fetch.
                logger.warning(
                    "gmail.personal_information_request.message_fetch_failed message_id=%s reason=%s",
                    message_id,
                    result,
                )
                trace_kyc_debug(
                    "gmail.fetch.message_failed",
                    message_ref=kyc_message_ref(message_id),
                    error_type=type(result).__name__,
                    provider_status_code=(
                        result.provider_status_code if isinstance(result, GmailApiError) else None
                    ),
                )
                failed_count += 1
                continue
            if not isinstance(result, dict):
                logger.warning(
                    "gmail.personal_information_request.message_fetch_invalid message_id=%s",
                    message_id,
                )
                trace_kyc_debug(
                    "gmail.fetch.message_invalid",
                    message_ref=kyc_message_ref(message_id),
                )
                failed_count += 1
                continue
            labels = {
                _clean_text(label).upper()
                for label in result.get("labelIds", [])
                if _clean_text(label)
            }
            # Gmail marks mail sent to the same connected account as both
            # INBOX and SENT. It is still an Inbox message and must reach the
            # model; the model decides whether its text is an information ask.
            if "INBOX" in labels and not {"DRAFT", "SPAM", "TRASH"} & labels:
                messages.append(result)
            else:
                trace_kyc_debug(
                    "gmail.fetch.message_filtered",
                    message_ref=kyc_message_ref(message_id),
                    has_inbox_label="INBOX" in labels,
                    excluded_system_labels=sorted(labels & {"DRAFT", "SPAM", "TRASH"}),
                )
                filtered_count += 1
        next_page_token = _clean_text(listing.get("nextPageToken")) or None
        trace_kyc_debug(
            "gmail.fetch.completed",
            eligible_count=len(messages),
            missing_count=missing_count,
            failed_count=failed_count,
            filtered_count=filtered_count,
            has_next_page=bool(next_page_token),
        )
        return messages, next_page_token

    async def _personal_monitor_grant(
        self, *, user_id: str, mailbox_grant_revision: str
    ) -> tuple[str, str]:
        """Fence the credential actually used, including after refresh."""
        token, row = await self._ensure_access_token(user_id=user_id)
        subject = _clean_text(row.get("google_sub"))
        if (
            not subject
            or str(row.get("followup_read_generation")) != mailbox_grant_revision
            or _GMAIL_READONLY_SCOPE not in self._granted_scopes(row)
        ):
            raise GmailApiError(
                "The Mail account changed. Review the connection again.",
                status_code=409,
                code="GMAIL_MONITOR_GRANT_CHANGED",
            )
        return token, subject

    async def verify_personal_monitor_subject(
        self, *, user_id: str, mailbox_grant_revision: str
    ) -> str:
        """Verify the selected read grant with Google before recording consent."""
        token, subject = await self._personal_monitor_grant(
            user_id=user_id, mailbox_grant_revision=mailbox_grant_revision
        )
        profile = await self._http_get_json(_GOOGLE_USERINFO_URL, token=token)
        if profile.get("sub") != subject or profile.get("email_verified") is not True:
            raise GmailApiError(
                "The Mail account could not be verified. Reconnect Gmail.",
                status_code=409,
                code="GMAIL_MONITOR_SUBJECT_UNVERIFIED",
            )
        return subject

    async def capture_personal_inbox_monitor_history_id(
        self, *, user_id: str, mailbox_grant_revision: str
    ) -> str:
        """Capture a forward-only Gmail History checkpoint for a new opt-in."""

        access_token, _subject = await self._personal_monitor_grant(
            user_id=user_id, mailbox_grant_revision=mailbox_grant_revision
        )
        profile = await self._http_get_json(_GMAIL_PROFILE_URL, token=access_token)
        history_id = _history_id_text(profile.get("historyId"))
        if not history_id:
            raise GmailApiError(
                "Gmail could not establish a monitoring starting point. Try again.",
                status_code=503,
                code="GMAIL_MONITOR_HISTORY_UNAVAILABLE",
            )
        return history_id

    async def list_personal_inbox_monitor_history_page(
        self,
        *,
        user_id: str,
        mailbox_grant_revision: str,
        start_history_id: str,
        page_token: str | None = None,
        message_offset: int = 0,
        limit: int = 30,
    ) -> tuple[list[dict[str, Any]], str | None, str | None, int | None]:
        """Return inbox messages added after a monitor's saved history checkpoint.

        This never falls back to an inbox search. A missing or expired history
        cursor is handled by the caller by capturing a new checkpoint without
        reading existing email.
        """

        checkpoint = _history_id_text(start_history_id)
        if not checkpoint:
            raise GmailApiError(
                "Gmail monitoring needs a valid starting point.",
                status_code=409,
                code="GMAIL_MONITOR_HISTORY_UNAVAILABLE",
            )
        bounded_limit = max(1, min(int(limit or 30), 30))
        bounded_offset = max(0, int(message_offset or 0))
        access_token, _subject = await self._personal_monitor_grant(
            user_id=user_id, mailbox_grant_revision=mailbox_grant_revision
        )
        history = await self._list_history(
            access_token=access_token,
            start_history_id=checkpoint,
            page_token=page_token,
            max_results=bounded_limit,
            history_types=("messageAdded",),
        )
        # Gmail's ``maxResults`` bounds History records, not the number of
        # messages nested in those records.  Carry a private offset through a
        # History page so one unusually dense record cannot fan out to an
        # unbounded number of message fetches or silently skip its tail.
        message_ids = self._message_ids_from_history(history)
        page_message_ids = message_ids[bounded_offset : bounded_offset + bounded_limit]
        trace_kyc_debug(
            "gmail.history.listed",
            listed_count=len(page_message_ids),
            has_page_cursor=bool(page_token),
            message_offset=bounded_offset,
        )
        results = await self._get_personal_monitor_messages(
            access_token=access_token,
            gmail_message_ids=page_message_ids,
        )
        messages: list[dict[str, Any]] = []
        for _message_id, result in zip(page_message_ids, results, strict=False):
            if isinstance(result, Exception):
                # A History entry can outlive the message itself: Gmail may
                # report ``messageAdded`` and the owner (or a retention rule)
                # can delete the message before this bounded scan hydrates it.
                # There is no Inbox content left to classify in that
                # case, so retrying the same immutable 404 would permanently
                # block every later message. Other provider failures remain
                # retryable and keep the checkpoint in place.
                if isinstance(result, GmailApiError) and result.status_code == 404:
                    logger.info("gmail.personal_information_request.message_gone_before_scan")
                    continue
                # Do not advance the monitor checkpoint if even one source
                # message could not be read. The caller retries the same
                # bounded slice instead of permanently dropping that email.
                raise GmailApiError(
                    "Gmail could not read a new monitored message. Try again.",
                    status_code=503,
                    code="GMAIL_MONITOR_MESSAGE_FETCH_FAILED",
                )
            if not isinstance(result, dict):
                raise GmailApiError(
                    "Gmail returned an invalid monitored message. Try again.",
                    status_code=503,
                    code="GMAIL_MONITOR_MESSAGE_FETCH_FAILED",
                )
            labels = {
                _clean_text(label).upper()
                for label in result.get("labelIds", [])
                if _clean_text(label)
            }
            # Inbox/Sent is Gmail's normal self-delivery label combination.
            # Preserve it as a model-classified source; drafts, spam, and trash
            # remain outside this opt-in Inbox workflow.
            if "INBOX" in labels and not {"DRAFT", "SPAM", "TRASH"} & labels:
                messages.append(result)
        return (
            messages,
            _clean_text(history.get("nextPageToken")) or None,
            _history_id_text(history.get("historyId")),
            bounded_offset + len(page_message_ids)
            if bounded_offset + len(page_message_ids) < len(message_ids)
            else None,
        )

    async def _get_personal_monitor_messages(
        self, *, access_token: str, gmail_message_ids: list[str]
    ) -> list[dict[str, Any] | Exception]:
        """Fetch KYC sources without a burst that Gmail will rate-limit."""

        semaphore = asyncio.Semaphore(_PERSONAL_MONITOR_FETCH_CONCURRENCY)

        async def _fetch(message_id: str) -> dict[str, Any]:
            async with semaphore:
                return await self._get_personal_monitor_message_with_retry(
                    access_token=access_token,
                    gmail_message_id=message_id,
                )

        results = await asyncio.gather(
            *(_fetch(message_id) for message_id in gmail_message_ids),
            return_exceptions=True,
        )
        return list(results)

    async def _get_personal_monitor_message_with_retry(
        self, *, access_token: str, gmail_message_id: str
    ) -> dict[str, Any]:
        for attempt in range(1, _PERSONAL_MONITOR_FETCH_ATTEMPTS + 1):
            try:
                message = await self._get_message_full(
                    access_token=access_token,
                    gmail_message_id=gmail_message_id,
                )
                trace_kyc_debug(
                    "gmail.fetch.message_succeeded",
                    message_ref=kyc_message_ref(gmail_message_id),
                    attempt=attempt,
                )
                return message
            except Exception as exc:
                provider_status_code = (
                    exc.provider_status_code if isinstance(exc, GmailApiError) else None
                )
                retryable = self._is_retryable_personal_monitor_fetch_error(exc)
                trace_kyc_debug(
                    "gmail.fetch.message_attempt_failed",
                    message_ref=kyc_message_ref(gmail_message_id),
                    attempt=attempt,
                    retryable=retryable,
                    error_type=type(exc).__name__,
                    provider_status_code=provider_status_code,
                )
                if not retryable or attempt == _PERSONAL_MONITOR_FETCH_ATTEMPTS:
                    raise
                await asyncio.sleep(_PERSONAL_MONITOR_FETCH_BACKOFF_SECONDS * (2 ** (attempt - 1)))
        raise RuntimeError("unreachable")

    @staticmethod
    def _is_retryable_personal_monitor_fetch_error(error: Exception) -> bool:
        if isinstance(error, (httpx.TimeoutException, httpx.TransportError)):
            return True
        if not isinstance(error, GmailApiError):
            return False
        return (error.provider_status_code or error.status_code) in {429, 500, 502, 503, 504}

    async def get_personal_inbox_message_for_monitoring(
        self, *, user_id: str, mailbox_grant_revision: str, gmail_message_id: str
    ) -> dict[str, Any]:
        """Fetch one original message for a source-bound personal-email action.

        Only the personal information-request service may use this method after
        it has checked the owner's monitoring preference and workflow source
        binding.  The message is not a cache record and must not be persisted.
        """

        message_id = _clean_text(gmail_message_id)
        if not message_id:
            raise GmailApiError("Gmail message is unavailable", status_code=404)
        access_token, _subject = await self._personal_monitor_grant(
            user_id=user_id, mailbox_grant_revision=mailbox_grant_revision
        )
        return await self._get_message_full(
            access_token=access_token,
            gmail_message_id=message_id,
        )

    async def _list_history(
        self,
        *,
        access_token: str,
        start_history_id: str,
        page_token: str | None,
        max_results: int = 100,
        history_types: tuple[str, ...] = ("messageAdded", "labelAdded"),
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "startHistoryId": start_history_id,
            "maxResults": max_results,
            "historyTypes": list(history_types),
        }
        if _clean_text(page_token):
            params["pageToken"] = _clean_text(page_token)
        return await self._http_get_json(_GMAIL_HISTORY_URL, token=access_token, params=params)

    def _message_ids_from_history(self, payload: dict[str, Any]) -> list[str]:
        history_entries = payload.get("history") if isinstance(payload.get("history"), list) else []
        seen: set[str] = set()
        message_ids: list[str] = []
        for entry in history_entries:
            if not isinstance(entry, dict):
                continue
            for key in ("messagesAdded", "labelsAdded", "messages"):
                records = entry.get(key)
                if not isinstance(records, list):
                    continue
                for record in records:
                    message_obj = record
                    if isinstance(record, dict) and isinstance(record.get("message"), dict):
                        message_obj = record.get("message")
                    if not isinstance(message_obj, dict):
                        continue
                    message_id = _clean_text(message_obj.get("id"))
                    if not message_id or message_id in seen:
                        continue
                    seen.add(message_id)
                    message_ids.append(message_id)
        return message_ids

    def _extract_headers(self, payload: dict[str, Any]) -> dict[str, str]:
        headers = payload.get("payload", {}).get("headers", [])
        out: dict[str, str] = {}
        if isinstance(headers, list):
            for entry in headers:
                if not isinstance(entry, dict):
                    continue
                name = _clean_text(entry.get("name")).lower()
                value = _clean_text(entry.get("value"))
                if name and value:
                    out[name] = value
        return out

    def _parse_from_header(self, value: str) -> tuple[str | None, str | None]:
        raw = _clean_text(value)
        if not raw:
            return None, None
        if "<" in raw and ">" in raw:
            name = raw.split("<", 1)[0].strip().strip('"')
            email = raw.split("<", 1)[1].split(">", 1)[0].strip().lower()
            return (name or None, email or None)
        if "@" in raw:
            return None, raw.lower()
        return raw, None

    def _candidate_from_message(self, payload: dict[str, Any]) -> ReceiptCandidate:
        headers = self._extract_headers(payload)
        subject = _clean_text(headers.get("subject")) or _clean_text(payload.get("snippet"))
        snippet = _clean_text(payload.get("snippet"))
        from_name, from_email = self._parse_from_header(_clean_text(headers.get("from")))
        internal_date: datetime | None = None

        raw_internal = _clean_text(payload.get("internalDate"))
        if raw_internal.isdigit():
            try:
                internal_date = datetime.fromtimestamp(int(raw_internal) / 1000.0, tz=timezone.utc)
            except Exception:
                internal_date = None

        if internal_date is None:
            try:
                parsed = parsedate_to_datetime(_clean_text(headers.get("date")))
                internal_date = (
                    parsed.astimezone(timezone.utc)
                    if parsed.tzinfo
                    else parsed.replace(tzinfo=timezone.utc)
                )
            except Exception:
                internal_date = None

        labels = payload.get("labelIds") if isinstance(payload.get("labelIds"), list) else []
        normalized_labels = [str(label).strip().upper() for label in labels if str(label).strip()]

        return ReceiptCandidate(
            gmail_message_id=_clean_text(payload.get("id")),
            gmail_thread_id=_clean_text(payload.get("threadId")) or None,
            gmail_internal_date=internal_date,
            gmail_history_id=_clean_text(payload.get("historyId")) or None,
            labels=normalized_labels,
            subject=subject,
            snippet=snippet,
            from_name=from_name,
            from_email=from_email,
            message_id_header=_clean_text(headers.get("message-id")) or None,
        )

    def _classify_candidate(self, candidate: ReceiptCandidate) -> dict[str, Any]:
        score = 0.0
        reasons: list[str] = []
        combined_text = f"{candidate.subject} {candidate.snippet}"

        if "CATEGORY_PURCHASES" in candidate.labels:
            score += 0.55
            reasons.append("gmail_category_purchases")

        if _RECEIPT_SUBJECT_RE.search(candidate.subject):
            score += 0.30
            reasons.append("subject_keyword")

        if _RECEIPT_SNIPPET_RE.search(candidate.snippet):
            score += 0.20
            reasons.append("snippet_keyword")

        if _ORDER_ID_RE.search(combined_text):
            score += 0.25
            reasons.append("order_id_signal")

        if _AMOUNT_RE.search(combined_text):
            score += 0.20
            reasons.append("amount_signal")

        domain = _email_domain(candidate.from_email)
        if domain:
            host = domain.split(".", 1)[0]
            if host in _MERCHANT_HINTS:
                score += 0.20
                reasons.append("merchant_domain_hint")

        likely = score >= 0.50
        needs_llm = not likely and score >= 0.25

        return {
            "is_receipt": likely,
            "needs_llm": needs_llm,
            "confidence": min(0.99, round(score, 5)),
            "source": "deterministic",
            "reasons": reasons,
        }

    async def _llm_extract_candidate(
        self, candidate: ReceiptCandidate, *, user_id: str = ""
    ) -> dict[str, Any] | None:
        if not self._llm_fallback_enabled():
            return None

        prompt = (
            "Classify if this email metadata represents a purchase receipt. "
            "Respond ONLY JSON with keys: is_receipt(boolean), confidence(number), "
            "merchant_name(string|null), order_id(string|null), amount(number|null), currency(string|null).\n"
            f"Subject: {candidate.subject}\n"
            f"From: {candidate.from_email or ''}\n"
            f"Snippet: {candidate.snippet}\n"
            f"Labels: {','.join(candidate.labels)}"
        )

        try:
            parsed = await run_email_gene(
                gene_id="agent_email_receipt_extractor",
                prompt=prompt,
                user_id=user_id or "gmail-receipt-sync",
                consent_token="gmail-receipt-sync",  # noqa: S106 - turn-local sentinel
                output_schema=EMAIL_RECEIPT_EXTRACTOR_SCHEMA,
                timeout_seconds=15.0,
            )
            if not isinstance(parsed, dict):
                return None
            is_receipt = _to_bool(parsed.get("is_receipt"), False)
            confidence = float(parsed.get("confidence") or 0)
            if confidence <= 0:
                confidence = 0.45
            return {
                "is_receipt": is_receipt,
                "confidence": min(0.99, max(0.0, confidence)),
                "merchant_name": _clean_text(parsed.get("merchant_name")) or None,
                "order_id": _clean_text(parsed.get("order_id")) or None,
                "amount": parsed.get("amount"),
                "currency": _clean_text(parsed.get("currency")) or None,
                "source": "llm",
            }
        except Exception as exc:
            logger.warning("gmail.sync.llm_fallback_failed reason=%s", exc)
            return None

    def _extract_receipt_fields(
        self,
        *,
        candidate: ReceiptCandidate,
        classification: dict[str, Any],
        llm_payload: dict[str, Any] | None,
    ) -> dict[str, Any]:
        merchant_name = _clean_text(candidate.from_name)
        if not merchant_name and candidate.from_email:
            merchant_name = candidate.from_email.split("@", 1)[0].replace(".", " ").strip()

        order_match = _ORDER_ID_RE.search(f"{candidate.subject} {candidate.snippet}")
        order_id = order_match.group(1).upper() if order_match else None

        amount_match = _AMOUNT_RE.search(f"{candidate.subject} {candidate.snippet}")
        amount_value = None
        currency = None
        if amount_match:
            try:
                amount_value = float(amount_match.group(1).replace(",", ""))
                currency = _currency_from_symbol(amount_match.group(0))
            except Exception:
                amount_value = None

        if llm_payload:
            if _clean_text(llm_payload.get("merchant_name")):
                merchant_name = _clean_text(llm_payload.get("merchant_name"))
            if _clean_text(llm_payload.get("order_id")):
                order_id = _clean_text(llm_payload.get("order_id"))
            if llm_payload.get("amount") is not None:
                try:
                    amount_value = float(llm_payload.get("amount"))
                except Exception:
                    pass
            if _clean_text(llm_payload.get("currency")):
                currency = _clean_text(llm_payload.get("currency")).upper()

        receipt_date = candidate.gmail_internal_date or _utcnow()
        checksum_input = "|".join(
            [
                candidate.gmail_message_id,
                _clean_text(candidate.gmail_thread_id),
                _clean_text(candidate.message_id_header),
                _clean_text(merchant_name).lower(),
                f"{amount_value:.2f}" if isinstance(amount_value, float) else "",
                _clean_text(currency).upper(),
                _clean_text(order_id).upper(),
                _clean_text(candidate.from_email).lower(),
                _clean_text(candidate.subject).lower(),
                receipt_date.date().isoformat() if receipt_date else "",
            ]
        )
        checksum = (
            hashlib.sha256(checksum_input.encode("utf-8")).hexdigest() if checksum_input else None
        )

        return {
            "merchant_name": merchant_name or None,
            "order_id": order_id,
            "amount": amount_value,
            "currency": currency,
            "receipt_date": receipt_date,
            "classification_confidence": float(classification.get("confidence") or 0),
            "classification_source": _clean_text(classification.get("source"), "deterministic"),
            "receipt_checksum": checksum,
        }

    async def _upsert_receipt(
        self, *, user_id: str, candidate: ReceiptCandidate, extracted: dict[str, Any]
    ) -> bool:
        if not receipt_storage_writes_enabled():
            require_receipt_storage_write()
        result = await self._execute_raw_async(
            """
            WITH upserted AS (
                INSERT INTO kai_gmail_receipts (
                    user_id,
                    gmail_message_id,
                    gmail_thread_id,
                    gmail_internal_date,
                    gmail_history_id,
                    subject,
                    snippet,
                    from_name,
                    from_email,
                    merchant_name,
                    order_id,
                    currency,
                    amount,
                    receipt_date,
                    classification_confidence,
                    classification_source,
                    receipt_checksum,
                    raw_reference_json,
                    updated_at
                )
                SELECT
                    :user_id,
                    :gmail_message_id,
                    :gmail_thread_id,
                    :gmail_internal_date,
                    :gmail_history_id,
                    :subject,
                    :snippet,
                    :from_name,
                    :from_email,
                    :merchant_name,
                    :order_id,
                    :currency,
                    :amount,
                    :receipt_date,
                    :classification_confidence,
                    :classification_source,
                    :receipt_checksum,
                    CAST(:raw_reference_json AS jsonb),
                    NOW()
                WHERE EXISTS (
                    SELECT 1
                    FROM kai_gmail_connections
                    WHERE user_id = :user_id
                      AND status = 'connected'
                      AND revoked = FALSE
                )
                ON CONFLICT (user_id, gmail_message_id)
                DO UPDATE SET
                    gmail_thread_id = EXCLUDED.gmail_thread_id,
                    gmail_internal_date = EXCLUDED.gmail_internal_date,
                    gmail_history_id = EXCLUDED.gmail_history_id,
                    subject = EXCLUDED.subject,
                    snippet = EXCLUDED.snippet,
                    from_name = EXCLUDED.from_name,
                    from_email = EXCLUDED.from_email,
                    merchant_name = EXCLUDED.merchant_name,
                    order_id = EXCLUDED.order_id,
                    currency = EXCLUDED.currency,
                    amount = EXCLUDED.amount,
                    receipt_date = EXCLUDED.receipt_date,
                    classification_confidence = EXCLUDED.classification_confidence,
                    classification_source = EXCLUDED.classification_source,
                    receipt_checksum = EXCLUDED.receipt_checksum,
                    raw_reference_json = EXCLUDED.raw_reference_json,
                    updated_at = NOW()
                RETURNING user_id, (xmax = 0) AS inserted_new
            ),
            bumped AS (
                UPDATE kai_gmail_connections
                SET receipt_total = COALESCE(receipt_total, 0) + 1,
                    status_refreshed_at = NOW(),
                    updated_at = NOW()
                WHERE user_id = :user_id
                  AND EXISTS (
                      SELECT 1
                      FROM upserted
                      WHERE inserted_new
                  )
            )
            SELECT inserted_new
            FROM upserted
            """,
            {
                "user_id": user_id,
                "gmail_message_id": candidate.gmail_message_id,
                "gmail_thread_id": candidate.gmail_thread_id,
                "gmail_internal_date": candidate.gmail_internal_date,
                "gmail_history_id": candidate.gmail_history_id,
                "subject": candidate.subject,
                "snippet": candidate.snippet,
                "from_name": candidate.from_name,
                "from_email": candidate.from_email,
                "merchant_name": extracted.get("merchant_name"),
                "order_id": extracted.get("order_id"),
                "currency": extracted.get("currency"),
                "amount": extracted.get("amount"),
                "receipt_date": extracted.get("receipt_date"),
                "classification_confidence": extracted.get("classification_confidence"),
                "classification_source": extracted.get("classification_source"),
                "receipt_checksum": extracted.get("receipt_checksum"),
                "raw_reference_json": json.dumps(
                    {
                        "labels": candidate.labels,
                        "message_id_header": candidate.message_id_header,
                    }
                ),
            },
        )
        if not result.data:
            return False
        inserted_raw = result.data[0].get("inserted_new")
        if isinstance(inserted_raw, bool):
            return inserted_raw
        if isinstance(inserted_raw, str):
            return inserted_raw.strip().lower() in {"1", "true", "t", "yes", "on"}
        if isinstance(inserted_raw, (int, float)):
            return bool(inserted_raw)
        return False

    def _latest_sync_run(self, *, user_id: str) -> dict[str, Any] | None:
        result = self.db.execute_raw(
            """
            SELECT *
            FROM kai_gmail_sync_runs
            WHERE user_id = :user_id
              AND (status NOT IN ('completed', 'failed', 'canceled')
                   OR COALESCE(completed_at, updated_at) >
                      CURRENT_TIMESTAMP - make_interval(days => :retention_days))
            ORDER BY requested_at DESC
            LIMIT 1
            """,
            {"user_id": user_id, "retention_days": GMAIL_TERMINAL_RUN_RETENTION_DAYS},
        )
        return result.data[0] if result.data else None

    async def _read_status_snapshot(
        self, *, user_id: str
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        """Read the complete Gmail presentation snapshot in one async query.

        This deliberately does not reconcile runs, enqueue work, refresh a
        provider token, or touch the synchronous SQLAlchemy client. Status is
        a read endpoint used during route recovery, so those lifecycle actions
        belong to explicit reconcile and worker paths instead of the hot UI
        request path.
        """

        try:
            async with asyncio.timeout(_STATUS_SNAPSHOT_TIMEOUT_SECONDS):
                pool = await get_pool()
                async with pool.acquire() as conn:
                    snapshot = await conn.fetchrow(
                        """
                        SELECT
                            connection.user_id AS connection_user_id,
                            connection.status,
                            connection.revoked,
                            connection.google_email,
                            connection.google_sub,
                            connection.followup_read_generation,
                            connection.scope_csv,
                            connection.send_enabled,
                            connection.last_sync_at,
                            connection.last_sync_status,
                            connection.last_sync_error,
                            connection.auto_sync_enabled,
                            connection.connected_at,
                            connection.disconnected_at,
                            connection.bootstrap_state,
                            connection.watch_status,
                            connection.watch_expiration_at,
                            connection.status_refreshed_at,
                            connection.last_notification_at,
                            connection.receipt_total,
                            latest_run.payload AS latest_run
                        FROM (SELECT 1) AS singleton
                        LEFT JOIN kai_gmail_connections AS connection
                            ON connection.user_id = $1
                        LEFT JOIN LATERAL (
                            SELECT row_to_json(run) AS payload
                            FROM (
                                SELECT
                                    run_id,
                                    user_id,
                                    trigger_source,
                                    sync_mode,
                                    status,
                                    start_history_id,
                                    end_history_id,
                                    window_start_at,
                                    window_end_at,
                                    requested_at,
                                    started_at,
                                    completed_at,
                                    listed_count,
                                    filtered_count,
                                    synced_count,
                                    extracted_count,
                                    duplicates_dropped,
                                    extraction_success_rate,
                                    error_message,
                                    metrics_json
                                FROM kai_gmail_sync_runs
                                WHERE user_id = $1
                                ORDER BY requested_at DESC
                                LIMIT 1
                            ) AS run
                        ) AS latest_run ON TRUE
                        """,
                        user_id,
                    )
        except TimeoutError as exc:
            raise GmailApiError(
                "Gmail status is temporarily unavailable. Please try again in a moment.",
                status_code=503,
                code="GMAIL_STATUS_READ_TIMEOUT",
            ) from exc

        if snapshot is None:
            return None, None

        values = dict(snapshot)
        latest_run = _safe_json_obj(values.get("latest_run")) or None
        if not values.get("connection_user_id"):
            return None, latest_run

        connection_fields = (
            "status",
            "revoked",
            "google_email",
            "google_sub",
            "followup_read_generation",
            "scope_csv",
            "send_enabled",
            "last_sync_at",
            "last_sync_status",
            "last_sync_error",
            "auto_sync_enabled",
            "connected_at",
            "disconnected_at",
            "bootstrap_state",
            "watch_status",
            "watch_expiration_at",
            "status_refreshed_at",
            "last_notification_at",
            "receipt_total",
        )
        return ({field: values.get(field) for field in connection_fields}, latest_run)

    def _serialize_run(self, row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not row:
            return None
        return {
            "run_id": _clean_text(row.get("run_id")),
            "user_id": _clean_text(row.get("user_id")),
            "trigger_source": _clean_text(row.get("trigger_source")),
            "sync_mode": _clean_text(row.get("sync_mode"), "manual"),
            "status": _clean_text(row.get("status"), "unknown"),
            "start_history_id": _history_id_text(row.get("start_history_id")),
            "end_history_id": _history_id_text(row.get("end_history_id")),
            "window_start_at": row.get("window_start_at"),
            "window_end_at": row.get("window_end_at"),
            "requested_at": row.get("requested_at"),
            "started_at": row.get("started_at"),
            "completed_at": row.get("completed_at"),
            "listed_count": int(row.get("listed_count") or 0),
            "filtered_count": int(row.get("filtered_count") or 0),
            "synced_count": int(row.get("synced_count") or 0),
            "extracted_count": int(row.get("extracted_count") or 0),
            "duplicates_dropped": int(row.get("duplicates_dropped") or 0),
            "extraction_success_rate": float(row.get("extraction_success_rate") or 0),
            "error_message": _clean_text(row.get("error_message")) or None,
            "metrics": _safe_json_obj(row.get("metrics_json")),
        }

    async def get_status(self, *, user_id: str) -> dict[str, Any]:
        row, latest_run = await self._read_status_snapshot(user_id=user_id)
        payload = self._serialize_status_payload(user_id=user_id, row=row, latest_run=latest_run)
        # Retiring legacy DB writes does not retire the consented, stateless
        # live reader. Placement is checked independently, without credentials
        # or provider work, and remains fail-closed for private/unknown owners.
        try:
            async with asyncio.timeout(_STATUS_SNAPSHOT_TIMEOUT_SECONDS):
                await self._require_hub_content(user_id, "gmail_receipt_capability")
        except (GmailApiError, TimeoutError):
            payload["receipt_history_available"] = False
        else:
            payload["receipt_history_available"] = True
            payload["receipt_sync_available"] = bool(
                payload["connected"]
                and row
                and _GMAIL_READONLY_SCOPE in self._granted_scopes(row)
                and _clean_text(row.get("google_sub"))
                and row.get("connected_at")
            )
            payload["receipt_storage_message"] = (
                "Private receipt processing is being prepared. Your current receipt sync continues."
                if payload["receipt_sync_available"]
                else "Open Mail settings to check receipt access."
            )
        try:
            from hushh_mcp.services.google_connector_transition_store import (  # noqa: PLC0415
                google_custody_is_private,
            )

            async def _execute_custody_query(sql: str, params: dict[str, Any]):
                return await asyncio.to_thread(self.db.execute_raw, sql, params)

            if await google_custody_is_private(_execute_custody_query, user_id):
                payload["private_agent_required"] = True
        except Exception:
            logger.warning("gmail.status.custody_probe_failed")
        return payload

    def _should_renew_watch(self, row: dict[str, Any] | None) -> bool:
        if not self._watch_enabled():
            return False
        if row is None:
            return False
        expiration_at = _parse_iso(row.get("watch_expiration_at"))
        if expiration_at is None:
            return True
        return expiration_at <= _utcnow() + timedelta(seconds=self._watch_renew_before_seconds())

    def _next_backfill_window(
        self, *, current_window_start_at: datetime | None, now: datetime | None = None
    ) -> tuple[datetime, datetime] | None:
        anchor = now or _utcnow()
        full_start = anchor - timedelta(days=self._full_sync_days())
        recent_start = anchor - timedelta(days=self._bootstrap_recent_days())
        cursor = current_window_start_at or recent_start
        if cursor <= full_start:
            return None
        next_end = cursor
        next_start = max(full_start, next_end - timedelta(days=self._backfill_chunk_days()))
        if next_start >= next_end:
            return None
        return next_start, next_end

    async def reconcile_connection(
        self, *, user_id: str, allow_queue_catchup: bool = False
    ) -> dict[str, Any]:
        await self._require_hub_content(user_id, "gmail_watch_reconcile")
        row = await asyncio.to_thread(self._fetch_connection_row, user_id=user_id)
        if row is None:
            return await self.get_status(user_id=user_id)

        if _clean_text(row.get("status")) != "connected" or _to_bool(row.get("revoked"), False):
            return await self.get_status(user_id=user_id)

        await self._require_hub_content(user_id, "gmail_watch_reconcile")
        try:
            access_token, row = await self._ensure_access_token(user_id=user_id)
        except _HubGmailContentRefused:
            raise
        except GmailApiError:
            return await self.get_status(user_id=user_id)
        await self._require_hub_content(user_id, "gmail_watch_reconcile")

        watch_status = self._derive_watch_status(row)
        if self._should_renew_watch(row) or watch_status in {"failed", "expired", "unknown"}:
            try:
                watch_state = await self._register_watch(access_token=access_token)
                await self._require_hub_content(user_id, "gmail_watch_reconcile")
                await asyncio.to_thread(
                    self._update_watch_snapshot,
                    user_id=user_id,
                    watch_status=_clean_text(watch_state.get("watch_status"), "active"),
                    watch_expiration_at=_parse_iso(watch_state.get("watch_expiration_at"))
                    or watch_state.get("watch_expiration_at"),
                    history_id=_history_id_text(watch_state.get("history_id")),
                )
            except GmailApiError as exc:
                if isinstance(exc, _HubGmailContentRefused):
                    raise
                message = _clean_text(exc.message) or "Gmail watch renewal failed."
                await self._execute_raw_async(
                    """
                    UPDATE kai_gmail_connections
                    SET watch_status = 'failed',
                        last_sync_error = COALESCE(last_sync_error, :message),
                        status_refreshed_at = NOW(),
                        updated_at = NOW()
                    WHERE user_id = :user_id
                    """,
                    {"user_id": user_id, "message": message},
                )

        await self._execute_raw_async(
            """
            UPDATE kai_gmail_connections
            SET status_refreshed_at = NOW(),
                updated_at = NOW()
            WHERE user_id = :user_id
            """,
            {"user_id": user_id},
        )

        if allow_queue_catchup:
            await self._require_hub_content(user_id, "gmail_watch_reconcile")
            refreshed_row = await asyncio.to_thread(
                self._fetch_connection_row,
                user_id=user_id,
            )
            refreshed_row = refreshed_row or row
            last_sync_at = _parse_iso(refreshed_row.get("last_sync_at"))
            last_notification_at = _parse_iso(refreshed_row.get("last_notification_at"))
            stale_threshold = _utcnow() - timedelta(hours=self._watch_notification_stale_hours())
            should_catch_up = (
                last_sync_at is None
                or last_sync_at < stale_threshold
                or (
                    self._watch_enabled()
                    and (last_notification_at is None or last_notification_at < stale_threshold)
                )
            )
            if should_catch_up:
                try:
                    await self.queue_sync(
                        user_id=user_id,
                        trigger_source="auto_reconcile",
                        sync_mode="incremental",
                    )
                except Exception as exc:
                    logger.warning(
                        "gmail.reconcile.catchup_queue_failed user_id=%s reason=%s", user_id, exc
                    )

        return await self.get_status(user_id=user_id)

    async def handle_push_notification(
        self,
        payload: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise GmailApiError("Webhook payload must be a JSON object.", status_code=400)

        if headers is not None:
            await self.verify_webhook_ingress(headers=headers)
        expected_subscription = self._webhook_subscription()
        actual_subscription = _clean_text(payload.get("subscription"))
        if expected_subscription and actual_subscription != expected_subscription:
            raise GmailApiError("Gmail webhook subscription is invalid", status_code=401)
        envelope = payload.get("message") if isinstance(payload.get("message"), dict) else payload
        data_text = _clean_text(envelope.get("data")) if isinstance(envelope, dict) else ""
        decoded_payload: dict[str, Any] = {}
        if data_text:
            try:
                decoded_payload = _safe_json_load(base64.b64decode(data_text).decode("utf-8"))
            except Exception:
                decoded_payload = {}
        notification = decoded_payload if decoded_payload else payload
        google_email = _clean_text(notification.get("emailAddress")).lower()
        history_id = _history_id_text(notification.get("historyId"))
        if not google_email:
            return {"accepted": True, "handled": False, "reason": "missing_email"}

        row = await asyncio.to_thread(
            self._fetch_connection_row_by_email,
            google_email=google_email,
        )
        if row is None:
            return {"accepted": True, "handled": False, "reason": "unknown_connection"}

        user_id = _clean_text(row.get("user_id"))
        if (
            not user_id
            or _clean_text(row.get("status")) != "connected"
            or _to_bool(row.get("revoked"), False)
        ):
            return {"accepted": True, "handled": False, "reason": "inactive_connection"}

        try:
            await self._require_hub_content(user_id, "gmail_push")
        except _HubGmailContentRefused as exc:
            return {"accepted": True, "handled": False, "reason": exc.code}

        current_history_id = _history_id_text(row.get("history_id"))
        if not self._watch_enabled():
            return {"accepted": True, "handled": False, "reason": "watch_not_configured"}
        if history_id and current_history_id:
            current_numeric = _int_history_id(current_history_id)
            incoming_numeric = _int_history_id(history_id)
            if (
                current_numeric is not None
                and incoming_numeric is not None
                and incoming_numeric <= current_numeric
            ):
                await self._execute_raw_async(
                    """
                    UPDATE kai_gmail_connections
                    SET last_notification_at = NOW(),
                        status_refreshed_at = NOW(),
                        updated_at = NOW()
                    WHERE user_id = :user_id
                    """,
                    {"user_id": user_id},
                )
                return {"accepted": True, "handled": False, "reason": "stale_history"}

        sync_mode = "incremental" if current_history_id else "recovery"
        queued = await self.queue_sync(
            user_id=user_id,
            trigger_source="webhook",
            sync_mode=sync_mode,
            end_history_id=history_id,
            notification_history_id=history_id,
            notification_received_at=_utcnow(),
        )
        if not queued.get("accepted", False):
            return {
                "accepted": True,
                "handled": False,
                "reason": _clean_text(queued.get("reason")) or "queue_rejected",
                "run": queued.get("run"),
                "user_id": user_id,
            }
        return {
            "accepted": True,
            "handled": True,
            "user_id": user_id,
            "queued": True,
            "run": queued.get("run"),
        }

    def _track_background_task(
        self, task: asyncio.Task[Any] | Any, run_id: str | None = None
    ) -> None:
        if task is None:
            return

        tracked_in_set = False
        try:
            self._background_tasks.add(task)
            tracked_in_set = True
        except TypeError:
            tracked_in_set = False

        if run_id:
            self._sync_tasks_by_run_id[run_id] = task

        add_done_callback = getattr(task, "add_done_callback", None)
        if not callable(add_done_callback):
            return

        def _cleanup(completed: asyncio.Task[Any]) -> None:
            if tracked_in_set:
                self._background_tasks.discard(completed)
            if run_id:
                existing = self._sync_tasks_by_run_id.get(run_id)
                if existing is completed:
                    self._sync_tasks_by_run_id.pop(run_id, None)

        add_done_callback(_cleanup)

    def _dispatch_sync_run(self, *, run_id: str, user_id: str) -> None:
        if self._sync_task_for_run(run_id) is not None:
            return
        task = asyncio.create_task(self._run_sync_worker(run_id=run_id, user_id=user_id))
        self._track_background_task(task, run_id=run_id)

    @staticmethod
    async def _require_hub_content(user_id: str, surface: str) -> None:
        from fastapi import HTTPException

        from hushh_mcp.services.owner_placement_guard import admit_hub_content, hosting_unavailable

        try:
            if not _clean_text(user_id):
                raise hosting_unavailable()
            await admit_hub_content(user_id, surface)
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            code = str(detail.get("code") or "AGENT_HOSTING_UNAVAILABLE")
            raise _HubGmailContentRefused(code, status_code=exc.status_code, code=code) from None

    async def _finish_placement_refusal(
        self, *, run_id: str, user_id: str, error: _HubGmailContentRefused
    ) -> None:
        """Terminal workflow metadata only; a private queued job cannot busy retry."""
        status = "canceled" if error.status_code == 409 else "failed"
        await self._execute_raw_async(
            """
            UPDATE kai_gmail_sync_runs
            SET status = :status, error_message = :error_message,
                completed_at = COALESCE(completed_at, NOW()), updated_at = NOW()
            WHERE run_id = :run_id AND user_id = :user_id
              AND status IN ('queued', 'running')
            """,
            {"run_id": run_id, "user_id": user_id, "status": status, "error_message": error.code},
        )
        await self._retire_private_hub_sync(user_id, error)

    async def _retire_private_hub_sync(self, user_id: str, error: _HubGmailContentRefused) -> None:
        if error.status_code != 409:
            return  # an unreadable placement never changes the owner's opt-in
        await self._execute_raw_async(
            """
            UPDATE kai_gmail_connections
            SET auto_sync_enabled = FALSE, last_sync_status = 'idle',
                last_sync_error = :reason, status_refreshed_at = NOW(), updated_at = NOW()
            WHERE user_id = :user_id AND auto_sync_enabled = TRUE
            """,
            {"user_id": user_id, "reason": error.code},
        )

    async def _resume_queued_sync_runs(self, *, user_id: str | None = None) -> None:
        """Resume durable queued work after a callback or process interruption.

        The worker claims its row atomically, so two instances may attempt a
        resume without causing two Gmail scans.
        """

        sql = """
            SELECT run_id, user_id
            FROM kai_gmail_sync_runs
            WHERE status = 'queued'
        """
        params: dict[str, Any] = {}
        if user_id:
            sql += " AND user_id = :user_id"
            params["user_id"] = user_id
        sql += " ORDER BY requested_at ASC LIMIT 50"
        result = await self._execute_raw_async(sql, params)
        for row in result.data or []:
            run_id = _clean_text(row.get("run_id"))
            run_user_id = _clean_text(row.get("user_id"))
            if run_id and run_user_id:
                try:
                    await self._require_hub_content(run_user_id, "gmail_queued_resume")
                except _HubGmailContentRefused as exc:
                    await self._finish_placement_refusal(
                        run_id=run_id, user_id=run_user_id, error=exc
                    )
                    continue
                self._dispatch_sync_run(run_id=run_id, user_id=run_user_id)

    async def queue_sync(
        self,
        *,
        user_id: str,
        trigger_source: str,
        sync_mode: str = "manual",
        start_history_id: str | None = None,
        end_history_id: str | None = None,
        notification_history_id: str | None = None,
        notification_received_at: datetime | None = None,
        window_start_at: datetime | None = None,
        window_end_at: datetime | None = None,
    ) -> dict[str, Any]:
        # The legacy cache is intentionally read-only during the device-owned
        # Gmail cutover. Return a typed non-acceptance before touching OAuth,
        # Gmail, or the database so no new provider-derived row can be created.
        if not receipt_storage_writes_enabled():
            return {
                "accepted": False,
                "reason": "receipt_storage_migration",
                "message": GMAIL_RECEIPT_CUTOVER_MESSAGE,
                "run": None,
            }

        try:
            await self._require_hub_content(user_id, "gmail_sync_queue")
        except _HubGmailContentRefused as exc:
            await self._retire_private_hub_sync(user_id, exc)
            return {"accepted": False, "reason": exc.code, "message": exc.message, "run": None}

        if not self.is_configured():
            raise GmailApiError("Gmail OAuth is not configured", status_code=503)
        self._token_key()

        pool = await get_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                connection_row = await conn.fetchrow(
                    """
                    SELECT user_id, status, auto_sync_enabled, revoked, history_id
                    FROM kai_gmail_connections
                    WHERE user_id = $1
                    FOR UPDATE
                    """,
                    user_id,
                )
                if connection_row is None:
                    raise GmailApiError("Gmail is not connected for this user", status_code=404)

                connection = dict(connection_row)
                if _clean_text(connection.get("status")) != "connected" or _to_bool(
                    connection.get("revoked"), False
                ):
                    raise GmailApiError("Gmail connection is not active", status_code=409)

                resolved_start_history_id = _history_id_text(start_history_id)
                if sync_mode in {"incremental", "manual"} and not resolved_start_history_id:
                    resolved_start_history_id = _history_id_text(connection.get("history_id"))

                blocking_run: dict[str, Any] | None = None
                while True:
                    existing = await conn.fetchrow(
                        """
                        SELECT *
                        FROM kai_gmail_sync_runs
                        WHERE user_id = $1
                          AND status IN ('queued', 'running')
                        ORDER BY requested_at DESC
                        LIMIT 1
                        """,
                        user_id,
                    )
                    if existing is None:
                        break
                    current_run = dict(existing)
                    current_sync_mode = _clean_text(current_run.get("sync_mode"))
                    can_preempt_backfill = (
                        current_sync_mode == "backfill"
                        and sync_mode != "backfill"
                        and trigger_source not in {"backfill", "auto_daily"}
                    )
                    if can_preempt_backfill:
                        await conn.execute(
                            """
                            UPDATE kai_gmail_sync_runs
                            SET status = 'canceled',
                                error_message = $2,
                                completed_at = COALESCE(completed_at, NOW()),
                                updated_at = NOW()
                            WHERE run_id = $1
                              AND status IN ('queued', 'running')
                            """,
                            _clean_text(current_run.get("run_id")),
                            _RUN_PREEMPTED_MESSAGE,
                        )
                        self._cancel_local_sync_task(_clean_text(current_run.get("run_id")))
                        continue
                    if not await self._recover_active_run_in_tx(conn=conn, run=current_run):
                        blocking_run = current_run
                        break
                if blocking_run is not None:
                    return {
                        "accepted": False,
                        "reason": "sync_already_running",
                        "run": self._serialize_run(blocking_run),
                    }

                effective_notification_history_id = notification_history_id
                if effective_notification_history_id is None and trigger_source == "webhook":
                    effective_notification_history_id = end_history_id

                if (
                    effective_notification_history_id is not None
                    or notification_received_at is not None
                ):
                    advanced_history_id = _max_history_id_text(
                        connection.get("history_id"),
                        effective_notification_history_id,
                    )
                    await conn.execute(
                        """
                        UPDATE kai_gmail_connections
                        SET history_id = COALESCE($2, history_id),
                            last_notification_at = COALESCE($3, last_notification_at),
                            status_refreshed_at = NOW(),
                            updated_at = NOW()
                        WHERE user_id = $1
                        """,
                        user_id,
                        advanced_history_id,
                        notification_received_at or _utcnow(),
                    )

                run_id = f"gmail_sync_{uuid.uuid4().hex}"
                inserted = await conn.fetchrow(
                    """
                    INSERT INTO kai_gmail_sync_runs (
                        run_id,
                        user_id,
                        trigger_source,
                        sync_mode,
                        start_history_id,
                        end_history_id,
                        window_start_at,
                        window_end_at,
                        status,
                        requested_at,
                        updated_at
                    ) VALUES (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        $7,
                        $8,
                        'queued',
                        NOW(),
                        NOW()
                    )
                    RETURNING *
                    """,
                    run_id,
                    user_id,
                    trigger_source,
                    sync_mode,
                    resolved_start_history_id,
                    _history_id_text(end_history_id),
                    window_start_at,
                    window_end_at,
                )

        self._dispatch_sync_run(run_id=run_id, user_id=user_id)

        return {
            "accepted": True,
            "run": self._serialize_run(dict(inserted))
            if inserted
            else await self.get_sync_run(run_id=run_id, user_id=user_id),
        }

    async def _run_sync_worker(self, *, run_id: str, user_id: str) -> None:
        # A queued worker from an older process must be harmless after the
        # cutover migration. This changes only terminal workflow metadata and
        # never reads Gmail or writes a receipt row.
        if not receipt_storage_writes_enabled():
            await self._execute_raw_async(
                """
                UPDATE kai_gmail_sync_runs
                SET status = 'canceled',
                    error_message = :error_message,
                    completed_at = COALESCE(completed_at, NOW()),
                    updated_at = NOW()
                WHERE run_id = :run_id
                  AND user_id = :user_id
                  AND status IN ('queued', 'running')
                """,
                {
                    "run_id": run_id,
                    "user_id": user_id,
                    "error_message": GMAIL_RECEIPT_CUTOVER_MESSAGE,
                },
            )
            return

        try:
            await self._require_hub_content(user_id, "gmail_sync_worker")
        except _HubGmailContentRefused as exc:
            await self._finish_placement_refusal(run_id=run_id, user_id=user_id, error=exc)
            return

        started_at = _utcnow()
        listed_count = 0
        filtered_count = 0
        synced_count = 0
        extracted_count = 0
        duplicates_dropped = 0
        message_error_count = 0

        query_text = ""
        query_since: datetime | None = None
        query_before: datetime | None = None
        max_history_id: str | None = None
        trigger_source = "unknown"
        sync_mode = "manual"
        run_window_start_at: datetime | None = None
        run_window_end_at: datetime | None = None
        start_history_id: str | None = None
        target_history_id: str | None = None
        progress_update_counter = 0
        progress_last_flush_monotonic = time.monotonic()
        connection_check_interval_messages = 10
        messages_since_connection_check = 0

        def _build_progress_metrics(*, include_duration: bool = False) -> dict[str, Any]:
            extraction_success_rate = (
                round(extracted_count / filtered_count, 5) if filtered_count > 0 else 1.0
            )
            payload: dict[str, Any] = {
                "listed_count": listed_count,
                "filtered_count": filtered_count,
                "synced_count": synced_count,
                "extracted_count": extracted_count,
                "duplicates_dropped": duplicates_dropped,
                "message_error_count": message_error_count,
                "extraction_success_rate": extraction_success_rate,
                "trigger_source": trigger_source,
                "sync_mode": sync_mode,
                "start_history_id": start_history_id,
                "target_history_id": target_history_id,
            }
            if include_duration:
                payload["duration_ms"] = int((_utcnow() - started_at).total_seconds() * 1000)
            return payload

        async def _flush_progress(*, force: bool = False) -> None:
            nonlocal progress_update_counter, progress_last_flush_monotonic
            progress_update_counter += 1
            now = time.monotonic()
            should_flush = (
                force
                or progress_update_counter >= 5
                or (now - progress_last_flush_monotonic) >= 2.0
            )
            if not should_flush:
                return

            progress_update_counter = 0
            progress_last_flush_monotonic = now
            metrics = _build_progress_metrics(include_duration=True)
            await self._execute_raw_async(
                """
                UPDATE kai_gmail_sync_runs
                SET query_since = :query_since,
                    query_text = :query_text,
                    listed_count = :listed_count,
                    filtered_count = :filtered_count,
                    synced_count = :synced_count,
                    extracted_count = :extracted_count,
                    duplicates_dropped = :duplicates_dropped,
                    extraction_success_rate = :extraction_success_rate,
                    metrics_json = CAST(:metrics_json AS jsonb),
                    updated_at = NOW()
                WHERE run_id = :run_id
                """,
                {
                    "run_id": run_id,
                    "query_since": query_since,
                    "query_text": query_text,
                    "listed_count": listed_count,
                    "filtered_count": filtered_count,
                    "synced_count": synced_count,
                    "extracted_count": extracted_count,
                    "duplicates_dropped": duplicates_dropped,
                    "extraction_success_rate": metrics["extraction_success_rate"],
                    "metrics_json": json.dumps(metrics),
                },
            )

        async def _assert_sync_still_active() -> None:
            await self._require_hub_content(user_id, "gmail_sync_worker")
            connection_active, run_active = await asyncio.gather(
                asyncio.to_thread(self._is_connection_sync_active, user_id=user_id),
                asyncio.to_thread(self._is_run_sync_active, run_id=run_id),
            )
            await self._require_hub_content(user_id, "gmail_sync_worker")
            if connection_active and run_active:
                return
            raise asyncio.CancelledError()

        async def _process_message_payloads(payloads: list[dict[str, Any]]) -> None:
            nonlocal listed_count
            nonlocal filtered_count
            nonlocal synced_count
            nonlocal extracted_count
            nonlocal duplicates_dropped
            nonlocal message_error_count
            nonlocal max_history_id
            nonlocal messages_since_connection_check

            for metadata in payloads:
                await _assert_sync_still_active()
                listed_count += 1
                messages_since_connection_check += 1
                if messages_since_connection_check >= connection_check_interval_messages:
                    messages_since_connection_check = 0
                    await _assert_sync_still_active()

                gmail_message_id = _clean_text(metadata.get("id"))
                try:
                    candidate = self._candidate_from_message(metadata)
                    if not candidate.gmail_message_id:
                        await _flush_progress()
                        continue

                    det = self._classify_candidate(candidate)
                    llm_payload: dict[str, Any] | None = None
                    classification = det

                    if not det["is_receipt"] and det.get("needs_llm"):
                        llm_payload = await self._llm_extract_candidate(candidate, user_id=user_id)
                        await _assert_sync_still_active()
                        if llm_payload and _to_bool(llm_payload.get("is_receipt"), False):
                            classification = {
                                "is_receipt": True,
                                "needs_llm": False,
                                "confidence": float(
                                    llm_payload.get("confidence") or det.get("confidence") or 0.5
                                ),
                                "source": "llm",
                            }

                    if not classification.get("is_receipt"):
                        await _flush_progress()
                        continue

                    filtered_count += 1
                    extracted = self._extract_receipt_fields(
                        candidate=candidate,
                        classification=classification,
                        llm_payload=llm_payload,
                    )
                    core_signal_present = bool(
                        extracted.get("merchant_name")
                        or extracted.get("order_id")
                        or extracted.get("amount")
                    )
                    if core_signal_present:
                        extracted_count += 1

                    await _assert_sync_still_active()
                    inserted = await self._upsert_receipt(
                        user_id=user_id,
                        candidate=candidate,
                        extracted=extracted,
                    )
                    if inserted:
                        synced_count += 1
                    else:
                        duplicates_dropped += 1

                    max_history_id = _max_history_id_text(
                        max_history_id,
                        candidate.gmail_history_id,
                    )
                except asyncio.CancelledError:
                    raise
                except _HubGmailContentRefused:
                    raise
                except Exception as message_exc:
                    message_error_count += 1
                    logger.warning(
                        "gmail.sync.message_failed user_id=%s run_id=%s gmail_message_id=%s reason=%s",
                        user_id,
                        run_id,
                        gmail_message_id,
                        str(message_exc)[:_RUN_MESSAGE_FAILED_LOG_LIMIT],
                    )
                await _flush_progress()

        try:
            claim = await self._execute_raw_async(
                """
                UPDATE kai_gmail_sync_runs
                SET status = 'running',
                    started_at = NOW(),
                    updated_at = NOW()
                WHERE run_id = :run_id
                  AND user_id = :user_id
                  AND status = 'queued'
                RETURNING run_id
                """,
                {"run_id": run_id, "user_id": user_id},
            )
            if not claim.data:
                logger.info("gmail.sync.claim_skipped user_id=%s run_id=%s", user_id, run_id)
                return

            run_meta = await self._execute_raw_async(
                """
                SELECT
                    trigger_source,
                    sync_mode,
                    start_history_id,
                    end_history_id,
                    window_start_at,
                    window_end_at
                FROM kai_gmail_sync_runs
                WHERE run_id = :run_id
                LIMIT 1
                """,
                {"run_id": run_id},
            )
            run_meta_rows = run_meta.data
            if run_meta_rows:
                trigger_source = _clean_text(run_meta_rows[0].get("trigger_source"), "unknown")
                sync_mode = _clean_text(run_meta_rows[0].get("sync_mode"), "manual")
                start_history_id = _history_id_text(run_meta_rows[0].get("start_history_id"))
                target_history_id = _history_id_text(run_meta_rows[0].get("end_history_id"))
                run_window_start_at = _parse_iso(run_meta_rows[0].get("window_start_at"))
                run_window_end_at = _parse_iso(run_meta_rows[0].get("window_end_at"))
            await self._execute_raw_async(
                """
                UPDATE kai_gmail_connections
                SET last_sync_status = 'running',
                    last_sync_error = NULL,
                    bootstrap_state = CASE
                        WHEN :sync_mode IN ('bootstrap', 'recovery') THEN 'running'
                        ELSE bootstrap_state
                    END,
                    updated_at = NOW()
                WHERE user_id = :user_id
                """,
                {"user_id": user_id, "sync_mode": sync_mode},
            )

            await _assert_sync_still_active()
            access_token, conn_row = await self._ensure_access_token(user_id=user_id)
            await _assert_sync_still_active()
            if sync_mode in {"incremental", "manual"} and not start_history_id:
                start_history_id = _history_id_text(conn_row.get("history_id"))
            if sync_mode in {"bootstrap", "recovery"}:
                run_window_end_at = run_window_end_at or _utcnow()
                run_window_start_at = run_window_start_at or (
                    run_window_end_at - timedelta(days=self._bootstrap_recent_days())
                )
            elif sync_mode == "backfill":
                run_window_end_at = run_window_end_at or _utcnow()
                run_window_start_at = run_window_start_at or (
                    run_window_end_at - timedelta(days=self._backfill_chunk_days())
                )

            if sync_mode in {"bootstrap", "recovery", "backfill"}:
                query_since = run_window_start_at
                query_before = run_window_end_at
                query_text = self._build_receipt_query(
                    query_since=query_since
                    or (_utcnow() - timedelta(days=self._bootstrap_recent_days())),
                    query_before=query_before,
                )
            else:
                query_text = f"history:start={start_history_id or 'missing'}"
            await _flush_progress(force=True)
            remaining = self._max_messages_per_sync()
            if sync_mode in {"manual", "incremental"} and not start_history_id:
                sync_mode = "recovery"
                run_window_end_at = _utcnow()
                run_window_start_at = run_window_end_at - timedelta(
                    days=self._bootstrap_recent_days()
                )
                query_since = run_window_start_at
                query_before = run_window_end_at
                query_text = self._build_receipt_query(
                    query_since=query_since,
                    query_before=query_before,
                )

            if sync_mode in {"bootstrap", "recovery", "backfill"}:
                page_token: str | None = None
                while remaining > 0:
                    await _assert_sync_still_active()
                    page_size = min(100, remaining)
                    listing = await self._list_messages(
                        access_token=access_token,
                        query_text=query_text,
                        page_token=page_token,
                        max_results=page_size,
                    )
                    await _assert_sync_still_active()
                    messages = (
                        listing.get("messages") if isinstance(listing.get("messages"), list) else []
                    )
                    if not messages:
                        break
                    message_ids = [
                        _clean_text(message.get("id"))
                        for message in messages
                        if _clean_text(message.get("id"))
                    ]
                    for index in range(0, len(message_ids), self._metadata_batch_size()):
                        if remaining <= 0:
                            break
                        batch_ids = message_ids[
                            index : index + min(self._metadata_batch_size(), remaining)
                        ]
                        remaining -= len(batch_ids)
                        await _assert_sync_still_active()
                        payloads = await self._get_message_metadata_batch(
                            access_token=access_token,
                            gmail_message_ids=batch_ids,
                        )
                        await _assert_sync_still_active()
                        message_error_count += max(0, len(batch_ids) - len(payloads))
                        await _process_message_payloads(payloads)
                    page_token = _clean_text(listing.get("nextPageToken")) or None
                    if not page_token:
                        break
            else:
                page_token = None
                while remaining > 0 and start_history_id:
                    await _assert_sync_still_active()
                    history_payload = await self._list_history(
                        access_token=access_token,
                        start_history_id=start_history_id,
                        page_token=page_token,
                        max_results=min(100, remaining),
                    )
                    await _assert_sync_still_active()
                    max_history_id = _max_history_id_text(
                        max_history_id,
                        history_payload.get("historyId"),
                        target_history_id,
                    )
                    message_ids = self._message_ids_from_history(history_payload)
                    for index in range(0, len(message_ids), self._metadata_batch_size()):
                        if remaining <= 0:
                            break
                        batch_ids = message_ids[
                            index : index + min(self._metadata_batch_size(), remaining)
                        ]
                        remaining -= len(batch_ids)
                        await _assert_sync_still_active()
                        payloads = await self._get_message_metadata_batch(
                            access_token=access_token,
                            gmail_message_ids=batch_ids,
                        )
                        await _assert_sync_still_active()
                        message_error_count += max(0, len(batch_ids) - len(payloads))
                        await _process_message_payloads(payloads)
                    page_token = _clean_text(history_payload.get("nextPageToken")) or None
                    if not page_token:
                        break

            await _flush_progress(force=True)
            await _assert_sync_still_active()
            metrics = _build_progress_metrics(include_duration=True)
            extraction_success_rate = float(metrics["extraction_success_rate"])
            final_history_id = _max_history_id_text(max_history_id, target_history_id)

            await self._execute_raw_async(
                """
                UPDATE kai_gmail_sync_runs
                SET status = 'completed',
                    sync_mode = :sync_mode,
                    start_history_id = COALESCE(:start_history_id, start_history_id),
                    end_history_id = COALESCE(:end_history_id, end_history_id),
                    window_start_at = COALESCE(:window_start_at, window_start_at),
                    window_end_at = COALESCE(:window_end_at, window_end_at),
                    query_since = :query_since,
                    query_text = :query_text,
                    listed_count = :listed_count,
                    filtered_count = :filtered_count,
                    synced_count = :synced_count,
                    extracted_count = :extracted_count,
                    duplicates_dropped = :duplicates_dropped,
                    extraction_success_rate = :extraction_success_rate,
                    metrics_json = CAST(:metrics_json AS jsonb),
                    completed_at = NOW(),
                    updated_at = NOW(),
                    error_message = NULL
                WHERE run_id = :run_id
                """,
                {
                    "run_id": run_id,
                    "sync_mode": sync_mode,
                    "start_history_id": start_history_id,
                    "end_history_id": final_history_id,
                    "window_start_at": run_window_start_at,
                    "window_end_at": run_window_end_at,
                    "query_since": query_since,
                    "query_text": query_text,
                    "listed_count": listed_count,
                    "filtered_count": filtered_count,
                    "synced_count": synced_count,
                    "extracted_count": extracted_count,
                    "duplicates_dropped": duplicates_dropped,
                    "extraction_success_rate": extraction_success_rate,
                    "metrics_json": json.dumps(metrics),
                },
            )

            await self._execute_raw_async(
                """
                UPDATE kai_gmail_connections
                SET last_sync_at = NOW(),
                    history_id = COALESCE(:history_id, history_id),
                    bootstrap_state = CASE
                        WHEN :sync_mode IN ('bootstrap', 'recovery') THEN 'completed'
                        ELSE bootstrap_state
                    END,
                    bootstrap_completed_at = CASE
                        WHEN :sync_mode IN ('bootstrap', 'recovery') THEN NOW()
                        ELSE bootstrap_completed_at
                    END,
                    last_sync_status = 'completed',
                    last_sync_error = NULL,
                    status_refreshed_at = NOW(),
                    updated_at = NOW()
                WHERE user_id = :user_id
                """,
                {
                    "user_id": user_id,
                    "sync_mode": sync_mode,
                    "history_id": final_history_id,
                },
            )

            if sync_mode in {"bootstrap", "recovery", "backfill"}:
                next_window = self._next_backfill_window(
                    current_window_start_at=run_window_start_at,
                    now=run_window_end_at or _utcnow(),
                )
                if next_window is not None:
                    try:
                        await self.queue_sync(
                            user_id=user_id,
                            trigger_source="backfill",
                            sync_mode="backfill",
                            window_start_at=next_window[0],
                            window_end_at=next_window[1],
                        )
                    except Exception as exc:
                        logger.warning(
                            "gmail.sync.backfill_queue_failed user_id=%s run_id=%s reason=%s",
                            user_id,
                            run_id,
                            exc,
                        )

            logger.info(
                "gmail.sync.completed user_id=%s run_id=%s sync_mode=%s listed_count=%s filtered_count=%s synced_count=%s extracted_count=%s duplicates_dropped=%s extraction_success_rate=%s",
                user_id,
                run_id,
                sync_mode,
                listed_count,
                filtered_count,
                synced_count,
                extracted_count,
                duplicates_dropped,
                extraction_success_rate,
            )
        except asyncio.CancelledError:
            logger.info("gmail.sync.canceled user_id=%s run_id=%s", user_id, run_id)
            await self._mark_run_terminal_async(
                run_id=run_id,
                status="canceled",
                error_message=_RUN_CANCELED_MESSAGE,
            )
            raise
        except _HubGmailContentRefused as exc:
            await self._finish_placement_refusal(run_id=run_id, user_id=user_id, error=exc)
        except GmailApiError as exc:
            if exc.status_code == 404 and sync_mode in {"manual", "incremental"}:
                await self._execute_raw_async(
                    """
                    UPDATE kai_gmail_sync_runs
                    SET status = 'failed',
                        sync_mode = :sync_mode,
                        start_history_id = COALESCE(:start_history_id, start_history_id),
                        end_history_id = COALESCE(:end_history_id, end_history_id),
                        query_since = :query_since,
                        query_text = :query_text,
                        listed_count = :listed_count,
                        filtered_count = :filtered_count,
                        synced_count = :synced_count,
                        extracted_count = :extracted_count,
                        duplicates_dropped = :duplicates_dropped,
                        extraction_success_rate = :extraction_success_rate,
                        error_message = :error_message,
                        completed_at = NOW(),
                        updated_at = NOW()
                    WHERE run_id = :run_id
                    """,
                    {
                        "run_id": run_id,
                        "sync_mode": sync_mode,
                        "start_history_id": start_history_id,
                        "end_history_id": target_history_id,
                        "query_since": query_since,
                        "query_text": query_text,
                        "listed_count": listed_count,
                        "filtered_count": filtered_count,
                        "synced_count": synced_count,
                        "extracted_count": extracted_count,
                        "duplicates_dropped": duplicates_dropped,
                        "extraction_success_rate": round(extracted_count / filtered_count, 5)
                        if filtered_count > 0
                        else 0,
                        "error_message": _RUN_HISTORY_GAP_MESSAGE,
                    },
                )
                await self._execute_raw_async(
                    """
                    UPDATE kai_gmail_connections
                    SET bootstrap_state = 'queued',
                        last_sync_status = 'failed',
                        last_sync_error = :error_message,
                        status_refreshed_at = NOW(),
                        updated_at = NOW()
                    WHERE user_id = :user_id
                    """,
                    {"user_id": user_id, "error_message": _RUN_HISTORY_GAP_MESSAGE},
                )
                try:
                    await self.queue_sync(
                        user_id=user_id,
                        trigger_source="history_gap_recovery",
                        sync_mode="recovery",
                        window_start_at=_utcnow() - timedelta(days=self._bootstrap_recent_days()),
                        window_end_at=_utcnow(),
                    )
                except Exception as queue_exc:
                    logger.warning(
                        "gmail.sync.recovery_queue_failed user_id=%s run_id=%s reason=%s",
                        user_id,
                        run_id,
                        queue_exc,
                    )
                return
            raise
        except Exception as exc:
            logger.exception("gmail.sync.failed user_id=%s run_id=%s", user_id, run_id)
            await self._execute_raw_async(
                """
                UPDATE kai_gmail_sync_runs
                SET status = 'failed',
                    sync_mode = :sync_mode,
                    start_history_id = COALESCE(:start_history_id, start_history_id),
                    end_history_id = COALESCE(:end_history_id, end_history_id),
                    window_start_at = COALESCE(:window_start_at, window_start_at),
                    window_end_at = COALESCE(:window_end_at, window_end_at),
                    query_since = :query_since,
                    query_text = :query_text,
                    listed_count = :listed_count,
                    filtered_count = :filtered_count,
                    synced_count = :synced_count,
                    extracted_count = :extracted_count,
                    duplicates_dropped = :duplicates_dropped,
                    extraction_success_rate = :extraction_success_rate,
                    error_message = :error_message,
                    completed_at = NOW(),
                    updated_at = NOW()
                WHERE run_id = :run_id
                """,
                {
                    "run_id": run_id,
                    "sync_mode": sync_mode,
                    "start_history_id": start_history_id,
                    "end_history_id": target_history_id,
                    "window_start_at": run_window_start_at,
                    "window_end_at": run_window_end_at,
                    "query_since": query_since,
                    "query_text": query_text,
                    "listed_count": listed_count,
                    "filtered_count": filtered_count,
                    "synced_count": synced_count,
                    "extracted_count": extracted_count,
                    "duplicates_dropped": duplicates_dropped,
                    "extraction_success_rate": round(extracted_count / filtered_count, 5)
                    if filtered_count > 0
                    else 0,
                    "error_message": str(exc),
                },
            )
            await self._execute_raw_async(
                """
                UPDATE kai_gmail_connections
                SET last_sync_status = 'failed',
                    last_sync_error = :error_message,
                    bootstrap_state = CASE
                        WHEN :sync_mode IN ('bootstrap', 'recovery') THEN 'failed'
                        ELSE bootstrap_state
                    END,
                    status_refreshed_at = NOW(),
                    updated_at = NOW()
                WHERE user_id = :user_id
                """,
                {
                    "user_id": user_id,
                    "sync_mode": sync_mode,
                    "error_message": str(exc),
                },
            )

    async def get_sync_run(self, *, run_id: str, user_id: str) -> dict[str, Any] | None:
        await asyncio.to_thread(self._reconcile_active_runs, user_id=user_id, run_id=run_id)
        result = await self._execute_raw_async(
            """
            SELECT *
            FROM kai_gmail_sync_runs
            WHERE run_id = :run_id
              AND user_id = :user_id
              AND (status NOT IN ('completed', 'failed', 'canceled')
                   OR COALESCE(completed_at, updated_at) >
                      CURRENT_TIMESTAMP - make_interval(days => :retention_days))
            LIMIT 1
            """,
            {
                "run_id": run_id,
                "user_id": user_id,
                "retention_days": GMAIL_TERMINAL_RUN_RETENTION_DAYS,
            },
        )
        if not result.data:
            return None
        return self._serialize_run(result.data[0])

    async def list_receipts(
        self,
        *,
        user_id: str,
        page: int,
        per_page: int,
    ) -> dict[str, Any]:
        page = max(1, int(page or 1))
        per_page = max(1, min(100, int(per_page or 25)))
        offset = (page - 1) * per_page

        rows_result, total_result = await asyncio.gather(
            self._execute_raw_async(
                """
                SELECT
                    id,
                    gmail_message_id,
                    gmail_thread_id,
                    gmail_internal_date,
                    subject,
                    snippet,
                    from_name,
                    from_email,
                    merchant_name,
                    order_id,
                    currency,
                    amount,
                    amount::text AS amount_decimal,
                    receipt_date,
                    classification_confidence,
                    classification_source,
                    created_at,
                    updated_at
                FROM kai_gmail_receipts
                WHERE user_id = :user_id
                ORDER BY COALESCE(receipt_date, gmail_internal_date, created_at) DESC, created_at DESC, id DESC
                LIMIT :limit OFFSET :offset
                """,
                {
                    "user_id": user_id,
                    "limit": per_page,
                    "offset": offset,
                },
            ),
            self._execute_raw_async(
                "SELECT COUNT(*) AS total FROM kai_gmail_receipts WHERE user_id = :user_id",
                {"user_id": user_id},
            ),
        )
        rows = rows_result.data
        total_row = total_result.data
        total = int(total_row[0]["total"]) if total_row else 0

        return {
            "items": rows,
            "page": page,
            "per_page": per_page,
            "total": total,
            "has_more": (offset + len(rows)) < total,
            "provenance": {
                "source": "legacy_server_read_only",
                "account_binding": "unknown",
            },
        }

    async def _run_scheduled_sync_once(self) -> None:
        threshold = _utcnow() - timedelta(hours=self._daily_sync_age_hours())
        due_result = await self._execute_raw_async(
            """
            SELECT user_id
            FROM kai_gmail_connections
            WHERE status = 'connected'
              AND auto_sync_enabled = TRUE
              AND (
                    last_sync_at IS NULL
                 OR last_sync_at < :threshold
                 OR watch_expiration_at IS NULL
                 OR watch_expiration_at < :renew_threshold
                 OR last_notification_at IS NULL
                 OR last_notification_at < :threshold
              )
            ORDER BY COALESCE(last_sync_at, created_at) ASC
            LIMIT 50
            """,
            {
                "threshold": threshold,
                "renew_threshold": _utcnow()
                + timedelta(seconds=self._watch_renew_before_seconds()),
            },
        )
        due_rows = due_result.data

        for row in due_rows:
            uid = _clean_text(row.get("user_id"))
            if not uid:
                continue
            try:
                await self._require_hub_content(uid, "gmail_scheduled_reconcile")
                await self.reconcile_connection(user_id=uid, allow_queue_catchup=True)
            except Exception as exc:
                if isinstance(exc, _HubGmailContentRefused):
                    await self._retire_private_hub_sync(uid, exc)
                logger.warning("gmail.schedule.reconcile_failed user_id=%s reason=%s", uid, exc)

    async def _run_scheduled_sync_with_lock(self) -> None:
        lock_key = 0x4B414947  # stable integer lock key
        try:
            # Keep scheduled reconciliation off request capacity, including legacy LISTEN mode.
            async with dedicated_connection() as conn:
                acquired = await conn.fetchval("SELECT pg_try_advisory_lock($1)", lock_key)
                if not acquired:
                    return
                try:
                    await self._run_scheduled_sync_once()
                finally:
                    try:
                        await conn.execute("SELECT pg_advisory_unlock($1)", lock_key)
                    except Exception as unlock_exc:
                        logger.warning("gmail.schedule.unlock_failed reason=%s", unlock_exc)
        except Exception as exc:
            logger.warning("gmail.schedule.lock_failed reason=%s", exc)

    async def _schedule_loop(self) -> None:
        interval = self._auto_interval_seconds()
        logger.info("gmail.schedule.loop_started interval_seconds=%s", interval)
        await asyncio.sleep(1.0 + (secrets.randbelow(1500) / 1000.0))
        while True:
            try:
                await self._run_scheduled_sync_with_lock()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.exception("gmail.schedule.loop_iteration_failed reason=%s", exc)
            jitter = max(3, int(interval * 0.12))
            try:
                await asyncio.sleep(interval + secrets.randbelow(jitter + 1))
            except asyncio.CancelledError:
                raise

    def start_background_sync_loop(self) -> None:
        if not self._sync_enabled():
            logger.info("gmail.schedule.disabled")
            return
        if self._schedule_loop_task and not self._schedule_loop_task.done():
            return
        self._track_background_task(asyncio.create_task(self._resume_queued_sync_runs()))
        self._schedule_loop_task = asyncio.create_task(self._schedule_loop())

    async def stop_background_sync_loop(self) -> None:
        task = self._schedule_loop_task
        self._schedule_loop_task = None
        if task is None or task.done():
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            logger.info("gmail.schedule.loop_stopped")
        except Exception as exc:
            logger.warning("gmail.schedule.loop_stop_failed reason=%s", exc)


_gmail_receipts_service: GmailReceiptsService | None = None


def get_gmail_receipts_service() -> GmailReceiptsService:
    from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if personal_sandbox_workspace_runtime():
        owner = pod_owner_user_id()
        if owner:
            from hushh_mcp.services.pod_gmail_local import PodGmailConnection  # noqa: PLC0415

            return PodGmailConnection(owner)
    global _gmail_receipts_service
    if _gmail_receipts_service is None:
        _gmail_receipts_service = GmailReceiptsService()
    return _gmail_receipts_service


def start_gmail_receipts_background_sync() -> None:
    get_gmail_receipts_service().start_background_sync_loop()


async def shutdown_gmail_receipts_background_sync() -> None:
    await get_gmail_receipts_service().stop_background_sync_loop()
