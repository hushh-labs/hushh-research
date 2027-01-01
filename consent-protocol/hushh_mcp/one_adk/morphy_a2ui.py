# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Validated Morphy-One Google A2UI v1.0 surface builders for One Chat and Feed.

Every builder emits wire-compatible ``version: "1.0"`` ``createSurface`` messages
referencing ``hussh.ai:morphy-one/v1`` using closed semantic theme/accent tokens
and zero raw CSS or hex literals.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from datetime import date as _dt_date
from datetime import datetime as _dt_datetime
from datetime import timedelta as _dt_timedelta
from functools import lru_cache
from typing import Any, Literal
from urllib.parse import urlparse
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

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
_MAIL_PROPOSAL_ID_ALLOWED = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
)
_MAIL_PLACEHOLDER_RECIPIENTS = frozenset(
    {"recipient", "(no recipient)", "no recipient", "unknown", "none", "n/a", "tbd"}
)
_MAIL_PLACEHOLDER_SUBJECTS = frozenset(
    {"(no subject)", "no subject", "subject", "none", "n/a", "tbd"}
)
_MAIL_DRAFT_TITLES = frozenset(
    {
        "review email draft",
        "review reply draft",
        "review forward draft",
        "review forwarded draft",
    }
)


def _is_valid_mail_proposal_id(value: str) -> bool:
    if not value.startswith("gmod_"):
        return False
    suffix = value[5:]
    return 16 <= len(suffix) <= 64 and all(ch in _MAIL_PROPOSAL_ID_ALLOWED for ch in suffix)


def _has_valid_recipient_email(value: str) -> bool:
    for part in value.replace(";", ",").split(","):
        token = part.strip()
        if "<" in token and ">" in token:
            token = token.split("<", 1)[1].split(">", 1)[0].strip()
        if not token or any(ch.isspace() for ch in token) or token.count("@") != 1:
            continue
        local, domain = token.split("@", 1)
        if (
            local
            and domain
            and "." in domain
            and not domain.startswith(".")
            and not domain.endswith(".")
        ):
            return True
    return False


