"""Chronological outgoing tool-response repair; stored events remain untouched."""

from collections import Counter
from typing import Any


def validate_one_tool_result_history(callback_context: Any, llm_request: Any) -> None:
    from hushh_mcp.hushh_adk.tool_history import validate_tool_result_history

    validate_tool_result_history(
        callback_context, llm_request, transport_placeholder_matches=_receipt_placeholder_matches
    )


def _receipt_placeholder_matches(event: Any, result: Any, expected_name: str | None) -> bool:
    from hushh_mcp.one_adk.plaid_connector_tools import PLAID_TOOL_NAMES
    from hushh_mcp.one_adk.receipt_client_tools import PRIVATE_DEVICE_READ_TOOLS
    from hushh_mcp.one_adk.wiki_recall_tools import WIKI_TOOL_NAMES

    # Tool-only AG-UI handback stores a value-free result with its exact call ID.
    # Receipt, Wiki, and Plaid admission check actual values separately before this callback.
    if event.author != "user" or not bool(result.id) or result.name != "unknown":
        return False
    if expected_name in PRIVATE_DEVICE_READ_TOOLS:
        return result.response in (
            {"schema": "receipt_result.v1", "operation": expected_name, "ephemeral_result": True},
            {"content_redacted": True},
        )
    if expected_name in WIKI_TOOL_NAMES:
        return result.response == {
            "schema": "wiki_result.v1",
            "operation": expected_name,
            "ephemeral_result": True,
        } or (isinstance(result.response, dict) and result.response.get("content_redacted") is True)
    if expected_name in PLAID_TOOL_NAMES:
        return result.response == {
            "schema": "plaid_result.v1",
            "operation": expected_name,
            "ephemeral_result": True,
        } or (isinstance(result.response, dict) and result.response.get("content_redacted") is True)
    return False


def normalize_tool_results(contents: list[Any]) -> tuple[list[Any], int, int]:
    # ag-ui-adk 0.7 can pre-append a receipt result with its ID intact but
    # name="unknown" when a resume contains no assistant call. Repair only an
    # unambiguous, preceding call in this outgoing projection. Stored encrypted
    # events remain unchanged; never synthesize successful effect receipts.
    pending: dict[str, str | None] = {}
    pending_order: list[str] = []
    pending_idless: Counter[str] = Counter()
    responded: set[str] = set()
    normalized = []
    invalid_results = 0
    repaired_names = 0
    for content in contents:
        parts = getattr(content, "parts", None) or []
        calls = [p.function_call for p in parts if getattr(p, "function_call", None)]
        responses = [p for p in parts if getattr(p, "function_response", None)]
        if not calls and not responses and any(getattr(p, "text", None) for p in parts):
            pending.clear()
            pending_order.clear()
            pending_idless.clear()
            responded.clear()
        if not calls and not responses:
            normalized.append(content)
            continue
        for call in calls:
            if call.id:
                if call.id not in pending:
                    pending[call.id] = call.name
                    pending_order.append(call.id)
                else:
                    pending[call.id] = None
            elif call.name:
                pending_idless[call.name] += 1
        explicit_resp_ids = {
            p.function_response.id for p in responses if getattr(p.function_response, "id", None)
        }
        kept = []
        for part in parts:
            response = getattr(part, "function_response", None)
            if response is None:
                kept.append(part)
                continue
            resp_id = response.id or ""
            if resp_id:
                name = pending.get(resp_id)
                if (
                    not name
                    or resp_id in responded
                    or response.name not in (name, "unknown", "", None)
                ):
                    invalid_results += 1
                    continue
                if response.name != name:
                    part = part.model_copy(deep=True)
                    part.function_response.name = name
                    repaired_names += 1
                responded.add(resp_id)
                kept.append(part)
                continue
            # Standard Gemini tool calls and responses often omit IDs. Match
            # against preceding ID-less calls first (multiset by name), then
            # fall back to an unresponded preceding ID'd call of the same name.
            resp_name = response.name or ""
            if not resp_name or resp_name == "unknown":
                invalid_results += 1
                continue
            if pending_idless[resp_name] > 0:
                pending_idless[resp_name] -= 1
                kept.append(part)
                continue
            matched_id = next(
                (
                    cid
                    for cid in pending_order
                    if cid not in responded
                    and cid not in explicit_resp_ids
                    and pending.get(cid) == resp_name
                ),
                None,
            )
            if matched_id is not None:
                part = part.model_copy(deep=True)
                part.function_response.id = matched_id
                responded.add(matched_id)
                kept.append(part)
                continue
            invalid_results += 1
        if kept:
            normalized.append(content.model_copy(update={"parts": kept}))
    return normalized, invalid_results, repaired_names
