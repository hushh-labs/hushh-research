# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Validated Morphy-One Google A2UI v1.0 surface builders for One Chat and Feed.

Every builder emits wire-compatible ``version: "1.0"`` ``createSurface`` messages
referencing ``hussh.ai:morphy-one/v1`` using closed semantic theme/accent tokens
and zero raw CSS or hex literals.
"""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Any, Literal
from uuid import uuid4

from hushh_mcp.services.generated_contracts import generated_contract_path

ONE_A2UI_CATALOG_ID = "hussh.ai:morphy-one/v1"

FormatPreference = Literal["pdf", "structured", "either"]


@lru_cache(maxsize=1)
def load_morphy_one_a2ui_catalog() -> dict[str, Any]:
    path = generated_contract_path("a2ui", "morphy-one.v1.catalog.json")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Morphy-One A2UI catalog must be a JSON object")
    return raw


def catalog_component_names() -> frozenset[str]:
    return frozenset(load_morphy_one_a2ui_catalog().get("components", {}).keys())


def validate_surface_message(message: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed validation that every emitted component exists in the synced catalog."""
    if message.get("version") != "1.0" or "createSurface" not in message:
        raise ValueError("A2UI message must use version 1.0 createSurface envelope")
    surface = message["createSurface"]
    if surface.get("catalogId") != ONE_A2UI_CATALOG_ID:
        raise ValueError(f"Unexpected A2UI catalogId: {surface.get('catalogId')!r}")
    allowed = catalog_component_names()
    components = surface.get("components")
    if not isinstance(components, list) or not components:
        raise ValueError("A2UI createSurface requires non-empty components")
    seen_ids: set[str] = set()
    for node in components:
        if not isinstance(node, dict):
            raise ValueError("A2UI component node must be an object")
        node_id = node.get("id")
        comp_name = node.get("component")
        if not isinstance(node_id, str) or not node_id or node_id in seen_ids:
            raise ValueError(f"Duplicate or invalid A2UI component id: {node_id!r}")
        if not isinstance(comp_name, str) or comp_name not in allowed:
            raise ValueError(f"Unknown Morphy-One A2UI component: {comp_name!r}")
        seen_ids.add(node_id)
    return message


_BROWSER_WEB_HINTS: tuple[str, ...] = (
    "http://",
    "https://",
    "www.",
    "website",
    "web page",
    "webpage",
    "browser",
    "portal",
    "log in",
    "login",
)


def suggest_browser_for_request(question: str, steering_prompt: str | None = None) -> bool:
    """Detect explicit web/browser cues without hardcoding brand or domain checklists."""
    hay = f"{question or ''} {steering_prompt or ''}".lower()
    return any(hint in hay for hint in _BROWSER_WEB_HINTS)


def _format_offer_label(amount_cents: int) -> str:
    if amount_cents <= 0:
        return "No fee ($0)"
    return f"{amount_cents:,} hussh Coins (${amount_cents / 100:,.2f}) offered"


