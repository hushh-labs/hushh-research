"""Stage-3 ADK batch reconciler operon for cross-email merchant and category consistency.

Receives strictly a PII-stripped batch summary plus transient owner hints
(``owner_category_vocabulary`` and ``owner_merchant_overrides``), runs the
manifest-authored ``agent_email_receipt_reconciler`` ADK ``LlmAgent``, verifies
every returned adjustment against anti-hallucination bounds, and degrades
gracefully to Stage-2 items on timeout or model error.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import uuid
from collections.abc import AsyncGenerator, Callable, Sequence
from dataclasses import dataclass
from typing import Any

from google.adk.agents import BaseAgent, LlmAgent, SequentialAgent
from google.adk.agents.invocation_context import InvocationContext
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App
from google.adk.events import Event, EventActions
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.hushh_adk.events import bounded_adk_events
from hushh_mcp.hushh_adk.manifest import AgentSubagentConfig
from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
from hushh_mcp.hushh_adk.single_turn import _decode
from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.hushh_adk.turn import _close_runner
from hushh_mcp.operons.mail.category_contract import (
    ICON_HINT_SET,
    normalize_dynamic_category,
    normalize_icon_hint,
    validate_owner_category_vocabulary,
    validate_owner_merchant_overrides,
)
from hushh_mcp.operons.mail.receipt_telemetry_plugin import (
    ReceiptTelemetryPlugin,
    ReceiptTelemetryRecord,
    emit_receipt_telemetry,
)
from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model
from hushh_mcp.runtime_providers.gemini_config import (
    build_generate_content_config,
    resolve_fleet_model_name,
    thinking_config_for,
)
from hushh_mcp.runtime_providers.json_schema import bind_validated_output_schema

_logger = logging.getLogger(__name__)
_DEFAULT_RECONCILER_TIMEOUT_SECONDS = 12.0
_PII_TOKEN_RE = re.compile(r"https?://\S+|www\.\S+|\S+@\S+|\b\d{5,}\b", re.IGNORECASE)
_WORD_RE = re.compile(r"[a-z0-9]{3,}", re.IGNORECASE)


def reconciler_enabled() -> bool:
    """Honor manifest-declared kill switch for Stage-3 batch reconciliation."""
    raw = os.getenv("KAI_RECEIPT_RECONCILER_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _clean_short_detail(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = _PII_TOKEN_RE.sub("", value)
    cleaned = " ".join(stripped.replace("\x00", " ").split()).strip()
    return cleaned[:96] if cleaned else None


def build_reconciler_summary(items: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build a strictly PII-stripped batch summary (no bodies, emails, order IDs, or amounts)."""
    summary: list[dict[str, Any]] = []
    for idx, item in enumerate(items):
        ref = str(item.get("_reconcile_ref") or f"r{idx}")
        merchant_name = item.get("merchant_name")
        merchant_domain = item.get("merchant_domain")
        category = item.get("category")
        icon_hint = item.get("icon_hint")
        summary.append(
            {
                "ref": ref,
                "merchant_name": str(merchant_name)[:80]
                if isinstance(merchant_name, str)
                else None,
                "merchant_domain": (
                    str(merchant_domain)[:120] if isinstance(merchant_domain, str) else None
                ),
                "category": str(category)[:40] if isinstance(category, str) else None,
                "icon_hint": (
                    str(icon_hint)
                    if isinstance(icon_hint, str) and icon_hint in ICON_HINT_SET
                    else None
                ),
                "short_detail": _clean_short_detail(item.get("short_detail")),
            }
        )
    return summary


