# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""First-party Morphy-One Google A2UI v1.0 presenter tool and history sanitizer.

Replaces fragile external ``a2ui.inference_formats`` / ``a2ui.processor`` imports
(absent in ``a2ui-agent-sdk==0.2.4``) with a fast, deterministic, catalog-validated
first-party ADK tool (``send_a2ui_json_to_client``) active across Dev, UAT, Dark
Production, and Production while keeping Vertex ``ContextCacheConfig`` enabled.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from copy import deepcopy
from typing import Any, Literal
from uuid import uuid4

from google.adk.tools import FunctionTool, ToolContext

from hushh_mcp.one_adk.external_read_boundary import (
    STATE_CHAT_INSPECTION,
    STATE_EXECUTION_SURFACE,
    STATE_PROBE_UNTRUSTED,
    STATE_RECEIPT_HANDBACK,
)
from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_connector_status_surface,
    build_plaid_cashflow_surface,
    load_morphy_one_a2ui_catalog,
    validate_surface_message,
)
from hushh_mcp.one_adk.state_keys import STATE_USER_ID

A2UI_TOOL_NAME = "send_a2ui_json_to_client"
A2UI_HISTORY_SURFACE_TYPE = "one.a2ui_surface.v1"
STATE_NATIVE_VISUAL_CHAT = "temp:one_native_visual_chat"
STATE_A2UI_SIDECAR_OUTCOMES = "temp:hussh:a2ui_sidecar_outcomes"
_TICKER_RE = re.compile(r"^[A-Z0-9][A-Z0-9.-]{0,15}$")
_SAFE_DATA_MODEL_SCALARS = frozenset(
    {
        "surfaceKind",
        "section",
        "view",
        "ticker",
        "mode",
        "audience",
        "provider",
        "status",
        "connected",
        "calendarAction",
        "proposalId",
        "draftId",
        "fileId",
        "fileName",
        "mimeType",
        "byteSize",
        "threadId",
        "promoted",
        "retentionDays",
        "fileCount",
        "taskId",
        "origin",
        "phase",
        "requestId",
        "overallScore",
        "riskProfile",
        "currency",
        "observationDate",
        "decision",
        "conviction",
        "companyName",
        "priceLabel",
        "changeLabel",
        "asOfLabel",
        "asOf",
        "quoteCount",
        "advisorCount",
    }
)
_PUBLIC_STOCK_PRICE_RE = re.compile(r"^[A-Z₹£€$+\-0-9., ]{1,32}$")
_PUBLIC_STOCK_CHANGE_RE = re.compile(r"^[A-Za-z0-9.+%\- ]{1,32}$")
_SAFE_NESTED_PLACEHOLDER_PARENTS = frozenset({"portfolio", "plaid", "market", "stock"})
_PARTH_FINANCE_CATALOG_COMPONENTS = frozenset(
    {
        "SavedPortfolio",
        "MarketSnapshot",
        "FinanceStockPreview",
        "FinancePortfolioUpload",
        "FinancePortfolioPicker",
        "FinancePlaidConnection",
        "FinanceShareProposal",
        "PortfolioOptimizerSurface",
        "FinanceStockDecision",
        "PlaidCashFlow",
        "ConnectorStatus",
    }
)
_VISUAL_UPDATE_OPS = ("updateComponents", "updateDataModel", "deleteSurface")

SemanticSurfaceComponent = Literal[
    "SavedPortfolio",
    "PlaidCashFlow",
    "MarketSnapshot",
    "FinanceStockPreview",
    "FinancePortfolioUpload",
    "FinancePortfolioPicker",
    "FinancePlaidConnection",
    "FinanceShareProposal",
    "ConnectorStatus",
]


def is_morphy_a2ui_available() -> bool:
    """Return True when the first-party Morphy-One A2UI v1.0 catalog is loadable."""
    try:
        catalog = load_morphy_one_a2ui_catalog()
    except Exception:  # noqa: BLE001
        return False
    return (
        isinstance(catalog, dict)
        and catalog.get("catalogId") == ONE_A2UI_CATALOG_ID
        and isinstance(catalog.get("components"), dict)
        and bool(catalog["components"])
    )


