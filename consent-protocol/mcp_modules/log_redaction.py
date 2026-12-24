"""Redaction helpers for MCP and runtime audit logging."""

from __future__ import annotations

import logging
import os
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from types import TracebackType
from typing import Any

REDACTED = "[REDACTED]"
MAX_LOG_STRING_LENGTH = 160

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_PHONE_RE = re.compile(r"^\+?[0-9][0-9 .()\-]{6,}$")
_UID_LIKE_RE = re.compile(r"^(?=.*[A-Za-z])(?=.*[-_])[A-Za-z0-9_-]{24,128}$")
# `pst1.` is the owner-pod session bearer (pod_session_authority); it opens a turn
# without a hub token and must never reach a retained log any more than an HCT.
_TOKEN_PREFIXES = ("HCT:", "Bearer ", "pst1.")
_TOKEN_VALUE_RE = re.compile(r"\b(?:Bearer\s+|HCT:|pst1\.)[A-Za-z0-9._~+/=-]+")
# Per-request owner chat key.
_CHAT_KEY_VALUE_RE = re.compile(r"hck1\.[0-9A-Fa-f]{64}")
_QUERY_SECRET_RE = re.compile(
    # An optional dotted prefix covers nested names such as the Weather API's
    # ``location.latitude``.
    r"([?&](?:[A-Za-z_]+\.)*(?:access_token|api[_-]?key|apikey|auth|client_secret|key|"
    r"private_key|refresh_token|secret|signature|token|code|state|picked_file_ids|q|query|pageToken|"
    # Drive carries an optional share note, written by a person, in the URL.
    r"emailMessage|"
    # A person's position is as sensitive as a credential and leaks the same
    # way. httpx logs every outbound request URL at INFO, so any provider call
    # that carries coordinates in its query string — the advisor directory, the
    # Maps geocoder — would otherwise write a home address to a retained log.
    r"lat|latitude|latlng|lng|lon|longitude|coords|coordinates|postal_?code|zip)=)"
    r"([^&\s\"'<>]+)",
    flags=re.IGNORECASE,
)
_DRIVE_PERMISSION_PATH_RE = re.compile(
    r"(https://www\.googleapis\.com/drive/v3/files/)[^/?\s\"'<>]+"
    r"(/permissions/)[^/?\s\"'<>]+",
    re.IGNORECASE,
)
_DRIVE_FILE_PATH_RE = re.compile(
    r"(https://www\.googleapis\.com/drive/v3/files/)[^/?\s\"'<>]+", re.IGNORECASE
)
_GMAIL_RESOURCE_PATH_RE = re.compile(
    r"(https://(?:gmail|www)\.googleapis\.com/gmail/v1/users/)[^/?\s\"'<>]+"
    r"(/(?:messages|threads|drafts)/)[^/?\s\"'<>]+(?:/attachments/[^/?\s\"'<>]+)?",
    re.IGNORECASE,
)
_APNS_DEVICE_PATH_RE = re.compile(
    r"(https://api(?:\.sandbox)?\.push\.apple\.com/3/device/)[^/?\s\"'<>]+", re.IGNORECASE
)

_SQL_PARAMS_MARKER = "[parameters:"
_SQL_BACKGROUND_MARKER = "(Background on this error at:"

_SENSITIVE_EXACT_KEYS = {
    "authorization",
    "client_id",
    "client_secret",
    "connector_key_id",
    "connector_public_key",
    "connector_private_key",
    "consent_token",
    "developer_token",
    "email",
    "encrypted_data",
    "export_key",
    "id_token",
    "nonce",
    "phone",
    "private_key",
    "proof",
    "public_key",
    "refresh_token",
    "relay_ticket",
    "session",
    "signing_payload",
    "ticket",
    "user_id",
    "user_identifier",
    "wrapped_export_key",
    "query",
    "gmail_message_id",
    "gmail_thread_id",
    "thread_id",
    "attachment_id",
}

_SENSITIVE_KEY_TERMS = (
    "access_token",
    "api_key",
    "auth_header",
    "bearer",
    "chat_key",
    "ciphertext",
    "connector_key",
    "credential",
    "email",
    "encrypted_data",
    "export_key",
    "firebase_uid",
    "nonce",
    "phone",
    "pod_session",
    "private_key",
    "proof",
    "relay_ticket",
    "secret",
    "session_token",
    "signature",
    "ticket",
    "token",
    "user_id",
    "user_identifier",
    "wrapped_key",
)


