"""Read-only judgment on the admitted model. No Calendar access or action tools."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.agents.calendar.request_scope import _normalize_quote_text, _quote_matches
from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
from hushh_mcp.one_adk.request_secrets import resolve_request_secret


class Suggestion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ordinal: int
    decision: Literal["accepted", "declined", "tentative"]
    reason: str = Field(min_length=1, max_length=110)
    scope: Literal["series", "instance"]
    # The owner's own words that ask for this reply to this invitation, or empty.
    asked_quote: str = Field(max_length=300)
    # Explicit scope only when the owner asked for the whole series; omitted defaults to instance.
    asked_scope: Literal["series", "instance"] | None = None


class Advice(BaseModel):
    suggestions: list[Suggestion]


async def recommend(context, facts):
    if not facts or len(facts) > 50 or not getattr(context, "_invocation_context", None):
        return {}
    try:
        model = await context._invocation_context.agent.canonical_model_async(context)
        manifest = ManifestLoader.load(str(Path(__file__).with_name("agent.yaml")))
        gene = next(g for g in manifest.subagents if g.id == "agent_calendar_invitation_advice")
        content = getattr(context, "user_content", None)
        request = " ".join(p.text for p in getattr(content, "parts", []) or [] if p.text)
        output = await run_single_turn(
            build_single_turn_agent(gene, output_schema=Advice, model=model),
            prompt_parts=json.dumps(
                {"owner_request": request[:1500], "untrusted_calendar": facts}, ensure_ascii=False
            ),
            user_id=context.state["hussh:user_id"],
            consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
            timeout_seconds=7,
        )
        items = Advice.model_validate(output).suggestions
        if sorted(i.ordinal for i in items) != list(range(1, len(facts) + 1)):
            return {}
        if any(
            "@" in i.reason
            or "\n" in i.reason
            or not i.reason.strip()
            or (i.scope == "series" and not facts[i.ordinal - 1].get("series_available"))
            or (i.asked_scope == "series" and not facts[i.ordinal - 1].get("series_available"))
            for i in items
        ):
            return {}
        # A named invitation cannot be reassigned to a different ordinal. Only count
        # plausible bindings, so reusing the same name never selects other meetings.
        titles = [_normalize_quote_text(str(f.get("title") or "")) for f in facts]
        matched_quotes: dict[int, str] = {}
        quote_counts: dict[str, int] = {}
        for item in items:
            if item.asked_quote and _quote_matches(item.asked_quote, request):
                norm = _normalize_quote_text(item.asked_quote)
                if not norm:
                    continue
                named = [i for i, title in enumerate(titles, 1) if title and title in norm]
                if named and named != [item.ordinal]:
                    continue
                matched_quotes[item.ordinal] = norm
                quote_counts[norm] = quote_counts.get(norm, 0) + 1
        result: dict[int, dict[str, object]] = {}
        for item in items:
            norm = matched_quotes.get(item.ordinal)
            # Only a quote uniquely bound to one invitation ordinal can pre-select a reply.
            is_asked = bool(norm and quote_counts.get(norm) == 1)
            explicit_scope: Literal["series", "instance"] = (
                "series"
                if item.asked_scope == "series" and facts[item.ordinal - 1].get("series_available")
                else "instance"
            )
            entry: dict[str, object] = {
                "advisory_decision": item.decision,
                "advisory_scope": item.scope,
                "reason": item.reason,
                "asked": is_asked,
            }
            if is_asked:
                entry["asked_decision"] = item.decision
                entry["asked_scope"] = explicit_scope
            result[item.ordinal] = entry
        return result
    except Exception as exc:
        logging.getLogger(__name__).warning("calendar.advice unavailable=%s", type(exc).__name__)
        return {}