def is_morphy_a2ui_presenter_tool(tool: Any) -> bool:
    """Identify the root Morphy-One A2UI presenter tool across ADK wrappers."""
    name = getattr(tool, "name", None) or getattr(tool, "__name__", None)
    return name == A2UI_TOOL_NAME


def _validate_wire_visual_message(message: Any) -> dict[str, Any] | None:
    if not isinstance(message, dict) or len(message) != 2 or message.get("version") != "1.0":
        return None
    if "createSurface" in message:
        surface = message["createSurface"]
        if (
            not isinstance(surface, dict)
            or surface.get("catalogId") != ONE_A2UI_CATALOG_ID
            or surface.get("sendDataModel", False) is not False
        ):
            return None
        try:
            return validate_surface_message(message)
        except ValueError:
            return None
    for op in _VISUAL_UPDATE_OPS:
        payload = message.get(op)
        if (
            isinstance(payload, dict)
            and isinstance(payload.get("surfaceId"), str)
            and payload["surfaceId"].strip()
        ):
            return message
    return None


def _parth_finance_catalog_surface(
    component: str,
    *,
    surface_prefix: str,
    surface_kind: str,
    fields: dict[str, Any] | None = None,
) -> dict[str, Any]:
    node_fields = dict(fields or {})
    return validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": f"a2ui_{surface_prefix}_{uuid4().hex[:8]}",
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": [{"id": "root", "component": component, **node_fields}],
                "dataModel": {"surfaceKind": surface_kind, **node_fields},
            },
        }
    )


def _compile_semantic_surface(
    component: str,
    *,
    section: str | None = None,
    view: str | None = None,
    ticker: str | None = None,
    mode: str | None = None,
    audience: str | None = None,
    provider: str | None = None,
    status: str | None = None,
) -> tuple[dict[str, Any], str | None] | None:
    if component == "SavedPortfolio":
        chosen_section = (section or "holdings").strip().lower()
        if chosen_section not in {"holdings", "allocation", "performance", "sources"}:
            return None
        return (
            _parth_finance_catalog_surface(
                "SavedPortfolio",
                surface_prefix=f"portfolio_{chosen_section}",
                surface_kind="finance_portfolio",
                fields={"section": chosen_section},
            ),
            chosen_section,
        )
    if component == "PlaidCashFlow":
        return build_plaid_cashflow_surface(connected=True), "plaid"
    if component == "FinancePlaidConnection":
        return (
            _parth_finance_catalog_surface(
                "FinancePlaidConnection",
                surface_prefix="plaid_connection",
                surface_kind="plaid_connection",
            ),
            "plaid",
        )
    if component == "MarketSnapshot":
        chosen_view = (view or "movers").strip().lower()
        if chosen_view not in {"gainers", "losers", "movers"}:
            return None
        return (
            _parth_finance_catalog_surface(
                "MarketSnapshot",
                surface_prefix=f"market_{chosen_view}",
                surface_kind="market_movers",
                fields={"view": chosen_view},
            ),
            chosen_view,
        )
    if component == "FinanceStockPreview":
        clean_ticker = (ticker or "").strip().upper()
        if not _TICKER_RE.fullmatch(clean_ticker):
            return None
        return (
            _parth_finance_catalog_surface(
                "FinanceStockPreview",
                surface_prefix=f"stock_{clean_ticker.lower()}",
                surface_kind="stock_preview",
                fields={"ticker": clean_ticker},
            ),
            "analysis",
        )
    if component == "FinancePortfolioUpload":
        return (
            _parth_finance_catalog_surface(
                "FinancePortfolioUpload",
                surface_prefix="portfolio_upload",
                surface_kind="portfolio_upload",
            ),
            "upload",
        )
    if component == "FinancePortfolioPicker":
        chosen_mode = (mode or "switch").strip().lower()
        if chosen_mode not in {"switch", "delete"}:
            return None
        return (
            _parth_finance_catalog_surface(
                "FinancePortfolioPicker",
                surface_prefix=f"portfolio_picker_{chosen_mode}",
                surface_kind="portfolio_picker",
                fields={"mode": chosen_mode},
            ),
            chosen_mode,
        )
    if component == "FinanceShareProposal":
        chosen_audience = (audience or "connection").strip().lower()
        if chosen_audience not in {"connection", "verified_advisor", "received"}:
            return None
        return (
            _parth_finance_catalog_surface(
                "FinanceShareProposal",
                surface_prefix=f"finance_share_{chosen_audience}",
                surface_kind="finance_share",
                fields={"audience": chosen_audience},
            ),
            chosen_audience,
        )
    if component == "ConnectorStatus":
        chosen_provider = (provider or "").strip().lower()
        if not chosen_provider:
            return None
        try:
            surface = build_connector_status_surface(
                provider=chosen_provider,
                status=status or "connect_required",
            )
        except ValueError:
            return None
        return surface, None
    return None


