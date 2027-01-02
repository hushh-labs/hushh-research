"""Manifest-owned ADK genes used by the Email specialist.

The Gmail service owns transport and confirmation boundaries.  This module owns
the small, schema-constrained model calls that support those boundaries so
email workflows do not grow a second provider configuration path.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError

from hushh_mcp.hushh_adk.manifest import AgentSubagentConfig, ManifestLoader
from hushh_mcp.hushh_adk.single_turn import FREE_JSON, build_single_turn_agent, run_single_turn
from hushh_mcp.runtime_providers.vertex_failover import is_retryable_vertex_error

_MANIFEST_PATH = Path(__file__).with_name("agent.yaml")
logger = logging.getLogger(__name__)


def _is_retryable_email_gene_error(error: Exception) -> bool:
    """Return whether a side-effect-free Email gene can be replayed once."""

    if is_retryable_vertex_error(error) or isinstance(error, TimeoutError):
        return True
    current: BaseException | None = error
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        # The shared ADK runner preserves the underlying timeout as the cause
        # of SpecialistAdkTurnError. Email genes have no tools, so one replay
        # after that cancellation is safe.
        if isinstance(current, TimeoutError):
            return True
        if isinstance(current, (json.JSONDecodeError, ValidationError)):
            return True
        if isinstance(current, ValueError) and str(current) in {
            "single-turn agent returned an empty response",
            "single-turn agent returned invalid JSON",
            "single-turn agent returned a non-object response",
            "single-turn response does not match output schema",
        }:
            return True
        current = current.__cause__ or current.__context__
    return False


EMAIL_DRAFT_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "to": {"type": "ARRAY", "items": {"type": "STRING"}},
        "cc": {"type": "ARRAY", "items": {"type": "STRING"}},
        "bcc": {"type": "ARRAY", "items": {"type": "STRING"}},
        "subject": {"type": "STRING"},
        "body": {"type": "STRING"},
        "missing_details": {"type": "ARRAY", "items": {"type": "STRING"}},
        # Optional: which field a missing address belongs in, so a question goes once it is answered.
        "missing_recipients": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "field": {"type": "STRING", "enum": ["to", "cc", "bcc"]},
                    "name": {"type": "STRING"},
                    "question": {"type": "STRING"},
                },
                "required": ["field", "name", "question"],
            },
        },
    },
    "required": ["to", "cc", "bcc", "subject", "body", "missing_details"],
}

EMAIL_RECEIPT_MEMORY_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "readable_summary": {
            "type": "OBJECT",
            "properties": {
                "text": {"type": "STRING"},
                "highlights": {"type": "ARRAY", "items": {"type": "STRING"}},
            },
            "required": ["text", "highlights"],
        },
        "signal_language": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "signal_id": {"type": "STRING"},
                    "human_label": {"type": "STRING"},
                    "rationale": {"type": "STRING"},
                },
                "required": ["signal_id", "human_label", "rationale"],
            },
        },
    },
    "required": ["readable_summary", "signal_language"],
}

EMAIL_REQUEST_CLASSIFIER_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "is_information_request": {"type": "BOOLEAN"},
        "confidence": {"type": "NUMBER"},
        "requested_field_labels": {"type": "ARRAY", "items": {"type": "STRING"}},
        "requested_domains": {"type": "ARRAY", "items": {"type": "STRING"}},
    },
    "required": [
        "is_information_request",
        "confidence",
        "requested_field_labels",
        "requested_domains",
    ],
}

EMAIL_RECEIPT_EXTRACTOR_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "is_receipt": {"type": "BOOLEAN"},
        "confidence": {"type": "NUMBER"},
        "merchant_name": {"type": "STRING", "nullable": True},
        "order_id": {"type": "STRING", "nullable": True},
        "amount": {"type": "NUMBER", "nullable": True},
        "currency": {"type": "STRING", "nullable": True},
    },
    "required": [
        "is_receipt",
        "confidence",
        "merchant_name",
        "order_id",
        "amount",
        "currency",
    ],
}

# Live Gmail receipt reads require provenance for every semantic field.  The
# deterministic validator may reject an unsupported selection, but it never
# substitutes its own merchant, order, total evidence, or event judgement.
EMAIL_LIVE_RECEIPT_EXTRACTOR_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "is_receipt": {"type": "BOOLEAN"},
        "confidence": {"type": "NUMBER"},
        "receipt_evidence_ids": {"type": "ARRAY", "items": {"type": "STRING"}},
        "event_type": {
            "type": "STRING",
            "enum": ["purchase", "fulfillment", "refund", "cancellation", "unknown"],
        },
        "event_evidence_id": {"type": "STRING", "nullable": True},
        "merchant_name": {"type": "STRING", "nullable": True},
        "merchant_evidence_id": {"type": "STRING", "nullable": True},
        "merchant_evidence": {"type": "STRING", "nullable": True},
        "document_kind": {
            "type": "STRING",
            "nullable": True,
            "enum": [
                "invoice",
                "receipt",
                "payment_confirmation",
                "order_confirmation",
                "booking",
                "fulfillment",
            ],
        },
        "document_evidence": {"type": "STRING", "nullable": True},
        "transaction_date": {"type": "STRING", "nullable": True},
        "identifiers": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "kind": {
                        "type": "STRING",
                        "enum": ["order", "invoice", "receipt", "pnr", "payment"],
                    },
                    "value": {"type": "STRING"},
                    "evidence": {"type": "STRING"},
                },
                "required": ["kind", "value", "evidence"],
            },
        },
        "order_id": {"type": "STRING", "nullable": True},
        "order_evidence_id": {"type": "STRING", "nullable": True},
        "amount_evidence_id": {"type": "STRING", "nullable": True},
        "amount_value": {"type": "STRING", "nullable": True},
        "currency_code": {"type": "STRING", "nullable": True},
        "amount_quote": {"type": "STRING", "nullable": True},
        "subtotal_quote": {"type": "STRING", "nullable": True},
        "tax_quote": {"type": "STRING", "nullable": True},
        "discount_quote": {"type": "STRING", "nullable": True},
        "line_items": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "description": {"type": "STRING"},
                    "quantity": {"type": "NUMBER", "nullable": True},
                    "amount_decimal": {"type": "STRING", "nullable": True},
                },
                "required": ["description"],
            },
        },
        "category": {
            "type": "STRING",
            "nullable": True,
        },
        "icon_hint": {
            "type": "STRING",
            "nullable": True,
            "enum": [
                "shopping",
                "food",
                "travel",
                "transport",
                "software",
                "cloud",
                "bills",
                "health",
                "entertainment",
                "education",
                "finance",
                "home",
                "donations",
                "taxes",
                "services",
                "general",
            ],
        },
        "category_confidence": {"type": "NUMBER", "nullable": True},
        "category_evidence": {"type": "STRING", "nullable": True},
        "status": {
            "type": "STRING",
            "nullable": True,
            "enum": [
                "paid",
                "overdue",
                "refunded",
                "cancelled",
                "trial",
                "delivered",
                "payment_failed",
                "suspended",
                "renewal_due",
            ],
        },
        "status_evidence": {"type": "STRING", "nullable": True},
        "payer_role": {
            "type": "STRING",
            "nullable": True,
            "enum": ["owner_payer", "owner_payee", "unclear"],
        },
        "payer_evidence": {"type": "STRING", "nullable": True},
        "recurrence": {
            "type": "STRING",
            "enum": ["recurring", "one_time", "unknown"],
        },
        "recurrence_evidence": {"type": "STRING", "nullable": True},
        "attention_state": {
            "type": "STRING",
            "enum": ["none", "needs_attention", "coming_up", "needs_review"],
        },
        "attention_reason": {
            "type": "STRING",
            "nullable": True,
            "enum": [
                "overdue",
                "payment_failed",
                "suspended",
                "renewal_due",
                "low_confidence",
            ],
        },
        "attention_evidence": {"type": "STRING", "nullable": True},
        "attention_is_prediction": {"type": "BOOLEAN"},
        "attention_date": {"type": "STRING", "nullable": True},
        "identifier_kind": {
            "type": "STRING",
            "nullable": True,
            "enum": ["order", "invoice", "receipt", "pnr"],
        },
        "identifier_value": {"type": "STRING", "nullable": True},
        "identifier_evidence": {"type": "STRING", "nullable": True},
        "short_detail": {"type": "STRING", "nullable": True},
        "cleaned_preview": {"type": "STRING", "nullable": True},
    },
    "required": [
        "is_receipt",
        "confidence",
        "receipt_evidence_ids",
        "event_type",
        "event_evidence_id",
        "merchant_name",
        "merchant_evidence_id",
        "merchant_evidence",
        "document_kind",
        "document_evidence",
        "transaction_date",
        "identifiers",
        "order_id",
        "order_evidence_id",
        "amount_evidence_id",
        "amount_value",
        "currency_code",
        "amount_quote",
        "category",
        "category_confidence",
        "category_evidence",
        "status",
        "status_evidence",
        "payer_role",
        "payer_evidence",
        "recurrence",
        "recurrence_evidence",
        "attention_state",
        "attention_reason",
        "attention_evidence",
        "attention_is_prediction",
        "attention_date",
        "identifier_kind",
        "identifier_value",
        "identifier_evidence",
        "short_detail",
        "cleaned_preview",
    ],
}

EMAIL_LIVE_RECEIPT_BATCH_EXTRACTOR_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "results": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "email_ref": {"type": "STRING"},
                    **EMAIL_LIVE_RECEIPT_EXTRACTOR_SCHEMA["properties"],
                },
                "required": [
                    "email_ref",
                    *EMAIL_LIVE_RECEIPT_EXTRACTOR_SCHEMA["required"],
                ],
            },
        },
    },
    "required": ["results"],
}

EMAIL_RECEIPT_BATCH_RECONCILER_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "items": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "ref": {"type": "STRING"},
                    "merchant_name": {"type": "STRING", "nullable": True},
                    "category": {"type": "STRING", "nullable": True},
                    "icon_hint": {
                        "type": "STRING",
                        "nullable": True,
                        "enum": [
                            "shopping",
                            "food",
                            "travel",
                            "transport",
                            "software",
                            "cloud",
                            "bills",
                            "health",
                            "entertainment",
                            "education",
                            "finance",
                            "home",
                            "donations",
                            "taxes",
                            "services",
                            "general",
                        ],
                    },
                },
                "required": ["ref"],
            },
        },
    },
    "required": ["items"],
}


_S: dict[str, Any] = {"type": "STRING"}
_B: dict[str, Any] = {"type": "BOOLEAN"}
_NS: dict[str, Any] = {"type": "STRING", "nullable": True}

EMAIL_RECEIPT_NOTICE_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "findings": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "kind": {
                        "type": "STRING",
                        "enum": [
                            "plan_review",
                            "inactive_plan",
                            "refund_followup",
                            "possible_duplicate",
                            "price_rise",
                        ],
                    },
                    "headline": _S,
                    "reason": _S,
                    "strength": {"type": "STRING", "enum": ["clear", "question"]},
                    "evidence": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "message_id": _S,
                                "role": {
                                    "type": "STRING",
                                    "enum": [
                                        "paid",
                                        "provider_notice",
                                        "announcement",
                                        "refund_promise",
                                        "refund_confirmation",
                                        "cancellation",
                                        "charge",
                                        "agreement",
                                    ],
                                },
                                "quote": _S,
                            },
                            "required": ["message_id", "role", "quote"],
                        },
                    },
                    "plans": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "provider_id": _S,
                                "paid_message_id": _S,
                                "category": _S,
                                "category_quote": _S,
                                "active": _B,
                            },
                            "required": [
                                "provider_id",
                                "paid_message_id",
                                "category",
                                "category_quote",
                                "active",
                            ],
                        },
                    },
                    "promised_by": _NS,
                    "announced": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {"amount_text": _S, "effective_on": _NS},
                        "required": ["amount_text", "effective_on"],
                    },
                    "agreed": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {"amount_text": _S},
                        "required": ["amount_text"],
                    },
                    "checks": {
                        "type": "OBJECT",
                        "properties": {
                            "newer_message_considered": _B,
                            "other_account_considered": _B,
                            "shared_plan_considered": _B,
                            "already_cancelled_considered": _B,
                        },
                        "required": [
                            "newer_message_considered",
                            "other_account_considered",
                            "shared_plan_considered",
                            "already_cancelled_considered",
                        ],
                    },
                },
                "required": [
                    "kind",
                    "headline",
                    "reason",
                    "strength",
                    "evidence",
                    "plans",
                    "promised_by",
                    "announced",
                    "agreed",
                    "checks",
                ],
            },
        },
        "resolved": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {"prior_id": _S, "message_id": _S, "quote": _S},
                "required": ["prior_id", "message_id", "quote"],
            },
        },
        "none_reason": _S,
    },
    "required": ["findings", "resolved", "none_reason"],
}


_BRIEF_QUOTE: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {"ref": _S, "quote": _S},
    "required": ["ref", "quote"],
}

# How much a conversation matters to the owner, as the model reads it from the whole conversation and
# the context around it. The reason is plain words the service checks; code orders the list from it.
_BRIEF_PRIORITY: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "level": {"type": "STRING", "enum": ["urgent", "important", "routine", "low"]},
        "why": _NS,
    },
    "required": ["level", "why"],
}

EMAIL_OVERVIEW_BRIEF_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "attention": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "commitment": {
                        "type": "STRING",
                        "enum": [
                            "direct_request",
                            "explicit_promise",
                            "operational_blocker",
                            "none",
                        ],
                    },
                    "commitment_confidence": {"type": "STRING", "enum": ["high", "uncertain"]},
                    "kind": {"type": "STRING", "enum": ["reply", "follow_up"]},
                    "thread": _S,
                    "title": _S,
                    "reason": _S,
                    "context": _NS,
                    "evidence": {"type": "ARRAY", "items": _BRIEF_QUOTE},
                    "due": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {
                            "date": _S,
                            "date_text": _S,
                            "role": {
                                "type": "STRING",
                                "enum": ["promised", "needed_by", "due", "event"],
                            },
                        },
                        "required": ["date", "date_text", "role"],
                    },
                    "term": _NS,
                    "delegated_event": _NS,
                    "reschedule_missed": {"type": "BOOLEAN"},
                    "meeting_proposal": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {"date": _S, "start": _S, "end": _S, "time_zone": _S},
                        "required": ["date", "start", "end", "time_zone"],
                    },
                    "request_type": {
                        "type": "STRING",
                        "enum": ["meeting_request", "document_or_information", "other"],
                    },
                    "requester": _S,
                    "summary": _NS,
                    "draft": _NS,
                    "priority": _BRIEF_PRIORITY,
                    "status": {"type": "STRING", "enum": ["open", "resolved"]},
                    "resolution": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {"ref": _S, "quote": _S},
                        "required": ["ref", "quote"],
                    },
                },
                "required": [
                    "commitment",
                    "commitment_confidence",
                    "kind",
                    "thread",
                    "title",
                    "reason",
                    "context",
                    "evidence",
                    "due",
                    "term",
                    "delegated_event",
                    "reschedule_missed",
                    "request_type",
                    "meeting_proposal",
                    "requester",
                    "summary",
                    "draft",
                    "priority",
                    "status",
                    "resolution",
                ],
            },
        },
        "threads": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "thread": _S,
                    "verdict": {
                        "type": "STRING",
                        "enum": ["needs_owner", "update", "nothing", "need_earlier_messages"],
                    },
                },
                "required": ["thread", "verdict"],
            },
        },
        "updates": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "kind": {
                        "type": "STRING",
                        "enum": ["approval", "confirmation", "change", "received"],
                    },
                    "thread": _S,
                    "title": _S,
                    "line": _S,
                    "before": {
                        "type": "OBJECT",
                        "nullable": True,
                        "properties": {"ref": _S, "quote": _S},
                        "required": ["ref", "quote"],
                    },
                    "after": _BRIEF_QUOTE,
                    "also": {"type": "ARRAY", "items": _BRIEF_QUOTE},
                    "action": {"type": "STRING", "enum": ["thank", "none"]},
                    "draft": _NS,
                    "priority": _BRIEF_PRIORITY,
                },
                "required": [
                    "kind",
                    "thread",
                    "title",
                    "line",
                    "before",
                    "after",
                    "also",
                    "action",
                    "draft",
                    "priority",
                ],
            },
        },
        "reminders": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "kind": {
                        "type": "STRING",
                        "enum": ["deadline", "expiry", "event", "expected", "delivery"],
                    },
                    "thread": _S,
                    "title": _S,
                    "reason": _S,
                    "date": _S,
                    "date_text": _S,
                    "evidence": {"type": "ARRAY", "items": _BRIEF_QUOTE},
                },
                "required": ["kind", "thread", "title", "reason", "date", "date_text", "evidence"],
            },
        },
        "links": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    # The conversation of the packet whose message does the changing.
                    "thread": _S,
                    # What it changes: an item of `others` (f1...), or an item returned in this same
                    # answer (a0... for attention, r0... for reminders).
                    "target": _S,
                    "effect": {"type": "STRING", "enum": ["closes", "revises"]},
                    # completed or cancelled for closes, null for revises; the service checks it.
                    "outcome": _NS,
                    "evidence": {"type": "ARRAY", "items": _BRIEF_QUOTE},
                    "tie": _S,
                    "date": _NS,
                    "date_text": _NS,
                },
                "required": [
                    "thread",
                    "target",
                    "effect",
                    "outcome",
                    "evidence",
                    "tie",
                    "date",
                    "date_text",
                ],
            },
        },
        # Optional: what a message says was done or called off, kept so a request read later can be
        # linked to it. Not required, so an answer without it is exactly the answer it always was.
        "settled": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "thread": _S,
                    "outcome": {"type": "STRING", "enum": ["completed", "cancelled"]},
                    "about": _S,
                    "evidence": {"type": "ARRAY", "items": _BRIEF_QUOTE},
                },
                "required": ["thread", "outcome", "about", "evidence"],
            },
        },
        "none_reason": _S,
    },
    "required": ["attention", "updates", "reminders", "threads", "links", "none_reason"],
}


class ReceiptOcrLineItem(BaseModel):
    description: str
    quantity: int | float | None = None
    amount_decimal: str | None = None


class ReceiptOcrOutput(BaseModel):
    extracted_text: str = ""
    merchant_name: str | None = None
    amount_value: str | None = None
    currency_code: str | None = None
    amount_quote: str | None = None
    transaction_date: str | None = None
    line_items: list[ReceiptOcrLineItem] = Field(default_factory=list)


class ReceiptDeepResolutionOutput(BaseModel):
    resolved: bool = False
    merchant_name: str | None = None
    merchant_evidence: str | None = None
    category: str | None = None
    icon_hint: str | None = None
    category_confidence: float | None = None
    category_evidence: str | None = None
    amount_value: str | None = None
    currency_code: str | None = None
    amount_quote: str | None = None
    amount_source: Literal["thread", "attachment_ocr", "pdf_attachment", "email_body"] | None = None
    subtotal_quote: str | None = None
    tax_quote: str | None = None
    discount_quote: str | None = None
    line_items: list[ReceiptOcrLineItem] = Field(default_factory=list)
    status: str | None = None
    status_evidence: str | None = None
    payer_role: Literal["owner_payer", "owner_payee", "unclear"] | None = None
    payer_evidence: str | None = None
    short_detail: str | None = None


EMAIL_RECEIPT_OCR_SCHEMA = ReceiptOcrOutput
EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA = ReceiptDeepResolutionOutput


@lru_cache(maxsize=16)
def load_email_subagent(subagent_id: str) -> AgentSubagentConfig:
    """Load one bounded Email child (single_turn or task) from the authored manifest."""

    manifest = ManifestLoader.load(str(_MANIFEST_PATH))
    try:
        child = next(item for item in manifest.subagents if item.id == subagent_id)
    except StopIteration as exc:
        raise RuntimeError(f"Email manifest is missing subagent: {subagent_id}") from exc
    if child.runtime.adk_mode not in {"single_turn", "task"} or child.runtime.transport != [
        "in_process"
    ]:
        raise RuntimeError(f"Email subagent has an invalid runtime boundary: {subagent_id}")
    if child.privacy.plaintext_telemetry:
        raise RuntimeError(f"Email subagent permits plaintext telemetry: {subagent_id}")
    return child


@lru_cache(maxsize=16)
def load_email_gene(gene_id: str) -> AgentSubagentConfig:
    """Load one bounded single-turn Email child from the authored manifest."""

    gene = load_email_subagent(gene_id)
    if gene.runtime.adk_mode != "single_turn":
        raise RuntimeError(f"Email gene has an invalid runtime boundary: {gene_id}")
    return gene


async def run_email_gene(
    *,
    gene_id: str,
    prompt: str,
    user_id: str,
    consent_token: str,
    output_schema: Any = dict,
    timeout_seconds: float | None = None,
    model: Any | None = None,
    retry_on_failure: bool = True,
    on_partial_text: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Run one owner-authorized, schema-constrained Email model call.

    `on_partial_text` hears the answer as it is written (see `run_specialist_adk_turn`).
    """

    if not str(prompt or "").strip():
        raise ValueError("Email gene prompt is required")
    if not str(user_id or "").strip() or not str(consent_token or "").strip():
        raise ValueError("Email gene authority is required")

    gene = load_email_gene(gene_id)
    free_json = output_schema is FREE_JSON
    agent = build_single_turn_agent(
        gene,
        output_schema=output_schema,
        **({"model": model} if model is not None else {}),
    )
    request_timeout_seconds = (
        float(timeout_seconds)
        if timeout_seconds is not None
        else max(30.0, gene.performance.latency_p95_ms / 1000)
    )
    # Receipt scans own their bounded transient retry budget in the service.
    for attempt in range(2 if retry_on_failure else 1):
        try:
            result = await run_single_turn(
                agent,
                prompt_parts=str(prompt).strip(),
                user_id=str(user_id),
                consent_token=str(consent_token),
                timeout_seconds=request_timeout_seconds,
                free_json=free_json,
                **({"on_partial_text": on_partial_text} if on_partial_text else {}),
            )
            break
        except Exception as exc:
            if not retry_on_failure or attempt or not _is_retryable_email_gene_error(exc):
                raise
            # Email genes are schema-only and have no tools or side effects, so
            # replaying a transient provider failure is safe. Log only enum/class metadata.
            logger.warning(
                "email_gene.retry gene=%s attempt=%d error=%s",
                gene_id,
                attempt + 1,
                type(exc).__name__,
            )
            await asyncio.sleep(0.5)
    payload = result.model_dump(mode="json") if hasattr(result, "model_dump") else result
    if not isinstance(payload, dict):
        raise ValueError("Email gene returned a non-object payload")
    normalized: dict[str, Any] = json.loads(json.dumps(payload, separators=(",", ":")))
    return normalized


__all__ = [
    "FREE_JSON",
    "EMAIL_DRAFT_SCHEMA",
    "EMAIL_LIVE_RECEIPT_BATCH_EXTRACTOR_SCHEMA",
    "EMAIL_LIVE_RECEIPT_EXTRACTOR_SCHEMA",
    "EMAIL_RECEIPT_BATCH_RECONCILER_SCHEMA",
    "EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA",
    "EMAIL_RECEIPT_OCR_SCHEMA",
    "EMAIL_REQUEST_CLASSIFIER_SCHEMA",
    "EMAIL_RECEIPT_EXTRACTOR_SCHEMA",
    "EMAIL_RECEIPT_MEMORY_SCHEMA",
    "EMAIL_OVERVIEW_BRIEF_SCHEMA",
    "EMAIL_RECEIPT_NOTICE_SCHEMA",
    "ReceiptDeepResolutionOutput",
    "ReceiptOcrLineItem",
    "ReceiptOcrOutput",
    "load_email_gene",
    "load_email_subagent",
    "run_email_gene",
]
