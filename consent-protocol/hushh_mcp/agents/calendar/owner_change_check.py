"""Whether a Calendar change that affects only the owner may run without a card.

A Calendar lookup can bring in words other people wrote, so what One prepared after it is not
proof of what the owner wants. Here a separate reading compares that one exact change with the
owner's own typed messages. It has no tools and sees no lookup result. If it is unsure, slow or
unavailable, the owner gets the card.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.agents.calendar.request_scope import (
    _quote_matches,
    current_user_messages,
    owner_scope_messages,
)
from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
from hushh_mcp.one_adk.approval_policy import personal_event_runs_when_asked, wants_taps
from hushh_mcp.one_adk.external_read_boundary import only_calendar_was_read
from hushh_mcp.one_adk.request_secrets import resolve_request_secret

logger = logging.getLogger(__name__)

_GENE = "agent_calendar_owner_change_check"
_SECONDS = 8


class Asked(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    message_index: int = Field(ge=0, le=16)
    quote: str = Field(min_length=1, max_length=512)


class OwnerChangeCheck(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    asked: bool
    evidence: list[Asked] = Field(max_length=4)


async def _read(context: Any, request: dict[str, Any]) -> OwnerChangeCheck:
    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(str(Path(__file__).with_name("agent.yaml")))
    gene = next(item for item in manifest.subagents if item.id == _GENE)
    result = await run_single_turn(
        build_single_turn_agent(gene, output_schema=OwnerChangeCheck, model=model),
        prompt_parts=json.dumps(request, ensure_ascii=False),
        user_id=context.state["hussh:user_id"],
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=_SECONDS,
    )
    return OwnerChangeCheck.model_validate(result)


async def owner_asked_for(context: Any, change: dict[str, Any], *, now: str, zone: str) -> bool:
    """True when the owner's newest message, in their own words, asks for this exact change."""
    newest = current_user_messages(context)
    messages = owner_scope_messages(context)
    if not newest or len(messages) < len(newest) or any(len(text) > 4096 for text in newest):
        return False
    request = {
        "owner_messages": [{"index": i, "text": text} for i, text in enumerate(messages)],
        "newest_from": len(messages) - len(newest),
        "now": now,
        "time_zone": zone,
        "change": change,
    }
    from hushh_mcp.one_adk.agui_turn_timing import turn_stage

    try:
        with turn_stage("owner_change_check"):
            check = await _read(context, request)
    except Exception as exc:  # noqa: BLE001 - no reading, no shortcut
        logger.info("calendar.owner_change_check outcome=unread reason=%s", type(exc).__name__)
        return False
    quoted = [
        item.message_index
        for item in check.evidence
        if item.message_index < len(messages)
        and _quote_matches(item.quote, messages[item.message_index])
    ]
    asked = (
        check.asked
        and len(quoted) == len(check.evidence)
        and any(index >= request["newest_from"] for index in quoted)
    )
    logger.info("calendar.owner_change_check outcome=%s", "asked" if asked else "card")
    return asked


async def runs_without_a_card(
    context: Any, action: str, change: dict[str, Any], *, now: str, zone: str
) -> bool:
    """The caller has already checked that nobody else is affected and that it can be undone."""
    if action == "create" and personal_event_runs_when_asked(context):
        return True
    if wants_taps(context):
        return False
    from hushh_mcp.one_adk.external_read_boundary import owner_typed_turn_untainted

    if not (owner_typed_turn_untainted(context) or only_calendar_was_read(context)):
        return False
    return await owner_asked_for(context, change, now=now, zone=zone)


__all__ = ["OwnerChangeCheck", "owner_asked_for", "runs_without_a_card"]