def build_open_ended_ask_surface(
    *,
    recipient_name: str,
    question: str,
    purpose: str = "",
    format_preference: FormatPreference = "either",
    period_start: str | None = None,
    period_end: str | None = None,
    offered_amount_cents: int = 0,
    institution_name: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a minimal universal open-ended ask card when no scope matches.

    Optional legacy parameters (`format_preference`, `period_start`, `period_end`,
    `institution_name`) remain accepted for API compatibility without injecting
    hardcoded format pickers, date pickers, brokerage badges, or recurring toggles.
    """
    _ = (period_start, period_end, institution_name)
    sid = surface_id or f"ask_{uuid4().hex[:16]}"
    clean_purpose = purpose.strip()
    summary_rows: list[dict[str, str]] = [{"label": "Request", "value": question}]
    if clean_purpose and clean_purpose.lower() not in {
        "to review requested information",
        question.strip().lower(),
    }:
        summary_rows.append({"label": "Reason", "value": clean_purpose})
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Ask {recipient_name}",
            "subtitle": "Sent privately. Their agent stays asleep until they check.",
            "capabilityAccent": "consent",
            "surfaceTone": "default",
            "children": [
                "request_summary",
                "bounty_offer",
                "actions",
            ],
        },
        {
            "id": "request_summary",
            "component": "KeyValueList",
            "rows": summary_rows,
        },
        {
            "id": "bounty_offer",
            "component": "CurrencyField",
            "fieldName": "offeredAmountUsd",
            "label": "Optional offer (USD / hussh Coins)",
            "description": "Leave at $0 to ask free, or offer $1 to $500 (100 hussh Coins = $1).",
            "currency": "USD",
            "defaultAmount": round(max(0, min(50_000, offered_amount_cents)) / 100, 2),
            "min": 0,
            "max": 500,
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "end",
            "actions": [
                {
                    "label": "Cancel",
                    "intent": "cancel_open_ended_request",
                    "variant": "outline",
                    "density": "default",
                },
                {
                    "label": f"Send to {recipient_name}",
                    "intent": "confirm_open_ended_request",
                    "variant": "primary",
                    "semanticRole": "action",
                    "density": "default",
                    "requiresConfirmation": False,
                },
            ],
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "recipientName": recipient_name,
                    "formatPreference": format_preference,
                    "offeredAmountCents": max(0, min(50_000, offered_amount_cents)),
                },
            },
        }
    )


def build_owner_arrival_surface(
    *,
    request_id: str,
    requester_name: str,
    question: str,
    format_preference: FormatPreference = "either",
    offered_amount_cents: int = 0,
    local_vault_hint: str = "0 AI tokens used",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the recipient's minimal zero-wake incoming request card."""
    _ = format_preference
    sid = surface_id or f"incoming_{request_id[:16]}"
    bounty_label = _format_offer_label(max(0, offered_amount_cents))
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Request from {requester_name}",
            "subtitle": "Your agent stayed asleep. Check with One or reply directly.",
            "capabilityAccent": "consent",
            "semanticRole": "warning",
            "children": ["badges", "details", "actions"],
        },
        {
            "id": "badges",
            "component": "SectionStack",
            "direction": "horizontal",
            "gap": "tight",
            "children": ["vault_badge", "bounty_badge"],
        },
        {
            "id": "vault_badge",
            "component": "StatusBadge",
            "label": local_vault_hint,
            "semanticRole": "neutral",
        },
        {
            "id": "bounty_badge",
            "component": "StatusBadge",
            "label": bounty_label,
            "semanticRole": "success" if offered_amount_cents > 0 else "neutral",
        },
        {
            "id": "details",
            "component": "KeyValueList",
            "rows": [
                {"label": "Asked for", "value": question},
            ],
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "end",
            "actions": [
                {
                    "label": "Decline",
                    "intent": "decline_open_ended_request",
                    "variant": "outline",
                    "semanticRole": "danger",
                    "density": "default",
                },
                {
                    "label": "Check with One",
                    "intent": "check_fulfillment_with_one",
                    "variant": "primary",
                    "semanticRole": "action",
                    "density": "default",
                },
            ],
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "requestId": request_id,
                    "requesterName": requester_name,
                    "offeredAmountCents": max(0, offered_amount_cents),
                },
            },
        }
    )


