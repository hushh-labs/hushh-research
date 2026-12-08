# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Validated Morphy-One Google A2UI v1.0 surface builders for One Chat and Feed.

Every builder emits wire-compatible ``version: "1.0"`` ``createSurface`` messages
referencing ``hussh.ai:morphy-one/v1`` using closed semantic theme/accent tokens
and zero raw CSS or hex literals.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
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


_ALLOWED_CAPABILITY_ACCENTS = frozenset(
    {
        "neutral",
        "finance",
        "ria",
        "consent",
        "mail",
        "calendar",
        "wallet",
        "location",
        "pkm",
        "marketplace",
        "browser",
    }
)
_ALLOWED_SEMANTIC_ROLES = frozenset({"action", "success", "warning", "danger", "people", "neutral"})
_ALLOWED_SURFACE_TONES = frozenset({"default", "glass", "inset"})
_ALLOWED_DENSITIES = frozenset({"compact", "default", "prominent"})
_ALLOWED_ACTION_ALIGNS = frozenset({"start", "end", "between"})
_ALLOWED_ACTION_VARIANTS = frozenset({"primary", "secondary", "outline", "ghost", "destructive"})
_INPUT_COMPONENTS = frozenset(
    {
        "TextField",
        "SelectField",
        "ComboboxField",
        "DateRangeField",
        "CurrencyField",
        "SliderField",
        "SwitchRow",
        "CheckboxGroup",
        "RadioChoice",
        "OtpField",
        "PasswordField",
    }
)


def _catalog_property_enum(
    catalog: dict[str, Any],
    comp_name: str,
    prop_name: str,
    fallback: frozenset[str],
    *,
    def_name: str | None = None,
) -> frozenset[str]:
    defs = catalog.get("$defs") or {}
    if def_name:
        def_enum = (defs.get(def_name) or {}).get("enum")
        if isinstance(def_enum, list) and def_enum:
            return frozenset(def_enum)
    comp_schema = (catalog.get("components") or {}).get(comp_name) or {}
    prop_enum = ((comp_schema.get("properties") or {}).get(prop_name) or {}).get("enum")
    if isinstance(prop_enum, list) and prop_enum:
        return frozenset(prop_enum)
    return fallback