def _normalize_key(key: Any) -> str:
    with_underscores = re.sub(r"(?<!^)(?=[A-Z])", "_", str(key).strip())
    return with_underscores.lower().replace("-", "_")


def _is_sensitive_key(key: Any) -> bool:
    normalized = _normalize_key(key)
    return normalized in _SENSITIVE_EXACT_KEYS or any(
        term in normalized for term in _SENSITIVE_KEY_TERMS
    )


def _is_sensitive_string(value: str) -> bool:
    stripped = value.strip()
    if stripped.startswith(_TOKEN_PREFIXES):
        return True
    return bool(
        _EMAIL_RE.match(stripped) or _PHONE_RE.match(stripped) or _UID_LIKE_RE.match(stripped)
    )


def _redact_sql_bound_parameters(value: str) -> str:
    """Strip SQLAlchemy's bound-parameter blob out of an error string.

    ``StatementError.__str__`` appends ``[SQL: ...] [parameters: {...}]`` unless
    the engine was built with ``hide_parameters=True``, which none of ours are.
    Every DBAPI failure therefore reprints each bound value — emails, phone
    numbers, wallet card payloads — into whatever consumes the message.

    Redaction runs to the ``(Background on this error at: ...)`` suffix or to the
    end of the string rather than trying to balance brackets, because a bound
    value may itself contain ``]`` and a partial match would leak a fragment.
    The static ``[SQL: ...]`` statement text carries no values and is kept.
    """
    start = value.find(_SQL_PARAMS_MARKER)
    if start == -1:
        return value
    tail_at = value.find(_SQL_BACKGROUND_MARKER, start)
    tail = value[tail_at:] if tail_at != -1 else ""
    return f"{value[:start]}{_SQL_PARAMS_MARKER} {REDACTED}]{tail}"


def _redact_sensitive_substrings(value: str) -> str:
    redacted = _TOKEN_VALUE_RE.sub(REDACTED, value)
    redacted = _CHAT_KEY_VALUE_RE.sub(REDACTED, redacted)
    redacted = _APNS_DEVICE_PATH_RE.sub(lambda match: f"{match.group(1)}{REDACTED}", redacted)
    redacted = _DRIVE_PERMISSION_PATH_RE.sub(
        lambda match: f"{match.group(1)}{REDACTED}{match.group(2)}{REDACTED}", redacted
    )
    redacted = _DRIVE_FILE_PATH_RE.sub(lambda match: f"{match.group(1)}{REDACTED}", redacted)
    redacted = _GMAIL_RESOURCE_PATH_RE.sub(
        lambda match: f"{match.group(1)}me{match.group(2)}{REDACTED}", redacted
    )
    redacted = _QUERY_SECRET_RE.sub(lambda match: f"{match.group(1)}{REDACTED}", redacted)
    return _redact_sql_bound_parameters(redacted)


def _safe_scalar(value: Any) -> Any:
    if isinstance(value, BaseException):
        # ``logger.warning("... %s", exc)`` keeps the exception object in
        # record.args, so it is only stringified by the handler — after this
        # filter has run. Render it here instead, or a DBAPI error's bound
        # parameters walk straight past every rule above. Deliberately not
        # length-truncated: exception text is the diagnostic.
        return _redact_sensitive_substrings(str(value))
    if isinstance(value, str):
        if _is_sensitive_string(value):
            return REDACTED
        value = _redact_sensitive_substrings(value)
        if len(value) > MAX_LOG_STRING_LENGTH:
            return f"{value[:MAX_LOG_STRING_LENGTH]}..."
    return value


def _is_url_like_external_object(value: Any) -> bool:
    value_type = type(value)
    module = str(getattr(value_type, "__module__", ""))
    name = str(getattr(value_type, "__name__", ""))
    return name == "URL" and module.split(".")[0] in {"httpx", "httpcore"}


