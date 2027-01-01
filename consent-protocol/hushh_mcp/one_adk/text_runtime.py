"""Typed-chat adapter for One's existing ADK semantic head.

The browser-facing Agent Chat route keeps its durable conversation store and
SSE wire contract. This module only replaces the old keyword router plus
separate action planner with the same One agent/tool tree used by voice.

Each turn uses an ephemeral ADK session seeded from encrypted durable chat
history. That keeps BYOK credentials and decrypted PKM context turn-bounded,
while avoiding process-local session loss as a second source of chat truth.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from collections.abc import AsyncGenerator, Sequence
from contextlib import aclosing
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

from google.adk.agents.invocation_context import LlmCallsLimitExceededError
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.events import Event
from google.adk.runners import Runner
from google.adk.sessions.in_memory_session_service import InMemorySessionService
from google.genai import types as genai_types

from hushh_mcp.constants import GEMINI_MODEL
from hushh_mcp.hushh_adk.events import bounded_adk_events
from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.one_adk.agent_tree import (
    ONE_APP_NAME,
    STATE_CONSENT_TOKEN,
    STATE_CONVERSATION_ID,
    STATE_DATA_DOOR_GRANTS,
    STATE_EXECUTION_SURFACE,
    STATE_GROUNDING_REASON,
    STATE_MEMORY_AVAILABLE,
    STATE_MEMORY_DIGEST,
    STATE_PKM_CONTEXT,
    STATE_SCREEN,
    STATE_TIMEZONE,
    STATE_USER_ID,
    STATE_VOICE_CONTEXT,
    build_one_intro_text_agent,
    build_one_text_agent,
)
from hushh_mcp.one_adk.run_errors import CALL_LIMIT_CODE, CALL_LIMIT_RUN_ERROR
from hushh_mcp.one_adk.state_keys import (
    STATE_MEMORY_END,
    STATE_PAGE_SENSITIVITY,
    STATE_SINGLE_MEMORY,
)
from hushh_mcp.runtime_providers import (
    ManagedGeminiRuntimeBinding,
    build_gemini_byok_adk_model,
    build_managed_gemini_adk_model,
)
from hushh_mcp.runtime_providers.owner_openai import OWNER_HEADS, build_owner_adk_model
from hushh_mcp.runtime_providers.vertex_failover import is_retryable_vertex_error
from hushh_mcp.services.action_gateway import get_action_gateway_action
from hushh_mcp.services.pod_memory_document import (
    has_memory_document,
    read_memory_page_sensitivity,
)

if TYPE_CHECKING:
    # A TYPE ONLY. Importing `memory_review` at module scope would pull
    # `pod_memory_service` into this module's import, which
    # `_resolve_pod_memory_service` deliberately keeps behind a guarded lazy
    # import so a pod whose memory cannot be resolved still answers.
    from hushh_mcp.one_adk.memory_review import MemoryReviewPolicy

logger = logging.getLogger(__name__)

OneTextEventKind = Literal[
    "token", "model", "thought", "source", "directive", "specialist", "boundary", "memory"
]
_FIRST_EVENT_TIMEOUT_SECONDS = 20.0
_BETWEEN_EVENT_TIMEOUT_SECONDS = 30.0
_TOTAL_TURN_TIMEOUT_SECONDS = 90.0
_INTRO_TURN_TIMEOUT_SECONDS = _TOTAL_TURN_TIMEOUT_SECONDS
_INTRO_MAX_LLM_CALLS = 8
# One must allow the broker's bounded 95-second prefill plus settlement margin,
# including a new model request after a tool event. The previous 70-second outer
# waits cancelled requests before that inner first-frame budget expired.
# Keep the absolute Puppy turn bound at 150 seconds, route at 155 and proxy at
# 160; this adds neither retries nor keepalive. Gemini stays at 20 / 30 / 90.
# `tests/test_timeout_ladder.py` verifies the cross-layer ordering.
_PUPPY_FIRST_EVENT_TIMEOUT_SECONDS = 100.0
_PUPPY_BETWEEN_EVENT_TIMEOUT_SECONDS = 100.0
_PUPPY_TOTAL_TURN_TIMEOUT_SECONDS = 150.0


@dataclass(frozen=True)
class OneTextDirective:
    kind: Literal["action", "prompt"]
    payload: dict[str, Any]
    delegate_agent_id: str | None = None


@dataclass(frozen=True)
class OneTextSource:
    """A subagent (specialist) One consulted this turn, surfaced as a source."""

    agent_id: str
    label: str
    reason: str = ""


@dataclass(frozen=True)
class OneTextSpecialistOutcome:
    """WHICH specialist ran, and WHAT it decided. A source says "consulted"; this
    says "and here is what came back", which is the difference between knowing a
    door was knocked on and knowing whether it opened.

    It exists because the parity ruler could not see specialists at all. The hub
    emits a ``specialist_status`` SSE frame and the oracle reads it; the pod
    returned nothing of the kind, so ``observe_pod`` saw an empty specialist
    tuple on every real turn and no live run could ever certify a re-homing --
    the measurement was structurally incapable of registering the thing it was
    built to measure.

    Shape, never content: an agent id and a state word. No text, no arguments,
    no payload.

    The dependency fields say what the specialist leaned on: ``execution`` is
    where it ran (``pod``, ``hub_door`` for a rendered door read, empty when the
    payload predates the trace), ``information_source`` names where its facts came
    from (``none``, ``hub_door``, ``unavailable``, ``unsupported``), ``hub_reads``
    counts hub information reads, and ``reason`` names the refusal or gap. These
    are what let a turn say "the Location tool could not reach the hub" while
    owner-local chat continues, instead of a bare ``ok`` that hides the read.
    """

    agent_id: str
    status: str
    execution: str = ""
    information_source: str = ""
    hub_reads: int = 0
    reason: str = ""


@dataclass(frozen=True)
class OneTextStreamEvent:
    kind: OneTextEventKind
    text: str = ""
    directive: OneTextDirective | None = None
    source: OneTextSource | None = None
    specialist: OneTextSpecialistOutcome | None = None
    # The model the provider said produced this token, when it said. Empty means
    # unreported; the pod turn route turns that into ``modelReported: false``.
    model_version: str = ""
    # ONE report per turn, emitted after the memory commit: observed `load_memory`
    # recalls ({queryChars, hits, backend}), the catch-up review (counts), how many
    # records the turn wrote, and the provider outcome vocabulary. Shape only.
    memory: dict[str, Any] | None = None


class OneTextCallLimitError(RuntimeError):
    """The turn exhausted its model calls and must not replay in another region."""

    code = CALL_LIMIT_CODE


class OneTextEmptyResponseError(RuntimeError):
    """Raised when the model turn produces neither user-visible text nor a directive."""


async def _bounded_adk_events(
    source: Any,
    *,
    first_event_timeout: float | None = None,
    between_event_timeout: float | None = None,
    total_timeout: float | None = None,
) -> AsyncGenerator[Any, None]:
    """Bound a single ADK iterator without moving its context across tasks."""
    events = bounded_adk_events(
        source,
        first_event_timeout_s=(
            _FIRST_EVENT_TIMEOUT_SECONDS if first_event_timeout is None else first_event_timeout
        ),
        between_event_timeout_s=(
            _BETWEEN_EVENT_TIMEOUT_SECONDS
            if between_event_timeout is None
            else between_event_timeout
        ),
        total_timeout_s=_TOTAL_TURN_TIMEOUT_SECONDS if total_timeout is None else total_timeout,
    )
    try:
        async for event in events:
            yield event
    finally:
        await events.aclose()


def _runtime_model(
    *,
    runtime_model: str,
    runtime_mode: str,
    runtime_credential: str | None,
    runtime_provider: str = "gemini",
    puppy_device_id: str | None = None,
    puppy_catalog_version: str | None = None,
    puppy_context_tokens: int | None = None,
    runtime_credential_transport: Literal["developer_api", "vertex_api_key"] = "developer_api",
    runtime_vertex_project: str | None = None,
    runtime_vertex_location: str | None = None,
    managed_location: str | None = None,
) -> Any:
    """Build a turn-local ADK model without persisting a BYOK secret."""
    if runtime_mode == "user_azure_mi" or str(runtime_provider or "").lower() in OWNER_HEADS:
        return build_owner_adk_model(
            runtime_model, mode=runtime_mode, provider=runtime_provider, api_key=runtime_credential
        )
    model = str(runtime_model or "").strip()
    if not model or model in {"default", "gemini-default", "active", "gemini-active"}:
        model = GEMINI_MODEL
    if not model:
        raise ValueError("One text runtime model is missing")
    credential = str(runtime_credential or "").strip()
    if runtime_mode == "puppy_relay":
        if not credential or not str(puppy_device_id or "").strip():
            raise ValueError("Puppy relay authority is missing")
        from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel

        return ProviderAdkModel(
            model=model,
            provider=runtime_provider,
            credential=credential,
            device_id=puppy_device_id,
            puppy_catalog_version=puppy_catalog_version,
            loaded_context_tokens=puppy_context_tokens,
        )
    if runtime_mode == "byok" and not credential:
        raise ValueError("One text BYOK credential is missing")
    if runtime_mode == "byok":
        return build_gemini_byok_adk_model(
            model,
            credential,
            transport=runtime_credential_transport,
            vertex_project=runtime_vertex_project,
            vertex_location=runtime_vertex_location,
        )
    if runtime_mode == "sentinel_vertex":
        from hushh_mcp.runtime_providers.sentinel_gemini import build_sentinel_gemini_adk_model

        if credential:
            raise ValueError("Sentinel Vertex cannot be constructed from an API key")
        return build_sentinel_gemini_adk_model(model, vertex_location=managed_location)
    if runtime_mode in {"user_adc", "hosted_pod_adc"}:
        # Native owner ADC by default; an explicit dev bridge changes only the
        # inference destination and verifies the attached owner workload identity.
        from hushh_mcp.runtime_providers.owner_gemini import build_owner_gemini_adk_model

        if credential:
            raise ValueError("user ADC cannot be constructed from an API key")
        return build_owner_gemini_adk_model(
            model, vertex_location=managed_location, require_hosted=runtime_mode == "hosted_pod_adc"
        )
    if runtime_mode != "hushh_managed_vertex":
        # Closed set, and closed is the point. hussh's own Vertex identity used to
        # be the DEFAULT branch: any mode string that was not exactly "byok" landed
        # here. That is how a vocabulary drift between two files turned into "route
        # this person's prompts and their grounded holdings through hussh's
        # identity, billed to hussh" rather than into an error.
        #
        # A credential mode nobody recognises must refuse, never fall back to the
        # most privileged option available.
        raise ValueError(f"One text runtime mode is not recognised: {runtime_mode!r}")
    if credential:
        # Mirror the existing managed Agent Chat transport: Vertex mode with
        # the platform-managed key, held only by this turn-local model object.
        raise ValueError("Managed Vertex cannot be constructed from an API key")
    from hushh_mcp.runtime_providers.managed_text import (
        build_managed_text_model,
        managed_text_policy,
    )

    if managed_text_policy() is not None:
        return build_managed_text_model(scope="one_text_chat")
    return build_managed_gemini_adk_model(model, vertex_location=managed_location)


def _history_content(message: Any) -> genai_types.Content | None:
    role = str(getattr(message, "role", "") or "").strip()
    if role not in {"user", "assistant"}:
        return None
    text = str(getattr(message, "content", "") or "").strip()[:4000]
    if not text:
        return None
    return genai_types.Content(
        role="user" if role == "user" else "model",
        parts=[genai_types.Part.from_text(text=text)],
    )


def _event_model_version(event: Any) -> str:
    return str(getattr(event, "model_version", "") or "").strip()


def _event_text(event: Any) -> str:
    if str(getattr(event, "author", "") or "") != "one":
        return ""
    content = getattr(event, "content", None)
    parts = getattr(content, "parts", None) or []
    return "".join(
        str(part.text)
        for part in parts
        if isinstance(getattr(part, "text", None), str)
        and not bool(getattr(part, "thought", False))
    )


@dataclass
class _StepText:
    """Stream partials once and keep independent model steps visually separate."""

    streaming: bool = False
    ends_in_text: bool = False

    def take(self, event: Event) -> str:
        if event.author != "one":
            return ""
        text = _event_text(event)
        partial = bool(event.partial)
        if not text:
            # A tool-only aggregate can finish a step that streamed a preamble.
            if not partial and (event.get_function_calls() or event.get_function_responses()):
                self.streaming = False
            return ""
        first = not self.streaming
        self.streaming = partial
        if not partial and (not first or not event.is_final_response()):
            return ""
        separate = first and self.ends_in_text and not text[0].isspace()
        self.ends_in_text = not text[-1].isspace()
        return "\n\n" + text if separate else text


def _event_thought(event: Any) -> str:
    """Extract only Gemini thought-summary parts (the visible reasoning trace)."""
    if str(getattr(event, "author", "") or "") != "one":
        return ""
    content = getattr(event, "content", None)
    parts = getattr(content, "parts", None) or []
    return "".join(
        str(part.text)
        for part in parts
        if isinstance(getattr(part, "text", None), str) and bool(getattr(part, "thought", False))
    )


# Specialist/tool function-call name -> (agent_id, human label). Only true
# subagents (and web search) become sources; app-action tools do not.
_SPECIALIST_TOOL_SOURCES: dict[str, tuple[str, str]] = {
    "ask_email_agent": ("agent_email", "Email"),
    "ask_documents_agent": ("agent_documents", "Documents"),
    "ask_memory_agent": ("agent_personal_information", "Memory"),
    "ask_location_agent": ("agent_location", "Location"),
    "ask_connected_systems_agent": ("agent_connected_systems", "Connected Systems"),
    "calendar_invitations": ("agent_calendar", "Calendar"),
    "open_calendar_invitation": ("agent_calendar", "Calendar"),
    "calendar_summary": ("agent_calendar", "Calendar"),
    "calendar_insights": ("agent_calendar", "Calendar"),
    "calendar_changes": ("agent_calendar", "Calendar"),
    "calendar_calendars": ("agent_calendar", "Calendar"),
    "calendar_events": ("agent_calendar", "Calendar"),
    "calendar_event_detail": ("agent_calendar", "Calendar"),
    "calendar_availability": ("agent_calendar", "Calendar"),
    "calendar_schedules": ("agent_calendar", "Calendar"),
    "calendar_booking_links": ("agent_calendar", "Calendar"),
    "propose_calendar_schedule": ("agent_calendar", "Calendar"),
    "propose_calendar_booking_link": ("agent_calendar", "Calendar"),
    "calendar_free_slots": ("agent_calendar", "Calendar"),
    "calendar_shared_free_slots": ("agent_calendar", "Calendar"),
    "calendar_opening_detail": ("agent_calendar", "Calendar"),
    "calendar_meeting_notes": ("agent_calendar", "Calendar"),
    "calendar_evidence_check": ("agent_calendar", "Calendar"),
    "propose_calendar_event": ("agent_calendar", "Calendar"),
    "propose_calendar_reschedule": ("agent_calendar", "Calendar"),
    "propose_calendar_cancellation": ("agent_calendar", "Calendar"),
    "confirm_prepared_calendar_proposal": ("agent_calendar", "Calendar"),
    "gmail_search_mail": ("agent_email", "Email"),
    "gmail_scan_receipts": ("agent_email", "Email"),
    "gmail_read_thread": ("agent_email", "Email"),
    "gmail_read_attachment": ("agent_email", "Email"),
    "gmail_list_needs_reply": ("agent_email", "Email"),
    "gmail_mailbox_insights": ("agent_email", "Email"),
    "gmail_manage_labels": ("agent_email", "Email"),
    "gmail_manage_drafts": ("agent_email", "Email"),
    "gmail_manage_settings": ("agent_email", "Email"),
    "open_gmail_reply_draft": ("agent_email", "Email"),
    "open_gmail_forward_draft": ("agent_email", "Email"),
    "propose_gmail_mailbox_change": ("agent_email", "Email"),
    "propose_gmail_todo": ("agent_email", "Email"),
    "ask_consent_agent": ("agent_nav", "Consent Center"),
    "finance": ("agent_kai", "Finance"),
    "google_search": ("web", "Web search"),
}


def _event_sources(event: Any) -> list[OneTextSource]:
    """Map One's specialist/tool function-calls to subagent source records."""
    if str(getattr(event, "author", "") or "") != "one":
        return []
    get_calls = getattr(event, "get_function_calls", None)
    if not callable(get_calls):
        return []
    sources: list[OneTextSource] = []
    for call in get_calls() or []:
        name = str(getattr(call, "name", "") or "")
        mapped = _SPECIALIST_TOOL_SOURCES.get(name)
        if mapped is None:
            continue
        agent_id, label = mapped
        args = getattr(call, "args", None)
        # Nav's Consent Center vs its Connections child is selected by `target`.
        if (
            name == "ask_consent_agent"
            and isinstance(args, dict)
            and args.get("target") == "connections"
        ):
            agent_id, label = "agent_connections", "Connections"
        reason = ""
        if isinstance(args, dict):
            reason = str(args.get("request") or args.get("query") or "").strip()[:160]
        sources.append(OneTextSource(agent_id=agent_id, label=label, reason=reason))
    return sources


