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


def build_open_ended_ask_surface(
    *,
    recipient_name: str,
    question: str,
    purpose: str,
    format_preference: FormatPreference = "pdf",
    period_start: str | None = None,
    period_end: str | None = None,
    offered_amount_cents: int = 0,
    institution_name: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose Chris's Main Chat open-ended ask card when target scopes are not yet discovered."""
    sid = surface_id or f"ask_{uuid4().hex[:16]}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Ask {recipient_name}",
            "subtitle": "Send a private request directly to their One chat. Nothing is sent until you tap Send.",
            "capabilityAccent": "ria",
            "surfaceTone": "default",
            **(
                {
                    "institutionBadge": {
                        "name": institution_name,
                        "monogram": institution_name[:2].upper(),
                    }
                }
                if institution_name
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
            "subtitle": "Connected in One · Zero-token arrival until they accept",
            "initials": "".join(part[0].upper() for part in recipient_name.split()[:2]) or "ON",
            "roleLabel": "Client",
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
            "label": "Format needed",
            "defaultValue": format_preference,
            "options": [
                {"value": "pdf", "label": "Official PDF"},
                {"value": "structured", "label": "Live holdings"},
                {"value": "either", "label": "Either"},
            ],
        },
        {
            "id": "period_range",
            "component": "DateRangeField",
            "fieldName": "statementPeriod",
            "label": "Statement period (optional)",
            **({"defaultStart": period_start} if period_start else {}),
            **({"defaultEnd": period_end} if period_end else {}),
        },
        {
            "id": "bounty_offer",
            "component": "CurrencyField",
            "fieldName": "offeredAmountUsd",
            "label": "Optional offer (USD)",
            "description": "Leave at $0 for trusted client sharing, or attach an upfront offer.",
            "currency": "USD",
            "defaultAmount": round(max(0, offered_amount_cents) / 100, 2),
            "min": 0,
            "max": 10000,
        },
        {
            "id": "remind_monthly",
            "component": "SwitchRow",
            "fieldName": "remindMonthly",
            "label": "Request monthly updates",
            "description": "Suggest a recurring monthly statement reminder once approved.",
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
                    "offeredAmountCents": max(0, offered_amount_cents),
                },
            },
        }
    )


def build_owner_arrival_surface(
    *,
    request_id: str,
    requester_name: str,
    question: str,
    format_preference: FormatPreference = "pdf",
    offered_amount_cents: int = 0,
    local_vault_hint: str = "Not in Vault yet",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose Manish's zero-token incoming request card inside Main Chat."""
    sid = surface_id or f"incoming_{request_id[:16]}"
    format_label = {
        "pdf": "Official PDF statement",
        "structured": "Live structured holdings",
        "either": "PDF or live holdings",
    }[format_preference]
    bounty_label = (
        f"${offered_amount_cents / 100:,.2f} offered" if offered_amount_cents > 0 else "No fee ($0)"
    )
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Request from {requester_name}",
            "subtitle": "No AI compute has run yet. Tap Check with One to review fulfillment options.",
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
            "roleLabel": "Advisor",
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
    institution_name: str = "Charles Schwab",
    format_preference: FormatPreference = "pdf",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose Manish's post-check fulfillment router card (Confidential Browser / Plaid / Upload)."""
    sid = surface_id or f"fulfill_{request_id[:16]}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Choose how to fulfill for {requester_name}",
            "subtitle": "Files save encrypted in your Vault Blob Store first; nothing is shared until you approve release.",
            "capabilityAccent": "finance",
            "institutionBadge": {
                "name": institution_name,
                "subtitle": "Not linked in your Vault yet",
                "monogram": institution_name[:2].upper(),
            },
            "children": ["steps", "notice", "monthly_toggle", "actions"],
        },
        {
            "id": "steps",
            "component": "StepTracker",
            "steps": [
                {"label": "Request received", "status": "completed"},
                {"label": "Fetch into Vault", "status": "active"},
                {"label": "Seal & release", "status": "pending"},
            ],
        },
        {
            "id": "notice",
            "component": "AlertBanner",
            "title": (
                "Official PDF statement requested"
                if format_preference == "pdf"
                else "Choose live holdings or official PDF"
            ),
            "description": (
                "Plaid provides live positions and balances. Confidential Browser pulls the official custodian PDF directly into your encrypted Vault."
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
            "actions": [
                {
                    "label": "Fetch PDF in Browser",
                    "intent": "open_confidential_browser_task",
                    "variant": "primary",
                    "semanticRole": "action",
                    "density": "default",
                },
                {
                    "label": "Link via Plaid",
                    "intent": "open_plaid_link",
                    "variant": "secondary",
                    "density": "compact",
                },
                {
                    "label": "Upload PDF",
                    "intent": "open_statement_upload",
                    "variant": "outline",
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
                    "requestId": request_id,
                    "institutionName": institution_name,
                    "formatPreference": format_preference,
                },
            },
        }
    )


def build_vault_blob_release_surface(
    *,
    request_id: str,
    requester_name: str,
    file_name: str,
    institution_name: str = "Charles Schwab",
    offered_amount_cents: int = 0,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose Manish's encrypted Vault Blob preview & bounty/counter-price release card."""
    sid = surface_id or f"release_{request_id[:16]}"
    components: list[dict[str, Any]] = [
        {
            "id": "root",
            "component": "SurfaceCard",
            "title": f"Ready to share with {requester_name}",
            "subtitle": "Saved privately in your encrypted Vault Blob Store. Confirm price and release a sealed copy.",
            "capabilityAccent": "consent",
            "semanticRole": "success",
            "children": ["doc_tile", "price_field", "monthly_toggle", "actions"],
        },
        {
            "id": "doc_tile",
            "component": "DocumentPreviewTile",
            "fileName": file_name,
            "subtitle": "Encrypted in Owner Vault Blob Store · Registered as Brokerage Statements",
            "badge": "Encrypted PDF",
            "institutionBadge": {
                "name": institution_name,
                "monogram": institution_name[:2].upper(),
            },
            "previewIntent": "preview_local_vault_blob",
        },
        {
            "id": "price_field",
            "component": "CurrencyField",
            "fieldName": "releasePriceUsd",
            "label": "Release price (USD)",
            "description": (
                f"{requester_name} offered ${offered_amount_cents / 100:,.2f}. Accept, counter-price, or set $0 to share free."
                if offered_amount_cents > 0
                else "Set $0 for free sharing, or enter an amount to stage behind paid checkout."
            ),
            "currency": "USD",
            "defaultAmount": round(max(0, offered_amount_cents) / 100, 2),
            "min": 0,
            "max": 10000,
        },
        {
            "id": "monthly_toggle",
            "component": "SwitchRow",
            "fieldName": "remindMonthly",
            "label": f"Remind me monthly for {requester_name}",
            "description": "Schedules a recurring monthly reminder in Tasks.",
            "defaultChecked": True,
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
                    "offeredAmountCents": max(0, offered_amount_cents),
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