def _record_a2ui_sidecar_outcome(tool_context: ToolContext, status: str) -> None:
    call_id = getattr(tool_context, "function_call_id", None)
    if isinstance(call_id, str) and call_id:
        existing = tool_context.state.get(STATE_A2UI_SIDECAR_OUTCOMES)
        outcomes = dict(existing) if isinstance(existing, Mapping) else {}
        outcomes[call_id] = status
        tool_context.state[STATE_A2UI_SIDECAR_OUTCOMES] = outcomes
    if status != "card_offered":
        actions = getattr(tool_context, "actions", None)
        if actions is not None:
            actions.skip_summarization = False


def can_admit_a2ui_sidecar_call(
    args: Mapping[str, Any] | None,
    tool_context: ToolContext,
) -> bool:
    """Return True only when a sibling ``send_a2ui_json_to_client`` call will succeed.

    Mirrors the exact read-only admission gates enforced by ``_before_one_tool`` and
    ``before_external_read_tool`` for ``send_a2ui_json_to_client`` without mutating
    context actions: ordinary post-read Mail/Calendar/Drive turns permit the presenter,
    while chat-inspection, private-receipt, consent-answer, feed-attention,
    untrusted-probe, and receipt-handback turns block it.
    """
    state = getattr(tool_context, "state", None)
    if state is None:
        return False
    if (
        getattr(tool_context, "agent_name", None) != "one"
        or state.get(STATE_NATIVE_VISUAL_CHAT) is not True
        or state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        or not state.get(STATE_USER_ID)
        or not state.get("hussh:consent_token")
    ):
        return False
    from hushh_mcp.one_adk.consent_continuation import is_consent_answer_turn
    from hushh_mcp.one_adk.feed_attention import STATE_FEED_ATTENTION
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_PRIVATE

    invocation = getattr(tool_context, "invocation_id", None)
    if invocation and state.get(STATE_CHAT_INSPECTION) == invocation:
        return False
    if invocation and invocation in (state.get(STATE_RECEIPT_PRIVATE) or []):
        return False
    if is_consent_answer_turn(tool_context) or bool(state.get(STATE_FEED_ATTENTION)):
        return False
    if invocation and state.get(STATE_PROBE_UNTRUSTED) == invocation:
        return False
    if invocation and state.get(STATE_RECEIPT_HANDBACK) == invocation:
        return False
    safe_args = args if isinstance(args, Mapping) else {}
    component = safe_args.get("component")
    if isinstance(component, str) and component.strip():
        return (
            _compile_semantic_surface(
                component.strip(),
                section=safe_args.get("section"),
                view=safe_args.get("view"),
                ticker=safe_args.get("ticker"),
                mode=safe_args.get("mode"),
                audience=safe_args.get("audience"),
                provider=safe_args.get("provider"),
                status=safe_args.get("status"),
            )
            is not None
        )
    raw_payload = safe_args.get("a2ui_json")
    if isinstance(raw_payload, str):
        try:
            raw_payload = json.loads(raw_payload)
        except (TypeError, ValueError):
            return False
    if isinstance(raw_payload, dict):
        candidates: list[Any] = [raw_payload]
    elif isinstance(raw_payload, list):
        candidates = raw_payload
    else:
        return False
    if not 0 < len(candidates) <= 12:
        return False
    for entry in candidates:
        if isinstance(entry, dict) and "createSurface" in entry:
            surface_obj = entry.get("createSurface")
            if isinstance(surface_obj, dict) and not surface_obj.get("surfaceId"):
                entry = {
                    **entry,
                    "createSurface": {**surface_obj, "surfaceId": "a2ui_preview"},
                }
        if _validate_wire_visual_message(entry) is None:
            return False
    return True