def _event_specialists(event: Any) -> list[OneTextSpecialistOutcome]:
    """Read specialist OUTCOMES off the tool responses One received this turn.

    `_specialist_turn` already returns `{"status": ..., "availability": {...}}`
    from every one of its branches -- ready, refused, blocked, or served through
    the data door -- so the outcome is present in the event stream and was simply
    never read. The agent id comes from `availability.specialist_id`, which the
    availability resolver stamps, and falls back to the tool-name map so a
    response that predates the availability payload is still observed rather than
    silently dropped.

    An unmapped tool with a `status` is deliberately NOT reported: app-action
    tools return statuses too, and counting those as specialists would inflate
    the ruler's reading, which is a worse failure than under-reporting because it
    would look like progress.
    """
    if str(getattr(event, "author", "") or "") != "one":
        return []
    get_responses = getattr(event, "get_function_responses", None)
    if not callable(get_responses):
        return []
    outcomes: list[OneTextSpecialistOutcome] = []
    for reply in get_responses() or []:
        response = getattr(reply, "response", None)
        if not isinstance(response, dict):
            continue
        status = str(response.get("status") or "").strip()
        if not status:
            continue
        availability = response.get("availability")
        agent_id = ""
        if isinstance(availability, dict):
            agent_id = str(availability.get("specialist_id") or "").strip()
        if not agent_id:
            mapped = _SPECIALIST_TOOL_SOURCES.get(str(getattr(reply, "name", "") or ""))
            agent_id = mapped[0] if mapped else ""
        if not agent_id:
            continue
        dependency = response.get("dependency")
        if not isinstance(dependency, dict):
            dependency = {}
        hub_reads = dependency.get("hub_reads")
        outcomes.append(
            OneTextSpecialistOutcome(
                agent_id=agent_id,
                status=status,
                execution=str(dependency.get("execution") or ""),
                information_source=str(dependency.get("information_source") or ""),
                hub_reads=hub_reads if isinstance(hub_reads, int) and hub_reads >= 0 else 0,
                reason=str(dependency.get("reason") or response.get("reason") or ""),
            )
        )
    return outcomes