def _validate_sendable_mail_draft_surface(
    surface: Mapping[str, Any], nodes_by_id: Mapping[str, dict[str, Any]]
) -> None:
    """Reject empty or unsealed sendable email draft cards before rendering."""
    raw_dm = surface.get("dataModel")
    data_model: Mapping[str, Any] = raw_dm if isinstance(raw_dm, Mapping) else {}
    settled_status = str(data_model.get("settledStatus") or "").strip().lower()
    if settled_status in {"confirmed", "dismissed"}:
        return

    review_send_targets: list[str] = []
    has_review_send = False
    for node in nodes_by_id.values():
        if node.get("component") in {"ActionRow", "ButtonGroupRow"}:
            for act in node.get("actions") or []:
                if not isinstance(act, Mapping):
                    continue
                intent = str(act.get("intent") or "").strip()
                if intent == "mail.review_send" or intent.startswith("mail.review_send:"):
                    has_review_send = True
                    _, _, raw_target = intent.partition(":")
                    review_send_targets.append(raw_target.strip())

    root = nodes_by_id.get("root") or {}
    root_title = str(root.get("title") or "").strip()
    is_mail_draft = (
        str(data_model.get("surfaceKind") or "").strip().lower() == "mail_draft"
        or has_review_send
        or (
            root.get("component") == "SurfaceCard"
            and root.get("capabilityAccent") == "mail"
            and root_title.lower() in _MAIL_DRAFT_TITLES
        )
    )
    if not is_mail_draft:
        return

    dm_pid = str(data_model.get("proposalId") or "").strip()
    if not _is_valid_mail_proposal_id(dm_pid):
        raise ValueError(
            "Sendable email draft surface requires a server-sealed proposalId (gmod_...)"
        )
    for target_pid in review_send_targets:
        if not _is_valid_mail_proposal_id(target_pid):
            raise ValueError(
                "mail.review_send action requires a server-sealed proposalId (gmod_...)"
            )
        if target_pid != dm_pid:
            raise ValueError("mail.review_send proposalId must match dataModel.proposalId")

    to_candidates: list[str] = []
    subject_candidates: list[str] = []
    body_candidates: list[str] = []
    if isinstance(data_model.get("to"), str) and data_model["to"].strip():
        to_candidates.append(data_model["to"].strip())
    if isinstance(data_model.get("subject"), str) and data_model["subject"].strip():
        subject_candidates.append(data_model["subject"].strip())
    for key in ("body", "bodyPreview"):
        if isinstance(data_model.get(key), str) and data_model[key].strip():
            body_candidates.append(data_model[key].strip())

    for node in nodes_by_id.values():
        comp = node.get("component")
        if comp == "KeyValueList":
            for row in node.get("rows") or []:
                if not isinstance(row, Mapping):
                    continue
                lbl = str(row.get("label") or "").strip().lower()
                val = str(row.get("value") or "").strip()
                if lbl == "to":
                    if not val or val.lower() in _MAIL_PLACEHOLDER_RECIPIENTS:
                        raise ValueError(
                            "Sendable email draft surface cannot use an empty or placeholder recipient"
                        )
                    to_candidates.append(val)
                elif lbl == "subject":
                    if val.lower() in _MAIL_PLACEHOLDER_SUBJECTS:
                        raise ValueError(
                            "Sendable email draft surface cannot use a placeholder subject"
                        )
                    if val:
                        subject_candidates.append(val)
        elif comp == "TextBlock":
            txt = str(node.get("text") or "").strip()
            if txt:
                body_candidates.append(txt)

    if any(val.lower() in _MAIL_PLACEHOLDER_RECIPIENTS for val in to_candidates):
        raise ValueError("Sendable email draft surface cannot use a placeholder recipient")
    if not any(_has_valid_recipient_email(val) for val in to_candidates):
        raise ValueError("Sendable email draft surface requires a valid recipient email address")
    if any(val.lower() in _MAIL_PLACEHOLDER_SUBJECTS for val in subject_candidates):
        raise ValueError("Sendable email draft surface cannot use a placeholder subject")
    has_valid_subject = any(
        val and val.lower() not in _MAIL_PLACEHOLDER_SUBJECTS for val in subject_candidates
    )
    has_valid_body = any(bool(val) for val in body_candidates)
    if not has_valid_subject and not has_valid_body:
        raise ValueError("Sendable email draft surface requires a subject or message body")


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

        if comp_name == "TabsView":
            tabs = node.get("tabs")
            if not isinstance(tabs, list) or not tabs:
                raise ValueError(f"A2UI TabsView on {node_id!r} requires non-empty tabs")
            local_tab_children: set[str] = set()
            for tab in tabs:
                if not isinstance(tab, dict):
                    raise ValueError(f"A2UI TabsView tab on {node_id!r} must be an object")
                cid = tab.get("childId")
                if not isinstance(cid, str) or not cid.strip():
                    raise ValueError(f"Invalid A2UI TabsView childId on {node_id!r}: {cid!r}")
                if cid in local_tab_children:
                    raise ValueError(f"Duplicate A2UI TabsView childId {cid!r} on {node_id!r}")
                local_tab_children.add(cid)
                child_refs.append(cid)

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

    def _node_child_ids(node: dict[str, Any]) -> list[str]:
        out = list(node.get("children") or [])
        if node.get("component") == "TabsView":
            for tab in node.get("tabs") or []:
                if isinstance(tab, dict) and isinstance(tab.get("childId"), str):
                    out.append(tab["childId"])
        return out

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
        for cid in _node_child_ids(node):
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
            _subtree_has_input(cid) for cid in _node_child_ids(node)
        )
        has_input_memo[nid] = result
        return result

    def _subtree_has_action_row(nid: str) -> bool:
        if nid in has_action_row_memo:
            return has_action_row_memo[nid]
        node = nodes_by_id[nid]
        result = node.get("component") == "ActionRow" or any(
            _subtree_has_action_row(cid) for cid in _node_child_ids(node)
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

    _validate_sendable_mail_draft_surface(surface, nodes_by_id)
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


def _safe_open_mail_url(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    candidate = raw.strip()
    if not candidate or len(candidate) > 512 or any(ch.isspace() for ch in candidate):
        return None
    parsed = urlparse(candidate)
    if parsed.scheme != "https" or not parsed.netloc:
        return None
    return candidate


def build_mail_brief_surface(
    *,
    items: Sequence[Any],
    title: str = "Mail brief",
    subtitle: str | None = None,
    preview_rows: int = 3,
    account_labels: Sequence[str] = (),
    follow_up_chips: Sequence[dict[str, str]] = (),
    footer_actions: Sequence[dict[str, Any]] | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a validated Editorial Digest card for cited mail findings.

    Emits plain two-column rows (``Email``, ``Summary``) with every cell clamped
    to at most 200 characters and never includes opaque ``source_ref`` values.
    Preserves readable subject, sender, date, snippet, and clickable ``Open mail``
    URL metadata on ``dataModel.messages`` when provided by structured mail items.
    """
    rows: list[list[str]] = []
    mail_items: list[dict[str, Any]] = []
    has_rich_metadata = False
    for item in items:
        if isinstance(item, dict):
            subject = str(item.get("subject") or item.get("email") or "Mail").strip() or "Mail"
            sender = str(item.get("from") or item.get("sender") or "").strip()
            raw_date = item.get("received_at_local") or item.get("received_at") or item.get("date")
            date_label = (
                format_human_a2ui_datetime(raw_date)
                or (str(raw_date).strip() if isinstance(raw_date, str) else "")
            ).strip()
            base_detail = str(
                item.get("detail")
                or item.get("summary")
                or item.get("snippet")
                or item.get("state")
                or ""
            ).strip()
            summary_parts: list[str] = []
            if sender and (not base_detail or sender.lower() not in base_detail.lower()):
                summary_parts.append(sender)
            if date_label and (not base_detail or date_label.lower() not in base_detail.lower()):
                summary_parts.append(date_label)
            if base_detail:
                summary_parts.append(base_detail)
            summary = " · ".join(summary_parts) if summary_parts else "Matched message"
            open_url = _safe_open_mail_url(
                item.get("gmail_web_link") or item.get("open_mail_url") or item.get("url")
            )
            if sender or date_label or open_url:
                has_rich_metadata = True
            entry: dict[str, Any] = {"subject": _clamp_table_cell(subject, max_len=200)}
            if sender:
                entry["sender"] = sender[:120]
            if date_label:
                entry["date"] = date_label[:60]
            if base_detail:
                entry["snippet"] = base_detail[:240]
            if open_url:
                entry["openMailUrl"] = open_url
                entry["openMailLabel"] = "Open mail"
            mail_items.append(entry)
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            subject = str(item[0] or "Mail").strip() or "Mail"
            summary = str(item[1] or "").strip()
        else:
            raise ValueError("Each mail brief item must be a mapping or (subject, summary) pair")
        rows.append([_clamp_table_cell(subject), _clamp_table_cell(summary)])
    if not rows:
        raise ValueError("Mail brief surface requires at least one cited row")
    safe_preview = max(1, min(20, int(preview_rows)))
    body_ids: list[str] = []
    components: list[dict[str, Any]] = []
    clean_accounts = [str(a).strip()[:80] for a in account_labels if str(a).strip()][:4]
    if clean_accounts:
        badge_ids = [f"mail_acct_{idx}" for idx in range(len(clean_accounts))]
        body_ids.append("mail_accounts")
        components.append(
            {
                "id": "mail_accounts",
                "component": "SectionStack",
                "direction": "horizontal",
                "gap": "tight",
                "children": badge_ids,
            }
        )
        for idx, label in enumerate(clean_accounts):
            components.append(
                {
                    "id": badge_ids[idx],
                    "component": "StatusBadge",
                    "label": label,
                    "semanticRole": "neutral",
                }
            )
    body_ids.append("findings")
    components.append(
        {
            "id": "findings",
            "component": "DataTable",
            "label": "Mail findings",
            "columns": ["Email", "Summary"],
            "rows": rows,
            "previewRows": safe_preview,
        }
    )
    clean_chips = [
        {
            "label": str(chip.get("label") or "").strip()[:80],
            "prompt": str(chip.get("prompt") or "").strip()[:240],
        }
        for chip in follow_up_chips
        if isinstance(chip, dict)
        and str(chip.get("label") or "").strip()
        and str(chip.get("prompt") or "").strip()
    ][:6]
    if clean_chips:
        body_ids.append("mail_chips")
        components.append(
            {
                "id": "mail_chips",
                "component": "FollowUpChips",
                "chips": clean_chips,
            }
        )
    data_model = (
        {"surfaceKind": "mail_brief", "messages": mail_items}
        if has_rich_metadata and mail_items
        else None
    )
    return _compose_card_surface(
        surface_id=surface_id or uuid4().hex,
        title=title,
        subtitle=subtitle,
        capability_accent="mail",
        body_ids=body_ids,
        components=components,
        footer_actions=footer_actions,
        data_model=data_model,
    )


def build_mail_fact_surface(card: dict[str, Any]) -> dict[str, Any]:
    """One appointment, booking, order or delivery, as the email states it.

    Chip prompts name the email by number and never carry its text: a tap sends the prompt
    as the owner's own words, and an email must not be able to write those.
    """
    number = int(card["number"])
    chips = [{"label": "Open email", "prompt": f"Read email #{number} in full."}]
    labels = {label for label, _ in card["facts"]}
    if card["kind"] in {"appointment", "booking"} and "Date" in labels:
        prompt = f"Add the {card['kind']} in email #{number} to my calendar."
        chips.insert(0, {"label": "Add to calendar", "prompt": prompt})
    return _compose_card_surface(
        surface_id=uuid4().hex,
        title=card["title"],
        subtitle=card["sender"],
        capability_accent="mail",
        body_ids=["facts", "next"],
        components=[
            {
                "id": "facts",
                "component": "KeyValueList",
                "rows": [{"label": label, "value": value} for label, value in card["facts"]],
            },
            {"id": "next", "component": "FollowUpChips", "chips": chips},
        ],
        data_model={"surfaceKind": "mail_facts"},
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
    status_text: str = "Browsing privately for you",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the Private Browser inline LivePreviewFrame A2UI surface."""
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


_CONNECTOR_METADATA: dict[str, tuple[str, str, str, bool]] = {
    "gmail": (
        "Gmail",
        "mail",
        "Read mail, summarize threads, and stage drafts within the permissions you grant.",
        True,
    ),
    "calendar": (
        "Google Calendar",
        "calendar",
        "Check availability, surface schedule conflicts, and propose reviewed events.",
        True,
    ),
    "drive": (
        "Google Drive",
        "pkm",
        "Search selected documents, compile notes, and stage reviewed file shares.",
        True,
    ),
    "contacts": (
        "Google Contacts",
        "consent",
        "Look up recipient names and addresses privately when preparing messages or invites.",
        True,
    ),
    "plaid": (
        "Bank & Investments",
        "finance",
        "Sync linked institution balances, cash flow, and investment holdings privately.",
        True,
    ),
    "stripe": (
        "Payouts",
        "wallet",
        "Manage payouts and settlement details for approved requests.",
        False,
    ),
    "stripe_paying": (
        "Stripe Paying",
        "wallet",
        "Connect a payment method to prepare bill and subscription payments. Nothing is charged before you tap confirm.",
        False,
    ),
    "location": (
        "Location",
        "location",
        "Share your turn location with One or coordinate trusted-circle check-ins.",
        False,
    ),
    "custom": (
        "Custom Connections",
        "marketplace",
        "Connect external tools and services with your approval before any changes are made.",
        True,
    ),
}


def build_connector_status_surface(
    *,
    provider: str,
    status: str = "connect_required",
    accounts: Sequence[dict[str, Any]] = (),
    saved_connectors: Sequence[dict[str, Any]] = (),
    note: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a unified Morphy-One A2UI v1.0 Connector card across all 8 connectors."""
    key = (provider or "").strip().lower()
    if key not in _CONNECTOR_METADATA:
        raise ValueError(f"Unsupported connector provider for A2UI surface: {provider!r}")
    label, accent, purpose, supports_multiple = _CONNECTOR_METADATA[key]
    norm_status = (status or "connect_required").strip().lower()
    # Opaque, because the app keeps the ids of settled cards on the device.
    sid = surface_id or uuid4().hex

    review_access = norm_status in {"unavailable", "permission_required"}
    is_connected = norm_status in {"connected", "ok", "api_available", "manage_available", "ready"}
    is_reconnect = norm_status in {"reconnect_required", "reconnect_needed", "expired"}
    is_owner_cloud_only = norm_status in {"owner_cloud_required", "unsupported_custody"}
    is_permission_needed = norm_status in {
        "needs_location_permission",
        "not_granted",
        "denied",
        "not_provided",
    }

    if is_owner_cloud_only:
        badge_label = "Owner cloud required"
        badge_role = "warning"
        card_title = f"{label} requires Deploy to Your Own Cloud"
    elif review_access:
        badge_label = "Check failed" if norm_status == "unavailable" else "Permission required"
        badge_role = "warning"
        card_title = f"Review {label} access"
    elif is_reconnect:
        badge_label = "Reconnect required"
        badge_role = "warning"
        card_title = f"Reconnect {label} to continue"
    elif is_permission_needed:
        badge_label = "Permission required"
        badge_role = "warning"
        card_title = f"Enable {label} to continue"
    elif is_connected:
        badge_label = "Connected"
        badge_role = "success"
        card_title = f"{label} connection"
    else:
        badge_label = "Not connected"
        badge_role = "action"
        card_title = f"Connect {label} to continue"

    body_ids: list[str] = ["status_badge"]
    components: list[dict[str, Any]] = [
        {
            "id": "status_badge",
            "component": "StatusBadge",
            "label": badge_label,
            "semanticRole": badge_role,
        }
    ]

    if is_owner_cloud_only:
        body_ids.append("custody_alert")
        components.append(
            {
                "id": "custody_alert",
                "component": "AlertBanner",
                "title": "Restricted to owner-cloud deployments",
                "description": (
                    note.strip()[:480]
                    if note and note.strip()
                    else "Google Contacts runs exclusively inside Deploy to Your Own Cloud so directory records stay in your project."
                ),
                "semanticRole": "warning",
            }
        )
    elif note and note.strip():
        body_ids.append("status_note")
        components.append(
            {
                "id": "status_note",
                "component": "TextBlock",
                "text": note.strip()[:480],
                "emphasis": "muted",
            }
        )

    roster_rows: list[list[str]] = []
    for acct in accounts[:12]:
        if not isinstance(acct, dict):
            continue
        acct_name = _clamp_table_cell(
            acct.get("email")
            or acct.get("label")
            or acct.get("institution")
            or acct.get("name")
            or label,
            max_len=80,
        )
        acct_raw_state = str(
            acct.get("status") or ("Primary" if acct.get("primary") else "Connected")
        ).strip()
        acct_state = _clamp_table_cell(
            "Primary"
            if acct.get("primary")
            and acct_raw_state.lower() in {"connected", "ok", "active", "primary"}
            else _humanize_a2ui_status(acct_raw_state),
            max_len=60,
        )
        roster_rows.append([acct_name, acct_state])
    for item in saved_connectors[:12]:
        if not isinstance(item, dict):
            continue
        srv_name = _clamp_table_cell(item.get("name") or "Custom connection", max_len=80)
        srv_state = _clamp_table_cell(
            _humanize_a2ui_status(str(item.get("status") or "Saved")),
            max_len=60,
        )
        roster_rows.append([srv_name, srv_state])

    if roster_rows:
        body_ids.append("account_roster")
        components.append(
            {
                "id": "account_roster",
                "component": "DataTable",
                "label": f"{label} accounts",
                "columns": ["Account", "Status"],
                "rows": roster_rows,
                "previewRows": 5,
            }
        )
    elif not (note and note.strip()):
        body_ids.append("connector_purpose")
        components.append(
            {
                "id": "connector_purpose",
                "component": "TextBlock",
                "text": purpose,
                "emphasis": "muted",
            }
        )

    if is_owner_cloud_only or review_access:
        actions = [
            {
                "label": "Deployment settings" if is_owner_cloud_only else "Review access",
                "intent": f"connector.open_hub:{key}",
                "variant": "outline",
                "density": "default",
            }
        ]
    elif is_reconnect:
        actions = [
            {
                "label": "Refresh status",
                "intent": f"connector.refresh:{key}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": f"Reconnect {label}",
                "intent": f"connector.reconnect:{key}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ]
    elif is_connected:
        actions = [
            {
                "label": "Refresh status",
                "intent": f"connector.refresh:{key}",
                "variant": "outline",
                "density": "default",
            },
            (
                {
                    "label": (
                        "Link another bank"
                        if key == "plaid"
                        else "Add connection"
                        if key == "custom"
                        else "Add another account"
                    ),
                    "intent": f"connector.add_account:{key}",
                    "variant": "primary",
                    "semanticRole": "action",
                    "density": "default",
                }
                if supports_multiple
                else {
                    "label": "Manage access",
                    "intent": f"connector.open_hub:{key}",
                    "variant": "secondary",
                    "density": "default",
                }
            ),
        ]
    else:
        connect_label = (
            "Enable location"
            if key == "location"
            else "Add connection"
            if key == "custom"
            else "Set up payouts"
            if key == "stripe"
            else "Connect payment method"
            if key == "stripe_paying"
            else f"Connect {label}"
        )
        actions = [
            {
                "label": "All connectors",
                "intent": f"connector.open_hub:{key}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": connect_label,
                "intent": f"connector.connect:{key}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ]

    return _compose_card_surface(
        surface_id=sid,
        title=card_title,
        subtitle="One uses only what you allow, and your sign-in stays private to you.",
        capability_accent=accent,
        semantic_role="warning" if (is_reconnect or is_owner_cloud_only or review_access) else None,
        body_ids=body_ids,
        components=components,
        footer_actions=actions,
        data_model={
            "surfaceKind": "connector_status",
            "provider": key,
            "status": norm_status,
            **({"purpose": "paying"} if key == "stripe_paying" else {}),
        },
    )


def build_payment_preparation_surface(
    *,
    merchant: str,
    amount: float,
    currency: str = "USD",
    due_date: str = "",
    billing_cycle: str = "one_time",
    paying_method: Mapping[str, Any] | None = None,
    bill_url: str | None = None,
    proposal_id: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a confirmation-gated bill payment preparation surface (never charges before tap)."""
    clean_merchant = str(merchant or "Bill payment").strip()[:120] or "Bill payment"
    clean_currency = str(currency or "USD").strip().upper()[:3] or "USD"
    rounded_amount = round(float(amount), 2)
    amount_display = (
        f"${rounded_amount:,.2f}"
        if clean_currency == "USD"
        else f"{clean_currency} {rounded_amount:,.2f}"
    )
    clean_due = str(due_date or "").strip()[:40]
    clean_cycle = str(billing_cycle or "one_time").strip().lower()
    cycle_labels = {
        "one_time": "One-time",
        "monthly": "Monthly",
        "quarterly": "Quarterly",
        "annual": "Annual",
    }
    cycle_display = cycle_labels.get(clean_cycle, clean_cycle.replace("_", " ").title())
    pm = dict(paying_method) if isinstance(paying_method, Mapping) else {}
    pm_connected = bool(pm.get("connected") is True)
    pm_brand = str(pm.get("brand") or "").strip()
    pm_last4 = str(pm.get("last4") or "").strip()[-4:]
    if pm_connected:
        pm_label = (
            f"{pm_brand.title()} ending in {pm_last4}"
            if pm_brand and pm_last4
            else (pm_brand.title() if pm_brand else "Connected Stripe payment method")
        )
    else:
        pm_label = "Not connected yet"

    pid = str(proposal_id or f"billpay_{uuid4().hex[:12]}").strip()
    sid = surface_id or f"payment_prep_{uuid4().hex[:12]}"
    rows: list[dict[str, str]] = [
        {"label": "Merchant", "value": clean_merchant},
        {"label": "Amount", "value": amount_display},
        {"label": "Billing cycle", "value": cycle_display},
    ]
    if clean_due:
        rows.append({"label": "Due date", "value": clean_due})
    rows.append({"label": "Payment method", "value": pm_label})
    rows.append({"label": "Charge status", "value": "Not charged (waiting for confirmation)"})

    body_ids: list[str] = ["payment_status_badge", "payment_details"]
    components: list[dict[str, Any]] = [
        {
            "id": "payment_status_badge",
            "component": "StatusBadge",
            "label": "Confirmation required" if pm_connected else "Payment method needed",
            "semanticRole": "action" if pm_connected else "warning",
        },
        {
            "id": "payment_details",
            "component": "KeyValueList",
            "rows": rows,
        },
    ]

    footer_actions: list[dict[str, Any]]
    if not pm_connected:
        body_ids.append("payment_setup_banner")
        components.append(
            {
                "id": "payment_setup_banner",
                "component": "AlertBanner",
                "title": "Connect a payment method to pay directly",
                "description": (
                    "Connect a card or Link through Stripe Paying setup (zero charge during setup), "
                    "or continue in Private Browser paused before the final payment button."
                ),
                "semanticRole": "warning",
            }
        )
        footer_actions = [
            {
                "label": "Not now",
                "intent": f"payment.cancel:{pid}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Connect payment method",
                "intent": "connector.connect:stripe_paying",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ]
    else:
        footer_actions = [
            {
                "label": "Cancel",
                "intent": f"payment.cancel:{pid}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Confirm payment",
                "intent": f"payment.confirm:{pid}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
                "requiresConfirmation": True,
            },
        ]

    safe_bill_url = _safe_open_mail_url(bill_url) if bill_url else None
    return _compose_card_surface(
        surface_id=sid,
        title=f"Review payment to {clean_merchant}",
        subtitle="Nothing is charged before you tap confirm.",
        capability_accent="wallet",
        semantic_role="warning" if not pm_connected else None,
        body_ids=body_ids,
        components=components,
        footer_actions=footer_actions,
        data_model={
            "surfaceKind": "payment_preparation",
            "proposalId": pid,
            "merchant": clean_merchant,
            "amount": rounded_amount,
            "currency": clean_currency,
            "dueDate": clean_due,
            "billingCycle": clean_cycle,
            "charged": False,
            "payingMethodConnected": pm_connected,
            **({"billUrl": safe_bill_url} if safe_bill_url else {}),
        },
    )


def build_finance_portfolio_surface(
    *,
    section: Literal["holdings", "allocation", "performance", "sources"] = "holdings",
    surface_id: str | None = None,
    currency: str | None = None,
) -> dict[str, Any]:
    """Compose the client-hydrated Portfolio Editorial Ledger A2UI v1.0 surface.

    Zero plaintext portfolio numbers are serialized on the server: ``@path`` bindings
    hydrate in 0ms from the unlocked client vault inside ``A2uiSurfaceView``.
    """
    if section not in {"holdings", "allocation", "performance", "sources"}:
        raise ValueError(f"Unsupported portfolio section: {section!r}")
    sid = surface_id or f"portfolio_{section}_{uuid4().hex[:12]}"
    clean_currency = str(currency or "USD").strip().upper()[:8] or "USD"
    return _compose_card_surface(
        surface_id=sid,
        title="Portfolio overview",
        subtitle={"@path": "/portfolio/asOfLabel"},  # type: ignore[arg-type]
        capability_accent="finance",
        body_ids=["portfolio_metrics", "portfolio_tabs"],
        components=[
            {
                "id": "portfolio_metrics",
                "component": "MetricStrip",
                "items": [
                    {
                        "label": "Total value",
                        "value": {"@path": "/portfolio/totalValue"},
                        "delta": {"@path": "/portfolio/totalDelta"},
                    },
                    {
                        "label": "Cost basis",
                        "value": {"@path": "/portfolio/costBasisValue"},
                    },
                    {
                        "label": "Cash",
                        "value": {"@path": "/portfolio/cashValue"},
                    },
                    {
                        "label": "Positions",
                        "value": {"@path": "/portfolio/positionCount"},
                    },
                ],
            },
            {
                "id": "portfolio_tabs",
                "component": "TabsView",
                "fieldName": "portfolioSection",
                "defaultValue": section,
                "tabs": [
                    {"value": "holdings", "label": "Holdings", "childId": "tab_holdings"},
                    {"value": "allocation", "label": "Allocation", "childId": "tab_allocation"},
                    {"value": "performance", "label": "Performance", "childId": "tab_performance"},
                    {"value": "sources", "label": "Sources", "childId": "tab_sources"},
                ],
            },
            {
                "id": "tab_holdings",
                "component": "DataTable",
                "label": "Portfolio holdings",
                "columns": ["Ticker", "Holding", "Shares", "Value", "Weight"],
                "rows": {"@path": "/portfolio/holdingsRows"},
                "previewRows": 6,
            },
            {
                "id": "tab_allocation",
                "component": "AllocationBar",
                "label": "Asset allocation",
                "items": {"@path": "/portfolio/allocationItems"},
            },
            {
                "id": "tab_performance",
                "component": "TimeSeriesChart",
                "label": "Portfolio performance",
                "unit": clean_currency,
                "points": {"@path": "/portfolio/performancePoints"},
            },
            {
                "id": "tab_sources",
                "component": "KeyValueList",
                "title": "Active portfolio source",
                "rows": [
                    {"label": "Source", "value": {"@path": "/portfolio/sourceLabel"}},
                    {"label": "As of", "value": {"@path": "/portfolio/asOfLabel"}},
                    {"label": "Custody", "value": {"@path": "/portfolio/coverageLabel"}},
                ],
            },
        ],
        footer_actions=[
            {
                "label": "Switch source",
                "intent": "finance.switch_portfolio",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Import statement",
                "intent": "finance.upload_statement",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Share",
                "intent": "finance.share_portfolio:connection",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "finance_portfolio",
            "section": section,
            **({"currency": clean_currency} if clean_currency else {}),
            "portfolio": {
                "asOfLabel": "Loaded from your vault",
                "totalValue": "Loading...",
                "totalDelta": "Encrypted vault",
                "investedValue": "--",
                "cashValue": "--",
                "positionCount": "--",
                "holdingsRows": [["--", "Reading active portfolio from vault", "--", "--", "--"]],
                "allocationItems": [{"name": "Portfolio", "value": 100, "displayValue": "100%"}],
                "performancePoints": [
                    {"label": "Prior", "value": 100},
                    {"label": "Current", "value": 100},
                ],
                "sourceLabel": "Private vault record",
                "coverageLabel": "Private to your device",
            },
        },
    )


def build_plaid_cashflow_surface(
    *,
    connected: bool = True,
    institution_count: int = 0,
    account_count: int = 0,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the client-hydrated Plaid Bank Balances & Cash-Flow A2UI v1.0 surface."""
    sid = surface_id or f"plaid_cashflow_{uuid4().hex[:12]}"
    safe_inst = max(0, int(institution_count))
    safe_acct = max(0, int(account_count))
    default_subtitle = (
        f"{safe_inst} linked institution{'s' if safe_inst != 1 else ''} in your encrypted vault"
        if connected and safe_inst > 0
        else "Link a bank or brokerage via Plaid to track live balances and cash flow"
    )
    return _compose_card_surface(
        surface_id=sid,
        title="Bank balances and cash flow",
        subtitle={"@path": "/plaid/statusSubtitle"},  # type: ignore[arg-type]
        capability_accent="finance",
        body_ids=["plaid_metrics", "plaid_accounts"],
        components=[
            {
                "id": "plaid_metrics",
                "component": "MetricStrip",
                "items": [
                    {
                        "label": "Available cash",
                        "value": {"@path": "/plaid/availableCash"},
                    },
                    {
                        "label": "30d inflows",
                        "value": {"@path": "/plaid/inflows30d"},
                        "semanticRole": "success",
                    },
                    {
                        "label": "30d outflows",
                        "value": {"@path": "/plaid/outflows30d"},
                        "semanticRole": "warning",
                    },
                    {
                        "label": "Linked accounts",
                        "value": {"@path": "/plaid/accountCount"},
                    },
                ],
            },
            {
                "id": "plaid_accounts",
                "component": "DataTable",
                "label": "Linked bank and investment accounts",
                "columns": ["Institution", "Account", "Type", "Balance"],
                "rows": {"@path": "/plaid/accountsRows"},
                "previewRows": 5,
            },
        ],
        footer_actions=[
            {
                "label": "Refresh balances",
                "intent": "plaid.refresh",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Link bank account" if connected else "Connect Plaid",
                "intent": "connector.add_account:plaid" if connected else "connector.connect:plaid",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "plaid_cashflow",
            "connected": bool(connected),
            "plaid": {
                "statusSubtitle": default_subtitle,
                "availableCash": "--" if not connected else "Loading...",
                "inflows30d": "--",
                "outflows30d": "--",
                "accountCount": str(safe_acct) if safe_acct else "--",
                "accountsRows": [
                    [
                        "Plaid",
                        "Reading linked accounts from vault"
                        if connected
                        else "Connect a bank account to view balances",
                        "--",
                        "--",
                    ]
                ],
            },
        },
    )


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    numeric = float(value)
    return numeric if math.isfinite(numeric) else None


def build_market_movers_surface(
    *,
    view: Literal["gainers", "losers", "movers"] = "movers",
    gainers: Sequence[Mapping[str, Any]] | None = None,
    losers: Sequence[Mapping[str, Any]] | None = None,
    active: Sequence[Mapping[str, Any]] | None = None,
    session_label: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the U.S. Market Movers A2UI v1.0 surface with live tab switching."""
    if view not in {"gainers", "losers", "movers"}:
        raise ValueError(f"Unsupported market movers view: {view!r}")
    sid = surface_id or f"market_{view}_{uuid4().hex[:12]}"

    def _fmt_mover_rows(items: Sequence[Mapping[str, Any]] | None) -> list[list[str]]:
        out: list[list[str]] = []
        for item in list(items or [])[:8]:
            if not isinstance(item, Mapping):
                continue
            sym = _clamp_table_cell(item.get("ticker") or item.get("symbol") or "", max_len=16)
            if not sym:
                continue
            name = _clamp_table_cell(
                item.get("name") or item.get("company_name") or sym, max_len=48
            )
            raw_p = _finite_number(item.get("price"))
            p_str = f"${raw_p:,.2f}" if raw_p is not None and raw_p > 0 else "--"
            raw_c = _finite_number(item.get("change_pct"))
            if raw_c is not None:
                c_str = f"{'+' if raw_c > 0 else ''}{raw_c:.2f}%"
            else:
                c_str = "--"
            out.append([sym, name, p_str, c_str])
        return out

    gain_rows = _fmt_mover_rows(gainers)
    lose_rows = _fmt_mover_rows(losers)
    active_rows = _fmt_mover_rows(active)
    combined_rows = (gain_rows[:3] + lose_rows[:3]) or active_rows[:6]
    top_gain = gain_rows[0] if gain_rows else None
    top_lose = lose_rows[0] if lose_rows else None
    top_act = active_rows[0] if active_rows else (combined_rows[0] if combined_rows else None)
    clean_session = str(session_label or "").strip()[:120] or "U.S. equities snapshot"

    return _compose_card_surface(
        surface_id=sid,
        title="U.S. market movers",
        subtitle={"@path": "/market/sessionLabel"},  # type: ignore[arg-type]
        capability_accent="finance",
        body_ids=["market_metrics", "market_tabs"],
        components=[
            {
                "id": "market_metrics",
                "component": "MetricStrip",
                "items": [
                    {
                        "label": "Top gainer",
                        "value": {"@path": "/market/topGainer"},
                        "delta": {"@path": "/market/topGainerDelta"},
                        "semanticRole": "success",
                    },
                    {
                        "label": "Top loser",
                        "value": {"@path": "/market/topLoser"},
                        "delta": {"@path": "/market/topLoserDelta"},
                        "semanticRole": "danger",
                    },
                    {
                        "label": "Most active",
                        "value": {"@path": "/market/mostActive"},
                        "delta": {"@path": "/market/mostActiveDelta"},
                    },
                ],
            },
            {
                "id": "market_tabs",
                "component": "TabsView",
                "fieldName": "marketView",
                "defaultValue": view,
                "tabs": [
                    {"value": "movers", "label": "Movers", "childId": "tab_movers"},
                    {"value": "gainers", "label": "Gainers", "childId": "tab_gainers"},
                    {"value": "losers", "label": "Losers", "childId": "tab_losers"},
                ],
            },
            {
                "id": "tab_movers",
                "component": "DataTable",
                "label": "Top U.S. market movers",
                "columns": ["Ticker", "Company", "Last", "Change"],
                "rows": {"@path": "/market/moversRows"},
                "previewRows": 5,
            },
            {
                "id": "tab_gainers",
                "component": "DataTable",
                "label": "Top U.S. market gainers",
                "columns": ["Ticker", "Company", "Last", "Change"],
                "rows": {"@path": "/market/gainersRows"},
                "previewRows": 5,
            },
            {
                "id": "tab_losers",
                "component": "DataTable",
                "label": "Top U.S. market losers",
                "columns": ["Ticker", "Company", "Last", "Change"],
                "rows": {"@path": "/market/losersRows"},
                "previewRows": 5,
            },
        ],
        footer_actions=[
            {
                "label": "Refresh quotes",
                "intent": "finance.refresh_market",
                "variant": "outline",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "market_movers",
            "view": view,
            "market": {
                "sessionLabel": clean_session,
                "topGainer": top_gain[0] if top_gain else "Loading...",
                "topGainerDelta": top_gain[3] if top_gain else "--",
                "topLoser": top_lose[0] if top_lose else "Loading...",
                "topLoserDelta": top_lose[3] if top_lose else "--",
                "mostActive": top_act[0] if top_act else "Loading...",
                "mostActiveDelta": top_act[3] if top_act else "--",
                "moversRows": combined_rows or [["--", "Fetching market movers", "--", "--"]],
                "gainersRows": gain_rows or [["--", "Fetching top gainers", "--", "--"]],
                "losersRows": lose_rows or [["--", "Fetching top losers", "--", "--"]],
            },
        },
    )


def build_stock_preview_surface(
    *,
    ticker: str,
    company_name: str | None = None,
    price_label: str | None = None,
    change_label: str | None = None,
    as_of_label: str | None = None,
    quality_badge: str | None = None,
    price_points: list[dict[str, Any]] | None = None,
    surface_id: str | None = None,
    currency: str | None = None,
    watch_price: float | None = None,
) -> dict[str, Any]:
    """Compose the single-ticker Stock Preview A2UI v1.0 surface."""
    clean_ticker = (ticker or "").strip().upper()
    if not clean_ticker or len(clean_ticker) > 16:
        raise ValueError(f"Invalid ticker for stock preview: {ticker!r}")
    clean_currency = _resolve_market_quote_currency(currency, clean_ticker)
    intent_ticker = clean_ticker.lower()
    sid = surface_id or f"stock_{intent_ticker}_{uuid4().hex[:12]}"
    subtitle_parts: list[str] = []
    if company_name and company_name.strip():
        subtitle_parts.append(company_name.strip()[:80])
    if quality_badge and quality_badge.strip():
        subtitle_parts.append(quality_badge.strip()[:48])
    if as_of_label and as_of_label.strip():
        subtitle_parts.append(as_of_label.strip()[:40])
    subtitle = (
        " · ".join(subtitle_parts)[:140]
        if subtitle_parts
        else "Confirm before starting multi-horizon Finance analysis."
    )
    clean_price = str(price_label or "").strip()[:32] or "Loading..."
    clean_change = str(change_label or "").strip()[:32] or "--"
    change_role: str | None = (
        "success"
        if clean_change.startswith("+")
        else "danger"
        if clean_change.startswith(("-", "\u2212"))
        else None
    )
    clean_points = [
        {"label": str(pt.get("label") or "")[:32], "value": float(pt["value"])}
        for pt in (price_points or [])
        if isinstance(pt, dict)
        and isinstance(pt.get("value"), (int, float))
        and not isinstance(pt.get("value"), bool)
        and float(pt["value"]) > 0
    ]
    body_ids = ["stock_metrics"]
    price_metric: dict[str, Any] = {
        "label": "Last price",
        "value": {"@path": "/stock/price"},
        "delta": {"@path": "/stock/change"},
    }
    if change_role:
        price_metric["semanticRole"] = change_role
    components: list[dict[str, Any]] = [
        {
            "id": "stock_metrics",
            "component": "MetricStrip",
            "items": [
                {"label": "Ticker", "value": clean_ticker},
                price_metric,
                {
                    "label": "Your holding",
                    "value": {"@path": "/stock/positionSummary"},
                    "delta": {"@path": "/stock/positionDelta"},
                },
            ],
        },
    ]
    if len(clean_points) >= 2:
        body_ids.append("stock_chart")
        components.append(
            {
                "id": "stock_chart",
                "component": "TimeSeriesChart",
                "label": f"{clean_ticker} price trend",
                "unit": clean_currency,
                "delayed": True,
                "points": {"@path": "/stock/points"},
            }
        )
    clean_watch = (
        round(float(watch_price), 2)
        if isinstance(watch_price, (int, float))
        and not isinstance(watch_price, bool)
        and watch_price == watch_price
        and 0 < float(watch_price) < 1e9
        else None
    )
    footer_actions: list[dict[str, Any]] = [
        {
            "label": "Refresh quote",
            "intent": f"finance.refresh_stock:{intent_ticker}",
            "variant": "outline",
            "density": "default",
        },
    ]
    if clean_watch is not None:
        ccy_sym = _market_quote_currency_symbol(clean_currency, clean_ticker)
        footer_actions.append(
            {
                "label": f"Alert at {ccy_sym}{clean_watch:,.2f}",
                "intent": f"finance.set_price_alert:{intent_ticker}:{clean_watch:.2f}",
                "variant": "outline",
                "density": "default",
            }
        )
    footer_actions.append(
        {
            "label": f"Analyze {clean_ticker}",
            "intent": f"finance.start_analysis:{intent_ticker}",
            "variant": "primary",
            "semanticRole": "action",
            "density": "default",
        }
    )
    stock_data: dict[str, Any] = {
        "price": clean_price,
        "change": clean_change,
        "positionSummary": "Checking vault",
        "positionDelta": "",
        "points": clean_points,
    }
    if clean_watch is not None:
        stock_data["watchPrice"] = clean_watch
    return _compose_card_surface(
        surface_id=sid,
        title=f"{clean_ticker} research preview",
        subtitle=subtitle,
        capability_accent="finance",
        body_ids=body_ids,
        components=components,
        footer_actions=footer_actions,
        data_model={
            "surfaceKind": "stock_preview",
            "ticker": clean_ticker,
            "currency": clean_currency,
            "stock": stock_data,
        },
    )


def _resolve_market_quote_currency(currency: Any, symbol: str) -> str:
    """Resolve one canonical ISO currency code for price labels, surface metadata, and prompts."""
    code = str(currency or "").strip().upper()[:8]
    if len(code) == 3 and code.isalpha():
        return code
    upper = symbol.strip().upper()
    if upper.endswith((".NS", ".BO")):
        return "INR"
    if upper.endswith(".L"):
        return "GBP"
    if upper.endswith((".PA", ".DE", ".AS", ".MI", ".MC")):
        return "EUR"
    if upper.endswith((".TO", ".V")):
        return "CAD"
    if upper.endswith(".T"):
        return "JPY"
    if upper.endswith(".HK"):
        return "HKD"
    if upper.endswith(".AX"):
        return "AUD"
    if upper.endswith(".SW"):
        return "CHF"
    return "USD"


def _market_quote_currency_symbol(currency: Any, symbol: str) -> str:
    code = _resolve_market_quote_currency(currency, symbol)
    return {
        "INR": "₹",
        "GBP": "£",
        "EUR": "€",
        "JPY": "¥",
        "HKD": "HK$",
        "CAD": "CA$",
        "AUD": "A$",
        "CHF": "CHF ",
    }.get(code, "$")


def _clean_market_quote_source(raw: Any) -> str:
    text = str(raw or "live").strip()[:28]
    lowered = text.lower()
    if lowered.startswith("yahoo") or lowered == "yfinance":
        return "Market Data"
    return text or "live"


def build_market_quotes_surface(
    *,
    quotes: list[dict[str, Any]],
    unavailable: list[str] | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a public live-spot MarketSnapshot A2UI v1.0 surface for 1+ quoted tickers.

    Contains strictly public market quotes (spot price, daily change, source, as-of date)
    kept completely distinct from any saved brokerage statement figures.
    """
    valid_quotes = [q for q in quotes if isinstance(q, dict) and str(q.get("ticker") or "").strip()]
    if not valid_quotes:
        raise ValueError("build_market_quotes_surface requires at least one valid quote row")
    sid = surface_id or f"market_quotes_{uuid4().hex[:12]}"
    metric_items: list[dict[str, Any]] = []
    rows: list[list[str]] = []
    as_of_seen = ""
    for row in valid_quotes[:10]:
        sym = str(row.get("ticker") or "").strip().upper()[:16]
        name = str(row.get("name") or sym).strip()[:64]
        raw_price = _finite_number(row.get("price"))
        currency_symbol = _market_quote_currency_symbol(row.get("currency"), sym)
        price_str = (
            f"{currency_symbol}{raw_price:,.2f}"
            if raw_price is not None and raw_price > 0
            else "N/A"
        )
        raw_chg = _finite_number(row.get("change_percent_today"))
        if raw_chg is not None:
            chg_str = f"{'+' if raw_chg > 0 else ''}{raw_chg:.2f}%"
            role = "success" if raw_chg > 0 else "danger" if raw_chg < 0 else None
        else:
            chg_str = "--"
            role = None
        source = _clean_market_quote_source(row.get("source"))
        as_of = str(row.get("as_of") or "").strip()[:32]
        if as_of and not as_of_seen:
            as_of_seen = as_of
        rows.append([sym, name, price_str, chg_str, source])
        if len(metric_items) < 4:
            item: dict[str, Any] = {"label": sym, "value": price_str, "delta": chg_str}
            if role:
                item["semanticRole"] = role
            metric_items.append(item)

    unavail_clean = [
        str(sym).strip().upper()[:16] for sym in (unavailable or []) if str(sym or "").strip()
    ]
    subtitle_bits = [f"Live spot quotes ({len(rows)} ticker{'s' if len(rows) != 1 else ''})"]
    if as_of_seen:
        subtitle_bits.append(f"As of {as_of_seen[:19]}")
    if unavail_clean:
        subtitle_bits.append(f"Unavailable: {', '.join(unavail_clean[:3])}")

    return _compose_card_surface(
        surface_id=sid,
        title="Live market quotes",
        subtitle=" · ".join(subtitle_bits)[:140],
        capability_accent="finance",
        body_ids=["quotes_metrics", "quotes_table"],
        components=[
            {
                "id": "quotes_metrics",
                "component": "MetricStrip",
                "items": metric_items,
            },
            {
                "id": "quotes_table",
                "component": "DataTable",
                "label": "Public live spot quotes",
                "columns": ["Ticker", "Company", "Spot Price", "Today", "Source"],
                "rows": rows,
                "previewRows": 6,
            },
        ],
        footer_actions=[
            {
                "label": "Refresh quotes",
                "intent": "finance.refresh_market",
                "variant": "outline",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "market_quotes",
            "quoteCount": len(rows),
            "asOf": as_of_seen or None,
        },
    )


def build_portfolio_upload_surface(*, surface_id: str | None = None) -> dict[str, Any]:
    """Compose the Brokerage Statement Import A2UI v1.0 card."""
    sid = surface_id or f"portfolio_upload_{uuid4().hex[:12]}"
    return _compose_card_surface(
        surface_id=sid,
        title="Import brokerage statement",
        subtitle="Select a PDF, CSV, or XLSX statement (up to 25 MB). Saving a new import replaces your active portfolio snapshot.",
        capability_accent="finance",
        body_ids=["upload_summary"],
        components=[
            {
                "id": "upload_summary",
                "component": "KeyValueList",
                "rows": [
                    {"label": "Accepted formats", "value": "PDF, CSV, or XLSX (up to 25 MB)"},
                    {"label": "Custody", "value": "Encrypted in your personal vault"},
                    {
                        "label": "Active portfolio",
                        "value": "Replaces your active portfolio (earlier statements stay in Sources)",
                    },
                ],
            }
        ],
        footer_actions=[
            {
                "label": "Link Plaid instead",
                "intent": "connector.connect:plaid",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Choose statement",
                "intent": "finance.upload_statement",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={"surfaceKind": "portfolio_upload"},
    )


def build_portfolio_picker_surface(
    *,
    mode: Literal["switch", "delete"] = "switch",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the Portfolio Source Picker / Statement Removal A2UI v1.0 card."""
    if mode not in {"switch", "delete"}:
        raise ValueError(f"Unsupported portfolio picker mode: {mode!r}")
    sid = surface_id or f"portfolio_picker_{mode}_{uuid4().hex[:12]}"
    is_delete = mode == "delete"
    return _compose_card_surface(
        surface_id=sid,
        title="Remove a saved statement" if is_delete else "Switch active portfolio",
        subtitle=(
            "Review saved statements in your vault and confirm before removing one."
            if is_delete
            else "Choose which imported statement or linked Plaid portfolio is active in Chat."
        ),
        capability_accent="finance",
        semantic_role="warning" if is_delete else None,
        body_ids=["picker_details"],
        components=[
            {
                "id": "picker_details",
                "component": "KeyValueList",
                "rows": [
                    {"label": "Current active", "value": {"@path": "/portfolio/sourceLabel"}},
                    {"label": "Saved sources", "value": {"@path": "/portfolio/savedCountLabel"}},
                ],
            }
        ],
        footer_actions=[
            {
                "label": "Review statements" if is_delete else "Choose portfolio",
                "intent": "finance.delete_portfolio" if is_delete else "finance.switch_portfolio",
                "variant": "destructive" if is_delete else "primary",
                "semanticRole": "danger" if is_delete else "action",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "portfolio_picker",
            "mode": mode,
            "portfolio": {
                "sourceLabel": "Active vault portfolio",
                "savedCountLabel": "Checked locally in your unlocked vault",
            },
        },
    )


def build_finance_share_surface(
    *,
    audience: Literal["connection", "verified_advisor", "received"] = "connection",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose the consented Portfolio Share / Received Shares A2UI v1.0 surface."""
    if audience not in {"connection", "verified_advisor", "received"}:
        raise ValueError(f"Unsupported finance share audience: {audience!r}")
    sid = surface_id or f"finance_share_{audience}_{uuid4().hex[:12]}"
    if audience == "received":
        title = "Portfolios shared with you"
        subtitle = "Inspect consented portfolio snapshots shared by your connections."
        primary_label = "Open received shares"
        intent = "finance.open_received_shares"
    elif audience == "verified_advisor":
        title = "Share portfolio with a verified advisor"
        subtitle = "Choose exact fields and duration before issuing a revocable consent grant."
        primary_label = "Choose advisor and scopes"
        intent = "finance.share_portfolio:verified_advisor"
    else:
        title = "Share portfolio with a connection"
        subtitle = "Choose recipient, fields, and expiry before anything leaves your vault."
        primary_label = "Choose recipient and scopes"
        intent = "finance.share_portfolio:connection"
    return _compose_card_surface(
        surface_id=sid,
        title=title,
        subtitle=subtitle,
        capability_accent="consent",
        body_ids=["share_summary"],
        components=[
            {
                "id": "share_summary",
                "component": "KeyValueList",
                "rows": [
                    {"label": "Active source", "value": {"@path": "/portfolio/sourceLabel"}},
                    {
                        "label": "Access control",
                        "value": "Scoped, time-bounded, and revocable at any time",
                    },
                ],
            }
        ],
        footer_actions=[
            {
                "label": primary_label,
                "intent": intent,
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "finance_share",
            "audience": audience,
            "portfolio": {"sourceLabel": "Encrypted vault portfolio"},
        },
    )


def build_verified_advisors_surface(
    *,
    advisors: Sequence[Mapping[str, Any]],
    query: str = "",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a verified financial advisor directory A2UI v1.0 card with Form ADV fee honesty."""
    rows: list[list[str]] = []
    for adv in list(advisors)[:12]:
        if not isinstance(adv, Mapping):
            continue
        name = _clamp_table_cell(adv.get("name") or adv.get("displayName") or "", max_len=80)
        if not name:
            continue
        firm = str(adv.get("firm") or "").strip()
        raw_specs = adv.get("specialties") or adv.get("services_offered") or []
        specs = [str(s).strip() for s in raw_specs if str(s).strip()][:2]
        firm_focus = " · ".join(part for part in (firm, ", ".join(specs)) if part) or "Verified RIA"
        crd_raw = str(adv.get("crd") or adv.get("crdNumber") or adv.get("crd_number") or "").strip()
        crd_label = f"CRD {crd_raw}" if crd_raw else "Verified"
        raw_fee = adv.get("fee_structure") or adv.get("feeStructure")
        if isinstance(raw_fee, list):
            fee_str = ", ".join(str(x).strip() for x in raw_fee if str(x).strip())
        else:
            fee_str = str(raw_fee or "").strip()
        if (
            not fee_str
            or fee_str in {"$0", "0", "$0.00"}
            or "prior to engagement" in fee_str.lower()
        ):
            fee_str = "Form ADV"
        rows.append(
            [
                _clamp_table_cell(name, max_len=48),
                _clamp_table_cell(firm_focus, max_len=96),
                _clamp_table_cell(crd_label, max_len=14),
                # Fees are read in full ("$2,500 flat" was cut to "$2,5..." at 24).
                _clamp_table_cell(fee_str, max_len=80),
            ]
        )
    if not rows:
        raise ValueError("build_verified_advisors_surface requires at least one named advisor")
    sid = surface_id or f"finance_advisors_{uuid4().hex[:12]}"
    clean_query = str(query or "").strip()[:60]
    subtitle = (
        f"Matched for '{clean_query}' · Verify independently on SEC IAPD or FINRA BrokerCheck."
        if clean_query
        else "SEC/FINRA registered advisors · Verify independently on SEC IAPD or FINRA BrokerCheck."
    )
    return _compose_card_surface(
        surface_id=sid,
        title="Verified financial advisors",
        subtitle=subtitle,
        capability_accent="ria",
        body_ids=["advisor_metrics", "advisor_table"],
        components=[
            {
                "id": "advisor_metrics",
                "component": "MetricStrip",
                "items": [
                    {"label": "Matched advisors", "value": str(len(rows))},
                    {"label": "Fee source", "value": "Form ADV Part 2A"},
                ],
            },
            {
                "id": "advisor_table",
                "component": "DataTable",
                "label": "Verified RIA directory",
                "columns": ["Advisor", "Focus", "CRD", "Fees"],
                "rows": rows,
                "previewRows": 5,
            },
        ],
        footer_actions=[
            {
                "label": "Choose verified advisor",
                "intent": "finance.share_portfolio:verified_advisor",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "verified_advisors",
            "advisorCount": len(rows),
        },
    )


_DEFAULT_ADVISOR_ACCESS_TERMS = "Read-only access for 7 days, revocable at any time."
_DEFAULT_ADVISOR_FEE_TERMS = "Advisor fee confirmed in writing before any payment."


def build_advisor_review_brief_surface(
    *,
    advisor_name: str = "Verified RIA (to be selected)",
    advisor_crd: str | None = None,
    focus_topics: Sequence[str] = (),
    portfolio_snapshot: Mapping[str, Any] | None = None,
    consent_will_share: Sequence[str] = (),
    consent_will_not_share: Sequence[str] = (),
    access_terms: str = _DEFAULT_ADVISOR_ACCESS_TERMS,
    fee_terms: str = _DEFAULT_ADVISOR_FEE_TERMS,
    questions: Sequence[str] = (),
    call_script: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose an inline grounded Advisor Review Brief card with explicit Allow/Deny consent scope."""
    sid = surface_id or f"advisor_brief_{uuid4().hex[:12]}"
    clean_advisor = str(advisor_name or "Verified RIA (to be selected)").strip()[:90]
    clean_crd = str(advisor_crd or "").strip()[:32]
    subtitle = (
        f"Prepared for {clean_advisor} (CRD {clean_crd}) · Nothing shared until you approve."
        if clean_crd
        else "Draft ready in Chat · Nothing shared or booked until you approve."
    )
    kv_rows: list[dict[str, Any]] = []
    clean_topics = [str(t).strip()[:80] for t in list(focus_topics)[:6] if str(t or "").strip()]
    if clean_topics:
        kv_rows.append({"label": "Focus topics", "value": ", ".join(clean_topics)[:260]})
    if isinstance(portfolio_snapshot, Mapping):
        cur = str(portfolio_snapshot.get("currency") or "USD").upper()
        total_val = _finite_number(portfolio_snapshot.get("total_value"))
        raw_h_count = portfolio_snapshot.get("holding_count")
        h_count = raw_h_count if type(raw_h_count) is int and raw_h_count > 0 else None
        raw_loss_count = portfolio_snapshot.get("losing_count")
        loss_count = raw_loss_count if type(raw_loss_count) is int and raw_loss_count > 0 else None
        obs_date = str(portfolio_snapshot.get("observation_date") or "").strip()
        snap_bits: list[str] = []
        if total_val is not None:
            snap_bits.append(f"{cur} {total_val:,.2f}")
        if h_count is not None:
            snap_bits.append(f"{h_count} holdings")
        if loss_count is not None:
            snap_bits.append(f"{loss_count} in loss")
        if obs_date:
            snap_bits.append(f"as of {obs_date}")
        if snap_bits:
            kv_rows.append({"label": "Portfolio snapshot", "value": " · ".join(snap_bits)[:240]})
        if portfolio_snapshot.get("is_synthetic_test"):
            kv_rows.append(
                {
                    "label": "Data note",
                    "value": "Synthetic QA test file; replace with real brokerage statement before acting.",
                    "semanticRole": "warning",
                }
            )
    will_share_items = [
        str(x).strip() for x in list(consent_will_share)[:4] if str(x or "").strip()
    ]
    if will_share_items:
        kv_rows.append(
            {
                "label": "Will share (with approval)",
                "value": "; ".join(will_share_items)[:280],
            }
        )
    will_not_items = [
        str(x).strip() for x in list(consent_will_not_share)[:4] if str(x or "").strip()
    ]
    if will_not_items:
        kv_rows.append(
            {
                "label": "Stays private (never shared)",
                "value": "; ".join(will_not_items)[:280],
            }
        )
    clean_access = str(access_terms or "").strip() or _DEFAULT_ADVISOR_ACCESS_TERMS
    clean_fee = str(fee_terms or "").strip() or _DEFAULT_ADVISOR_FEE_TERMS
    kv_rows.append({"label": "Access & fees", "value": f"{clean_access} {clean_fee}".strip()[:280]})

    body_ids = ["brief_overview"]
    components: list[dict[str, Any]] = [
        {
            "id": "brief_overview",
            "component": "KeyValueList",
            "title": "Review brief & consent boundaries",
            "rows": kv_rows,
        }
    ]
    clean_questions = [str(q).strip() for q in list(questions)[:6] if str(q or "").strip()]
    if clean_questions:
        q_lines = "\n".join(f"{idx}. {q}" for idx, q in enumerate(clean_questions, start=1))
        if call_script and call_script.strip():
            q_lines = (
                f"Questions for the advisor:\n{q_lines}\n\nReady opener: {call_script.strip()}"
            )
        else:
            q_lines = f"Questions for the advisor:\n{q_lines}"
        body_ids.append("brief_questions")
        components.append(
            {
                "id": "brief_questions",
                "component": "TextBlock",
                "text": q_lines[:1400],
                "emphasis": "body",
            }
        )

    return _compose_card_surface(
        surface_id=sid,
        title="Advisor review brief",
        subtitle=subtitle[:140],
        capability_accent="ria",
        body_ids=body_ids,
        components=components,
        footer_actions=[
            {
                "label": "Choose verified advisor",
                "intent": "finance.share_portfolio:verified_advisor",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "advisor_review_brief",
            "advisorName": clean_advisor,
            "advisorCrd": clean_crd or None,
            "sharedSilently": False,
        },
    )


def build_mail_draft_review_surface(
    *,
    to_Summary: str,
    subject: str,
    body_preview: str = "",
    account_email: str | None = None,
    mode: Literal["compose", "reply", "forward"] = "compose",
    scheduled_for: str | None = None,
    draft_id: str | None = None,
    proposal_id: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a server-sealed inline Mail Draft Review A2UI v1.0 card.

    Fail-closed: requires a valid recipient email address, a real subject or
    message body, and a server-sealed ``proposal_id`` (``gmod_...``). Never
    falls back to placeholder ``"Recipient"`` or ``"(No subject)"`` strings
    and never auto-sends without confirmation.
    """
    clean_to = (to_Summary or "").strip()
    if (
        not clean_to
        or clean_to.lower() in _MAIL_PLACEHOLDER_RECIPIENTS
        or not _has_valid_recipient_email(clean_to)
    ):
        raise ValueError("Sendable email draft review surface requires a valid recipient email")
    clean_subject = (subject or "").strip()
    if clean_subject.lower() in _MAIL_PLACEHOLDER_SUBJECTS:
        raise ValueError("Sendable email draft review surface cannot use a placeholder subject")
    clean_body = (body_preview or "").strip()
    if not clean_subject and not clean_body:
        raise ValueError("Sendable email draft review surface requires a subject or body")

    clean_draft_id = (draft_id or "").strip()
    clean_proposal_id = (proposal_id or "").strip()
    if not clean_proposal_id and _is_valid_mail_proposal_id(clean_draft_id):
        clean_proposal_id = clean_draft_id
    if not _is_valid_mail_proposal_id(clean_proposal_id):
        raise ValueError(
            "Sendable email draft review surface requires a server-sealed proposal_id (gmod_...)"
        )

    sid = surface_id or f"mail_draft_{uuid4().hex[:12]}"
    mode_title = (
        "Review reply draft"
        if mode == "reply"
        else "Review forwarded draft"
        if mode == "forward"
        else "Review email draft"
    )
    clean_account = (account_email or "").strip()
    kv_rows: list[dict[str, Any]] = []
    if clean_account:
        kv_rows.append({"label": "From", "value": clean_account[:200]})
    kv_rows.append({"label": "To", "value": clean_to[:300]})
    if clean_subject:
        kv_rows.append({"label": "Subject", "value": clean_subject[:300]})
    if scheduled_for and scheduled_for.strip():
        kv_rows.append(
            {
                "label": "Scheduled send",
                "value": scheduled_for.strip()[:120],
                "semanticRole": "action",
            }
        )
    body_ids = ["draft_meta"]
    components: list[dict[str, Any]] = [
        {
            "id": "draft_meta",
            "component": "KeyValueList",
            "rows": kv_rows,
        }
    ]
    if clean_body:
        body_ids.append("draft_body")
        components.append(
            {
                "id": "draft_body",
                "component": "TextBlock",
                "text": clean_body[:1200],
                "emphasis": "body",
            }
        )
    intent_suffix = f":{clean_proposal_id}"
    return _compose_card_surface(
        surface_id=sid,
        title=mode_title,
        subtitle="Staged for your review. Nothing is sent until you confirm.",
        capability_accent="mail",
        body_ids=body_ids,
        components=components,
        footer_actions=[
            {
                "label": "Open composer",
                "intent": f"mail.open_draft{intent_suffix}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Schedule send" if scheduled_for else "Review and send",
                "intent": f"mail.review_send{intent_suffix}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "mail_draft",
            "mode": mode,
            "proposalId": clean_proposal_id,
            "to": clean_to[:300],
            **({"subject": clean_subject[:300]} if clean_subject else {}),
            **({"body": clean_body[:1200], "bodyPreview": clean_body[:1200]} if clean_body else {}),
            **({"accountEmail": clean_account[:200]} if clean_account else {}),
            **({"draftId": clean_draft_id[:128]} if clean_draft_id else {}),
        },
    )


def build_sensitive_code_surface(
    *,
    secret_ref: str,
    sender_label: str = "Verification email",
    code_length: int = 6,
    expires_in_seconds: int = 60,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a client-sealed 60s OTP / verification code reveal card via secretRef."""
    clean_ref = (secret_ref or "").strip()
    if not clean_ref or len(clean_ref) < 3 or len(clean_ref) > 64:
        raise ValueError("Invalid secretRef for sensitive code surface")
    safe_len = max(4, min(8, int(code_length)))
    sid = surface_id or f"otp_{uuid4().hex[:12]}"
    return _compose_card_surface(
        surface_id=sid,
        title="Verification code ready",
        subtitle=f"From {sender_label.strip()[:80]} · Masked after {max(15, int(expires_in_seconds))}s and excluded from history.",
        capability_accent="mail",
        semantic_role="warning",
        input_ids=["otp_code"],
        components=[
            {
                "id": "otp_code",
                "component": "OtpField",
                "fieldName": "verificationCode",
                "label": "One-time code",
                "secretRef": clean_ref,
                "length": safe_len,
                "masked": True,
            }
        ],
        footer_actions=[
            {
                "label": "Reveal for 60s",
                "intent": f"mail.reveal_code:{clean_ref[:32].lower()}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            }
        ],
        data_model={
            "surfaceKind": "sensitive_code",
            "expiresInSeconds": max(15, int(expires_in_seconds)),
        },
    )


_TIME_WINDOW_DURATION_RE = re.compile(
    r"(\d{1,2}:\d{2}\s*[AP]M)\s*-\s*(\d{1,2}:\d{2}\s*[AP]M)",
    re.IGNORECASE,
)


def _format_duration_minutes(minutes: int) -> str:
    mins = max(1, int(minutes))
    hours, rem = divmod(mins, 60)
    if hours == 0:
        return f"{rem} min"
    if rem == 0:
        return f"{hours} hr"
    return f"{hours} hr {rem} min"


def _compute_duration_label(
    start_at: str | None,
    end_at: str | None,
    *,
    all_day: bool = False,
    time_window: str | None = None,
) -> str | None:
    if all_day:
        return "All day"
    if isinstance(start_at, str) and isinstance(end_at, str):
        s_raw = start_at.strip()
        e_raw = end_at.strip()
        if s_raw and e_raw:
            try:
                s_dt = _dt_datetime.fromisoformat(
                    s_raw[:-1] + "+00:00" if s_raw.endswith("Z") else s_raw
                )
                e_dt = _dt_datetime.fromisoformat(
                    e_raw[:-1] + "+00:00" if e_raw.endswith("Z") else e_raw
                )
                diff_min = int(round((e_dt - s_dt).total_seconds() / 60))
                if diff_min > 0:
                    return _format_duration_minutes(diff_min)
            except ValueError:
                pass
    if isinstance(time_window, str) and time_window.strip():
        if "all day" in time_window.lower():
            return "All day"
        match = _TIME_WINDOW_DURATION_RE.search(time_window)
        if match:
            try:
                s_t = _dt_datetime.strptime(re.sub(r"\s+", "", match.group(1).upper()), "%I:%M%p")
                e_t = _dt_datetime.strptime(re.sub(r"\s+", "", match.group(2).upper()), "%I:%M%p")
                diff_min = int((e_t - s_t).total_seconds() // 60)
                if diff_min <= 0:
                    diff_min += 24 * 60
                if 1 <= diff_min <= 24 * 60:
                    return _format_duration_minutes(diff_min)
            except ValueError:
                pass
    return None


def _combine_local_window(start_label: str, end_label: str | None) -> tuple[str, str]:
    if " · " in start_label:
        s_date, s_time = start_label.split(" · ", 1)
    else:
        return start_label, ""
    if not end_label or " · " not in end_label:
        return s_date, s_time
    e_date, e_time = end_label.split(" · ", 1)
    if s_date == e_date and s_time != e_time:
        # Avoid repeating the same trailing timezone abbreviation on both start and end.
        s_parts = s_time.rsplit(" ", 1)
        e_parts = e_time.rsplit(" ", 1)
        if (
            len(s_parts) == 2
            and len(e_parts) == 2
            and s_parts[1] == e_parts[1]
            and s_parts[1].upper() not in {"AM", "PM"}
        ):
            s_time = s_parts[0]
        return s_date, f"{s_time} - {e_time}"
    return s_date, f"{s_time} - {e_date}, {e_time}" if e_time else s_time


def _format_calendar_guest_entry(raw: Any) -> str:
    if isinstance(raw, dict):
        name = str(
            raw.get("displayName") or raw.get("display_name") or raw.get("name") or ""
        ).strip()
        email = str(raw.get("email") or "").strip()
        return name or email
    text = str(raw or "").strip()
    if not text:
        return ""
    angle = re.match(r'^"?([^"<]+?)"?\s*<[^<>@\s]+@[^<>@\s]+>$', text)
    if angle and angle.group(1).strip():
        return angle.group(1).strip()
    paren = re.match(r"^([^()]+?)\s*\([^()@\s]+@[^()@\s]+\)$", text)
    if paren and paren.group(1).strip():
        return paren.group(1).strip()
    return text


def _format_calendar_guests(attendees: str | Sequence[Any] | None) -> str | None:
    if attendees is None:
        return None
    if isinstance(attendees, str):
        parts = [part.strip() for part in attendees.split(",") if part.strip()]
    else:
        parts = list(attendees)
    labels = [label for item in parts if (label := _format_calendar_guest_entry(item))]
    return ", ".join(labels)[:300] if labels else None


def build_calendar_proposal_surface(
    *,
    action: Literal["create", "reschedule", "cancel"] = "create",
    title: str,
    date_label: str,
    time_window: str,
    duration_label: str = "30 min",
    attendees_summary: str | Sequence[Any] | None = None,
    location_or_meet: str | None = None,
    conflict_summary: str | None = None,
    slot_options: Sequence[dict[str, str]] = (),
    proposal_id: str | None = None,
    surface_id: str | None = None,
    time_zone: str | None = None,
    start_at: str | None = None,
    end_at: str | None = None,
    all_day: bool = False,
    confirm_label: str | None = None,
) -> dict[str, Any]:
    """Compose Archetype #4 Visual Time-Block A2UI v1.0 surface for Calendar proposals.

    ``confirm_label`` is the label the Calendar tool chose for this proposal
    ("Schedule anyway" on a conflict). It is the one source for the button, so
    the card and One's reply name the same tap; the fallback applies only when
    a proposal result carries no label.
    """
    sid = surface_id or f"cal_proposal_{uuid4().hex[:12]}"
    resolved_date = (date_label or "").strip()
    resolved_window = (time_window or "").strip()
    clean_tz = (time_zone or "").strip() or None
    if start_at:
        fmt_start = format_human_a2ui_datetime(
            start_at, all_day_hint=all_day, time_zone=clean_tz, include_tz=bool(clean_tz)
        )
        fmt_end = (
            format_human_a2ui_datetime(
                end_at, all_day_hint=all_day, time_zone=clean_tz, include_tz=bool(clean_tz)
            )
            if end_at
            else None
        )
        if fmt_start:
            local_date, local_window = _combine_local_window(fmt_start, fmt_end)
            if local_date:
                resolved_date = local_date
            if all_day:
                resolved_window = "All day"
            elif local_window:
                resolved_window = local_window
    resolved_duration = (duration_label or "").strip()
    if (
        not resolved_duration
        or resolved_duration.casefold() == "event"
        or (start_at and end_at and resolved_duration in {"30m", "30 min"})
    ):
        computed_dur = _compute_duration_label(
            start_at, end_at, all_day=all_day, time_window=resolved_window
        )
        if computed_dur:
            resolved_duration = computed_dur
        elif resolved_duration.casefold() == "event":
            resolved_duration = "All day" if all_day else "30 min"
    heading = (
        f"Reschedule: {title}"
        if action == "reschedule"
        else f"Cancel event: {title}"
        if action == "cancel"
        else title
    )
    when_parts = [part for part in (resolved_date, resolved_window) if part]
    when_label = " · ".join(when_parts) if when_parts else "Upcoming"
    if (
        not all_day
        and resolved_duration
        and resolved_duration.casefold() != "all day"
        and resolved_duration.casefold() not in when_label.casefold()
    ):
        when_label = f"{when_label} ({resolved_duration})"
    body_ids: list[str] = []
    components: list[dict[str, Any]] = []
    if conflict_summary and conflict_summary.strip():
        body_ids.append("conflict_banner")
        components.append(
            {
                "id": "conflict_banner",
                "component": "AlertBanner",
                "title": "Schedule overlap detected",
                "description": conflict_summary.strip()[:450],
                "semanticRole": "warning",
            }
        )
    kv_rows: list[dict[str, Any]] = [{"label": "When", "value": when_label[:160]}]
    formatted_guests = _format_calendar_guests(attendees_summary)
    if formatted_guests:
        kv_rows.append({"label": "Guests", "value": formatted_guests})
    if location_or_meet and location_or_meet.strip():
        kv_rows.append({"label": "Location", "value": location_or_meet.strip()[:240]})
    body_ids.append("event_details")
    components.append(
        {
            "id": "event_details",
            "component": "KeyValueList",
            "rows": kv_rows,
        }
    )
    input_ids: list[str] = []
    clean_slots = [
        {
            "value": str(opt.get("value") or "").strip()[:64],
            "label": str(opt.get("label") or "").strip()[:100],
        }
        for opt in slot_options
        if isinstance(opt, dict)
        and str(opt.get("value") or "").strip()
        and str(opt.get("label") or "").strip()
    ][:6]
    if len(clean_slots) >= 2:
        input_ids.append("slot_choice")
        components.append(
            {
                "id": "slot_choice",
                "component": "RadioChoice",
                "fieldName": "selectedSlot",
                "label": "Choose time slot",
                "options": clean_slots,
                "defaultValue": clean_slots[0]["value"],
            }
        )
    # Preserve exact base64url case of gcal_<token> proposal IDs for pod claim verification.
    clean_proposal_id = proposal_id.strip() if proposal_id and proposal_id.strip() else ""
    suffix = f":{clean_proposal_id}" if clean_proposal_id else ""
    tool_label = " ".join((confirm_label or "").split())[:60]
    primary_label = tool_label or (
        "Confirm cancellation"
        if action == "cancel"
        else "Confirm reschedule"
        if action == "reschedule"
        else "Add to Calendar"
    )
    return _compose_card_surface(
        surface_id=sid,
        title=heading[:140],
        capability_accent="calendar",
        semantic_role="danger"
        if action == "cancel"
        else ("warning" if conflict_summary else "action"),
        body_ids=body_ids,
        input_ids=input_ids,
        components=components,
        footer_actions=[
            {
                "label": "Not now",
                "intent": f"calendar.dismiss_proposal{suffix}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": primary_label,
                "intent": f"calendar.confirm_proposal{suffix}",
                "variant": "destructive" if action == "cancel" else "primary",
                "semanticRole": "danger" if action == "cancel" else "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "calendar_proposal",
            "calendarAction": action,
            "title": title[:140],
            "when": when_label[:160],
            **({"proposalId": clean_proposal_id} if clean_proposal_id else {}),
            **({"timeZone": clean_tz} if clean_tz else {}),
        },
    )


_A2UI_STATUS_LABELS: dict[str, str] = {
    "connected": "Connected",
    "active": "Connected",
    "ok": "Connected",
    "ready": "Connected",
    "synced": "Connected",
    "primary": "Primary",
    "confirmed": "Confirmed",
    "tentative": "Tentative",
    "cancelled": "Cancelled",
    "canceled": "Cancelled",
    "needs_reauth": "Reconnect needed",
    "reconnect_needed": "Reconnect needed",
    "reconnect_required": "Reconnect needed",
    "expired": "Reconnect needed",
    "not_connected": "Not connected",
    "connect_required": "Not connected",
    "disconnected": "Not connected",
    "saved": "Saved",
    "disabled": "Off",
}


def _humanize_a2ui_status(raw: str) -> str:
    cleaned = (raw or "").strip()
    if not cleaned:
        return "Connected"
    return _A2UI_STATUS_LABELS.get(cleaned.lower(), cleaned)


def format_human_a2ui_datetime(
    raw: Any,
    *,
    all_day_hint: bool = False,
    time_zone: str | None = None,
    include_tz: bool = False,
) -> str | None:
    """Format Google Calendar dicts, civil dates, or ISO-8601 strings into human date/time copy."""
    if isinstance(raw, dict):
        dict_tz = time_zone or (
            raw.get("timeZone") if isinstance(raw.get("timeZone"), str) else None
        )
        if raw.get("dateTime"):
            return format_human_a2ui_datetime(
                raw.get("dateTime"),
                all_day_hint=False,
                time_zone=dict_tz,
                include_tz=include_tz or bool(dict_tz),
            )
        if raw.get("date"):
            return format_human_a2ui_datetime(raw.get("date"), all_day_hint=True)
        return None
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val:
        return None
    # Civil date YYYY-MM-DD
    if len(val) == 10 and val[4] == "-" and val[7] == "-":
        try:
            d = _dt_date.fromisoformat(val)
            base = f"{d.strftime('%a, %b')} {d.day}"
            return f"{base} · All day" if all_day_hint else base
        except ValueError:
            return val
    # ISO-8601 timestamp
    iso_candidate = val[:-1] + "+00:00" if val.endswith("Z") else val
    try:
        dt = _dt_datetime.fromisoformat(iso_candidate)
        tz_applied = False
        if dt.tzinfo is not None and isinstance(time_zone, str) and time_zone.strip():
            try:
                dt = dt.astimezone(ZoneInfo(time_zone.strip()))
                tz_applied = True
            except (ValueError, ZoneInfoNotFoundError):
                pass
        date_part = f"{dt.strftime('%a, %b')} {dt.day}"
        hour = dt.hour % 12 or 12
        ampm = "AM" if dt.hour < 12 else "PM"
        time_part = f"{hour}:{dt.minute:02d} {ampm}"
        if (include_tz or tz_applied) and dt.tzinfo is not None:
            tz_abbr = (dt.tzname() or "").strip()
            if tz_abbr:
                time_part = f"{time_part} {tz_abbr}"
        return f"{date_part} · {time_part}"
    except ValueError:
        return val


def _format_all_day(first_day: str, end_day: str) -> str:
    """The days an all-day event covers. A calendar stores the day after it as its end."""
    first = format_human_a2ui_datetime(first_day)
    try:
        last_day = _dt_date.fromisoformat(end_day) - _dt_timedelta(days=1)
    except ValueError:
        last_day = None
    if last_day and last_day.isoformat() > first_day:
        return f"{first} to {format_human_a2ui_datetime(last_day.isoformat())} · All day"
    return f"{first} · All day"


def _format_calendar_event_when(ev: dict[str, Any], *, time_zone: str | None = None) -> str:
    ev_tz = (
        time_zone
        or (ev.get("display_time_zone") if isinstance(ev.get("display_time_zone"), str) else None)
        or (ev.get("time_zone") if isinstance(ev.get("time_zone"), str) else None)
    )
    explicit = ev.get("when") or ev.get("time")
    if isinstance(explicit, str) and explicit.strip() and not explicit.strip().startswith("{"):
        formatted = format_human_a2ui_datetime(explicit, time_zone=ev_tz, include_tz=bool(ev_tz))
        return formatted or explicit.strip()

    first_day = ev["start"].get("date") if isinstance(ev.get("start"), dict) else None
    end_day = ev["end"].get("date") if isinstance(ev.get("end"), dict) else None
    if first_day:
        return _format_all_day(str(first_day), str(end_day or ""))

    start_raw = (
        ev.get("local_start_at")
        or (ev.get("start", {}).get("dateTime") if isinstance(ev.get("start"), dict) else None)
        or ev.get("start_at")
        or ev.get("start")
    )
    end_raw = (
        ev.get("local_end_at")
        or (ev.get("end", {}).get("dateTime") if isinstance(ev.get("end"), dict) else None)
        or ev.get("end_at")
        or ev.get("end")
    )
    all_day_date = ev.get("local_start_date") or (
        ev.get("start", {}).get("date") if isinstance(ev.get("start"), dict) else None
    )
    if isinstance(all_day_date, str) and all_day_date.strip() and not start_raw:
        return format_human_a2ui_datetime(all_day_date, all_day_hint=True) or "All day"

    start_label = format_human_a2ui_datetime(start_raw, time_zone=ev_tz, include_tz=bool(ev_tz))
    if not start_label:
        return "Upcoming"
    end_label = format_human_a2ui_datetime(end_raw, time_zone=ev_tz, include_tz=bool(ev_tz))
    if end_label and " · " in start_label and " · " in end_label:
        s_date, window = _combine_local_window(start_label, end_label)
        if window:
            return f"{s_date} · {window}"
    return start_label


def build_calendar_schedule_surface(
    *,
    events: Sequence[dict[str, Any]],
    title: str = "Schedule overview",
    subtitle: str | None = None,
    conflict_count: int = 0,
    free_window_summary: str | None = None,
    surface_id: str | None = None,
    time_zone: str | None = None,
    event_count: int | None = None,
) -> dict[str, Any]:
    """Compose a read-only Visual Schedule Summary A2UI v1.0 surface."""
    rows: list[list[str]] = []
    for ev in events[:25]:
        if not isinstance(ev, dict):
            continue
        when = _clamp_table_cell(_format_calendar_event_when(ev, time_zone=time_zone), max_len=80)
        ev_title = _clamp_table_cell(
            ev.get("title") or ev.get("summary") or "Calendar event", max_len=120
        )
        raw_loc = str(ev.get("location") or "").strip()
        raw_status = str(ev.get("status") or "").strip()
        detail_val = (
            raw_loc
            if raw_loc
            else ("Google Meet" if ev.get("hangoutLink") or ev.get("conferenceData") else "")
            or _humanize_a2ui_status(raw_status or "Confirmed")
        )
        detail = _clamp_table_cell(detail_val, max_len=80)
        rows.append([when, ev_title, detail])
    if not rows:
        raise ValueError("Calendar schedule surface requires at least one event row")
    sid = surface_id or f"cal_schedule_{uuid4().hex[:12]}"
    metrics: list[dict[str, Any]] = [
        {"label": "Events", "value": str(event_count or len(rows))},
        {
            "label": "Conflicts",
            "value": str(max(0, int(conflict_count))),
            "semanticRole": "warning" if conflict_count > 0 else "success",
        },
    ]
    if free_window_summary and free_window_summary.strip():
        metrics.append({"label": "Next open slot", "value": free_window_summary.strip()[:60]})
    return _compose_card_surface(
        surface_id=sid,
        title=title,
        subtitle=subtitle,
        capability_accent="calendar",
        body_ids=["schedule_metrics", "schedule_table"],
        components=[
            {"id": "schedule_metrics", "component": "MetricStrip", "items": metrics},
            {
                "id": "schedule_table",
                "component": "DataTable",
                "label": "Events",
                "columns": ["When", "Event", "Details"],
                "rows": rows,
                "previewRows": 5,
            },
        ],
        footer_actions=[
            {
                "label": "Open Calendar",
                "intent": "calendar.open_workspace",
                "variant": "outline",
                "density": "default",
            }
        ],
        data_model={"surfaceKind": "calendar_schedule"},
    )


_REPLY_WORDS = {
    "accepted": "Accepted",
    "tentative": "Maybe",
    "needsAction": "Waiting for your reply",
}


def build_next_meeting_surface(meeting: dict[str, Any]) -> dict[str, Any]:
    """The owner's next meeting: when, who, where, and Join once they have accepted."""

    def names(*replies: str) -> str:
        found = [
            str(one.get("name") or "Guest")
            for one in guests
            if not replies or one.get("reply") in replies
        ]
        more = f" and {len(found) - 6} more" if len(found) > 6 else ""
        return ", ".join(found[:6]) + more

    guests = meeting["guests"] if isinstance(meeting.get("guests"), list) else []
    raw_join = meeting.get("join")
    join = raw_join if isinstance(raw_join, dict) else {}
    url = _safe_open_mail_url(join.get("url"))
    facts = [
        ("With", names() if guests else "Just you"),
        ("No reply yet", names("needsAction", "unknown")),
        ("Declined", names("declined")),
        ("Where", str(meeting.get("place") or (join.get("name") if url else "") or "")),
        ("Your reply", _REPLY_WORDS.get(str(meeting.get("your_reply") or ""), "")),
        ("Same time as", ", ".join(meeting.get("same_time_as") or ())),
    ]
    action = (
        {"label": "Join", "intent": "calendar.join_meeting", "variant": "primary"}
        if url
        else {"label": "Open Calendar", "intent": "calendar.open_workspace", "variant": "outline"}
    )
    when = str(meeting.get("time") or "")
    return _compose_card_surface(
        surface_id=f"cal_next_{uuid4().hex[:12]}",
        title=str(meeting.get("title") or "Next meeting"),
        subtitle=f"Now. {when}" if meeting.get("happening_now") else when,
        capability_accent="calendar",
        body_ids=["meeting_facts"],
        components=[
            {
                "id": "meeting_facts",
                "component": "KeyValueList",
                "rows": [
                    {"label": label, "value": _clamp_table_cell(value)}
                    for label, value in facts
                    if value and (guests or label not in {"No reply yet", "Declined"})
                ],
            }
        ],
        footer_actions=[{**action, "density": "default"}],
        data_model={
            "surfaceKind": "calendar_next_meeting",
            **({"joinUrl": url} if url else {}),
            **({"accountEmail": join["account"]} if url and join.get("account") else {}),
        },
    )


def build_drive_share_review_surface(
    *,
    file_name: str,
    recipient_label: str,
    role_label: str = "Viewer",
    file_count: int = 1,
    proposal_id: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a Drive Share Review A2UI v1.0 surface."""
    sid = surface_id or f"drive_share_{uuid4().hex[:12]}"
    safe_count = max(1, int(file_count))
    badge = f"{safe_count} Drive files" if safe_count > 1 else "Google Drive"
    clean_proposal_id = proposal_id.strip()[:128] if proposal_id and proposal_id.strip() else ""
    suffix = f":{clean_proposal_id}" if clean_proposal_id else ""
    return _compose_card_surface(
        surface_id=sid,
        title=f"Share with {recipient_label.strip()[:80]}",
        subtitle="Review recipient and access level before granting Google Drive access.",
        capability_accent="pkm",
        body_ids=["drive_tile", "drive_meta"],
        components=[
            {
                "id": "drive_tile",
                "component": "DocumentPreviewTile",
                "fileName": (file_name or "Selected Drive file").strip()[:180],
                "subtitle": f"{role_label.strip()[:40]} access for {recipient_label.strip()[:80]}",
                "badge": badge,
            },
            {
                "id": "drive_meta",
                "component": "KeyValueList",
                "rows": [
                    {"label": "Recipient", "value": recipient_label.strip()[:160]},
                    {"label": "Permission", "value": role_label.strip()[:60]},
                ],
            },
        ],
        footer_actions=[
            {
                "label": "Cancel",
                "intent": f"drive.cancel_share{suffix}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Review and share",
                "intent": f"drive.confirm_share{suffix}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "drive_share_review",
            "fileCount": safe_count,
            **({"proposalId": clean_proposal_id} if clean_proposal_id else {}),
        },
    )


def build_goal_plan_surface(
    *,
    title: str,
    target_date: str | None = None,
    approaches: Sequence[dict[str, str]] = (),
    milestones: Sequence[str] = (),
    proposal_id: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a Goal Plan Review A2UI v1.0 surface."""
    sid = surface_id or f"goal_plan_{uuid4().hex[:12]}"
    clean_title = (title or "Goal plan").strip()[:140]
    clean_proposal_id = proposal_id.strip()[:128] if proposal_id and proposal_id.strip() else ""
    suffix = f":{clean_proposal_id}" if clean_proposal_id else ""
    body_ids: list[str] = []
    components: list[dict[str, Any]] = []
    if target_date and target_date.strip():
        body_ids.append("goal_meta")
        components.append(
            {
                "id": "goal_meta",
                "component": "KeyValueList",
                "rows": [{"label": "Target date", "value": target_date.strip()[:80]}],
            }
        )
    clean_steps = [str(m).strip()[:60] for m in milestones if str(m).strip()][:8]
    if len(clean_steps) >= 2:
        body_ids.append("goal_steps")
        components.append(
            {
                "id": "goal_steps",
                "component": "StepTracker",
                "steps": [
                    {"label": step, "status": "active" if idx == 0 else "pending"}
                    for idx, step in enumerate(clean_steps)
                ],
            }
        )
    elif not body_ids:
        body_ids.append("goal_fallback")
        components.append(
            {
                "id": "goal_fallback",
                "component": "TextBlock",
                "text": "Review your goal plan and select an approach to save.",
                "emphasis": "muted",
            }
        )

    input_ids: list[str] = []
    clean_approaches = [
        {
            "value": str(opt.get("id") or opt.get("value") or f"opt_{idx}").strip()[:64],
            "label": str(opt.get("title") or opt.get("label") or f"Approach {idx + 1}").strip()[
                :100
            ],
            **(
                {"description": str(opt.get("summary") or opt.get("description")).strip()[:180]}
                if (opt.get("summary") or opt.get("description"))
                else {}
            ),
        }
        for idx, opt in enumerate(approaches[:4])
        if isinstance(opt, dict)
    ]
    if len(clean_approaches) >= 2:
        input_ids.append("approach_choice")
        components.append(
            {
                "id": "approach_choice",
                "component": "RadioChoice",
                "fieldName": "goalApproach",
                "label": "Select approach",
                "options": clean_approaches,
                "defaultValue": clean_approaches[0]["value"],
            }
        )
    return _compose_card_surface(
        surface_id=sid,
        title=clean_title,
        subtitle="Saved to your private goals workspace once you confirm.",
        capability_accent="pkm",
        body_ids=body_ids,
        input_ids=input_ids,
        components=components,
        footer_actions=[
            {
                "label": "Adjust details",
                "intent": f"goals.edit_plan{suffix}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Save goal",
                "intent": f"goals.confirm_plan{suffix}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "goal_plan",
            "title": clean_title,
            **(
                {"targetDate": target_date.strip()[:80]}
                if target_date and target_date.strip()
                else {}
            ),
            **({"proposalId": clean_proposal_id} if clean_proposal_id else {}),
        },
    )


def build_schedule_proposal_surface(
    *,
    title: str,
    cadence_label: str,
    instruction_summary: str,
    timezone_label: str = "UTC",
    target_label: str = "Scheduled task",
    proposal_id: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a Recurring Scheduled Task A2UI v1.0 proposal surface (file or general schedule)."""
    sid = surface_id or f"schedule_{uuid4().hex[:12]}"
    clean_title = (title or "Recurring schedule").strip()[:140]
    clean_cadence = (cadence_label or "Scheduled").strip()[:60]
    clean_proposal_id = proposal_id.strip()[:128] if proposal_id and proposal_id.strip() else ""
    suffix = f":{clean_proposal_id}" if clean_proposal_id else ""
    return _compose_card_surface(
        surface_id=sid,
        title=clean_title,
        subtitle="Runs automatically on the schedule you approve.",
        capability_accent="pkm",
        body_ids=["schedule_metrics", "schedule_details"],
        components=[
            {
                "id": "schedule_metrics",
                "component": "MetricStrip",
                "items": [
                    {"label": "Cadence", "value": clean_cadence},
                    {"label": "Timezone", "value": (timezone_label or "UTC").strip()[:60]},
                    {"label": "Type", "value": (target_label or "Scheduled task").strip()[:60]},
                ],
            },
            {
                "id": "schedule_details",
                "component": "KeyValueList",
                "rows": [
                    {
                        "label": "Task instruction",
                        "value": (instruction_summary or "Run scheduled check").strip()[:380],
                    }
                ],
            },
        ],
        footer_actions=[
            {
                "label": "Cancel",
                "intent": f"schedules.dismiss_proposal{suffix}",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Activate schedule",
                "intent": f"schedules.confirm_proposal{suffix}",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={
            "surfaceKind": "schedule_proposal",
            "title": clean_title,
            "cadence": clean_cadence,
            **({"proposalId": clean_proposal_id} if clean_proposal_id else {}),
        },
    )


def build_location_proposal_surface(
    *,
    action_label: str,
    recipients: Sequence[str],
    duration_label: str | None = None,
    note: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a concise Location Action Proposal A2UI v1.0 card."""
    sid = surface_id or f"location_{uuid4().hex[:12]}"
    clean_recipients = [str(r).strip()[:80] for r in recipients if str(r).strip()][:8]
    rows: list[dict[str, Any]] = [
        {"label": "Action", "value": (action_label or "Location update").strip()[:120]},
        {
            "label": "People",
            "value": ", ".join(clean_recipients) if clean_recipients else "Trusted circle",
        },
    ]
    if duration_label and duration_label.strip():
        rows.append({"label": "Duration", "value": duration_label.strip()[:80]})
    if note and note.strip():
        rows.append({"label": "Note", "value": note.strip()[:240]})
    return _compose_card_surface(
        surface_id=sid,
        title=(action_label or "Review location action").strip()[:140],
        subtitle="Location sharing never activates without your confirmation.",
        capability_accent="location",
        body_ids=["location_summary"],
        components=[
            {
                "id": "location_summary",
                "component": "KeyValueList",
                "rows": rows,
            }
        ],
        footer_actions=[
            {
                "label": "Open map review",
                "intent": "location.open_map_review",
                "variant": "outline",
                "density": "default",
            },
            {
                "label": "Confirm",
                "intent": "location.confirm_proposal",
                "variant": "primary",
                "semanticRole": "action",
                "density": "default",
            },
        ],
        data_model={"surfaceKind": "location_proposal"},
    )


def build_compact_activity_receipt_surface(
    *,
    label: str,
    status_label: str = "Completed",
    capability_accent: str = "neutral",
    semantic_role: str = "success",
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a settled compact activity receipt card (~42px equivalent in transcript history)."""
    sid = surface_id or f"receipt_{uuid4().hex[:12]}"
    accent = capability_accent if capability_accent in _ALLOWED_CAPABILITY_ACCENTS else "neutral"
    role = semantic_role if semantic_role in _ALLOWED_SEMANTIC_ROLES else "neutral"
    return _compose_card_surface(
        surface_id=sid,
        title=(label or "Completed action").strip()[:140],
        capability_accent=accent,
        density="compact",
        body_ids=["receipt_badge"],
        components=[
            {
                "id": "receipt_badge",
                "component": "StatusBadge",
                "label": (status_label or "Completed").strip()[:60],
                "semanticRole": role,
            }
        ],
        data_model={"surfaceKind": "compact_receipt"},
    )


def build_portfolio_optimizer_surface(
    *,
    overall_score: int,
    risk_profile: str = "balanced",
    currency: str = "USD",
    observation_date: str | None = None,
    health_radar: Sequence[Mapping[str, Any]] = (),
    losers: Sequence[Mapping[str, Any]] = (),
    plans: Sequence[Mapping[str, Any]] = (),
    advisor_brief: Mapping[str, Any] | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a zero-hop PortfolioOptimizerSurface Morphy-One A2UI v1.0 message."""
    sid = surface_id or f"finance_optimizer_{uuid4().hex[:10]}"
    safe_profile = (
        risk_profile if risk_profile in {"conservative", "balanced", "growth"} else "balanced"
    )
    clean_currency = str(currency or "USD").strip().upper()[:8] or "USD"
    message = {
        "version": "1.0",
        "createSurface": {
            "surfaceId": sid,
            "catalogId": ONE_A2UI_CATALOG_ID,
            "components": [
                {
                    "id": "root",
                    "component": "PortfolioOptimizerSurface",
                    "riskProfile": safe_profile,
                }
            ],
            "dataModel": {
                "surfaceKind": "portfolio_optimizer",
                "overallScore": max(0, min(100, int(overall_score))),
                "riskProfile": safe_profile,
                "currency": clean_currency,
                "observationDate": str(observation_date or "").strip()[:32] or None,
                "healthRadar": [dict(row) for row in list(health_radar)[:6]],
                "losers": [dict(row) for row in list(losers)[:6]],
                "plans": [dict(row) for row in list(plans)[:4]],
                "advisorBrief": dict(advisor_brief) if isinstance(advisor_brief, Mapping) else None,
            },
        },
    }
    return validate_surface_message(message)


def build_stock_decision_surface(
    *,
    ticker: str,
    decision: str,
    conviction: float = 0.65,
    company_name: str | None = None,
    price_label: str | None = None,
    change_label: str | None = None,
    as_of_label: str | None = None,
    summary: str = "",
    pillars: Sequence[Mapping[str, Any]] = (),
    artifact_id: str | None = None,
    surface_id: str | None = None,
) -> dict[str, Any]:
    """Compose a zero-hop FinanceStockDecision Morphy-One A2UI v1.0 message."""
    clean_ticker = str(ticker or "").strip().upper()[:16]
    if not clean_ticker or not re.fullmatch(r"^[A-Z0-9][A-Z0-9.-]{0,15}$", clean_ticker):
        raise ValueError(f"Invalid ticker for FinanceStockDecision: {ticker!r}")
    safe_decision = str(decision or "HOLD").strip().upper()
    if safe_decision not in {"BUY", "HOLD", "REDUCE"}:
        safe_decision = "HOLD"
    sid = surface_id or f"finance_decision_{clean_ticker.lower()}_{uuid4().hex[:8]}"
    message = {
        "version": "1.0",
        "createSurface": {
            "surfaceId": sid,
            "catalogId": ONE_A2UI_CATALOG_ID,
            "components": [
                {
                    "id": "root",
                    "component": "FinanceStockDecision",
                    "ticker": clean_ticker,
                    "decision": safe_decision,
                }
            ],
            "dataModel": {
                "surfaceKind": "stock_decision",
                "ticker": clean_ticker,
                "decision": safe_decision,
                "conviction": max(0.0, min(1.0, float(conviction))),
                "companyName": str(company_name or clean_ticker).strip()[:100],
                "priceLabel": str(price_label or "").strip()[:32] or None,
                "changeLabel": str(change_label or "").strip()[:32] or None,
                "asOfLabel": str(as_of_label or "").strip()[:48] or None,
                "summary": str(summary or "").strip()[:320],
                "pillars": [dict(row) for row in list(pillars)[:4]],
                "artifactId": str(artifact_id or "").strip()[:120] or None,
            },
        },
    }
    return validate_surface_message(message)