def redact_log_value(value: Any) -> Any:
    """Return a log-safe copy of a value before it reaches a log sink."""
    if isinstance(value, Mapping):
        redacted: dict[str, Any] = {}
        for key, item in value.items():
            display_key = str(key)
            redacted[display_key] = REDACTED if _is_sensitive_key(key) else redact_log_value(item)
        return redacted

    if isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray)):
        redacted_items = [redact_log_value(item) for item in value]
        return tuple(redacted_items) if isinstance(value, tuple) else redacted_items

    if _is_url_like_external_object(value):
        return _safe_scalar(str(value))

    return _safe_scalar(value)


def redact_log_field(key: str, value: Any) -> Any:
    """Redact a scalar using its semantic field name.

    A standalone string cannot be classified as a user identifier without
    also destroying useful non-sensitive log messages. Callers logging a
    known field therefore supply the field name so the same key policy used
    for structured mappings is applied deterministically.
    """
    if _is_sensitive_key(key):
        return REDACTED
    return redact_log_value(value)


def redact_mcp_arguments(value: Any) -> Any:
    """Return a log-safe copy of MCP tool arguments.

    The handler still receives the original arguments. This helper is only for
    audit logging, where user identifiers, consent tokens, connector keys, and
    encrypted export metadata must not be persisted in raw form.
    """
    return redact_log_value(value)


_PROVIDER_STATUS_NAME = re.compile(r"^[A-Z][A-Z_]{1,39}$")


def _sdk_failure_status(error: BaseException | None) -> str:
    """Return a provider error's HTTP status fields, never its message.

    ``google.genai`` errors carry an integer HTTP ``code`` and a fixed status
    enum (``INVALID_ARGUMENT``, ``NOT_FOUND``, ``RESOURCE_EXHAUSTED``). Both are
    content-free and are the only way to tell a 400 from a 429 in hosted logs.
    """
    code = getattr(error, "code", None)
    if isinstance(code, bool) or not isinstance(code, int) or not 100 <= code <= 599:
        return ""
    suffix = f" status_code={code}"
    status = getattr(error, "status", None)
    if isinstance(status, str) and _PROVIDER_STATUS_NAME.fullmatch(status):
        suffix += f" status={status}"
    return suffix


# Why a provider refused a request (HTTP 400), as a fixed name. The provider's
# message can quote the request, so it is matched here and never logged: only
# the first matching name below is. UAT, 2026-12-20: 165 refusals in 7 days,
# none diagnosable from the logs.
_REFUSAL_REASONS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("cached_content", ("cachedcontent", "cached_content", "cached content")),
    ("json_with_tools", ("function calling with a response mime type",)),
    ("too_many_tokens", ("exceeds the maximum number of tokens", "token count", "too many tokens")),
    ("thinking_config", ("thinking",)),
    ("labels", ("label",)),
    ("response_schema", ("response_schema", "response schema", "schema")),
    ("safety_settings", ("safety",)),
    ("function_turn_order", ("function response", "function_response", "function call")),
    ("part_type", ("mime type", "mime_type", "inline_data", "file_data")),
    ("empty_contents", ("contents are required", "contents is not specified", "empty")),
    ("sampling", ("temperature", "top_p", "top_k", "candidate_count", "max_output_tokens")),
    ("location", ("location", "region")),
    ("unsupported_feature", ("not supported", "unsupported")),
)


def _sdk_failure_reason(error: BaseException | None) -> str:
    """A refused request's reason as one fixed name; the provider's words stay out."""
    code = getattr(error, "code", None)
    if code != 400 or isinstance(code, bool):
        return ""
    text = getattr(error, "message", None)
    lowered = text.lower() if isinstance(text, str) else ""
    for name, phrases in _REFUSAL_REASONS:
        if any(phrase in lowered for phrase in phrases):
            return f" reason={name}"
    return " reason=unclassified"


_OWN_CODE_ROOT = str(Path(__file__).resolve().parents[1]) + os.sep


def _frame_label(filename: str, line: int) -> str:
    """``module.name:line``, dotted so the identifier redactor leaves it readable."""
    stem = re.sub(r"[^A-Za-z0-9]+", ".", Path(filename).stem).strip(".")
    return f"{stem or 'unknown'}:{line}"