_LOAD_MEMORY_TOOL = "load_memory"
_WIKI_RECALL_TOOLS = frozenset({"search_wiki", "read_wiki_page", "trace_claim"})


def _event_memory_recalls(event: Any, *, backend: str | None = None) -> list[dict[str, Any]]:
    """Read observed ``load_memory`` and Personal Wiki recall calls/responses off One's events.

    The north star credits recall only as an OBSERVED tool call, so the report
    is built from the function-call and function-response parts ADK appends,
    never from the answer text. Two shapes per event, both counted:

    * a call: ``{"queryChars": n, "hits": None, "backend": ...}`` (the query is the
      person's own words; only its length is kept);
    * a response: ``{"queryChars": None, "hits": k, "backend": ...}`` where ``k`` is
      the number of memories/wiki records returned.

    The caller pairs a response with the call before it. Text never leaves here.
    """
    if str(getattr(event, "author", "") or "") != "one":
        return []
    out: list[dict[str, Any]] = []
    get_calls = getattr(event, "get_function_calls", None)
    for call in (get_calls() if callable(get_calls) else None) or []:
        call_name = str(getattr(call, "name", "") or "")
        if call_name == _LOAD_MEMORY_TOOL:
            args = getattr(call, "args", None)
            query = args.get("query") if isinstance(args, dict) else None
            out.append(
                {
                    "queryChars": len(str(query)) if isinstance(query, str) else 0,
                    "hits": None,
                    "backend": backend,
                }
            )
        elif call_name in _WIKI_RECALL_TOOLS:
            args = getattr(call, "args", None)
            raw_arg = (
                args.get("query") or args.get("page_id") or args.get("claim_id")
                if isinstance(args, dict)
                else None
            )
            out.append(
                {
                    "queryChars": len(str(raw_arg)) if isinstance(raw_arg, str) else 0,
                    "hits": None,
                    "backend": "pod_wiki",
                }
            )
    get_responses = getattr(event, "get_function_responses", None)
    for reply in (get_responses() if callable(get_responses) else None) or []:
        reply_name = str(getattr(reply, "name", "") or "")
        response = getattr(reply, "response", None)
        if reply_name == _LOAD_MEMORY_TOOL:
            memories: Any = None
            if isinstance(response, dict):
                memories = response.get("memories")
                if memories is None and isinstance(response.get("result"), dict):
                    memories = response["result"].get("memories")
            out.append(
                {
                    "queryChars": None,
                    "hits": len(memories) if isinstance(memories, list) else 0,
                    "backend": backend,
                }
            )
        elif reply_name in _WIKI_RECALL_TOOLS:
            wiki_hits = 0
            if isinstance(response, dict) and response.get("status") in {"ok", "conflicted"}:
                if isinstance(response.get("results"), list):
                    wiki_hits = len(response["results"])
                elif response.get("page_id") or response.get("claim"):
                    wiki_hits = 1
            out.append(
                {
                    "queryChars": None,
                    "hits": wiki_hits,
                    "backend": "pod_wiki",
                }
            )
    return out