def build_reconciler_prompt(
    summary: Sequence[dict[str, Any]],
    *,
    owner_category_vocabulary: Sequence[str] = (),
    owner_merchant_overrides: Sequence[dict[str, str]] = (),
) -> str:
    """Serialize compact PII-stripped batch summary and transient owner hints for Stage 3."""
    payload: dict[str, Any] = {
        "batch_receipts": list(summary),
        "owner_category_vocabulary": list(owner_category_vocabulary),
        "owner_merchant_overrides": list(owner_merchant_overrides),
    }
    return (
        "Reconcile merchant aliases and dynamic category consistency across the batch below.\n"
        "Never invent a ref or an unrelated merchant outside batch_receipts or "
        "owner_merchant_overrides. Return ONLY valid JSON matching the output schema.\n"
        f"{json.dumps(payload, ensure_ascii=False, separators=(',', ':'))}"
    )


def _allowed_merchant_tokens(
    summary: Sequence[dict[str, Any]],
    owner_merchant_overrides: Sequence[dict[str, str]],
) -> tuple[set[str], set[str]]:
    exact: set[str] = set()
    tokens: set[str] = set()
    for row in summary:
        name = row.get("merchant_name")
        if isinstance(name, str) and name.strip():
            exact.add(name.strip().casefold())
            tokens.update(tok.casefold() for tok in _WORD_RE.findall(name))
        domain = row.get("merchant_domain")
        if isinstance(domain, str) and domain.strip():
            tokens.update(tok.casefold() for tok in _WORD_RE.findall(domain.split(".")[0]))
    for entry in owner_merchant_overrides:
        merchant = entry.get("merchant")
        if isinstance(merchant, str) and merchant.strip():
            exact.add(merchant.strip().casefold())
            tokens.update(tok.casefold() for tok in _WORD_RE.findall(merchant))
    return exact, tokens


def _is_grounded_merchant(
    candidate: str,
    exact_names: set[str],
    allowed_tokens: set[str],
) -> bool:
    cleaned = " ".join(candidate.replace("\x00", " ").split()).strip()
    if not (2 <= len(cleaned) <= 100) or _PII_TOKEN_RE.search(cleaned):
        return False
    folded = cleaned.casefold()
    if folded in exact_names:
        return True
    cand_tokens = [tok.casefold() for tok in _WORD_RE.findall(cleaned)]
    return bool(cand_tokens) and all(tok in allowed_tokens for tok in cand_tokens)


@dataclass(frozen=True)
class ReconcilerOutcome:
    """Validated Stage-3 reconciliation adjustments keyed by opaque batch ref."""

    adjustments: dict[str, dict[str, str]]
    skipped: bool = False
    degraded: bool = False


def validate_reconciler_output(
    raw_payload: Any,
    *,
    summary: Sequence[dict[str, Any]],
    owner_merchant_overrides: Sequence[dict[str, str]] = (),
) -> dict[str, dict[str, str]]:
    """Verify Stage-3 output cannot invent refs, unrelated merchants, or invalid labels."""
    if not isinstance(raw_payload, dict) or not isinstance(raw_payload.get("items"), list):
        return {}
    valid_refs = {str(row["ref"]) for row in summary if isinstance(row.get("ref"), str)}
    exact_names, allowed_tokens = _allowed_merchant_tokens(summary, owner_merchant_overrides)
    verified: dict[str, dict[str, str]] = {}
    for entry in raw_payload["items"]:
        if not isinstance(entry, dict):
            continue
        ref = entry.get("ref")
        if not isinstance(ref, str) or ref not in valid_refs or ref in verified:
            continue
        delta: dict[str, str] = {}
        merchant_raw = entry.get("merchant_name")
        if isinstance(merchant_raw, str) and _is_grounded_merchant(
            merchant_raw, exact_names, allowed_tokens
        ):
            delta["merchant_name"] = " ".join(merchant_raw.split()).strip()
        category_raw = entry.get("category")
        if category_raw is not None:
            normalized_cat = normalize_dynamic_category(category_raw)
            if normalized_cat:
                delta["category"] = normalized_cat
        icon_raw = entry.get("icon_hint")
        if isinstance(icon_raw, str) and icon_raw.strip().lower() in ICON_HINT_SET:
            delta["icon_hint"] = icon_raw.strip().lower()
        if delta:
            verified[ref] = delta
    return verified


