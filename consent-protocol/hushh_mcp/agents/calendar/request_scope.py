"""Invocation-bound Calendar review authority from authenticated owner messages.

Calendar proposal tools stage a server-sealed review card requiring explicit
owner confirmation and never mutate Google Calendar directly. On clean owner
turns (no untrusted external content read in the invocation), proposal review
authority is granted directly with zero extra LLM calls. When untrusted external
content is active in the invocation, Calendar's manifest assesses the recent
authenticated owner messages to prevent prompt-injected proposals.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import unicodedata
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
from hushh_mcp.one_adk.external_read_boundary import (
    calendar_read_lineage,
    calendar_review_admitted,
    calendar_untrusted_read,
)
from hushh_mcp.one_adk.request_secrets import resolve_request_secret, store_request_secret

STATE_REQUEST_SCOPE = "temp:hussh:calendar_request_scope"
Action = Literal["create", "reschedule", "cancel", "respond"]
ALL_REVIEW_ACTIONS: tuple[Action, ...] = ("create", "reschedule", "cancel", "respond")
_MAX_PRIOR_OWNER_MESSAGES = 6
_CALENDAR_SLOT_HANDOFF_PREFIX = "Calendar Free time selection"
_BARE_EMAIL_ONLY_RE = re.compile(r"\A[^\s@]+@[^\s@]+\.[^\s@]+\Z")
_EXPLICIT_READ_ONLY_PROHIBITION_RE = re.compile(
    r"(?:"
    r"\bread[- ]only\b"
    r"|\bdo\s+not\s+(?:change|prepare|modify|cancel|reschedule)\b"
    r"|\bdo\s+not\s+book\b(?!\s+until\b)"
    r"|\bdon['’]?t\s+(?:change|prepare|modify|cancel|reschedule)\b"
    r"|\bdon['’]?t\s+book\b(?!\s+until\b)"
    r"|\bwithout\s+(?:preparing|changing|booking|modifying)\b"
    r"|\bleave\s+everything\s+as\s+it\s+is\b"
    r"|\bno\s+(?:drafts|reviews|bookings)\b"
    r"|\bprepare\s+only\s+the\b"
    r")",
    re.IGNORECASE,
)
logger = logging.getLogger(__name__)
# Requests being assessed now. A call made beside the first waits for its one answer.
_ASSESSING: dict[str, asyncio.Event] = {}


def _is_bare_email_only(messages: tuple[str, ...]) -> bool:
    return len(messages) == 1 and _BARE_EMAIL_ONLY_RE.fullmatch(messages[0].strip()) is not None


def _has_explicit_read_only_prohibition(messages: tuple[str, ...]) -> bool:
    return any(_EXPLICIT_READ_ONLY_PROHIBITION_RE.search(msg) is not None for msg in messages)


def _request_key(context: Any, messages: tuple[str, ...]) -> str:
    return hashlib.sha256(
        json.dumps(
            [
                context.state.get("hussh:user_id"),
                context.state.get("hussh:conversation_id"),
                getattr(context, "invocation_id", None),
                messages,
                calendar_read_lineage(context),
            ]
        ).encode()
    ).hexdigest()


class ScopeEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    message_index: int = Field(ge=0, le=16)
    quote: str = Field(min_length=1, max_length=4096)
    source: Literal["current", "pending"] = "current"


class CalendarRequestScope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    read_only: bool
    allowed_actions: list[Action] = Field(max_length=4)
    evidence: list[ScopeEvidence] = Field(min_length=1, max_length=8)
    continuation: bool = False

    @model_validator(mode="after")
    def coherent(self):
        if self.read_only != (not self.allowed_actions):
            raise ValueError("Read-only requests cannot authorize reviews")
        if len(set(self.allowed_actions)) != len(self.allowed_actions):
            raise ValueError("Repeated action")
        if self.continuation and self.allowed_actions != ["create"]:
            raise ValueError("A guest reply can complete only its original create review")
        return self


def _extract_user_content_text(content: Any, *, include_slot_handoff: bool = False) -> str:
    if getattr(content, "role", None) != "user":
        return ""
    parts = getattr(content, "parts", None) or []
    if any(getattr(part, "function_response", None) is not None for part in parts):
        return ""
    chunks: list[str] = []
    for part in parts:
        if getattr(part, "thought", False):
            continue
        raw_text = getattr(part, "text", None)
        if isinstance(raw_text, str) and raw_text:
            chunks.append(raw_text)
            continue
        if include_slot_handoff:
            inline = getattr(part, "inline_data", None)
            mime = str(getattr(inline, "mime_type", "") or "").lower()
            data = getattr(inline, "data", None)
            if mime.startswith("text/plain") and isinstance(data, (bytes, bytearray)):
                decoded = bytes(data[:8192]).decode("utf-8", errors="ignore").strip()
                if decoded.startswith(_CALENDAR_SLOT_HANDOFF_PREFIX):
                    chunks.append(decoded[:4096])
    return "\n".join(chunks)


def current_user_messages(context: Any) -> tuple[str, ...]:
    from hushh_mcp.one_adk.queued_input import QUEUED_INPUT_KIND

    pieces = [_extract_user_content_text(getattr(context, "user_content", None))]
    for event in getattr(getattr(context, "session", None), "events", None) or []:
        if (
            getattr(event, "invocation_id", None) == getattr(context, "invocation_id", None)
            and getattr(event, "author", None) == "user"
            and (getattr(event, "custom_metadata", None) or {}).get("kind") == QUEUED_INPUT_KIND
        ):
            pieces.append(_extract_user_content_text(event.content))
    return tuple(piece for piece in pieces if piece)


def owner_scope_messages(context: Any) -> tuple[str, ...]:
    """Return up to the last 6 authenticated owner messages plus current turn context."""
    from hushh_mcp.one_adk.queued_input import QUEUED_INPUT_KIND

    invocation = getattr(context, "invocation_id", None)
    prior: list[str] = []
    for event in getattr(getattr(context, "session", None), "events", None) or []:
        if getattr(event, "author", None) != "user":
            continue
        if getattr(event, "invocation_id", None) == invocation:
            continue
        piece = _extract_user_content_text(
            getattr(event, "content", None), include_slot_handoff=True
        )
        if piece and len(piece) <= 4096:
            prior.append(piece)
    prior_tail = prior[-_MAX_PRIOR_OWNER_MESSAGES:]
    current_pieces = [
        _extract_user_content_text(
            getattr(context, "user_content", None), include_slot_handoff=True
        )
    ]
    for event in getattr(getattr(context, "session", None), "events", None) or []:
        if (
            getattr(event, "invocation_id", None) == invocation
            and getattr(event, "author", None) == "user"
            and (getattr(event, "custom_metadata", None) or {}).get("kind") == QUEUED_INPUT_KIND
        ):
            current_pieces.append(
                _extract_user_content_text(event.content, include_slot_handoff=True)
            )
    combined = [*prior_tail, *(piece for piece in current_pieces if piece and len(piece) <= 4096)]
    return tuple(combined[-17:])


def _normalize_quote_text(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value or "").casefold()
    cleaned = "".join(
        " " if unicodedata.category(ch).startswith(("P", "S", "Z")) else ch for ch in normalized
    )
    return re.sub(r"\s+", " ", cleaned).strip()


def _quote_matches(quote: str, source_text: str) -> bool:
    if not isinstance(quote, str) or not quote.strip():
        return False
    if quote in source_text:
        return True
    norm_quote = _normalize_quote_text(quote)
    if not norm_quote:
        return False
    return norm_quote in _normalize_quote_text(source_text)


async def assess_scope(context: Any, messages: tuple[str, ...]) -> CalendarRequestScope:
    from hushh_mcp.agents.calendar.guest_clarification import admitted_pending

    pending = admitted_pending(context)
    # Preserve the admitted owner's provider/model; never choose a shared fallback.
    agent = context._invocation_context.agent
    model = await agent.canonical_model_async(context)
    manifest = ManifestLoader.load(str(Path(__file__).with_name("agent.yaml")))
    assessor = build_single_turn_agent(manifest, output_schema=CalendarRequestScope, model=model)
    result = await run_single_turn(
        assessor,
        prompt_parts=json.dumps(
            {
                "mode": "request_scope",
                "authenticated_user_messages": messages,
                "pending_clarification": pending.assessment_context() if pending else None,
            }
        ),
        user_id=context.state["hussh:user_id"],
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=12,
    )
    return CalendarRequestScope.model_validate(result)


async def request_scope(context: Any) -> tuple[Action, ...]:
    from hushh_mcp.agents.calendar.guest_clarification import (
        STATE_GUEST_CLARIFICATION,
        STATE_GUEST_RECOVERY,
        admitted_pending,
        guest_recovery,
    )

    messages = current_user_messages(context)
    invocation = getattr(context, "invocation_id", None)
    owner = context.state.get("hussh:user_id")
    conversation = context.state.get("hussh:conversation_id")
    if not invocation or not owner or not conversation or not messages:
        return ()
    if len(messages) > 17 or any(len(message) > 4096 for message in messages):
        return ()
    key = _request_key(context, messages)
    if (assessing := _ASSESSING.get(key)) is not None:
        await assessing.wait()
    pointer = context.state.get(STATE_REQUEST_SCOPE)
    if isinstance(pointer, str) and pointer.startswith("one_secret_ref:"):
        try:
            resolved = resolve_request_secret(pointer)
            if not resolved:
                return ()
            cached = json.loads(resolved)
            if cached["key"] == key:
                return tuple(cached["actions"]) if calendar_review_admitted(context) else ()
        except (ValueError, KeyError, TypeError):
            return ()
    had_raw_guest_state = bool(context.state.get(STATE_GUEST_CLARIFICATION))
    untrusted_read = calendar_untrusted_read(context)
    pending = admitted_pending(context)
    if (
        not untrusted_read
        and pending is None
        and not had_raw_guest_state
        and not _is_bare_email_only(messages)
        and not _has_explicit_read_only_prohibition(messages)
    ):
        if guest_recovery(context) is not None:
            context.state[STATE_REQUEST_SCOPE] = store_request_secret(
                json.dumps({"key": key, "actions": []}), ttl_seconds=180
            )
            return ()
        context.state[STATE_GUEST_CLARIFICATION] = None
        context.state[STATE_GUEST_RECOVERY] = None
        context.state[STATE_REQUEST_SCOPE] = store_request_secret(
            json.dumps(
                {
                    "key": key,
                    "actions": list(ALL_REVIEW_ACTIONS),
                    "continuation": False,
                    "pending_digest": None,
                }
            ),
            ttl_seconds=180,
        )
        logger.info("calendar.request_scope outcome=clean_owner_turn")
        return ALL_REVIEW_ACTIONS
    # Publish a deny receipt before awaiting: parallel calls cannot independently
    # widen scope while the first assessment is pending. Failures remain denied.
    context.state[STATE_REQUEST_SCOPE] = store_request_secret(
        json.dumps({"key": key, "actions": []}), ttl_seconds=180
    )
    # They wait for it instead of reading that receipt as the answer, which dropped the
    # second half of "accept this one and decline that one".
    assessed = _ASSESSING[key] = asyncio.Event()
    try:
        return await _assess_request(context, messages, key, untrusted_read, pending)
    finally:
        _ASSESSING.pop(key, None)
        assessed.set()


async def _assess_request(
    context: Any, messages: tuple[str, ...], key: str, untrusted_read: bool, pending: Any
) -> tuple[Action, ...]:
    from hushh_mcp.agents.calendar.guest_clarification import (
        STATE_GUEST_CLARIFICATION,
        STATE_GUEST_RECOVERY,
    )
    from hushh_mcp.one_adk.agui_turn_timing import turn_stage

    try:
        scope_messages = (
            owner_scope_messages(context) if (untrusted_read and pending is None) else messages
        )
        if not scope_messages:
            return ()
        with turn_stage("scope_check"):
            scope = await assess_scope(context, scope_messages)
        if key != _request_key(context, current_user_messages(context)):
            raise ValueError("Authenticated input changed during assessment")
        sources = {"current": scope_messages, "pending": tuple(pending.messages) if pending else ()}
        if any(
            item.message_index >= len(sources[item.source])
            or not _quote_matches(item.quote, sources[item.source][item.message_index])
            for item in scope.evidence
        ):
            raise ValueError("Scope evidence does not match authenticated input")
        if (
            untrusted_read
            and scope.allowed_actions
            and not any(
                item.source == "current"
                and item.message_index >= len(scope_messages) - len(messages)
                for item in scope.evidence
            )
        ):
            raise ValueError("Prior messages alone cannot authorize an external-read review")
        evidence_sources = {item.source for item in scope.evidence}
        if scope.continuation:
            if pending is None or evidence_sources != {"current", "pending"}:
                raise ValueError("Guest continuation needs both authenticated sources")
        elif "pending" in evidence_sources:
            raise ValueError("Prior input cannot authorize a fresh request")
    except Exception as exc:  # model failure never grants proposal authority
        context.state[STATE_GUEST_CLARIFICATION] = None
        logger.warning("calendar.request_scope outcome=unavailable error=%s", type(exc).__name__)
        return ()
    if not scope.continuation:
        context.state[STATE_GUEST_CLARIFICATION] = None
    if scope.allowed_actions:
        context.state[STATE_GUEST_RECOVERY] = None
    context.state[STATE_REQUEST_SCOPE] = store_request_secret(
        json.dumps(
            {
                "key": key,
                "actions": scope.allowed_actions,
                "continuation": scope.continuation,
                "pending_digest": pending.source_digest if scope.continuation else None,
            }
        ),
        ttl_seconds=180,
    )
    logger.info("calendar.request_scope outcome=%s", "read_only" if scope.read_only else "review")
    return tuple(scope.allowed_actions) if calendar_review_admitted(context) else ()


def scope_receipt(context: Any) -> dict[str, Any] | None:
    try:
        value = resolve_request_secret(context.state.get(STATE_REQUEST_SCOPE))
        receipt = json.loads(value) if value else None
        return receipt if isinstance(receipt, dict) and proof_current(context, receipt) else None
    except (TypeError, ValueError):
        return None


def proof_current(context: Any, proof: dict[str, Any]) -> bool:
    return calendar_review_admitted(context) and proof.get("key") == _request_key(
        context, current_user_messages(context)
    )


async def require_action(context: Any, action: Action) -> dict[str, Any] | None:
    asked_for = action in await request_scope(context)
    if asked_for and calendar_review_admitted(context):
        return None
    if asked_for and not calendar_untrusted_read(context):
        # The owner did ask. A calendar search called beside this one is still open, and a
        # review is never staged while a read is. The next step may prepare it.
        logger.info("calendar.proposal_refused reason=beside_read action=%s", action)
        return {
            "status": "blocked",
            "reason_code": "calendar_review_beside_read",
            "message": "Nothing is prepared yet: a calendar search was called beside this. Call "
            "this again now, on its own, with the exact start_at and end_at the owner chose.",
        }
    return scope_refusal(action, context)


def scope_refusal(action: Action, context: Any = None) -> dict[str, Any]:
    logger.info("calendar.proposal_refused reason=request_scope action=%s", action)
    if context is not None:
        from hushh_mcp.agents.calendar.guest_clarification import guest_recovery

        recovery = guest_recovery(context)
        if recovery is not None:
            return recovery
    return {
        "status": "blocked",
        "reason_code": "calendar_request_read_only",
        "message": "No Calendar change was prepared. Use Calendar read results to answer; "
        "a booking or invitation review requires the owner's explicit request.",
    }