def _pair_memory_recalls(observed: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fold call/response halves into one record per recall, in order."""
    recalls: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    for item in observed:
        if item.get("hits") is None:
            pending.append({"queryChars": item.get("queryChars") or 0, "hits": 0, "backend": None})
            continue
        target = pending.pop(0) if pending else {"queryChars": 0, "hits": 0, "backend": None}
        target["hits"] = int(item.get("hits") or 0)
        target["backend"] = item.get("backend")
        recalls.append(target)
    recalls.extend(pending)  # a call with no response yet is still an observed call
    return recalls


def _directive_from_value(value: Any) -> OneTextDirective | None:
    if not isinstance(value, dict):
        return None
    raw_kind = str(value.get("kind") or "").strip()
    payload = value.get("payload")
    if raw_kind == "action":
        kind: Literal["action", "prompt"] = "action"
    elif raw_kind == "prompt":
        kind = "prompt"
    else:
        return None
    if not isinstance(payload, dict):
        return None
    delegate_agent_id = str(value.get("delegateAgentId") or "").strip() or None
    if kind == "action" and delegate_agent_id is None:
        action_id = str(payload.get("actionId") or "").strip()
        if not action_id or get_action_gateway_action(action_id) is None:
            return None
    return OneTextDirective(
        kind=kind,
        payload=dict(payload),
        delegate_agent_id=delegate_agent_id,
    )


def _event_directives(event: Any) -> list[OneTextDirective]:
    actions = getattr(event, "actions", None)
    state_delta = getattr(actions, "state_delta", None)
    if not isinstance(state_delta, dict):
        return []
    directives: list[OneTextDirective] = []
    for key, value in state_delta.items():
        if not str(key).startswith("hussh:pending_directive:"):
            continue
        directive = _directive_from_value(value)
        if directive is not None:
            directives.append(directive)
    return directives


def _event_crosses_replay_boundary(event: Any) -> bool:
    """Detect provider/tool events after which a regional replay is unsafe."""
    actions = getattr(event, "actions", None)
    state_delta = getattr(actions, "state_delta", None)
    if isinstance(state_delta, dict) and state_delta:
        return True
    content = getattr(event, "content", None)
    for part in getattr(content, "parts", None) or []:
        if getattr(part, "function_call", None) is not None:
            return True
        if getattr(part, "function_response", None) is not None:
            return True
    return False


def _directive_fingerprint(directive: OneTextDirective) -> str:
    return json.dumps(
        {
            "kind": directive.kind,
            "payload": directive.payload,
            "delegate_agent_id": directive.delegate_agent_id,
        },
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )


async def _stream_one_text_turn_once(
    *,
    user_id: str,
    session_owner_id: str | None = None,
    consent_token: str,
    conversation_id: str,
    message: str,
    history: Sequence[Any],
    timezone: str | None,
    screen_context: dict[str, Any] | None,
    pkm_context: str | None,
    pkm_memory_end: int | None = None,
    grounding_reason: str | None = None,
    runtime_provider: str,
    runtime_model: str,
    runtime_mode: str,
    runtime_credential: str | None,
    puppy_device_id: str | None = None,
    puppy_catalog_version: str | None = None,
    puppy_context_tokens: int | None = None,
    saved_puppy_history: bool = False,
    runtime_credential_transport: Literal["developer_api", "vertex_api_key"] = "developer_api",
    runtime_vertex_project: str | None = None,
    runtime_vertex_location: str | None = None,
    data_door_grants: dict[str, str] | None = None,
    managed_location: str | None = None,
    execution_surface: Literal["typed_chat"] | None = None,
    memory_commit_allowed: Any = None,
    memory_review_policy: "MemoryReviewPolicy | None" = None,
    turn_started_at: float | None = None,
) -> AsyncGenerator[OneTextStreamEvent, None]:
    """Run one typed turn in one endpoint and expose replay boundaries."""
    if str(runtime_provider or "").strip().lower() not in {"gemini", "puppy", *OWNER_HEADS}:
        raise ValueError("One text ADK provider is unavailable")

    clean_user_id = str(user_id or "").strip()
    clean_conversation_id = str(conversation_id or "").strip()
    if not clean_user_id or not clean_conversation_id:
        raise ValueError("One text session identity is missing")
    # The SESSION key, distinct from the person's uid. A single-owner pod's memory
    # is owner-scoped to its HusshID, and ADK hands the session's user_id to
    # `search_memory` -- so a pod session keyed by the person's Firebase uid trips
    # the memory isolation guard on the first recall (observed live, 2026-08-25:
    # "pod memory is owner-scoped: this pod serves 'ha1_…', asked for 'NH2O…'").
    # The pod therefore keys its sessions by the AGENT's identity while
    # STATE_USER_ID keeps carrying the person's uid to tools. Hub callers pass
    # nothing and keep the person-keyed session exactly as before.
    session_key = str(session_owner_id or "").strip() or clean_user_id

    session_service = InMemorySessionService()
    from hushh_mcp.hushh_adk.product_activity import product_activity_plugins

    # Retired Wiki claims and saved chat memory still say what was removed from memory.md.
    single_memory = await has_memory_document(clean_user_id)
    memory_service = None if single_memory else _resolve_pod_memory_service()
    # Built once and shared: the memory review (catch-up below) runs on the SAME
    # model object as the conversation, never on a credential path of its own.
    model_object = _runtime_model(
        runtime_model=runtime_model,
        runtime_mode=runtime_mode,
        runtime_credential=runtime_credential,
        runtime_provider=runtime_provider,
        puppy_device_id=puppy_device_id,
        puppy_catalog_version=puppy_catalog_version,
        puppy_context_tokens=puppy_context_tokens,
        runtime_credential_transport=runtime_credential_transport,
        runtime_vertex_project=runtime_vertex_project,
        runtime_vertex_location=runtime_vertex_location,
        managed_location=managed_location,
    )
    runner = Runner(
        app_name=ONE_APP_NAME,
        plugins=product_activity_plugins("agent_one"),
        agent=build_one_text_agent(
            model=model_object,
            include_client_receipt_tools=False,
            single_memory=single_memory,
        ),
        session_service=session_service,
        # The pod's ONLY turn path runs through here, and this argument was absent --
        # so `resolve_pod_memory_service` had no caller inside a pod at all. Its only
        # other caller is `get_one_runner`, reached from `adk_live`, which
        # `pod_server` does not mount. The sealed commit log, the per-owner key, the
        # hydrate-on-first-use replay were all real and all reachable by nothing: a pod
        # wrote no memory and recalled none, while every part of the machinery for it
        # passed its tests.
        #
        # Unconditional on purpose. `resolve_pod_memory_service` checks `pod_mode()`
        # first and returns None in the hub, which is exactly today's hub behaviour --
        # so this changes the pod and provably nothing else.
        memory_service=memory_service,
    )
    sanitized_context = dict(screen_context or {})
    # CATCH-UP REVIEW, before this answer. A conversation that never sent its
    # close still gets reviewed: bounded by the pod's own configuration record
    # (budget, record cap), on the same model object, and never able to fail
    # the turn. Ordinary replies with nothing un-reviewed pay nothing (K14).
    catch_up_review = await _catch_up_memory_review(
        memory_service=memory_service,
        model=model_object,
        runtime_provider=runtime_provider,
        runtime_model=runtime_model,
        session_owner_id=session_key,
        # The verdict the TURN'S door reached about this caller, carried, never
        # recomputed here (`pod_turn.run_pod_turn`). Absent means absent: the
        # review then retires nothing.
        review_policy=memory_review_policy,
    )
    from hushh_mcp.one_adk.wiki_recall_tools import (  # noqa: PLC0415
        STATE_WIKI_HOT_DIGEST,
        build_wiki_hot_digest_context,
        is_wiki_serving_primary,
        optional_pod_wiki_library,
        read_fenced_pod_wiki_hot_digest,
        read_pod_wiki_migration_state,
    )

    wiki_lib = None if single_memory else optional_pod_wiki_library()
    wiki_hot_digest = "" if single_memory else await read_fenced_pod_wiki_hot_digest()
    if not wiki_hot_digest and wiki_lib is not None:
        try:
            wiki_hot_digest = await build_wiki_hot_digest_context(wiki_lib)
        except Exception as exc:  # noqa: BLE001 - wiki hot digest degrades cleanly
            logger.warning("one_text_turn.wiki_digest_failed error=%s", type(exc).__name__)
    migration_state = await read_pod_wiki_migration_state(wiki_lib)
    suppress_classic = bool(wiki_hot_digest) and is_wiki_serving_primary(migration_state)
    # The always-on curated digest (pod only; suppressed once Personal Wiki is primary).
    memory_digest = "" if suppress_classic else await _memory_digest(memory_service)
    session = await session_service.create_session(
        app_name=ONE_APP_NAME,
        user_id=session_key,
        session_id=f"chat_{uuid.uuid4().hex}",
        state={
            STATE_MEMORY_AVAILABLE: (memory_service is not None) and not suppress_classic,
            STATE_MEMORY_DIGEST: memory_digest,
            **({STATE_WIKI_HOT_DIGEST: wiki_hot_digest} if wiki_hot_digest else {}),
            STATE_USER_ID: clean_user_id,
            STATE_CONSENT_TOKEN: str(consent_token or "").strip(),
            STATE_CONVERSATION_ID: clean_conversation_id,
            STATE_TIMEZONE: str(timezone or "").strip()[:64],
            STATE_SCREEN: str(sanitized_context.get("screen") or "").strip()[:64],
            STATE_VOICE_CONTEXT: sanitized_context,
            STATE_PKM_CONTEXT: str(pkm_context or ""),
            # Only meaningful when the projection is empty; the instruction reads it
            # solely on that branch. Carried rather than recomputed because the
            # grounding service is the only thing that knows WHY.
            STATE_GROUNDING_REASON: str(grounding_reason or "").strip()[:200],
            # The couriered per-specialist read scopes, threaded exactly like the
            # consent token: state-only, so a DB-backed specialist reads through
            # the hub broker and the model never sees the tokens themselves.
            STATE_DATA_DOOR_GRANTS: dict(data_door_grants or {}),
            STATE_EXECUTION_SURFACE: execution_surface,
        },
    )

    # Saved pairs have already been bounded on the pod, aligned to rolling
    # horizon cut points. Untrusted legacy callers retain the 20-message cap.
    for index, prior in enumerate(history if saved_puppy_history else history[-20:]):
        content = _history_content(prior)
        if content is None:
            continue
        await session_service.append_event(
            session,
            Event(
                author="user" if content.role == "user" else "one",
                invocation_id=f"history_{index}",
                content=content,
            ),
        )

    new_message = genai_types.Content(
        role="user",
        parts=[genai_types.Part.from_text(text=str(message or "").strip()[:8000])],
    )
    emitted_directives: set[str] = set()
    observed_recalls: list[dict[str, Any]] = []
    step_text = _StepText()
    emitted_visible_output = False
    started_at = time.perf_counter()
    first_visible_at: float | None = None
    # ADK strips temp: state during session creation. Supply it at invocation
    # so private grounding and the clock stay out of the reusable prefix.
    invocation_state = {
        "temp:hussh:split_dynamic_context": True,
        "temp:hussh:turn_started_at": turn_started_at
        if turn_started_at is not None
        else time.time(),
    }
    turn_state = dict(invocation_state) if runtime_provider == "puppy" else {}
    if single_memory:
        # Sent with the message: a new session drops keys that last one turn.
        turn_state[STATE_SINGLE_MEMORY] = True
        page_sensitivity = await read_memory_page_sensitivity(clean_user_id)
        if page_sensitivity is not None:
            turn_state[STATE_PAGE_SENSITIVITY] = page_sensitivity
        if isinstance(pkm_memory_end, int) and not isinstance(pkm_memory_end, bool):
            turn_state[STATE_MEMORY_END] = pkm_memory_end
    is_puppy = str(runtime_provider or "").strip().lower() == "puppy"
    source = runner.run_async(
        state_delta=turn_state or None,
        user_id=session_key,
        session_id=session.id,
        new_message=new_message,
        run_config=RunConfig(
            streaming_mode=StreamingMode.SSE,
            max_llm_calls=16 if is_puppy else 32,
            telemetry=private_telemetry(),
        ),
    )
    first_event_timeout = _FIRST_EVENT_TIMEOUT_SECONDS
    between_event_timeout = _BETWEEN_EVENT_TIMEOUT_SECONDS
    total_timeout = _TOTAL_TURN_TIMEOUT_SECONDS
    if str(runtime_provider or "").strip().lower() == "puppy":
        # A local Puppy model receives One's full instruction and tool schema.
        # Its broker permits bounded prefill on every model request. Event waits
        # must cover that prefill; the independent total turn remains bounded
        # above the broker's per-request deadline and below the route's 155 s.
        first_event_timeout = _PUPPY_FIRST_EVENT_TIMEOUT_SECONDS
        between_event_timeout = _PUPPY_BETWEEN_EVENT_TIMEOUT_SECONDS
        total_timeout = _PUPPY_TOTAL_TURN_TIMEOUT_SECONDS
    async for event in _bounded_adk_events(
        source,
        first_event_timeout=first_event_timeout,
        between_event_timeout=between_event_timeout,
        total_timeout=total_timeout,
    ):
        if _event_crosses_replay_boundary(event):
            yield OneTextStreamEvent(kind="boundary")
        for directive in _event_directives(event):
            fingerprint = _directive_fingerprint(directive)
            if fingerprint in emitted_directives:
                continue
            emitted_directives.add(fingerprint)
            emitted_visible_output = True
            if first_visible_at is None:
                first_visible_at = time.perf_counter()
            yield OneTextStreamEvent(kind="directive", directive=directive)

        thought = _event_thought(event)
        if thought:
            yield OneTextStreamEvent(kind="thought", text=thought)

        for text_source in _event_sources(event):
            yield OneTextStreamEvent(kind="source", source=text_source)

        for outcome in _event_specialists(event):
            yield OneTextStreamEvent(kind="specialist", specialist=outcome)

        # Observed recall, the only credited proof the agent remembered (north
        # star). Read off the tool call and its response, never off the answer.
        observed_recalls.extend(
            _event_memory_recalls(
                event, backend=getattr(memory_service, "last_recall_backend", None)
            )
        )

        reported_model = _event_model_version(event)
        if (
            runtime_provider == "puppy"
            and str(getattr(event, "author", "") or "") == "one"
            and reported_model
        ):
            yield OneTextStreamEvent(kind="model", model_version=reported_model)
        text = step_text.take(event)
        if text:
            emitted_visible_output = True
            if first_visible_at is None:
                first_visible_at = time.perf_counter()
            yield OneTextStreamEvent(
                kind="token", text=text, model_version=_event_model_version(event)
            )

    if not emitted_visible_output:
        raise OneTextEmptyResponseError(
            "One text runtime completed without visible text or a directive"
        )

    # COMMIT THE TURN TO MEMORY. Without this the whole persistence stack was
    # reachable by nothing.
    #
    # `memory_service` was already resolved and handed to the Runner, and that was
    # mistaken for working memory -- including by me. ADK does NOT auto-populate a
    # memory service; something has to write to it. Nothing did. So the sealed commit
    # log, the per-owner derived key and the hydrate-on-first-use replay were all real,
    # all tested, and a pod forgot everything anyway.
    #
    # Deliberately AFTER the empty-response guard: a turn that produced nothing
    # visible is not an interaction worth remembering, and writing it would fill an
    # owner's log with failures that never reached them.
    #
    # Failure here degrades to a memoryless turn, never a failed one. The person
    # already has their answer by this point -- raising now would take a delivered
    # answer away to report a bookkeeping problem.
    # A fenced incarnation or revoked local session finishes the answer but
    # publishes nothing. ``memory_commit_allowed`` checks the pod lease and live
    # write authority; absent (the hub, tests) means allowed.
    if memory_service is not None and memory_commit_allowed is not None:
        allowed = memory_commit_allowed()
        if asyncio.iscoroutine(allowed):
            allowed = await allowed
        if allowed is not True:
            logger.warning("one_text_turn.memory_commit_skipped reason=authority_unavailable")
            memory_service = None
    if memory_service is not None:
        try:
            await memory_service.add_session_to_memory(
                await session_service.get_session(
                    app_name=ONE_APP_NAME,
                    user_id=session_key,
                    session_id=session.id,
                )
            )
        except Exception as error:  # noqa: BLE001 - answer is already delivered
            logger.warning("one_text_turn.memory_write_failed error=%s", type(error).__name__)

    # THE MEMORY REPORT: one event, after the answer and the commit, so the pod
    # turn can return `memory: {recalls, review, written, provider}` beside
    # `specialists`. Only where a memory service exists: the hub's event stream
    # is unchanged, and a pod whose memory is off reports nothing rather than an
    # empty shape that could be mistaken for a working join.
    if memory_service is not None:
        yield OneTextStreamEvent(
            kind="memory",
            memory={
                "enabled": True,
                "recalls": _pair_memory_recalls(observed_recalls),
                "review": catch_up_review.as_dict() if catch_up_review is not None else None,
                "written": int(getattr(memory_service, "last_written", 0) or 0),
                "provider": dict(getattr(memory_service, "provider_report", None) or {}),
            },
        )

    logger.info(
        "one_text_turn_complete configured_model=%s first_visible_ms=%s elapsed_ms=%s directives=%s "
        "catch_up=%s",
        runtime_model,
        (round((first_visible_at - started_at) * 1000) if first_visible_at is not None else None),
        round((time.perf_counter() - started_at) * 1000),
        len(emitted_directives),
        catch_up_review.outcome if catch_up_review is not None else None,
    )


async def _memory_digest(memory_service: Any) -> str:
    """The curated digest for this turn's instruction, bounded by the pod's record.

    Empty on the hub (no service) and empty on any failure: the digest is an
    aid, never a dependency, so a store that cannot be read costs the turn its
    digest and nothing else. Curated facts only; the raw transcript never
    enters a prompt through this path (``PodMemoryStore.digest``).
    """
    if memory_service is None:
        return ""
    digest = getattr(memory_service, "digest", None)
    if not callable(digest):
        return ""
    try:
        from hushh_mcp.services.pod_config import active_pod_config  # noqa: PLC0415

        return str(await digest(active_pod_config().memory_digest_max_chars) or "")
    except Exception as error:  # noqa: BLE001 - a digest must never cost the answer
        logger.warning("one_text_turn.memory_digest_failed error=%s", type(error).__name__)
        return ""


async def _catch_up_memory_review(
    *,
    memory_service: Any,
    model: Any,
    runtime_provider: str,
    runtime_model: str,
    session_owner_id: str,
    review_policy: "MemoryReviewPolicy | None" = None,
) -> Any:
    """Review what a closed-without-notice conversation left behind, before answering.

    Runs only when the pod's configuration record says so, only when the memory
    service holds un-reviewed records, and only inside the record's budget. It
    returns a ``MemoryReviewResult`` or None, and it can never raise into a turn:
    a review that fails degrades to an un-reviewed turn, never a failed one.

    THIS IS THE STAND-IN FOR THE CLOSE THE PERSON NEVER SENT, so it has to be able
    to do what that close would have done -- including retire a fact the person
    corrected or asked to be forgotten. ``review_policy`` is how: the turn route
    resolved it from the door that admitted this caller
    (``api.routes.one.pod_memory.review_policy_for_session``) and it travels here
    as a finding. Nothing in this module reads a session, a binding or a scope; an
    authority decision inside the model runtime would be a second reader of the
    same consent, and the two could disagree. Absent means absent: no policy is no
    authority, and ``run_memory_review`` is default-deny for exactly that case.
    """
    if memory_service is None:
        return None
    try:
        from hushh_mcp.services.pod_config import active_pod_config  # noqa: PLC0415

        config = active_pod_config()
        if not config.memory_review_catch_up:
            return None
        pending = getattr(memory_service, "unreviewed_count", None)
        if not callable(pending) or pending() <= 0:
            return None
        from hushh_mcp.one_adk.memory_review import (  # noqa: PLC0415
            MemoryReviewPolicy,
            run_memory_review,
        )

        return await run_memory_review(
            memory_service=memory_service,
            model=model,
            runtime_provider=runtime_provider,
            runtime_model=runtime_model,
            reason="catch_up",
            budget_seconds=config.memory_review_budget_seconds,
            max_records=config.memory_review_max_records,
            session_owner_id=session_owner_id,
            # Made explicit rather than left to the callee's default, so what an
            # unauthorised caller gets is visible at the boundary that hands it
            # over: the empty policy denies retirement.
            policy=review_policy if review_policy is not None else MemoryReviewPolicy(),
        )
    except Exception as error:  # noqa: BLE001 - a review must never cost the answer
        logger.warning("one_text_turn.catch_up_review_failed error=%s", type(error).__name__)
        return None


def _resolve_pod_memory_service(*, replay_projection=None):
    """The pod's memory service, or None everywhere else.

    Fail-safe by construction: a pod that cannot resolve its memory must still answer,
    so any failure here degrades to a memoryless turn rather than a failed one. The
    resolver already fails safe internally; this guards the import as well.
    """
    try:
        from hushh_mcp.services.pod_memory_service import (  # noqa: PLC0415
            resolve_pod_memory_service,
        )

        return resolve_pod_memory_service(replay_projection=replay_projection)
    except Exception:  # noqa: BLE001 -- never block a turn on memory
        logger.exception("one_text.pod_memory_unavailable")
        return None


async def stream_one_text_turn(
    *,
    user_id: str,
    session_owner_id: str | None = None,
    consent_token: str,
    conversation_id: str,
    message: str,
    history: Sequence[Any],
    timezone: str | None,
    screen_context: dict[str, Any] | None,
    pkm_context: str | None,
    pkm_memory_end: int | None = None,
    grounding_reason: str | None = None,
    runtime_provider: str,
    runtime_model: str,
    runtime_mode: str,
    runtime_credential: str | None,
    puppy_device_id: str | None = None,
    puppy_catalog_version: str | None = None,
    puppy_context_tokens: int | None = None,
    saved_puppy_history: bool = False,
    runtime_credential_transport: Literal["developer_api", "vertex_api_key"] = "developer_api",
    runtime_vertex_project: str | None = None,
    runtime_vertex_location: str | None = None,
    data_door_grants: dict[str, str] | None = None,
    execution_surface: Literal["typed_chat"] | None = None,
    memory_commit_allowed: Any = None,
    # What the caller's door decided the catch-up review may do. Resolved at the
    # route and carried; the runtime never derives it. None is default-deny.
    memory_review_policy: "MemoryReviewPolicy | None" = None,
) -> AsyncGenerator[OneTextStreamEvent, None]:
    """Run One with same-model regional failover before any observable event."""
    turn_started_at = time.time()
    locations: tuple[str | None, ...] = (None,)
    from hushh_mcp.runtime_providers.managed_text import managed_text_policy

    if runtime_mode == "hushh_managed_vertex" and managed_text_policy() is None:
        binding = ManagedGeminiRuntimeBinding.from_environment()
        locations = tuple(binding.locations_for_model(runtime_model))

    last_index = len(locations) - 1
    for index, location in enumerate(locations):
        replay_boundary_crossed = False
        try:
            async for event in _stream_one_text_turn_once(
                user_id=user_id,
                session_owner_id=session_owner_id,
                consent_token=consent_token,
                conversation_id=conversation_id,
                message=message,
                history=history,
                timezone=timezone,
                screen_context=screen_context,
                pkm_context=pkm_context,
                pkm_memory_end=pkm_memory_end,
                grounding_reason=grounding_reason,
                runtime_provider=runtime_provider,
                runtime_model=runtime_model,
                runtime_mode=runtime_mode,
                runtime_credential=runtime_credential,
                puppy_device_id=puppy_device_id,
                puppy_catalog_version=puppy_catalog_version,
                puppy_context_tokens=puppy_context_tokens,
                saved_puppy_history=saved_puppy_history,
                runtime_credential_transport=runtime_credential_transport,
                runtime_vertex_project=runtime_vertex_project,
                runtime_vertex_location=runtime_vertex_location,
                data_door_grants=data_door_grants,
                managed_location=location,
                turn_started_at=turn_started_at,
                execution_surface=execution_surface,
                memory_commit_allowed=memory_commit_allowed,
                memory_review_policy=memory_review_policy,
            ):
                if event.kind == "boundary":
                    replay_boundary_crossed = True
                    continue
                if event.kind == "thought":
                    continue
                if event.kind == "source":
                    # Provenance remains replay-safe before a visible answer.
                    yield event
                    continue
                replay_boundary_crossed = True
                yield event
            if index:
                logger.info(
                    "one_text_vertex_failover stage=one_text outcome=success attempts=%s location=%s",
                    index + 1,
                    location,
                )
            return
        except LlmCallsLimitExceededError:
            raise OneTextCallLimitError(CALL_LIMIT_RUN_ERROR.message) from None
        except Exception as error:  # noqa: BLE001 - provider boundary
            status = getattr(error, "code", None)
            status_code = (
                status if isinstance(status, int) and not isinstance(status, bool) else None
            )
            if (
                replay_boundary_crossed
                or index == last_index
                or not is_retryable_vertex_error(error)
            ):
                if index == last_index and index:
                    logger.warning(
                        "one_text_vertex_failover stage=one_text outcome=exhausted attempts=%s status_code=%s error_type=%s",
                        index + 1,
                        status_code,
                        error.__class__.__name__,
                    )
                raise
            logger.warning(
                "one_text_vertex_failover stage=one_text from_location=%s status_code=%s error_type=%s",
                location,
                status_code,
                error.__class__.__name__,
            )


async def stream_one_intro_text_turn(
    *,
    user_id: str,
    message: str,
    screen_context: dict[str, Any] | None,
    runtime_provider: str,
    runtime_model: str,
    runtime_mode: str,
    runtime_credential: str | None,
) -> AsyncGenerator[OneTextStreamEvent, None]:
    """Run One's anonymous informational turn through the semantic ADK head.

    The lower-privilege agent has a navigation-only roster. It deliberately
    carries no consent token, history, or PKM context, so this is not a
    shortcut into unlocked Agent Chat.
    """
    if str(runtime_provider or "").strip().lower() != "gemini":
        raise ValueError("One intro text runtime currently requires the Gemini provider")

    clean_user_id = str(user_id or "").strip() or "anonymous"
    session_service = InMemorySessionService()
    runner = Runner(
        app_name=ONE_APP_NAME,
        agent=build_one_intro_text_agent(
            model=_runtime_model(
                runtime_model=runtime_model,
                runtime_mode=runtime_mode,
                runtime_credential=runtime_credential,
            )
        ),
        session_service=session_service,
    )
    sanitized_context = dict(screen_context or {})
    session = await session_service.create_session(
        app_name=ONE_APP_NAME,
        user_id=clean_user_id,
        session_id=f"intro_{uuid.uuid4().hex}",
        state={
            STATE_USER_ID: clean_user_id,
            STATE_SCREEN: str(sanitized_context.get("screen") or "").strip()[:64],
            STATE_VOICE_CONTEXT: sanitized_context,
        },
    )
    new_message = genai_types.Content(
        role="user",
        parts=[genai_types.Part.from_text(text=str(message or "").strip()[:4000])],
    )
    emitted_directives: set[str] = set()
    step_text = _StepText()
    async with asyncio.timeout(_INTRO_TURN_TIMEOUT_SECONDS):
        async with aclosing(
            runner.run_async(
                user_id=clean_user_id,
                session_id=session.id,
                new_message=new_message,
                run_config=RunConfig(
                    streaming_mode=StreamingMode.SSE,
                    max_llm_calls=_INTRO_MAX_LLM_CALLS,
                    telemetry=private_telemetry(),
                ),
            )
        ) as events:
            async for event in events:
                for directive in _event_directives(event):
                    fingerprint = _directive_fingerprint(directive)
                    if fingerprint in emitted_directives:
                        continue
                    emitted_directives.add(fingerprint)
                    yield OneTextStreamEvent(kind="directive", directive=directive)

                for text_source in _event_sources(event):
                    yield OneTextStreamEvent(kind="source", source=text_source)

                for outcome in _event_specialists(event):
                    yield OneTextStreamEvent(kind="specialist", specialist=outcome)

                text = step_text.take(event)
                if text:
                    yield OneTextStreamEvent(kind="token", text=text)