def _sdk_failure_location(trace: TracebackType | None) -> str:
    """Return where an SDK failure was raised, never what it said.

    ``at`` is the raising line. ``via`` is the last line of this service that led
    there, when a library raised. Both are file names and line numbers only.
    """
    raised = own = ""
    while trace is not None:
        filename = trace.tb_frame.f_code.co_filename
        raised = _frame_label(filename, trace.tb_lineno or 0)
        if filename.startswith(_OWN_CODE_ROOT) and "site-packages" not in filename:
            own = raised
        trace = trace.tb_next
    if not raised:
        return ""
    return f" at={raised}" + (f" via={own}" if own and own != raised else "")


class SensitiveLogFilter(logging.Filter):
    """Redact secrets from runtime log records before handler formatting."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.name.startswith(("httpcore", "hpack", "h2")) and record.levelno <= logging.DEBUG:
            # HTTP/2 debug events contain raw byte header tuples, including
            # Authorization and APNs token paths. Their format is not a stable
            # privacy contract; retain aggregate INFO outcomes instead.
            record.msg = "HTTP transport debug content=" + REDACTED
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        sdk_record = record.name.startswith(("google_adk.", "google.adk.", "ag_ui_adk."))
        if sdk_record and record.exc_info:
            record.msg = (
                "SDK failure type="
                + getattr(record.exc_info[0], "__name__", "Exception")
                + _sdk_failure_status(record.exc_info[1])
                + _sdk_failure_location(record.exc_info[2])
                + _sdk_failure_reason(record.exc_info[1])
            )
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        elif sdk_record and record.levelno <= logging.DEBUG:
            # SDK debug payload formats are not a stable privacy contract.
            record.msg = "SDK debug content=" + REDACTED
            record.args = ()
        # SDK content logs occur before public-output projection, sometimes at
        # INFO. Preserve operational messages but never record model prompts,
        # thoughts, external content, or full AG-UI response bodies.
        if isinstance(record.msg, str):
            message = record.msg.lstrip()
            if record.name == "ag_ui_adk.adk_agent" and message.startswith("[ADK_EVENT] "):
                record.msg = "[ADK_EVENT] content=" + REDACTED
                record.args = ()
            elif (
                record.name == "google_adk.google.adk.models.google_llm"
                and message.startswith(("LLM Request:", "LLM Response:"))
            ) or (record.name == "ag_ui_adk.endpoint" and message.startswith("HTTP Response:")):
                record.msg = "SDK content=" + REDACTED
                record.args = ()
            elif record.name == "ag_ui_adk.adk_agent" and message.startswith(
                (
                    "Will wrap callable InstructionProvider and append SystemMessage:",
                    "Will append SystemMessage to string instructions:",
                )
            ):
                record.msg = "SDK instructions=" + REDACTED
                record.args = ()
        if isinstance(record.msg, str):
            record.msg = _redact_sensitive_substrings(record.msg)
        else:
            record.msg = redact_log_value(record.msg)
        if record.args:
            record.args = redact_log_value(record.args)
        return True


def _install_filter(target: logging.Logger | logging.Handler) -> None:
    if not any(isinstance(item, SensitiveLogFilter) for item in target.filters):
        target.addFilter(SensitiveLogFilter())


def install_sensitive_log_filter() -> None:
    """Install the runtime redaction filter on root logging handlers."""

    current_factory = logging.getLogRecordFactory()
    if not getattr(current_factory, "_hushh_sensitive_redaction_factory", False):

        def _redacting_record_factory(*args: Any, **kwargs: Any) -> logging.LogRecord:
            record = current_factory(*args, **kwargs)
            SensitiveLogFilter().filter(record)
            return record

        _redacting_record_factory._hushh_sensitive_redaction_factory = True  # type: ignore[attr-defined]
        logging.setLogRecordFactory(_redacting_record_factory)

    root_logger = logging.getLogger()
    _install_filter(root_logger)
    for handler in root_logger.handlers:
        _install_filter(handler)

    for logger_name in (
        "httpx",
        "httpcore",
        "urllib3",
        "uvicorn",
        "uvicorn.access",
        "uvicorn.error",
    ):
        logger = logging.getLogger(logger_name)
        _install_filter(logger)
        for handler in logger.handlers:
            _install_filter(handler)
