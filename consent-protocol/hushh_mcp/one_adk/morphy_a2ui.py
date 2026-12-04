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


_BROWSER_PORTAL_HINTS: tuple[str, ...] = (
    "http://",
    "https://",
    ".com",
    ".org",
    ".gov",
    "website",
    "browser",
    "portal",
    "log in",
    "login",
    "download",
    "statement",
    "invoice",
    "receipt",
    "order history",
    "tracking",
    "booking",
    "reservation",
    "schwab",
    "fidelity",
    "vanguard",
    "chase",
    "robinhood",
    "amazon",
    "utility bill",
    "tax transcript",
    "irs",
)


def suggest_browser_for_request(question: str, steering_prompt: str | None = None) -> bool:
    """Heuristically flag requests that can likely be resolved via Sandbox Browser."""
    hay = f"{question or ''} {steering_prompt or ''}".lower()
    return any(hint in hay for hint in _BROWSER_PORTAL_HINTS)


def _format_offer_label(amount_cents: int) -> str:
    if amount_cents <= 0:
        return "No fee ($0)"
    return f"{amount_cents:,} hussh Coins (${amount_cents / 100:,.2f}) offered"


def build_open_ended_ask_surface(
    *,
    recipient_name: str,
    question: str,
    purpose: str,
    format_preference: FormatPreference = "either",
    period_start: str | None = None,
    period_end: str | None = None,
    offered_amount_cents: int = 0,
    institution_name: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a requester's open-ended ask card when target scopes are not yet discovered."""
    sid = surface_id or f"ask_{uuid4().hex[:16]}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Ask {recipient_name}",
            "subtitle": "Send a private request directly to their One workspace. Nothing wakes their agent until they tap Check with One.",
            "capabilityAccent": "consent",
            "surfaceTone": "default",
            **(
                {
                    "institutionBadge": {
                        "name": institution_name,
                        "monogram": institution_name[:2].upper(),
                    }
                }
                if institution_name
                and institution_name.lower() not in {"your records", "brokerage"}
                else {}
            ),
            "children": [
                "recipient",
                "request_summary",
                "format_choice",
                "period_range",
                "bounty_offer",
                "remind_monthly",
                "actions",
            ],
        },
        {
            "id": "recipient",
            "component": "PersonBadge",
            "name": recipient_name,
            "subtitle": "Connected in One · Zero-wake arrival until they respond",
            "initials": "".join(part[0].upper() for part in recipient_name.split()[:2]) or "ON",
            "roleLabel": "Connection",
            "semanticRole": "people",
        },
        {
            "id": "request_summary",
            "component": "KeyValueList",
            "rows": [
                {"label": "Request", "value": question},
                {"label": "Purpose", "value": purpose},
            ],
        },
        {
            "id": "format_choice",
            "component": "SegmentedFilter",
            "fieldName": "formatPreference",
            "label": "Reply format",
            "defaultValue": format_preference,
            "options": [
                {"value": "pdf", "label": "File / PDF"},
                {"value": "structured", "label": "Text / summary"},
                {"value": "either", "label": "Either"},
            ],
        },
        {
            "id": "period_range",
            "component": "DateRangeField",
            "fieldName": "statementPeriod",
            "label": "Time range (optional)",
            **({"defaultStart": period_start} if period_start else {}),
            **({"defaultEnd": period_end} if period_end else {}),
        },
        {
            "id": "bounty_offer",
            "component": "CurrencyField",
            "fieldName": "offeredAmountUsd",
            "label": "Optional offer (USD / hussh Coins)",
            "description": "Leave at $0 for free sharing, or propose $1 to $500 (100 hussh Coins = $1). Counter-offers stay open before release.",
            "currency": "USD",
            "defaultAmount": round(max(0, min(50_000, offered_amount_cents)) / 100, 2),
            "min": 0,
            "max": 500,
        },
        {
            "id": "remind_monthly",
            "component": "SwitchRow",
            "fieldName": "remindMonthly",
            "label": "Request monthly updates",
            "description": "Suggest a recurring monthly refresh once approved.",
            "defaultChecked": False,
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
                    "density": "compact",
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
    """Compose the recipient's zero-wake incoming request card."""
    sid = surface_id or f"incoming_{request_id[:16]}"
    format_label = {
        "pdf": "File or PDF",
        "structured": "Written summary",
        "either": "Note, summary, or file",
    }[format_preference]
    bounty_label = _format_offer_label(max(0, offered_amount_cents))
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Request from {requester_name}",
            "subtitle": "Your agent stayed asleep on arrival. Tap Check with One to search your wiki, files, and connectors, or reply directly.",
            "capabilityAccent": "consent",
            "semanticRole": "warning",
            "children": ["requester", "badges", "details", "actions"],
        },
        {
            "id": "requester",
            "component": "PersonBadge",
            "name": requester_name,
            "subtitle": "Active connection",
            "initials": "".join(part[0].upper() for part in requester_name.split()[:2]) or "ON",
            "roleLabel": "Connection",
            "semanticRole": "people",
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
                {"label": "Format", "value": format_label},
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
                    "density": "compact",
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
    """Compose the recipient's post-check fulfillment router card."""
    sid = surface_id or f"fulfill_{request_id[:16]}"
    has_named_portal = bool(
        institution_name and institution_name.strip().lower() not in {"your records", "brokerage"}
    )
    actions: list[dict[str, Any]] = [
        {
            "label": "Check in Browser"
            if suggest_browser or has_named_portal
            else "Fetch in Sandbox Browser",
            "intent": "open_confidential_browser_task",
            "variant": "primary" if (suggest_browser or has_named_portal) else "outline",
            "semanticRole": "action",
            "density": "default" if (suggest_browser or has_named_portal) else "compact",
        },
        {
            "label": "Upload file from device",
            "intent": "open_statement_upload",
            "variant": "outline" if (suggest_browser or has_named_portal) else "primary",
            "semanticRole": "action",
            "density": "compact" if (suggest_browser or has_named_portal) else "default",
        },
    ]
    if has_named_portal:
        actions.append(
            {
                "label": "Link via Plaid",
                "intent": "open_plaid_link",
                "variant": "secondary",
                "density": "compact",
            }
        )
    actions.append(
        {
            "label": "Mark not found ($0)",
            "intent": "mark_open_ended_not_found",
            "variant": "ghost",
            "density": "compact",
        }
    )
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Choose how to fulfill for {requester_name}",
            "subtitle": "Nothing is shared until you approve. Write a private reply, pick a saved file or wiki note, upload from this device, or check in Browser.",
            "capabilityAccent": "consent",
            **(
                {
                    "institutionBadge": {
                        "name": institution_name,
                        "subtitle": "Suggested source",
                        "monogram": institution_name[:2].upper(),
                    }
                }
                if has_named_portal
                else {}
            ),
            "children": ["steps", "notice", "monthly_toggle", "actions"],
        },
        {
            "id": "steps",
            "component": "StepTracker",
            "steps": [
                {"label": "Request received", "status": "completed"},
                {"label": "Check sources", "status": "active"},
                {"label": "Seal & release", "status": "pending"},
            ],
        },
        {
            "id": "notice",
            "component": "AlertBanner",
            "title": (
                "File or PDF requested"
                if format_preference == "pdf"
                else "Written reply, summary, or file"
            ),
            "description": (
                "Sandbox Browser can sign in with your takeover when a website or portal holds the record, and save verified downloads straight into Private Files."
                if (suggest_browser or has_named_portal)
                else "Pick any matching Private File or wiki note, write a reply below, upload a file, or close honestly as not found with zero charge."
            ),
            "semanticRole": "action",
        },
        {
            "id": "monthly_toggle",
            "component": "SwitchRow",
            "fieldName": "remindMonthly",
            "label": f"Remind me monthly for {requester_name}",
            "description": "Adds a monthly Tasks reminder so next month takes one tap.",
            "defaultChecked": False,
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
                    "institutionName": institution_name,
                    "formatPreference": format_preference,
                    "suggestBrowser": bool(suggest_browser or has_named_portal),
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
    """Compose the owner's encrypted artifact preview and hussh Coin price release card."""
    sid = surface_id or f"release_{request_id[:16]}"
    has_named_portal = bool(
        institution_name and institution_name.strip().lower() not in {"your records", "brokerage"}
    )
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Ready to share with {requester_name}",
            "subtitle": "Saved privately in your encrypted Vault. Confirm your hussh Coin price and release a sealed copy.",
            "capabilityAccent": "consent",
            "semanticRole": "success",
            "children": ["doc_tile", "price_field", "monthly_toggle", "actions"],
        },
        {
            "id": "doc_tile",
            "component": "DocumentPreviewTile",
            "fileName": file_name,
            "subtitle": "End-to-end encrypted in your Vault · Sealed to requester key",
            "badge": "Encrypted artifact",
            **(
                {
                    "institutionBadge": {
                        "name": institution_name,
                        "monogram": institution_name[:2].upper(),
                    }
                }
                if has_named_portal
                else {}
            ),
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
            "id": "monthly_toggle",
            "component": "SwitchRow",
            "fieldName": "remindMonthly",
            "label": f"Remind me monthly for {requester_name}",
            "description": "Schedules a recurring monthly reminder in Tasks.",
            "defaultChecked": False,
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
                    "density": "compact",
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
