"""Validate receipt settlement evidence without inferring who paid from an amount."""

from __future__ import annotations

import re
from typing import Any

from hushh_mcp.operons.mail.receipt_grounding_plugin import receipt_source_pools
from hushh_mcp.operons.mail.text_hygiene import normalize_clean_text
from hushh_mcp.services.calendar_email_followup_relevance import quoted_or_signature_regions

# Explicit test declarations only. Merchant, value, sender, recurrence and isolated
# words such as "test" are deliberately not admission signals.
_TEST_SUBJECT = re.compile(r"^\s*\[mail\s+uat(?:\s+[^\]]{1,48})?\]", re.I)
_TEST_DOCUMENT = re.compile(
    r"\bfictional\s+uat\s+fixture\b|\bprofile test\s*\([^()\n]{0,72}\bmail (?:path|check)\s*\)",
    re.I,
)


def is_test_document(subject: str, body: str) -> bool:
    return bool(_TEST_SUBJECT.search(subject) or _TEST_DOCUMENT.search(body))


def current_receipt_text(body: str) -> str:
    """Keep the current author's text. Prior payments are their own events."""
    parts = []
    start = 0
    for left, right in quoted_or_signature_regions(body):
        parts.append(body[start:left])
        start = right
    parts.append(body[start:])
    return "\n".join(parts)


def owner_settlement(
    model: dict[str, Any],
    evidence: dict[str, Any],
    *,
    status: str | None,
    amount_quote: Any,
    provenance: str | None,
    needs_review: bool,
) -> str | None:
    """Accept only the agent's explicit, independently quoted payer and outcome."""
    if status not in ("paid", "refunded") or model.get("status") != status:
        return None
    if model.get("payer_role") != "owner_payer" or needs_review:
        return None
    payer = normalize_clean_text(model.get("payer_evidence"))
    outcome = normalize_clean_text(model.get("status_evidence"))
    if not 3 <= len(payer) <= 240 or not 3 <= len(outcome) <= 240:
        return None

    # The full model input can contain a clipped email, its snippet, multiple
    # attachments, and quoted history. Require one document for all three facts.
    body = evidence.get("email_body")
    current = current_receipt_text(body) if body else evidence.get("snippet")
    sources = receipt_source_pools(
        {**evidence, "body": "", "email_body": current, "snippet": "", "thread_text": ""}
    )
    amount = normalize_clean_text(amount_quote)
    decision = None
    for kind, source in sources:
        if payer in source and outcome in source:
            if kind == provenance and 1 <= len(amount) <= 240 and amount in source:
                return status
            decision = f"{status}_unpriced"
    return decision