def apply_reconciler_adjustments(
    items: list[dict[str, Any]],
    adjustments: dict[str, dict[str, str]],
) -> list[dict[str, Any]]:
    """Apply validated Stage-3 merchant/category/icon adjustments without mutating refs."""
    for idx, item in enumerate(items):
        ref = str(item.get("_reconcile_ref") or f"r{idx}")
        delta = adjustments.get(ref)
        if not delta:
            continue
        if "merchant_name" in delta and item.get("merchant_name"):
            item["merchant_name"] = delta["merchant_name"]
        if "category" in delta:
            item["category"] = delta["category"]
            item["icon_hint"] = normalize_icon_hint(
                delta.get("icon_hint") or item.get("icon_hint"),
                category=delta["category"],
            )
        elif "icon_hint" in delta:
            item["icon_hint"] = delta["icon_hint"]
    return items


class ReceiptFallbackGateAgent(BaseAgent):
    """Stage-2.5 ADK BaseAgent recording deterministic fallback/quarantine telemetry."""

    async def _run_async_impl(self, ctx: InvocationContext) -> AsyncGenerator[Event, None]:
        preparse_stats = ctx.session.state.get("preparse_stats")
        candidate_count = (
            int(preparse_stats.get("candidate_count", 0)) if isinstance(preparse_stats, dict) else 0
        )
        yield Event(
            invocation_id=ctx.invocation_id,
            author=self.name,
            actions=EventActions(
                state_delta={
                    "fallback_gate_stats": {
                        "candidate_count": candidate_count,
                        "checked": True,
                    }
                }
            ),
        )


def _should_skip_reconciler(
    summary: Sequence[dict[str, Any]],
    vocab: Sequence[str],
    overrides: Sequence[dict[str, str]],
) -> bool:
    if not reconciler_enabled() or not summary:
        return True
    if vocab or overrides:
        return False
    if len(summary) < 2:
        return True
    # Skip when every item already shares one identical merchant, domain, and specific category.
    signatures = {
        (
            str(row.get("merchant_name") or "").strip().casefold(),
            str(row.get("merchant_domain") or "").strip().casefold(),
            str(row.get("category") or "").strip().casefold(),
        )
        for row in summary
    }
    if len(signatures) == 1:
        merchant, _domain, category = next(iter(signatures))
        has_details = any(bool(row.get("short_detail")) for row in summary)
        if merchant and ((category and category != "uncategorized") or not has_details):
            return True
    return False


def _build_reconciler_app(
    *,
    gene: AgentSubagentConfig,
    output_schema: Any,
    model: Any | None = None,
) -> App:
    configured_model = resolve_fleet_model_name(gene.model.name)
    resolved_model = (
        build_managed_regional_gemini_adk_model(configured_model) if model is None else model
    )
    model_name = (
        resolved_model
        if isinstance(resolved_model, str)
        else str(getattr(resolved_model, "model", "") or configured_model)
    )
    gen_config = build_generate_content_config(
        types,
        model_name,
        response_mime_type="application/json",
        automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
        max_output_tokens=gene.performance.max_output_tokens,
        thinking_config=thinking_config_for(model_name, gene.model.thinking_level, types),
    )
    agent = LlmAgent(
        name="receipt_batch_reconciler",
        description=gene.description,
        instruction=str(gene.system_instruction or "").strip(),
        model=resolved_model,
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        tools=[],
        output_schema=output_schema,
        generate_content_config=gen_config,
    )
    return App(
        name="hushh_receipt_reconciler",
        root_agent=SequentialAgent(name="receipt_reconciler_pipeline", sub_agents=[agent]),
        plugins=[
            ReceiptTelemetryPlugin(stage="reconcile", default_cache_mode="implicit_only"),
            *product_activity_plugins("agent_email"),
        ],
    )


