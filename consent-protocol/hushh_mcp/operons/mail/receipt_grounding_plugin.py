"""Deterministic money grounding verifier and ADK ReceiptGroundingPlugin.

Verifies model-extracted amounts, ISO-4217 currencies, subtotal/tax/discount arithmetic,
and optional line items strictly against the email's own verbatim source text without ever
inventing or substituting a number. Emits strictly content-free diagnostics.
"""

from __future__ import annotations

import json
import logging
import os
import re
from collections import OrderedDict
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Literal

from google.adk.plugins.base_plugin import BasePlugin

from hushh_mcp.operons.mail.currency import (
    currency_matches_source,
    normalize_currency_code,
)
from hushh_mcp.operons.mail.money_normalizer import (
    DECIMAL_AMOUNT_RE,
    extract_numeric_candidates_from_quote,
    format_canonical_decimal,
    parse_model_amount_value,
)
from hushh_mcp.operons.mail.receipt_jsonld import jsonld_evidence_text
from hushh_mcp.operons.mail.text_hygiene import normalize_clean_text

_logger = logging.getLogger(__name__)

MAX_LINE_ITEMS = 25
_MAX_TRACKED_RUNS = 512
_ARITHMETIC_TOLERANCE = Decimal("0.02")
_LINK_OR_EMAIL_RE = re.compile(r"https?://|www\.|mailto:|@", re.IGNORECASE)

ExtractionTier = Literal["tier0_structured", "tier1_adk_fast", "tier2_adk_deep"]
AmountProvenance = Literal[
    "structured_jsonld",
    "pdf_attachment",
    "email_body",
    "subject",
    "thread",
    "attachment_ocr",
    "docx_attachment",
    "txt_attachment",
]


def amount_source_fields(provenance: AmountProvenance | None) -> dict[str, str | None]:
    """Earlier clients reject the entire page for an unknown provenance enum."""
    if provenance in ("docx_attachment", "txt_attachment"):
        return {"amount_provenance": None, "amount_document_format": provenance.split("_")[0]}
    return {"amount_provenance": provenance}