def build_fulfillment_choice_surface(
    *,
    request_id: str,
    requester_name: str,
    institution_name: str = "Your records",
    format_preference: FormatPreference = "either",
    suggest_browser: bool = False,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the recipient's general-agent post-check fulfillment card.

    Avoids hardcoded connector buttons (such as Plaid), format banners, brokerage
    badges, or recurring toggles so One explores available capabilities naturally.
    """
    _ = (institution_name, format_preference)
    sid = surface_id or f"fulfill_{request_id[:16]}"
    actions: list[dict[str, Any]] = [
        {
            "label": "Check in Browser",
            "intent": "open_confidential_browser_task",
            "variant": "primary" if suggest_browser else "outline",
            "semanticRole": "action",
            "density": "default",
        },
        {
            "label": "Attach file",
            "intent": "open_statement_upload",
            "variant": "outline",
            "semanticRole": "action",
            "density": "default",
        },
        {
            "label": "Mark not found ($0)",
            "intent": "mark_open_ended_not_found",
            "variant": "ghost",
            "density": "default",
        },
    ]
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Respond to {requester_name}",
            "subtitle": "Nothing is shared until you approve.",
            "capabilityAccent": "consent",
            "children": ["steps", "actions"],
        },
        {
            "id": "steps",
            "component": "StepTracker",
            "steps": [
                {"label": "Received", "status": "completed"},
                {"label": "Check with One", "status": "active"},
                {"label": "Seal & share", "status": "pending"},
            ],
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "start",
            "actions": actions,
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "requestId": request_id,
                    "suggestBrowser": bool(suggest_browser),
                },
            },
        }
    )


def build_vault_blob_release_surface(
    *,
    request_id: str,
    requester_name: str,
    file_name: str,
    institution_name: str = "Your records",
    offered_amount_cents: int = 0,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the owner's minimal encrypted artifact preview and hussh Coin release card."""
    _ = institution_name
    sid = surface_id or f"release_{request_id[:16]}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Ready to share with {requester_name}",
            "subtitle": "Saved privately in your encrypted Vault. Confirm your hussh Coin price and release a sealed copy.",
            "capabilityAccent": "consent",
            "semanticRole": "success",
            "children": ["doc_tile", "price_field", "actions"],
        },
        {
            "id": "doc_tile",
            "component": "DocumentPreviewTile",
            "fileName": file_name,
            "subtitle": "End-to-end encrypted in your Vault · Sealed to requester key",
            "badge": "Encrypted file",
            "previewIntent": "preview_local_vault_blob",
        },
        {
            "id": "price_field",
            "component": "CurrencyField",
            "fieldName": "releasePriceUsd",
            "label": "Release price (USD / hussh Coins)",
            "description": (
                f"{requester_name} offered {offered_amount_cents:,} hussh Coins (${offered_amount_cents / 100:,.2f}). Accept, counter-price, or set $0 to share free."
                if offered_amount_cents > 0
                else "Set $0 for free sharing, or enter $1 to $500 (100 hussh Coins = $1) for escrow release."
            ),
            "currency": "USD",
            "defaultAmount": round(max(0, min(50_000, offered_amount_cents)) / 100, 2),
            "min": 0,
            "max": 500,
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "end",
            "actions": [
                {
                    "label": "Share for free ($0)",
                    "intent": "release_vault_blob_free",
                    "variant": "outline",
                    "density": "default",
                },
                {
                    "label": "Confirm & release",
                    "intent": "release_vault_blob_confirm",
                    "variant": "primary",
                    "semanticRole": "action",
                    "density": "default",
                    "requiresConfirmation": True,
                },
            ],
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "requestId": request_id,
                    "fileName": file_name,
                    "offeredAmountCents": max(0, min(50_000, offered_amount_cents)),
                },
            },
        }
    )


def build_browser_live_preview_surface(
    *,
    task_id: str,
    title: str,
    origin: str,
    phase: Literal["running", "needs_owner", "halted", "completed"] = "running",
    status_text: str = "Working inside isolated Confidential Sandbox",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the Confidential Sandbox Browser inline LivePreviewFrame A2UI surface."""
    sid = surface_id or f"browser_{task_id[:16]}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": title,
            "subtitle": origin,
            "capabilityAccent": "browser",
            "semanticRole": "warning" if phase in {"needs_owner", "halted"} else "action",
            "children": ["preview"],
        },
        {
            "id": "preview",
            "component": "LivePreviewFrame",
            "taskId": task_id,
            "title": title,
            "origin": origin,
            "phase": phase,
            "statusText": status_text,
            "openIntent": "open_browser_split_pane",
            "haltIntent": "halt_browser_agent",
            "resumeIntent": "resume_browser_agent",
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {"taskId": task_id, "origin": origin, "phase": phase},
            },
        }
    )


def build_deliverable_preview_surface(
    *,
    file_id: str,
    file_name: str,
    mime_type: str,
    byte_size: int,
    summary: str = "",
    thread_id: str = "",
    promoted: bool = False,
    retention_days: int = 90,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a validated Morphy-One A2UI v1.0 inline preview card for generated deliverables.

    Uses the official ``DocumentPreviewTile`` and ``ActionRow`` primitives so PDF,
    CSV, and Markdown deliverables render natively with Download plus a subtle
    Save-to-Files tick (O(1) promotion with bidirectional chat provenance).
    """
    sid = surface_id or f"deliverable_{file_id[:16]}"
    size_label = (
        f"{byte_size / (1024 * 1024):.1f} MB"
        if byte_size >= 1024 * 1024
        else f"{max(1, round(byte_size / 1024))} KB"
    )
    badge = "Saved in Files" if promoted else f"Encrypted staging · {retention_days}d"
    subtitle_parts = [size_label, mime_type]
    if summary.strip():
        subtitle_parts.append(summary.strip()[:160])
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": file_name,
            "subtitle": (
                "Saved permanently in your encrypted One Files library."
                if promoted
                else "Ready in encrypted staging. Download or tap Save to Files to keep permanently."
            ),
            "capabilityAccent": "files",
            "surfaceTone": "default",
            "children": ["document_tile", "actions"],
        },
        {
            "id": "document_tile",
            "component": "DocumentPreviewTile",
            "fileName": file_name,
            "subtitle": " · ".join(subtitle_parts),
            "badge": badge,
            "previewIntent": f"deliverable.preview:{file_id}",
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "end",
            "actions": [
                {
                    "label": "Download",
                    "intent": f"deliverable.download:{file_id}",
                    "variant": "outline",
                    "semanticRole": "neutral",
                    "density": "compact",
                },
                {
                    "label": "Saved to Files" if promoted else "Save to Files",
                    "intent": f"deliverable.save_to_files:{file_id}",
                    "variant": "secondary" if promoted else "primary",
                    "semanticRole": "success" if promoted else "action",
                    "density": "compact",
                },
            ],
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "fileId": file_id,
                    "fileName": file_name,
                    "mimeType": mime_type,
                    "byteSize": byte_size,
                    "threadId": thread_id,
                    "promoted": promoted,
                    "retentionDays": retention_days,
                },
            },
        }
    )