async def _run_reconciler_llm(
    *,
    gene: AgentSubagentConfig,
    output_schema: Any,
    prompt: str,
    user_id: str,
    consent_token: str,
    timeout_seconds: float,
    model: Any | None = None,
) -> dict[str, Any]:
    session_service = InMemorySessionService()
    app = _build_reconciler_app(gene=gene, output_schema=output_schema, model=model)
    runner = Runner(app=app, session_service=session_service)
    session_id = f"receipt-reconcile-{uuid.uuid4().hex}"
    await session_service.create_session(
        app_name=app.name,
        user_id=user_id,
        session_id=session_id,
        state={"_telemetry_run_key": session_id},
    )
    raw_chunks: list[str] = []
    try:
        with (
            HushhContext(user_id=user_id, consent_token=consent_token),
            bind_validated_output_schema(output_schema),
        ):
            events = runner.run_async(
                user_id=user_id,
                session_id=session_id,
                new_message=types.Content(role="user", parts=[types.Part.from_text(text=prompt)]),
                run_config=RunConfig(
                    max_llm_calls=1,
                    streaming_mode=StreamingMode.NONE,
                    telemetry=private_telemetry(),
                ),
            )
            async with asyncio.timeout(timeout_seconds):
                async for event in bounded_adk_events(
                    events,
                    first_event_timeout_s=timeout_seconds,
                    between_event_timeout_s=timeout_seconds,
                    total_timeout_s=timeout_seconds,
                ):
                    content = getattr(event, "content", None)
                    for part in getattr(content, "parts", None) or ():
                        text = getattr(part, "text", None)
                        if isinstance(text, str) and text and not getattr(part, "thought", False):
                            raw_chunks.append(text)
    finally:
        await session_service.delete_session(
            app_name=app.name, user_id=user_id, session_id=session_id
        )
        await _close_runner(runner)
    return _decode("".join(raw_chunks), output_schema)


async def reconcile_receipt_batch(
    items: list[dict[str, Any]],
    *,
    user_id: str,
    consent_token: str,
    gene_loader: Callable[[], AgentSubagentConfig],
    output_schema: dict[str, Any],
    owner_category_vocabulary: Sequence[str] = (),
    owner_merchant_overrides: Sequence[dict[str, str]] = (),
    timeout_seconds: float = _DEFAULT_RECONCILER_TIMEOUT_SECONDS,
    model: Any | None = None,
) -> ReconcilerOutcome:
    """Run Stage-3 ADK reconciliation on accepted batch items with graceful degradation."""
    clean_vocab = validate_owner_category_vocabulary(list(owner_category_vocabulary))
    clean_overrides = validate_owner_merchant_overrides(list(owner_merchant_overrides))
    summary = build_reconciler_summary(items)
    if _should_skip_reconciler(summary, clean_vocab, clean_overrides):
        emit_receipt_telemetry(
            ReceiptTelemetryRecord(stage="reconcile", reconciler_skipped=True, cache_mode="off")
        )
        return ReconcilerOutcome(adjustments={}, skipped=True, degraded=False)
    prompt = build_reconciler_prompt(
        summary,
        owner_category_vocabulary=clean_vocab,
        owner_merchant_overrides=clean_overrides,
    )
    try:
        gene = gene_loader()
        decoded = await _run_reconciler_llm(
            gene=gene,
            output_schema=output_schema,
            prompt=prompt,
            user_id=user_id,
            consent_token=consent_token,
            timeout_seconds=timeout_seconds,
            model=model,
        )
    except Exception:
        _logger.info("live_receipt_reconciler_degraded count=%d", len(summary))
        return ReconcilerOutcome(adjustments={}, skipped=False, degraded=True)
    adjustments = validate_reconciler_output(
        decoded, summary=summary, owner_merchant_overrides=clean_overrides
    )
    apply_reconciler_adjustments(items, adjustments)
    return ReconcilerOutcome(adjustments=adjustments, skipped=False, degraded=False)


__all__ = [
    "ReceiptFallbackGateAgent",
    "ReconcilerOutcome",
    "apply_reconciler_adjustments",
    "build_reconciler_prompt",
    "build_reconciler_summary",
    "reconcile_receipt_batch",
    "reconciler_enabled",
    "validate_reconciler_output",
]