def send_a2ui_json_to_client(
    tool_context: ToolContext,
    component: str | None = None,
    section: Literal["holdings", "allocation", "performance", "sources"] | None = None,
    view: Literal["gainers", "losers", "movers"] | None = None,
    ticker: str | None = None,
    mode: Literal["switch", "delete"] | None = None,
    audience: Literal["connection", "verified_advisor", "received"] | None = None,
    provider: str | None = None,
    status: str | None = None,
    a2ui_json: str | list[dict[str, Any]] | dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Present a catalog-validated Morphy-One Google A2UI v1.0 surface in Chat.

    Prefer passing ``component`` for standard archetypes (``SavedPortfolio``,
    ``PlaidCashFlow``, ``MarketSnapshot``, ``FinanceStockPreview``,
    ``FinancePortfolioUpload``, ``FinancePortfolioPicker``, ``FinancePlaidConnection``,
    ``FinanceShareProposal``, or ``ConnectorStatus``) so the pod compiles the
    client-hydrated ``@path`` primitive tree deterministically. For custom tables,
    comparisons, or structured briefs, pass ``a2ui_json`` containing one or more
    version ``"1.0"`` ``createSurface`` messages referencing ``hussh.ai:morphy-one/v1``.
    """
    state = tool_context.state
    if (
        tool_context.agent_name != "one"
        or state.get(STATE_NATIVE_VISUAL_CHAT) is not True
        or state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        or not state.get(STATE_USER_ID)
        or not state.get("hussh:consent_token")
    ):
        _record_a2ui_sidecar_outcome(tool_context, "unavailable")
        return {"status": "unavailable"}

    if isinstance(component, str) and component.strip():
        compiled = _compile_semantic_surface(
            component.strip(),
            section=section,
            view=view,
            ticker=ticker,
            mode=mode,
            audience=audience,
            provider=provider,
            status=status,
        )
        if compiled is None:
            _record_a2ui_sidecar_outcome(tool_context, "invalid_a2ui_surface")
            return {"status": "invalid_a2ui_surface"}
        surface_msg, receipt = compiled
        result: dict[str, Any] = {
            "status": "card_offered",
            "validated_a2ui_json": [surface_msg],
        }
        if receipt:
            result["financeHistoryReceipt"] = receipt
        _record_a2ui_sidecar_outcome(tool_context, "card_offered")
        return result

    raw_payload = a2ui_json
    if isinstance(raw_payload, str):
        try:
            raw_payload = json.loads(raw_payload)
        except (TypeError, ValueError):
            _record_a2ui_sidecar_outcome(tool_context, "invalid_a2ui_surface")
            return {"status": "invalid_a2ui_surface"}
    if isinstance(raw_payload, dict):
        candidates: list[Any] = [raw_payload]
    elif isinstance(raw_payload, list):
        candidates = raw_payload
    else:
        _record_a2ui_sidecar_outcome(tool_context, "invalid_a2ui_surface")
        return {"status": "invalid_a2ui_surface"}

    if not 0 < len(candidates) <= 12:
        _record_a2ui_sidecar_outcome(tool_context, "invalid_a2ui_surface")
        return {"status": "invalid_a2ui_surface"}

    validated: list[dict[str, Any]] = []
    for entry in candidates:
        if isinstance(entry, dict) and "createSurface" in entry:
            surface_obj = entry.get("createSurface")
            if isinstance(surface_obj, dict) and not surface_obj.get("surfaceId"):
                entry = {
                    **entry,
                    "createSurface": {**surface_obj, "surfaceId": f"a2ui_{uuid4().hex[:16]}"},
                }
        checked = _validate_wire_visual_message(entry)
        if checked is None:
            _record_a2ui_sidecar_outcome(tool_context, "invalid_a2ui_surface")
            return {"status": "invalid_a2ui_surface"}
        validated.append(checked)

    _record_a2ui_sidecar_outcome(tool_context, "card_offered")
    return {
        "status": "card_offered",
        "validated_a2ui_json": validated,
    }


def build_morphy_a2ui_presenter_tool() -> FunctionTool:
    """Create the first-party ADK FunctionTool for ``send_a2ui_json_to_client``."""
    return FunctionTool(send_a2ui_json_to_client)


def _scrub_surface_for_encrypted_history(message: Any) -> dict[str, Any] | None:
    """Sanitize a validated createSurface message for encrypted session storage.

    - Rejects unvalidated messages or single-node legacy finance stubs (which use
      ``financeHistoryReceipt``).
    - Redacts ``OtpField`` and ``PasswordField`` nodes so ``secretRef`` handles and
      one-time codes never persist in durable session logs.
    - Strips arbitrary ``dataModel`` values, retaining only closed structural enum/id
      keys and default ``@path`` skeleton placeholders for client re-hydration.
    """
    if not isinstance(message, dict) or message.get("version") != "1.0":
        return None
    create = message.get("createSurface")
    if not isinstance(create, dict) or create.get("catalogId") != ONE_A2UI_CATALOG_ID:
        return None
    components = create.get("components")
    if not isinstance(components, list) or not components:
        return None
    if len(components) == 1 and (
        not isinstance(components[0], dict)
        or components[0].get("component") not in _PARTH_FINANCE_CATALOG_COMPONENTS
    ):
        return None
    try:
        validate_surface_message(message)
    except ValueError:
        return None

    clean_components: list[dict[str, Any]] = []
    for raw_node in components:
        node = deepcopy(raw_node)
        comp = node.get("component")
        if comp in {"OtpField", "PasswordField"}:
            clean_components.append(
                {
                    "id": node["id"],
                    "component": "StatusBadge",
                    "label": "Sensitive code expired",
                    "semanticRole": "neutral",
                }
            )
            continue
        clean_components.append(node)

    clean_data_model: dict[str, Any] = {}
    raw_dm = create.get("dataModel")
    if isinstance(raw_dm, dict):
        surface_kind = raw_dm.get("surfaceKind")
        for key, val in raw_dm.items():
            if key in _SAFE_DATA_MODEL_SCALARS and isinstance(val, (str, int, float, bool)):
                if isinstance(val, str) and len(val) > 160:
                    continue
                clean_data_model[key] = val
            elif (
                key in _SAFE_NESTED_PLACEHOLDER_PARENTS
                and isinstance(surface_kind, str)
                and isinstance(val, dict)
            ):
                # Re-emit only deterministic non-private loading placeholders for @path bindings.
                if key == "portfolio":
                    clean_data_model["portfolio"] = {
                        "asOfLabel": "Loaded from your vault",
                        "totalValue": "Loading...",
                        "totalDelta": "Encrypted vault",
                        "investedValue": "--",
                        "cashValue": "--",
                        "positionCount": "--",
                        "holdingsRows": [
                            ["--", "Reading active portfolio from vault", "--", "--", "--"]
                        ],
                        "allocationItems": [
                            {"name": "Portfolio", "value": 100, "displayValue": "100%"}
                        ],
                        "performancePoints": [
                            {"label": "Prior", "value": 100},
                            {"label": "Current", "value": 100},
                        ],
                        "sourceLabel": "Private vault record",
                        "coverageLabel": "Private to your device",
                        "savedCountLabel": "Checked locally in your unlocked vault",
                    }
                elif key == "plaid":
                    clean_data_model["plaid"] = {
                        "statusSubtitle": "Loaded from your vault",
                        "availableCash": "Loading...",
                        "inflows30d": "--",
                        "outflows30d": "--",
                        "accountCount": "--",
                        "accountsRows": [
                            ["Plaid", "Reading linked accounts from vault", "--", "--"]
                        ],
                    }
                elif key == "market":
                    clean_data_model["market"] = {
                        "sessionLabel": "U.S. equities snapshot",
                        "topGainer": "Loading...",
                        "topGainerDelta": "--",
                        "topLoser": "Loading...",
                        "topLoserDelta": "--",
                        "mostActive": "Loading...",
                        "mostActiveDelta": "--",
                        "moversRows": [["--", "Fetching market movers", "--", "--"]],
                        "gainersRows": [["--", "Fetching top gainers", "--", "--"]],
                        "losersRows": [["--", "Fetching top losers", "--", "--"]],
                    }
                elif key == "stock":
                    # Preserve strictly public, bounded market quote scalars while resetting
                    # all private holding fields so the client hydrates "Your holding" locally
                    # from the unlocked vault after reload (zero user PII in server history).
                    raw_price = val.get("price")
                    clean_stock_price = (
                        raw_price.strip()
                        if isinstance(raw_price, str)
                        and raw_price.strip()
                        and (
                            _PUBLIC_STOCK_PRICE_RE.fullmatch(raw_price.strip())
                            or raw_price.strip() in {"Unavailable", "Delayed quote", "Loading..."}
                        )
                        else "Loading..."
                    )
                    raw_change = val.get("change")
                    clean_stock_change = (
                        raw_change.strip()
                        if isinstance(raw_change, str)
                        and raw_change.strip()
                        and _PUBLIC_STOCK_CHANGE_RE.fullmatch(raw_change.strip())
                        else "--"
                    )
                    clean_points = [
                        {"label": "Prior", "value": 100},
                        {"label": "Latest", "value": 100},
                    ]
                    raw_points = val.get("points")
                    if isinstance(raw_points, list) and 2 <= len(raw_points) <= 60:
                        parsed_points: list[dict[str, Any]] = []
                        for pt in raw_points:
                            if (
                                isinstance(pt, dict)
                                and isinstance(pt.get("label"), str)
                                and 0 < len(pt["label"].strip()) <= 24
                                and isinstance(pt.get("value"), (int, float))
                                and not isinstance(pt.get("value"), bool)
                                and math.isfinite(float(pt["value"]))
                            ):
                                parsed_points.append(
                                    {
                                        "label": pt["label"].strip()[:24],
                                        "value": round(float(pt["value"]), 4),
                                    }
                                )
                        if len(parsed_points) >= 2:
                            clean_points = parsed_points
                    stock_dm: dict[str, Any] = {
                        "price": clean_stock_price,
                        "change": clean_stock_change,
                        "positionSummary": "Checking vault",
                        "positionDelta": "",
                        "points": clean_points,
                    }
                    raw_watch = val.get("watchPrice")
                    if (
                        isinstance(raw_watch, (int, float))
                        and not isinstance(raw_watch, bool)
                        and math.isfinite(float(raw_watch))
                        and 0 < float(raw_watch) < 1e9
                    ):
                        stock_dm["watchPrice"] = round(float(raw_watch), 2)
                    clean_data_model["stock"] = stock_dm

    candidate: dict[str, Any] = {
        "version": "1.0",
        "createSurface": {
            "surfaceId": str(create.get("surfaceId") or f"a2ui_{uuid4().hex[:12]}")[:100],
            "catalogId": ONE_A2UI_CATALOG_ID,
            "components": clean_components,
            **({"dataModel": clean_data_model} if clean_data_model else {}),
        },
    }
    try:
        return validate_surface_message(candidate)
    except ValueError:
        return None


def sanitize_a2ui_surfaces_for_history(response: object) -> list[dict[str, Any]]:
    """Extract and scrub catalog-validated A2UI surfaces safe for encrypted history."""
    if not isinstance(response, dict):
        return []
    if isinstance(response.get("a2uiHistorySurfaces"), list):
        raw_list = response["a2uiHistorySurfaces"]
    elif isinstance(response.get("validated_a2ui_json"), list):
        raw_list = response["validated_a2ui_json"]
    else:
        return []
    out: list[dict[str, Any]] = []
    for item in raw_list[:8]:
        scrubbed = _scrub_surface_for_encrypted_history(item)
        if scrubbed is not None:
            out.append(scrubbed)
    return out


def native_a2ui_history_descriptors(part: Any) -> list[dict[str, Any]]:
    """Restore scrubbed Morphy-One A2UI v1.0 surfaces as ``one.a2ui_surface.v1`` cards."""
    response = getattr(part, "function_response", None)
    if response is None or response.name != A2UI_TOOL_NAME:
        return []
    surfaces = sanitize_a2ui_surfaces_for_history(response.response)
    descriptors: list[dict[str, Any]] = []
    for msg in surfaces:
        create = msg.get("createSurface") or {}
        surface_id = str(create.get("surfaceId") or "surface")[:100]
        descriptors.append(
            {
                "activityType": A2UI_HISTORY_SURFACE_TYPE,
                "content": {
                    "type": A2UI_HISTORY_SURFACE_TYPE,
                    "surfaceId": surface_id,
                    "message": msg,
                },
            }
        )
    return descriptors