def build_counter_offer_confirmation_surface(
    *,
    request_id: str,
    counterpart_name: str,
    question: str,
    proposed_amount_cents: int,
    current_amount_cents: int | None = None,
    note: str = "",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a symmetric inline A2UI card to confirm a hussh Coin counter-offer."""
    sid = surface_id or f"counter_{request_id[:16]}"
    safe_proposed = max(0, min(50_000, int(proposed_amount_cents)))
    rows: list[dict[str, str]] = [{"label": "Request", "value": question}]
    if isinstance(current_amount_cents, int) and current_amount_cents >= 0:
        rows.append({"label": "Current offer", "value": _format_offer_label(current_amount_cents)})
    if note.strip():
        rows.append({"label": "Note", "value": note.strip()[:280]})
    amount_label = "$0" if safe_proposed == 0 else f"${safe_proposed // 100}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Counter-offer to {counterpart_name}",
            "subtitle": "Nothing is sent until you confirm. Whole dollars up to $500.",
            "capabilityAccent": "consent",
            "children": ["summary", "counter_amount", "actions"],
        },
        {
            "id": "summary",
            "component": "KeyValueList",
            "rows": rows,
        },
        {
            "id": "counter_amount",
            "component": "CurrencyField",
            "fieldName": "counterAmountUsd",
            "label": "Proposed price (USD / hussh Coins)",
            "description": "100 hussh Coins = $1. Enter $0 to share free or a whole dollar amount up to $500.",
            "currency": "USD",
            "defaultAmount": round(safe_proposed / 100, 2),
            "min": 0,
            "max": 500,
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "end",
            "actions": [
                {
                    "label": "Cancel",
                    "intent": "cancel_open_ended_action",
                    "variant": "outline",
                    "density": "default",
                },
                {
                    "label": f"Send counter ({amount_label})",
                    "intent": "confirm_open_ended_counter_offer",
                    "variant": "primary",
                    "semanticRole": "action",
                    "density": "default",
                },
            ],
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "requestId": request_id,
                    "counterpartName": counterpart_name,
                    "proposedAmountCents": safe_proposed,
                },
            },
        }
    )


def build_revoke_answer_confirmation_surface(
    *,
    request_id: str,
    counterpart_name: str,
    question: str,
    file_name: str | None = None,
    reason: str = "",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a symmetric inline A2UI card to confirm revocation and ciphertext disposal."""
    sid = surface_id or f"revoke_{request_id[:16]}"
    rows: list[dict[str, str]] = [{"label": "Shared with", "value": counterpart_name}]
    if file_name:
        rows.append({"label": "File", "value": file_name})
    rows.append({"label": "Request", "value": question})
    if reason.strip():
        rows.append({"label": "Note", "value": reason.strip()[:280]})
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": "Revoke access & dispose file",
            "subtitle": (
                "Deletes the delivered encrypted copy immediately. Your own copy in Private Files "
                "stays untouched. Any copy already downloaded stays local on that device."
            ),
            "capabilityAccent": "consent",
            "semanticRole": "danger",
            "children": ["summary", "actions"],
        },
        {
            "id": "summary",
            "component": "KeyValueList",
            "rows": rows,
        },
        {
            "id": "actions",
            "component": "ActionRow",
            "align": "end",
            "actions": [
                {
                    "label": "Keep shared",
                    "intent": "cancel_open_ended_action",
                    "variant": "outline",
                    "density": "default",
                },
                {
                    "label": "Revoke & dispose",
                    "intent": "confirm_open_ended_revoke",
                    "variant": "destructive",
                    "semanticRole": "danger",
                    "density": "default",
                },
            ],
        },
    ]
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": sid,
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": components,
                "dataModel": {
                    "requestId": request_id,
                    "counterpartName": counterpart_name,
                },
            },
        }
    )