def validate_surface_message(message: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed programmatic validation against the synced Morphy-One A2UI v1.0 catalog.

    Enforces envelope shape, catalogId, unique non-empty component IDs, valid catalog
    component names, enum values, DataTable string length <= 200, uniform ActionRow
    density, at most 1 primary action per ActionRow, acyclic component graph from root,
    SurfaceCard nesting depth <= 1, and ActionRow placement after input components
    inside root.children.
    """
    if (
        not isinstance(message, dict)
        or message.get("version") != "1.0"
        or "createSurface" not in message
    ):
        raise ValueError("A2UI message must use version 1.0 createSurface envelope")
    surface = message["createSurface"]
    if not isinstance(surface, dict):
        raise ValueError("A2UI createSurface must be an object")
    if surface.get("catalogId") != ONE_A2UI_CATALOG_ID:
        raise ValueError(f"Unexpected A2UI catalogId: {surface.get('catalogId')!r}")
    catalog = load_morphy_one_a2ui_catalog()
    allowed = catalog_component_names()
    components = surface.get("components")
    if not isinstance(components, list) or not components:
        raise ValueError("A2UI createSurface requires non-empty components")

    action_item_props = (
        ((catalog.get("components") or {}).get("ActionRow") or {})
        .get("properties", {})
        .get("actions", {})
        .get("items", {})
        .get("properties", {})
    ) or {}
    allowed_action_variants = frozenset(
        (action_item_props.get("variant") or {}).get("enum") or _ALLOWED_ACTION_VARIANTS
    )
    allowed_action_roles = frozenset(
        (action_item_props.get("semanticRole") or {}).get("enum") or _ALLOWED_SEMANTIC_ROLES
    )
    allowed_action_densities = frozenset(
        (action_item_props.get("density") or {}).get("enum") or _ALLOWED_DENSITIES
    )

    nodes_by_id: dict[str, dict[str, Any]] = {}
    child_refs: list[str] = []
    for node in components:
        if not isinstance(node, dict):
            raise ValueError("A2UI component node must be an object")
        node_id = node.get("id")
        comp_name = node.get("component")
        if not isinstance(node_id, str) or not node_id.strip() or node_id in nodes_by_id:
            raise ValueError(f"Duplicate or invalid A2UI component id: {node_id!r}")
        if not isinstance(comp_name, str) or comp_name not in allowed:
            raise ValueError(f"Unknown Morphy-One A2UI component: {comp_name!r}")

        accent = node.get("capabilityAccent")
        if accent is not None:
            allowed_accents = _catalog_property_enum(
                catalog,
                comp_name,
                "capabilityAccent",
                _ALLOWED_CAPABILITY_ACCENTS,
                def_name="CapabilityAccent",
            )
            if accent not in allowed_accents:
                raise ValueError(f"Invalid A2UI capabilityAccent on {node_id!r}: {accent!r}")

        role = node.get("semanticRole")
        if role is not None:
            allowed_roles = _catalog_property_enum(
                catalog,
                comp_name,
                "semanticRole",
                _ALLOWED_SEMANTIC_ROLES,
                def_name="SemanticRole",
            )
            if role not in allowed_roles:
                raise ValueError(f"Invalid A2UI semanticRole on {node_id!r}: {role!r}")

        tone = node.get("surfaceTone")
        if tone is not None:
            allowed_tones = _catalog_property_enum(
                catalog,
                comp_name,
                "surfaceTone",
                _ALLOWED_SURFACE_TONES,
                def_name="SurfaceTone",
            )
            if tone not in allowed_tones:
                raise ValueError(f"Invalid A2UI surfaceTone on {node_id!r}: {tone!r}")

        density = node.get("density")
        if density is not None:
            allowed_densities = _catalog_property_enum(
                catalog,
                comp_name,
                "density",
                _ALLOWED_DENSITIES,
                def_name="Density",
            )
            if density not in allowed_densities:
                raise ValueError(f"Invalid A2UI density on {node_id!r}: {density!r}")

        if comp_name == "ActionRow":
            align = node.get("align")
            if align is not None:
                allowed_aligns = _catalog_property_enum(
                    catalog, "ActionRow", "align", _ALLOWED_ACTION_ALIGNS
                )
                if align not in allowed_aligns:
                    raise ValueError(f"Invalid ActionRow align on {node_id!r}: {align!r}")
            raw_actions = node.get("actions")
            if raw_actions is not None and not isinstance(raw_actions, list):
                raise ValueError(f"ActionRow actions must be a list on {node_id!r}")
            densities_seen: set[str] = set()
            primary_count = 0
            for act in raw_actions or []:
                if not isinstance(act, dict):
                    raise ValueError(f"ActionRow action must be an object on {node_id!r}")
                act_variant = act.get("variant")
                if act_variant is not None and act_variant not in allowed_action_variants:
                    raise ValueError(f"Invalid ActionRow variant: {act_variant!r}")
                if act_variant == "primary":
                    primary_count += 1
                act_role = act.get("semanticRole")
                if act_role is not None and act_role not in allowed_action_roles:
                    raise ValueError(f"Invalid ActionRow semanticRole: {act_role!r}")
                act_density = act.get("density")
                if act_density is not None and act_density not in allowed_action_densities:
                    raise ValueError(f"Invalid ActionRow density: {act_density!r}")
                densities_seen.add(act_density if act_density is not None else "default")
            if len(densities_seen) > 1:
                raise ValueError(
                    f"A2UI ActionRow {node_id!r} must use uniform density, "
                    f"got {sorted(densities_seen)!r}"
                )
            if primary_count > 1:
                raise ValueError(
                    f"A2UI ActionRow {node_id!r} allows at most 1 primary action, "
                    f"got {primary_count}"
                )

        if comp_name == "DataTable":
            table_label = node.get("label")
            if isinstance(table_label, str) and len(table_label) > 200:
                raise ValueError(f"A2UI DataTable label exceeds 200 chars on {node_id!r}")
            columns = node.get("columns")
            if isinstance(columns, list):
                for col in columns:
                    if isinstance(col, str) and len(col) > 200:
                        raise ValueError(f"A2UI DataTable column exceeds 200 chars on {node_id!r}")
            rows = node.get("rows")
            if isinstance(rows, list):
                for row in rows:
                    if isinstance(row, list):
                        for cell in row:
                            if isinstance(cell, str) and len(cell) > 200:
                                raise ValueError(
                                    f"A2UI DataTable cell exceeds 200 chars on {node_id!r}"
                                )

        if "children" in node and node["children"] is not None:
            children = node["children"]
            if not isinstance(children, list):
                raise ValueError(f"A2UI children on {node_id!r} must be a list")
            local_children: set[str] = set()
            for cid in children:
                if not isinstance(cid, str) or not cid.strip():
                    raise ValueError(f"Invalid A2UI child id on {node_id!r}: {cid!r}")
                if cid in local_children:
                    raise ValueError(f"Duplicate A2UI child id {cid!r} on {node_id!r}")
                local_children.add(cid)
                child_refs.append(cid)

        nodes_by_id[node_id] = node

    missing_children = [cid for cid in child_refs if cid not in nodes_by_id]
    if missing_children:
        raise ValueError(f"A2UI surface references missing child ids: {missing_children!r}")

    if "root" not in nodes_by_id:
        raise ValueError("A2UI createSurface requires a 'root' component")

    # Verify acyclic component graph and enforce SurfaceCard nesting depth <= 1 in O(V + E).
    visiting: set[str] = set()
    subtree_card_depth: dict[str, int] = {}

    def _visit_depth(nid: str) -> int:
        if nid in visiting:
            raise ValueError(f"A2UI component graph contains a cycle at {nid!r}")
        if nid in subtree_card_depth:
            return subtree_card_depth[nid]
        visiting.add(nid)
        node = nodes_by_id[nid]
        child_max = 0
        for cid in node.get("children") or []:
            depth = _visit_depth(cid)
            if depth > child_max:
                child_max = depth
        visiting.remove(nid)
        own = 1 if node.get("component") == "SurfaceCard" else 0
        total = own + child_max
        if total > 1:
            raise ValueError(f"A2UI SurfaceCard nesting depth exceeds 1 at {nid!r}")
        subtree_card_depth[nid] = total
        return total

    _visit_depth("root")
    for nid in nodes_by_id:
        if nid not in subtree_card_depth:
            _visit_depth(nid)

    # Enforce top-to-bottom reading order inside root.children: ActionRow after inputs.
    has_input_memo: dict[str, bool] = {}
    has_action_row_memo: dict[str, bool] = {}

    def _subtree_has_input(nid: str) -> bool:
        if nid in has_input_memo:
            return has_input_memo[nid]
        node = nodes_by_id[nid]
        result = node.get("component") in _INPUT_COMPONENTS or any(
            _subtree_has_input(cid) for cid in (node.get("children") or [])
        )
        has_input_memo[nid] = result
        return result

    def _subtree_has_action_row(nid: str) -> bool:
        if nid in has_action_row_memo:
            return has_action_row_memo[nid]
        node = nodes_by_id[nid]
        result = node.get("component") == "ActionRow" or any(
            _subtree_has_action_row(cid) for cid in (node.get("children") or [])
        )
        has_action_row_memo[nid] = result
        return result

    root_children = nodes_by_id["root"].get("children") or []
    seen_action_row = False
    for cid in root_children:
        cnode = nodes_by_id[cid]
        if cnode.get("component") == "ActionRow":
            seen_action_row = True
            continue
        child_has_input = _subtree_has_input(cid)
        if seen_action_row and child_has_input:
            raise ValueError(
                f"A2UI ActionRow must be placed after input components in root.children "
                f"(found input at {cid!r})"
            )
        if _subtree_has_action_row(cid) and not child_has_input:
            seen_action_row = True

    return message


def _compose_card_surface(
    *,
    surface_id: str,
    title: str,
    subtitle: str | None = None,
    capability_accent: str = "neutral",
    semantic_role: str | None = None,
    surface_tone: str | None = None,
    density: str | None = None,
    body_ids: Sequence[str] = (),
    input_ids: Sequence[str] = (),
    footer_actions: Sequence[dict[str, Any]] | None = None,
    footer_id: str = "actions",
    components: Sequence[dict[str, Any]] = (),
    data_model: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a single-layer SurfaceCard enforcing strict top-to-bottom slot order.

    Order: Header -> Body/Evidence -> Inputs -> Single Footer ActionRow
    (``align="end"``, uniform ``density="default"``, max 1 ``primary`` action).
    """
    root_children: list[str] = [*body_ids, *input_ids]
    root: dict[str, Any] = {
        "id": "root",
        "component": "SurfaceCard",
        "title": title,
        "capabilityAccent": capability_accent,
        "children": root_children,
    }
    if subtitle:
        root["subtitle"] = subtitle
    if semantic_role is not None:
        root["semanticRole"] = semantic_role
    if surface_tone is not None:
        root["surfaceTone"] = surface_tone
    if density is not None:
        root["density"] = density

    all_components: list[dict[str, Any]] = [root, *components]
    if footer_actions:
        normalized_actions: list[dict[str, Any]] = []
        primary_count = 0
        for raw_action in footer_actions:
            action = dict(raw_action)
            act_density = action.get("density", "default")
            if act_density != "default":
                raise ValueError(
                    f"Card footer ActionRow requires uniform density 'default', got {act_density!r}"
                )
            action["density"] = "default"
            if action.get("variant") == "primary":
                primary_count += 1
            normalized_actions.append(action)
        if primary_count > 1:
            raise ValueError(
                f"Card footer ActionRow allows at most 1 primary action, got {primary_count}"
            )
        root_children.append(footer_id)
        all_components.append(
            {
                "id": footer_id,
                "component": "ActionRow",
                "align": "end",
                "actions": normalized_actions,
            }
        )

    create_surface: dict[str, Any] = {
        "surfaceId": surface_id,
        "catalogId": ONE_A2UI_CATALOG_ID,
        "components": all_components,
    }
    if data_model is not None:
        create_surface["dataModel"] = data_model
    return validate_surface_message({"version": "1.0", "createSurface": create_surface})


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


def _format_offer_label(amount_cents: int, *, agreed: bool = False) -> str:
    if amount_cents <= 0:
        return "No fee · agreed" if agreed else "No fee"
    suffix = "agreed" if agreed else "offered"
    return f"{amount_cents:,} hussh Coins (${amount_cents / 100:,.2f}) {suffix}"


def _clamp_table_cell(raw: Any, *, max_len: int = 200) -> str:
    text = str(raw or "").strip()
    if len(text) <= max_len:
        return text
    return f"{text[: max_len - 1].rstrip()}…"


def build_mail_brief_surface(
    *,
    items: Sequence[Any],
    title: str = "Mail brief",
    subtitle: str | None = None,
    preview_rows: int = 3,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a validated Editorial Digest card for cited mail findings.

    Emits plain two-column rows (``Email``, ``Summary``) with every cell clamped
    to at most 200 characters and never includes opaque ``source_ref`` values.
    """
    rows: list[list[str]] = []
    for item in items:
        if isinstance(item, dict):
            subject = item.get("subject") or item.get("email") or "Mail"
            summary = item.get("detail") or item.get("summary") or item.get("state") or ""
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            subject = item[0] or "Mail"
            summary = item[1] or ""
        else:
            raise ValueError("Each mail brief item must be a mapping or (subject, summary) pair")
        rows.append([_clamp_table_cell(subject), _clamp_table_cell(summary)])
    if not rows:
        raise ValueError("Mail brief surface requires at least one cited row")
    safe_preview = max(1, min(20, int(preview_rows)))
    return _compose_card_surface(
        surface_id=surface_id or uuid4().hex,
        title=title,
        subtitle=subtitle,
        capability_accent="mail",
        body_ids=["findings"],
        components=[
            {
                "id": "findings",
                "component": "DataTable",
                "label": "Mail findings",
                "columns": ["Email", "Summary"],
                "rows": rows,
                "previewRows": safe_preview,
            }
        ],
    )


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
    safe_offer = max(0, min(50_000, offered_amount_cents))
    clean_purpose = purpose.strip()
    summary_rows: list[dict[str, str]] = [{"label": "Request", "value": question}]
    if clean_purpose and clean_purpose.lower() not in {
        "to review requested information",
        question.strip().lower(),
    }:
        summary_rows.append({"label": "Reason", "value": clean_purpose})
    return _compose_card_surface(
        surface_id=sid,
        title=f"Ask {recipient_name}",
        subtitle="Sent privately. Nothing runs or shares until they respond.",
        capability_accent="consent",
        surface_tone="default",
        body_ids=["request_summary"],
        input_ids=["bounty_offer"],
        components=[
            {
                "id": "request_summary",
                "component": "KeyValueList",
                "rows": summary_rows,
            },
            {
                "id": "bounty_offer",
                "component": "CurrencyField",
                "fieldName": "offeredAmountUsd",
                "label": "Optional offer (USD)",
                "description": (
                    "Leave at $0 to ask free, or offer $1 to $500 (100 hussh Coins = $1)."
                ),
                "currency": "USD",
                "defaultAmount": round(safe_offer / 100, 2),
                "min": 0,
                "max": 500,
            },
        ],
        footer_actions=[
            {
                "label": "Cancel",
                "intent": "cancel_open_ended_request",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Send request",
                "intent": "confirm_open_ended_request",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
                "requiresConfirmation": False,
            },
        ],
        data_model={
            "recipientName": recipient_name,
            "formatPreference": format_preference,
            "offeredAmountCents": safe_offer,
        },
    )


def build_owner_arrival_surface(
    *,
    request_id: str,
    requester_name: str,
    question: str,
    format_preference: FormatPreference = "either",
    offered_amount_cents: int = 0,
    local_vault_hint: str = "Private",
    negotiation_state: str | None = None,
    include_actions: bool = True,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the recipient's minimal zero-wake incoming request card.

    Uses canonical catalog ``semanticRole: "success"`` when ``negotiation_state``
    is ``"accepted"`` and defaults ``include_actions=True`` for rolling-deploy
    safety of older clients that expect inline footer actions.
    """
    _ = format_preference
    sid = surface_id or f"incoming_{request_id[:16]}"
    safe_amount = max(0, int(offered_amount_cents))
    normalized_neg = (negotiation_state or "").strip().lower()
    is_agreed = normalized_neg == "accepted"
    bounty_label = _format_offer_label(safe_amount, agreed=is_agreed)
    footer_actions = (
        [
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
        ]
        if include_actions
        else None
    )
    data_model: dict[str, Any] = {
        "requestId": request_id,
        "requesterName": requester_name,
        "offeredAmountCents": safe_amount,
    }
    if normalized_neg:
        data_model["negotiationState"] = normalized_neg
    return _compose_card_surface(
        surface_id=sid,
        title=f"Request from {requester_name}",
        subtitle="Private request. Check with One or reply directly.",
        capability_accent="consent",
        semantic_role="success" if is_agreed else "warning",
        body_ids=["badges", "details"],
        components=[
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
                "semanticRole": "success" if (is_agreed or safe_amount > 0) else "neutral",
            },
            {
                "id": "details",
                "component": "KeyValueList",
                "rows": [
                    {"label": "Asked for", "value": question},
                ],
            },
        ],
        footer_actions=footer_actions,
        data_model=data_model,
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
    """Compose the recipient's calm, first-principles post-check fulfillment card.

    Avoids hardcoded tool/connector buttons (such as Browser or Plaid) and
    multi-step tracker clutter so One inspects available sources naturally in
    rolling chat and invokes Sandbox Browser only when a web portal is needed.
    """
    _ = (institution_name, format_preference)
    sid = surface_id or f"fulfill_{request_id[:16]}"
    return _compose_card_surface(
        surface_id=sid,
        title=f"Respond to {requester_name}",
        subtitle=None,
        capability_accent="consent",
        footer_actions=[
            {
                "label": "Attach file",
                "intent": "open_statement_upload",
                "variant": "outline",
                "semanticRole": "action",
                "density": "default",
            },
            {
                "label": "Can't find it",
                "intent": "mark_open_ended_not_found",
                "variant": "ghost",
                "density": "default",
            },
        ],
        data_model={
            "requestId": request_id,
            "suggestBrowser": bool(suggest_browser),
        },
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
    safe_offer = max(0, min(50_000, offered_amount_cents))
    return _compose_card_surface(
        surface_id=sid,
        title=f"Ready to share with {requester_name}",
        subtitle="Saved in your Files. Confirm the amount and send a private copy.",
        capability_accent="consent",
        semantic_role="success",
        body_ids=["doc_tile"],
        input_ids=["price_field"],
        components=[
            {
                "id": "doc_tile",
                "component": "DocumentPreviewTile",
                "fileName": file_name,
                "subtitle": f"Private copy for {requester_name} · Yours stays in Files",
                "badge": "Private file",
                "previewIntent": "preview_local_vault_blob",
            },
            {
                "id": "price_field",
                "component": "CurrencyField",
                "fieldName": "releasePriceUsd",
                "label": "Price (USD)",
                "description": (
                    f"{requester_name} offered {safe_offer:,} hussh Coins "
                    f"(${safe_offer / 100:,.2f}). Accept, counter-price, or set $0 to share free."
                    if safe_offer > 0
                    else "Set $0 for free sharing, or enter $1 to $500 "
                    "(100 hussh Coins = $1) for escrow release."
                ),
                "currency": "USD",
                "defaultAmount": round(safe_offer / 100, 2),
                "min": 0,
                "max": 500,
            },
        ],
        footer_actions=[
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
        data_model={
            "requestId": request_id,
            "fileName": file_name,
            "offeredAmountCents": safe_offer,
        },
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
    return _compose_card_surface(
        surface_id=sid,
        title=title,
        subtitle=origin,
        capability_accent="browser",
        semantic_role="warning" if phase in {"needs_owner", "halted"} else "action",
        body_ids=["preview"],
        components=[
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
            }
        ],
        data_model={"taskId": task_id, "origin": origin, "phase": phase},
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
    return _compose_card_surface(
        surface_id=sid,
        title=file_name,
        subtitle=(
            "Saved permanently in your encrypted One Files library."
            if promoted
            else "Ready in encrypted staging. Download or tap Save to Files to keep permanently."
        ),
        capability_accent="pkm",
        surface_tone="default",
        body_ids=["document_tile"],
        components=[
            {
                "id": "document_tile",
                "component": "DocumentPreviewTile",
                "fileName": file_name,
                "subtitle": " · ".join(subtitle_parts),
                "badge": badge,
                "previewIntent": f"deliverable.preview:{file_id}",
            }
        ],
        footer_actions=[
            {
                "label": "Download",
                "intent": f"deliverable.download:{file_id}",
                "variant": "outline",
                "semanticRole": "neutral",
                "density": "default",
            },
            {
                "label": "Saved to Files" if promoted else "Save to Files",
                "intent": f"deliverable.save_to_files:{file_id}",
                "variant": "secondary" if promoted else "primary",
                "semanticRole": "success" if promoted else "action",
                "density": "default",
            },
        ],
        data_model={
            "fileId": file_id,
            "fileName": file_name,
            "mimeType": mime_type,
            "byteSize": byte_size,
            "threadId": thread_id,
            "promoted": promoted,
            "retentionDays": retention_days,
        },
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
    amount_label = "$0" if safe_proposed == 0 else f"${round(safe_proposed / 100)}"
    return _compose_card_surface(
        surface_id=sid,
        title=f"Counter offer for {counterpart_name}",
        subtitle="Nothing is sent until you confirm.",
        capability_accent="consent",
        body_ids=["summary"],
        input_ids=["counter_amount"],
        components=[
            {
                "id": "summary",
                "component": "KeyValueList",
                "rows": rows,
            },
            {
                "id": "counter_amount",
                "component": "CurrencyField",
                "fieldName": "counterAmountUsd",
                "label": "Proposed amount",
                "description": "100 hussh Coins = $1. Enter $0 to share free or up to $500.",
                "currency": "USD",
                "defaultAmount": round(safe_proposed / 100, 2),
                "min": 0,
                "max": 500,
            },
        ],
        footer_actions=[
            {
                "label": "Cancel",
                "intent": "cancel_open_ended_action",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": f"Counter {amount_label}",
                "intent": "confirm_open_ended_counter_offer",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "requestId": request_id,
            "counterpartName": counterpart_name,
            "proposedAmountCents": safe_proposed,
        },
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
    return _compose_card_surface(
        surface_id=sid,
        title="Remove shared access",
        subtitle=(
            "Removes the shared copy right away. Your original in Private Files "
            "stays untouched. Any copy already downloaded remains on that device."
        ),
        capability_accent="consent",
        semantic_role="danger",
        body_ids=["summary"],
        components=[
            {
                "id": "summary",
                "component": "KeyValueList",
                "rows": rows,
            }
        ],
        footer_actions=[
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
        data_model={
            "requestId": request_id,
            "counterpartName": counterpart_name,
        },
    )
