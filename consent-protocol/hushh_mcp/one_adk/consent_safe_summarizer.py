"""Consent-safe, fail-closed ADK 2.15 event summarizer for One Chat compaction.

ADK 2.15's default ``LlmEventSummarizer`` persists unredacted tool payloads and
agent turns directly into durable session history, which can leak revoked
``tagged_bundles``, expired consent answers, private account/portfolio reads,
payment card numbers, or Plaid tokens.

``ConsentSafeEventSummarizer`` subclasses ADK's ``BaseEventsSummarizer`` and
applies a strict four-stage fail-closed pre-summarization scrub BEFORE any
LLM summarization call (and scrubs the output a second time before persistence):

1. Drop events tied to revoked ``tagged_bundles``, expired consent grants,
   private account/portfolio turns, or ``BEGIN SHARED-...`` fenced blocks.
2. Strip PAN, CVV/CVC, PIN, bank account/routing numbers, Plaid tokens, bearer
   tokens, and secret JSON fields.
3. Compact settled A2UI / Morphy-One JSON payloads to a 1-line receipt.
4. Preserve exact ``observation_date`` / ``as_of`` timestamps and currency
   codes without ever mixing currencies.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable, Iterable, Mapping
from datetime import date
from typing import Any

from google.adk.apps.base_events_summarizer import BaseEventsSummarizer
from google.adk.events.event import Event
from google.adk.events.event_actions import EventActions, EventCompaction
from google.adk.models.llm_request import LlmRequest
from google.adk.utils.context_utils import Aclosing
from google.genai import types as genai_types

from hushh_mcp.one_adk.account_context_contract import (
    PRIVATE_ACCOUNT_ANSWER,
    STATE_ACCOUNT_CONTEXT_PRIVATE,
)
from hushh_mcp.one_adk.consent_redaction import (
    CONSENT_ACCESS_ENDED_PREFIX,
    CONSENT_INVOCATIONS_PREFIX,
)
from hushh_mcp.one_adk.portfolio_context_contract import (
    PRIVATE_PORTFOLIO_ANSWER,
    STATE_PORTFOLIO_CONTEXT_PRIVATE,
)
from hushh_mcp.one_adk.receipt_client_tools import (
    PRIVATE_DEVICE_READ_TOOLS,
    PRIVATE_RECEIPT_ANSWER,
    STATE_RECEIPT_PRIVATE,
)

PRIVATE_FINANCE_POD_READ_TOOLS = frozenset(
    {
        "read_portfolio_snapshot",
        "read_plaid_financial_posture",
        "run_portfolio_optimizer",
        "get_weekly_money_flywheel",
    }
)
_ALL_PRIVATE_FINANCE_OR_DEVICE_TOOLS = PRIVATE_DEVICE_READ_TOOLS | PRIVATE_FINANCE_POD_READ_TOOLS
_PRIVATE_INVOCATION_STATE_KEYS = frozenset(
    {
        STATE_ACCOUNT_CONTEXT_PRIVATE,
        STATE_PORTFOLIO_CONTEXT_PRIVATE,
        STATE_RECEIPT_PRIVATE,
        "hussh:account_private_invocations",
        "hussh:portfolio_private_invocations",
    }
)

logger = logging.getLogger(__name__)

DEFAULT_MAX_OUTPUT_TOKENS = 768
MAX_SCRUBBED_HISTORY_CHARS = 18_000
MAX_PART_CHARS = 1_200

_SHARED_FENCE_RE = re.compile(r"BEGIN SHARED-[0-9a-f]{12}.*?END SHARED-[0-9a-f]{12}", re.DOTALL)
_BEARER_OR_JWT_RE = re.compile(
    r"(?:Bearer\s+[A-Za-z0-9._\-]{12,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{6,})"
)
_PLAID_TOKEN_RE = re.compile(
    r"\b(?:access|public|link|processor)-(?:sandbox|development|production)-[A-Za-z0-9\-]{8,}\b"
)
_API_KEY_RE = re.compile(r"\b(?:sk-[A-Za-z0-9_\-]{16,}|AIza[0-9A-Za-z_\-]{20,})\b")
# Payment card PAN (13-19 digits, optionally grouped by space or hyphen) and
# standalone 8-17 digit bank/account/routing identifiers, contiguous or split
# by single spaces/hyphens. Slash and dot are matched only as the 8-digit 4+4
# and 4+2+2 groupings, so an amount such as 1234567.89 is not an identifier.
# Real hyphenated ISO dates are let through by _redact_account_digits.
#
# A run of calendar years ("2025-2026", "2024 2025 2026", "500 2020-2024") has the
# shape of a grouped identifier, so both patterns try it first and it is kept. It
# must stand alone: "2025-2026 1234" and "2025-2026/5678" are still identifiers.
_YEAR_RUN = r"(?P<years>(?:\d{1,3} )?(?:19|20)\d{2}(?:[ /-](?:19|20)\d{2})+(?![./-]?\d| \d{4}| \d{1,3}[ /-]\d))"
_PAN_RE = re.compile(rf"(?<!\d)(?:{_YEAR_RUN}|(?:\d[ -]?){{13,19}})(?!\d)")
_LONG_ACCOUNT_DIGITS_RE = re.compile(
    rf"(?<!\d)(?:{_YEAR_RUN}|\d(?:[ -]?\d){{7,16}}|\d{{4}}[./]\d{{2}}[./]?\d{{2}})(?!\d)"
)


def _is_calendar_date(text: str) -> bool:
    """A hyphenated YYYY-MM-DD the calendar has, so not 2026-02-29 or 2026-04-31."""
    # fromisoformat alone would also accept a bare YYYYMMDD.
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return False
    try:
        date.fromisoformat(text)
    except ValueError:
        return False
    return True


def _redact_account_digits(text: str) -> str:
    """Redact account-like runs, keeping real dates and runs of years.

    A match can run on past a date and take the first digits of what follows
    ("2026-12-30 1234" out of "2026-12-30 1234/5678"). So after a kept date the
    search resumes in the full text right behind it, not in the match's remainder.
    """
    kept: list[str] = []
    position = 0
    while match := _LONG_ACCOUNT_DIGITS_RE.search(text, position):
        start, end = match.span()
        date_end = start + 10
        if match["years"]:
            kept.append(text[position:end])
        elif (
            _is_calendar_date(text[start:date_end]) and not text[date_end : date_end + 1].isdigit()
        ):
            end = date_end
            kept.append(text[position:end])
        else:
            kept += (text[position:start], "[REDACTED_ACCOUNT]")
        position = end
    return "".join(kept) + text[position:]


_LABELED_SECRET_RE = re.compile(
    r"(?i)\b(cvv|cvc|cid|security\s*code|pin|passphrase|vault[_\s-]*key|password|"
    r"consent[_\s-]*token|access[_\s-]*token|routing[_\s-]*number|account[_\s-]*number|"
    r"card[_\s-]*number|pan|ssn|tax[_\s-]*id)\b\s*[:=]\s*[\"']?[^\s,;\"'\]\}]+[\"']?"
)
_OBSERVATION_DATE_RE = re.compile(
    r"\b(?:observation_date|as_of|quoted_at)\b[\"']?\s*[:=]\s*[\"']?"
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9:\.+Z\-]+)?)"
)
_CURRENCY_RE = re.compile(r"\b(USD|INR|EUR|GBP|CAD|AUD|JPY|CHF|SGD)\b")

_SENSITIVE_FIELD_KEYS = frozenset(
    {
        "pan",
        "card_number",
        "cardnumber",
        "cvv",
        "cvc",
        "pin",
        "passphrase",
        "vault_key",
        "password",
        "secret",
        "access_token",
        "refresh_token",
        "consent_token",
        "plaid_access_token",
        "routing_number",
        "account_number",
        "iban",
        "ssn",
        "tax_id",
        "authorization",
    }
)
_A2UI_TOOL_NAMES = frozenset(
    {
        "send_a2ui_json_to_client",
        "show_portfolio_card",
        "show_portfolio_upload",
        "show_market_gainers",
        "show_stock_preview",
    }
)

_COMPACTION_PROMPT_TEMPLATE = (
    "Summarize the scrubbed conversation segment below into a concise factual digest.\n"
    "STRICT RULES:\n"
    "1. Preserve the user's primary language.\n"
    "2. Preserve exact tool names called, exact observation_date/as_of timestamps, "
    "and exact currency codes (never convert or mix currencies such as USD and INR).\n"
    "3. Never include card numbers, CVV, PINs, account/routing numbers, tokens, "
    "passwords, or revoked third-party data.\n"
    "4. Keep settled visual UI cards as compact 1-line receipts only.\n\n"
    "{conversation_history}"
)


def scrub_sensitive_text(text: str) -> str:
    """Redact payment/account secrets, tokens, and fenced shared blocks fail-closed."""
    if not text:
        return ""
    cleaned = _SHARED_FENCE_RE.sub("[REDACTED_SHARED_CONSENT]", text)
    cleaned = _PLAID_TOKEN_RE.sub("[REDACTED_PLAID_TOKEN]", cleaned)
    cleaned = _BEARER_OR_JWT_RE.sub("[REDACTED_TOKEN]", cleaned)
    cleaned = _API_KEY_RE.sub("[REDACTED_KEY]", cleaned)
    cleaned = _LABELED_SECRET_RE.sub(lambda m: f"{m.group(1)}=[REDACTED]", cleaned)
    cleaned = _PAN_RE.sub(lambda m: m["years"] or "[REDACTED_CARD_OR_ACCOUNT]", cleaned)
    cleaned = _redact_account_digits(cleaned)
    return cleaned


def _scrub_mapping(value: Any, *, depth: int = 0) -> Any:
    if depth > 4:
        return "[truncated]"
    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for raw_key, item in list(value.items())[:24]:
            key = str(raw_key)
            if key.lower().strip() in _SENSITIVE_FIELD_KEYS:
                sanitized[key] = "[REDACTED]"
            else:
                sanitized[key] = _scrub_mapping(item, depth=depth + 1)
        return sanitized
    if isinstance(value, list):
        return [_scrub_mapping(item, depth=depth + 1) for item in value[:12]]
    if isinstance(value, str):
        return scrub_sensitive_text(value)[:300]
    return value


def _compact_a2ui_receipt(tool_name: str, payload: Any) -> str | None:
    """Collapse settled A2UI / Morphy-One JSON payloads into a 1-line receipt."""
    is_a2ui_tool = tool_name in _A2UI_TOOL_NAMES
    is_a2ui_payload = isinstance(payload, Mapping) and (
        "surfaceId" in payload
        or "surface_id" in payload
        or "a2ui_surfaces" in payload
        or (isinstance(payload.get("components"), list) and "root" in payload)
    )
    if not is_a2ui_tool and not is_a2ui_payload:
        return None
    surface_id = ""
    component = ""
    if isinstance(payload, Mapping):
        surface_id = str(
            payload.get("surfaceId") or payload.get("surface_id") or payload.get("kind") or ""
        ).strip()[:64]
        components = payload.get("components")
        if isinstance(components, list) and components and isinstance(components[0], Mapping):
            comp_map = components[0].get("component")
            if isinstance(comp_map, Mapping) and comp_map:
                component = str(next(iter(comp_map.keys())))[:48]
    bits = [f"tool={tool_name or 'a2ui'}"]
    if surface_id:
        bits.append(f"surface={surface_id}")
    if component:
        bits.append(f"component={component}")
    return f"[A2UI receipt: {' '.join(bits)}]"


def _collect_revoked_invocations(
    events: Iterable[Event],
    *,
    extra_revoked: Iterable[str] | None = None,
) -> set[str]:
    """Identify every invocation_id linked to revoked/ended consent or private reads."""
    revoked: set[str] = {str(inv).strip() for inv in (extra_revoked or ()) if str(inv).strip()}
    bundle_invocations: dict[str, set[str]] = {}
    ended_bundles: set[str] = set()

    for event in events:
        inv_id = str(getattr(event, "invocation_id", "") or "").strip()
        actions = getattr(event, "actions", None)
        state_delta = getattr(actions, "state_delta", None)
        if isinstance(state_delta, Mapping):
            for key, value in state_delta.items():
                if not isinstance(key, str):
                    continue
                if key.startswith(CONSENT_ACCESS_ENDED_PREFIX) and value:
                    ended_bundles.add(key[len(CONSENT_ACCESS_ENDED_PREFIX) :].lower())
                elif key.startswith(CONSENT_INVOCATIONS_PREFIX) and isinstance(value, list):
                    bundle_id = key[len(CONSENT_INVOCATIONS_PREFIX) :].lower()
                    bucket = bundle_invocations.setdefault(bundle_id, set())
                    for item in value:
                        clean = str(item or "").strip()
                        if clean:
                            bucket.add(clean)
                elif key in _PRIVATE_INVOCATION_STATE_KEYS and isinstance(value, list):
                    for item in value:
                        clean = str(item or "").strip()
                        if clean:
                            revoked.add(clean)
        content = getattr(event, "content", None)
        parts = getattr(content, "parts", None) or []
        for part in parts:
            fn_call = getattr(part, "function_call", None)
            fn_resp = getattr(part, "function_response", None)
            if (
                fn_call is not None
                and str(getattr(fn_call, "name", "") or "") in _ALL_PRIVATE_FINANCE_OR_DEVICE_TOOLS
            ) or (
                fn_resp is not None
                and str(getattr(fn_resp, "name", "") or "") in _ALL_PRIVATE_FINANCE_OR_DEVICE_TOOLS
            ):
                if inv_id:
                    revoked.add(inv_id)
                continue
            txt = getattr(part, "text", None)
            if isinstance(txt, str) and (
                "BEGIN SHARED-" in txt
                or txt.strip()
                in {PRIVATE_ACCOUNT_ANSWER, PRIVATE_PORTFOLIO_ANSWER, PRIVATE_RECEIPT_ANSWER}
            ):
                if inv_id:
                    revoked.add(inv_id)

    for bundle_id in ended_bundles:
        revoked.update(bundle_invocations.get(bundle_id, ()))
    return revoked


def scrub_events_for_compaction(
    events: list[Event],
    *,
    revoked_invocations: Iterable[str] | None = None,
    revoked_bundle_ids: Iterable[str] | None = None,
) -> tuple[list[str], set[str], set[str]]:
    """Apply the 4-stage fail-closed pre-summarization filter to ADK events.

    Returns ``(scrubbed_lines, observation_dates, currencies)``.
    """
    extra_revoked = set(revoked_invocations or ())
    ended_bundle_set = {
        str(b).strip().lower() for b in (revoked_bundle_ids or ()) if str(b).strip()
    }

    # Map explicit revoked_bundle_ids to invocations recorded in state deltas.
    if ended_bundle_set:
        for event in events:
            actions = getattr(event, "actions", None)
            state_delta = getattr(actions, "state_delta", None)
            if not isinstance(state_delta, Mapping):
                continue
            for key, value in state_delta.items():
                if not isinstance(key, str) or not key.startswith(CONSENT_INVOCATIONS_PREFIX):
                    continue
                bundle_id = key[len(CONSENT_INVOCATIONS_PREFIX) :].lower()
                if bundle_id in ended_bundle_set and isinstance(value, list):
                    for item in value:
                        clean = str(item or "").strip()
                        if clean:
                            extra_revoked.add(clean)

    dropped_invocations = _collect_revoked_invocations(events, extra_revoked=extra_revoked)
    lines: list[str] = []
    observation_dates: set[str] = set()
    currencies: set[str] = set()
    used_chars = 0

    for event in events:
        inv_id = str(getattr(event, "invocation_id", "") or "").strip()
        if inv_id and inv_id in dropped_invocations:
            continue
        content = getattr(event, "content", None)
        parts = getattr(content, "parts", None) or []
        if not parts:
            continue
        author = str(getattr(event, "author", None) or getattr(content, "role", None) or "unknown")
        part_summaries: list[str] = []
        skip_event = False
        for part in parts:
            if getattr(part, "thought", False):
                continue
            text = getattr(part, "text", None)
            if isinstance(text, str) and text.strip():
                if "BEGIN SHARED-" in text:
                    skip_event = True
                    break
                if text.strip() in {PRIVATE_ACCOUNT_ANSWER, PRIVATE_PORTFOLIO_ANSWER}:
                    skip_event = True
                    break
                # Detect raw A2UI JSON pasted as text.
                stripped = text.strip()
                if stripped.startswith("{") and '"surfaceId"' in stripped:
                    try:
                        parsed = json.loads(stripped)
                    except Exception:
                        parsed = None
                    receipt = _compact_a2ui_receipt("a2ui_json", parsed)
                    if receipt:
                        part_summaries.append(receipt)
                        continue
                scrubbed = scrub_sensitive_text(stripped)[:MAX_PART_CHARS]
                observation_dates.update(_OBSERVATION_DATE_RE.findall(scrubbed))
                currencies.update(_CURRENCY_RE.findall(scrubbed))
                part_summaries.append(scrubbed)
                continue

            fn_call = getattr(part, "function_call", None)
            if fn_call is not None:
                tool_name = str(getattr(fn_call, "name", "") or "tool")
                args = getattr(fn_call, "args", None)
                receipt = _compact_a2ui_receipt(tool_name, args)
                if receipt:
                    part_summaries.append(receipt)
                else:
                    safe_args = _scrub_mapping(args) if isinstance(args, Mapping) else {}
                    rendered = json.dumps(safe_args, sort_keys=True, default=str)[:400]
                    part_summaries.append(f"called {tool_name}({rendered})")
                continue

            fn_resp = getattr(part, "function_response", None)
            if fn_resp is not None:
                tool_name = str(getattr(fn_resp, "name", "") or "tool")
                response = getattr(fn_resp, "response", None)
                if isinstance(response, Mapping):
                    bundle_id = str(
                        response.get("bundle_id") or response.get("bundleId") or ""
                    ).lower()
                    if bundle_id and bundle_id in ended_bundle_set:
                        skip_event = True
                        break
                receipt = _compact_a2ui_receipt(tool_name, response)
                if receipt:
                    part_summaries.append(receipt)
                else:
                    safe_resp = _scrub_mapping(response)
                    rendered = scrub_sensitive_text(
                        json.dumps(safe_resp, sort_keys=True, default=str)
                    )[:MAX_PART_CHARS]
                    observation_dates.update(_OBSERVATION_DATE_RE.findall(rendered))
                    currencies.update(_CURRENCY_RE.findall(rendered))
                    part_summaries.append(f"{tool_name} returned {rendered}")

        if skip_event or not part_summaries:
            continue
        line = f"{author}: {' | '.join(part_summaries)}"
        if used_chars + len(line) + 1 > MAX_SCRUBBED_HISTORY_CHARS:
            break
        lines.append(line)
        used_chars += len(line) + 1

    return lines, observation_dates, currencies


def _build_deterministic_digest(
    lines: list[str],
    observation_dates: set[str],
    currencies: set[str],
    *,
    max_chars: int,
) -> str:
    header_parts = ["Consent-safe compacted thread digest (reference data only):"]
    if observation_dates:
        header_parts.append(f"observation_dates={','.join(sorted(observation_dates)[:4])}")
    if currencies:
        header_parts.append(f"currencies={','.join(sorted(currencies))} (never mix)")
    header = " | ".join(header_parts)
    budget = max(256, max_chars - len(header) - 24)
    kept: list[str] = []
    used = 0
    for line in reversed(lines):
        compact = " ".join(line.split())[:280]
        bullet = f"- {compact}"
        if used + len(bullet) + 1 > budget:
            break
        kept.append(bullet)
        used += len(bullet) + 1
    kept.reverse()
    return scrub_sensitive_text("\n".join([header, *kept]))


class ConsentSafeEventSummarizer(BaseEventsSummarizer):
    """Fail-closed ADK 2.15 event summarizer enforcing consent & PII hygiene."""

    def __init__(
        self,
        *,
        model: Any | None = None,
        max_output_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS,
        revoked_invocations_provider: Callable[[], Iterable[str]] | None = None,
        revoked_bundles_provider: Callable[[], Iterable[str]] | None = None,
    ) -> None:
        self._llm = model
        self._max_output_tokens = max(128, int(max_output_tokens))
        self._revoked_invocations_provider = revoked_invocations_provider
        self._revoked_bundles_provider = revoked_bundles_provider

    async def maybe_summarize_events(
        self,
        *,
        events: list[Event],
    ) -> Event | None:
        if not events:
            return None

        revoked_inv = (
            self._revoked_invocations_provider()
            if callable(self._revoked_invocations_provider)
            else None
        )
        revoked_bundles = (
            self._revoked_bundles_provider() if callable(self._revoked_bundles_provider) else None
        )
        lines, observation_dates, currencies = scrub_events_for_compaction(
            events,
            revoked_invocations=revoked_inv,
            revoked_bundle_ids=revoked_bundles,
        )
        if not lines:
            return None

        summary_text: str | None = None
        summary_usage_metadata: Any = None
        if self._llm is not None and hasattr(self._llm, "generate_content_async"):
            prompt = _COMPACTION_PROMPT_TEMPLATE.format(conversation_history="\n".join(lines))
            llm_request = LlmRequest(
                model=getattr(self._llm, "model", None),
                contents=[genai_types.Content(role="user", parts=[genai_types.Part(text=prompt)])],
                config=genai_types.GenerateContentConfig(
                    max_output_tokens=self._max_output_tokens,
                    temperature=0.0,
                ),
            )
            try:
                async with Aclosing(
                    self._llm.generate_content_async(llm_request, stream=False)
                ) as agen:
                    async for llm_response in agen:
                        content = getattr(llm_response, "content", None)
                        parts = getattr(content, "parts", None) or []
                        texts = [
                            str(getattr(p, "text", "") or "").strip()
                            for p in parts
                            if getattr(p, "text", None) and not getattr(p, "thought", False)
                        ]
                        if texts:
                            # Second-pass defense-in-depth scrub on LLM summary output.
                            summary_text = scrub_sensitive_text("\n".join(texts))
                            summary_usage_metadata = getattr(llm_response, "usage_metadata", None)
                            break
            except Exception as exc:  # noqa: BLE001 - fall back deterministically
                logger.warning(
                    "one.compaction.llm_fallback error=%s",
                    type(exc).__name__,
                )

        if not summary_text:
            summary_text = _build_deterministic_digest(
                lines,
                observation_dates,
                currencies,
                max_chars=self._max_output_tokens * 4,
            )

        compaction = EventCompaction(
            start_timestamp=events[0].timestamp,
            end_timestamp=events[-1].timestamp,
            compacted_content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text=summary_text)],
            ),
        )
        return Event(
            author="user",
            actions=EventActions(compaction=compaction),
            invocation_id=Event.new_id(),
            usage_metadata=summary_usage_metadata,
        )


__all__ = [
    "ConsentSafeEventSummarizer",
    "DEFAULT_MAX_OUTPUT_TOKENS",
    "scrub_events_for_compaction",
    "scrub_sensitive_text",
]