def grounded_money_enabled() -> bool:
    """Honor the manifest-declared kill switch for model-extracted grounded money."""
    raw = os.getenv("KAI_RECEIPT_GROUNDED_MONEY_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


@dataclass(frozen=True)
class GroundedMoneyOutcome:
    amount_decimal: str | None
    amount: float | None
    currency: str | None
    amount_quote: str | None
    extraction_tier: ExtractionTier
    amount_provenance: AmountProvenance | None
    line_items: tuple[dict[str, Any], ...]
    arithmetic_needs_review: bool
    grounding_rejected_reason: str | None = None


def _norm_ws(value: Any) -> str:
    return normalize_clean_text(value)


def receipt_source_pools(evidence: dict[str, Any]) -> list[tuple[AmountProvenance, str]]:
    pools: list[tuple[AmountProvenance, str]] = []
    # Keep each source independent. A second invoice must never supply
    # the first invoice's currency, payer, or payment confirmation.
    records = evidence.get("structured_jsonld") or []
    structured = [jsonld_evidence_text([record]) for record in records if isinstance(record, dict)]
    for value in structured or [evidence.get("structured_jsonld_text")]:
        if text := _norm_ws(value):
            pools.append(("structured_jsonld", text))
    for value in evidence.get("attachment_ocr_parts") or [evidence.get("attachment_ocr_text")]:
        if text := _norm_ws(value):
            pools.append(("attachment_ocr", text))
    for value in evidence.get("pdf_parts") or [evidence.get("pdf_text")]:
        if text := _norm_ws(value):
            pools.append(("pdf_attachment", text))
    for value in evidence.get("docx_parts") or []:
        if text := _norm_ws(value):
            pools.append(("docx_attachment", text))
    for value in evidence.get("txt_parts") or []:
        if text := _norm_ws(value):
            pools.append(("txt_attachment", text))
    thread_text = _norm_ws(evidence.get("thread_text"))
    if thread_text:
        pools.append(("thread", thread_text))
    # An empty covering email is still distinct from the combined model input.
    email_body = _norm_ws(evidence.get("email_body", evidence.get("body")))
    snippet = _norm_ws(evidence.get("snippet"))
    body_text = " ".join(part for part in (snippet, email_body) if part)
    if body_text:
        pools.append(("email_body", body_text))
    subject = _norm_ws(evidence.get("subject"))
    if subject:
        pools.append(("subject", subject))
    return pools


def _find_quote_provenance(
    quote: str, pools: list[tuple[AmountProvenance, str]]
) -> AmountProvenance | None:
    for provenance, text in pools:
        if quote in text:
            return provenance
    return None


def _verified_quote_decimal(
    raw_quote: Any,
    pools: list[tuple[AmountProvenance, str]],
    currency: str,
) -> Decimal | None:
    if not isinstance(raw_quote, str):
        return None
    quote = _norm_ws(raw_quote)
    if not 1 <= len(quote) <= 240 or _LINK_OR_EMAIL_RE.search(quote):
        return None
    if _find_quote_provenance(quote, pools) is None:
        return None
    nums = extract_numeric_candidates_from_quote(quote, currency=currency)
    return nums[-1] if nums else None


def _check_arithmetic_consistency(
    *,
    total: Decimal,
    currency: str,
    model: dict[str, Any],
    pools: list[tuple[AmountProvenance, str]],
) -> bool:
    """Return True when verified subtotal/tax/discount contradict total (needs_review).

    Never alters or substitutes the verified total.
    """
    subtotal = _verified_quote_decimal(model.get("subtotal_quote"), pools, currency)
    if subtotal is None:
        return False
    tax = _verified_quote_decimal(model.get("tax_quote"), pools, currency)
    discount = _verified_quote_decimal(model.get("discount_quote"), pools, currency)
    if tax is not None and tax > 0 and (discount is None or discount == 0) and total < subtotal:
        return True
    if tax is not None and discount is not None:
        expected = subtotal + tax - discount
        if expected > 0 and total < expected - _ARITHMETIC_TOLERANCE:
            return True
    return False


def validate_line_items(
    raw_items: Any,
    evidence: dict[str, Any],
    currency: str | None,
) -> tuple[dict[str, Any], ...]:
    """Validate optional plain-text line_items grounded in the message's own evidence."""
    if not isinstance(raw_items, list):
        return ()
    combined_text = " ".join(text for _prov, text in receipt_source_pools(evidence))
    combined_lower = combined_text.casefold()
    source_numbers: set[Decimal] = (
        set(extract_numeric_candidates_from_quote(combined_text, currency=currency))
        if combined_text
        else set()
    )
    validated: list[dict[str, Any]] = []
    for entry in raw_items:
        if len(validated) >= MAX_LINE_ITEMS or not isinstance(entry, dict):
            continue
        desc = _norm_ws(entry.get("description"))
        if not 1 <= len(desc) <= 120 or _LINK_OR_EMAIL_RE.search(desc):
            continue
        if combined_lower and desc.casefold() not in combined_lower:
            continue
        raw_qty = entry.get("quantity")
        quantity: int | float | None = None
        if (
            isinstance(raw_qty, (int, float))
            and not isinstance(raw_qty, bool)
            and 0 < raw_qty <= 10_000
        ):
            quantity = int(raw_qty) if float(raw_qty).is_integer() else round(float(raw_qty), 3)
        raw_amt = entry.get("amount_decimal")
        amount_decimal: str | None = None
        if raw_amt is not None:
            parsed = parse_model_amount_value(raw_amt, currency=currency)
            if parsed is not None and parsed in source_numbers:
                formatted = format_canonical_decimal(parsed, currency)
                if formatted and DECIMAL_AMOUNT_RE.fullmatch(formatted):
                    amount_decimal = formatted
        validated.append(
            {
                "description": desc,
                "quantity": quantity,
                "amount_decimal": amount_decimal,
            }
        )
    return tuple(validated)


def _jsonld_fallback_line_items(evidence: dict[str, Any]) -> tuple[dict[str, Any], ...]:
    records = evidence.get("structured_jsonld")
    if not isinstance(records, list):
        return ()
    collected: list[dict[str, Any]] = []
    for record in records:
        if not isinstance(record, dict):
            continue
        for item in record.get("line_items") or []:
            if len(collected) >= MAX_LINE_ITEMS or not isinstance(item, dict):
                continue
            desc = _norm_ws(item.get("description"))
            if not 1 <= len(desc) <= 120 or _LINK_OR_EMAIL_RE.search(desc):
                continue
            amt = item.get("amount_decimal")
            clean_amt = amt if isinstance(amt, str) and DECIMAL_AMOUNT_RE.fullmatch(amt) else None
            qty = item.get("quantity")
            clean_qty = (
                qty
                if isinstance(qty, (int, float)) and not isinstance(qty, bool) and 0 < qty <= 10_000
                else None
            )
            collected.append(
                {"description": desc, "quantity": clean_qty, "amount_decimal": clean_amt}
            )
    return tuple(collected)


def _rejected_money(
    *,
    reason: str,
    model: dict[str, Any],
    evidence: dict[str, Any],
    currency: str | None,
    default_tier: ExtractionTier,
) -> GroundedMoneyOutcome:
    return GroundedMoneyOutcome(
        amount_decimal=None,
        amount=None,
        currency=None,
        amount_quote=None,
        extraction_tier=default_tier,
        amount_provenance=None,
        line_items=validate_line_items(model.get("line_items"), evidence, currency),
        arithmetic_needs_review=False,
        grounding_rejected_reason=reason,
    )


def _validate_money_fields(
    *,
    raw_amount: Any,
    raw_currency: Any,
    raw_quote: Any,
    pools: list[tuple[AmountProvenance, str]],
) -> tuple[tuple[str, Decimal, str, str, AmountProvenance] | None, str | None, str | None]:
    """Validate currency, verbatim quote, Decimal match, and source provenance."""
    currency = normalize_currency_code(raw_currency) if isinstance(raw_currency, str) else None
    if currency is None:
        return None, None, "invalid_currency"
    quote = _norm_ws(raw_quote)
    provenance = (
        _find_quote_provenance(quote, pools)
        if 1 <= len(quote) <= 240 and not _LINK_OR_EMAIL_RE.search(quote)
        else None
    )
    if provenance is None:
        return None, currency, "quote_not_verbatim"
    expected = parse_model_amount_value(raw_amount, currency=currency)
    if expected is None:
        return None, currency, "invalid_amount"
    quote_numbers = extract_numeric_candidates_from_quote(quote, currency=currency)
    if not any(candidate == expected for candidate in quote_numbers):
        return None, currency, "decimal_mismatch"
    # A separate currency header must belong to the attachment that
    # supplied the quoted total, never a price in the covering email.
    for source, text in pools:
        if source == provenance and quote in text:
            currency_ok, currency_reason = currency_matches_source(currency, quote, text)
            if not currency_ok:
                return None, currency, currency_reason or "currency_not_in_source"
    canonical_decimal = format_canonical_decimal(expected, currency)
    if canonical_decimal is None:
        return None, currency, "invalid_amount"
    return (canonical_decimal, expected, currency, quote, provenance), currency, None


def verify_grounded_money(
    model: dict[str, Any],
    evidence: dict[str, Any],
) -> GroundedMoneyOutcome:
    """Deterministically verify model-extracted money fields against message evidence."""
    pools = receipt_source_pools(evidence)
    has_jsonld = bool(evidence.get("structured_jsonld"))
    default_tier: ExtractionTier = "tier0_structured" if has_jsonld else "tier1_adk_fast"
    raw_amount, raw_currency, raw_quote = (
        model.get("amount_value"),
        model.get("currency_code"),
        model.get("amount_quote"),
    )
    if raw_amount is None and raw_quote is None and raw_currency is None:
        line_items = validate_line_items(model.get("line_items"), evidence, None)
        if not line_items and has_jsonld:
            line_items = _jsonld_fallback_line_items(evidence)
        return GroundedMoneyOutcome(
            amount_decimal=None,
            amount=None,
            currency=None,
            amount_quote=None,
            extraction_tier=default_tier,
            amount_provenance=None,
            line_items=line_items,
            arithmetic_needs_review=False,
        )

    verified, parsed_currency, rejected_reason = _validate_money_fields(
        raw_amount=raw_amount,
        raw_currency=raw_currency,
        raw_quote=raw_quote,
        pools=pools,
    )
    if verified is None:
        return _rejected_money(
            reason=rejected_reason or "invalid_amount",
            model=model,
            evidence=evidence,
            currency=parsed_currency,
            default_tier=default_tier,
        )
    canonical_decimal, expected, currency, quote, provenance = verified
    needs_review = _check_arithmetic_consistency(
        total=expected, currency=currency, model=model, pools=pools
    )
    line_items = validate_line_items(model.get("line_items"), evidence, currency)
    if not line_items and has_jsonld:
        line_items = _jsonld_fallback_line_items(evidence)
    tier: ExtractionTier = (
        "tier0_structured" if provenance == "structured_jsonld" else "tier1_adk_fast"
    )
    return GroundedMoneyOutcome(
        amount_decimal=canonical_decimal,
        amount=float(expected),
        currency=currency,
        amount_quote=quote,
        extraction_tier=tier,
        amount_provenance=provenance,
        line_items=line_items,
        arithmetic_needs_review=needs_review,
    )


class ReceiptGroundingPlugin(BasePlugin):
    """ADK plugin observing structured receipt model outputs for content-free grounding metrics."""

    def __init__(self) -> None:
        super().__init__(name="hushh_receipt_grounding")
        self._run_stats: OrderedDict[str, dict[str, Any]] = OrderedDict()

    @staticmethod
    def _run_key(callback_context: Any, state: Any) -> str:
        if state is not None:
            for key in ("_batch_run_key", "_telemetry_run_key"):
                val = state.get(key)
                if isinstance(val, str) and val:
                    return val
        return str(getattr(callback_context, "invocation_id", "") or "default")

    def stats_for(self, run_key: str) -> dict[str, Any]:
        stats = self._run_stats.get(run_key)
        if stats is None:
            return {"checked": 0, "rejected": {}}
        return {"checked": int(stats["checked"]), "rejected": dict(stats["rejected"])}

    def clear(self, run_key: str) -> dict[str, Any] | None:
        return self._run_stats.pop(run_key, None)

    def _ensure_run_stats(self, run_key: str) -> dict[str, Any]:
        stats = self._run_stats.get(run_key)
        if stats is None:
            while len(self._run_stats) >= _MAX_TRACKED_RUNS:
                self._run_stats.popitem(last=False)
            stats = {"checked": 0, "rejected": {}}
            self._run_stats[run_key] = stats
        else:
            self._run_stats.move_to_end(run_key)
        return stats

    async def after_model_callback(self, *, callback_context: Any, llm_response: Any):
        if not grounded_money_enabled():
            return None
        state = getattr(callback_context, "state", None)
        evidences_by_ref = state.get("evidences_by_ref") if state is not None else None
        if not isinstance(evidences_by_ref, dict):
            return None
        content = getattr(llm_response, "content", None)
        parts = getattr(content, "parts", None) or []
        raw_text = "".join(
            part.text
            for part in parts
            if isinstance(getattr(part, "text", None), str) and not getattr(part, "thought", False)
        ).strip()
        if not raw_text:
            return None
        try:
            decoded = json.loads(raw_text)
        except ValueError:
            return None
        entries = decoded.get("results") if isinstance(decoded, dict) else None
        if not isinstance(entries, list):
            return None
        run_key = self._run_key(callback_context, state)
        stats = self._ensure_run_stats(run_key)
        rejected: dict[str, int] = stats["rejected"]
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("is_receipt") is not True:
                continue
            ref = entry.get("email_ref")
            evidence = evidences_by_ref.get(ref) if isinstance(ref, str) else None
            if not isinstance(evidence, dict):
                continue
            stats["checked"] = int(stats["checked"]) + 1
            outcome = verify_grounded_money(entry, evidence)
            if outcome.grounding_rejected_reason:
                reason = outcome.grounding_rejected_reason
                rejected[reason] = int(rejected.get(reason, 0)) + 1
                _logger.info("receipt_grounding_plugin outcome=rejected reason=%s", reason)
        state["grounding_stats"] = {"checked": int(stats["checked"]), "rejected": dict(rejected)}
        return None


__all__ = [
    "AmountProvenance",
    "ExtractionTier",
    "GroundedMoneyOutcome",
    "MAX_LINE_ITEMS",
    "ReceiptGroundingPlugin",
    "grounded_money_enabled",
    "validate_line_items",
    "verify_grounded_money",
]
