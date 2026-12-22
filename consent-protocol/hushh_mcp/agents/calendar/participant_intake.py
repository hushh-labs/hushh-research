"""Who the owner asked to have in a Calendar event, read from the owner's own words.

A name cannot be told from a title, an app or a time by its spelling, so no word
list here tries. The Calendar manifest's intake gene reads the authenticated
owner's messages and quotes each person it finds. This module only checks the
answer: every phrase must be the owner's own words in the message it cites. One's
tool arguments are never an input, so a guest One forgot is still found.

Provider content, tool results and One's replies are never sent. If the reading
fails or cites words the owner did not type, there is no answer, and Calendar
prepares no review.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

_GENE = "agent_calendar_participant_intake"
_ATTEMPTS = 2
_TIMEOUT_SECONDS = 10


class Participant(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phrase: str = Field(min_length=1, max_length=320)
    message_index: int = Field(ge=0, le=16)
    meeting: int = Field(default=1, ge=1, le=10)
    instead_of: str = Field(default="", max_length=320)


class ParticipantIntake(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operation: Literal["add", "replace", "none"] = "none"
    participants: list[Participant] = Field(default_factory=list, max_length=50)


async def _ask(context: Any, request: dict[str, Any]) -> ParticipantIntake:
    """One reading by the gene, on the owner's own admitted model."""
    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(str(Path(__file__).with_name("agent.yaml")))
    gene = next(item for item in manifest.subagents if item.id == _GENE)
    result = await run_single_turn(
        build_single_turn_agent(gene, output_schema=ParticipantIntake, model=model),
        prompt_parts=json.dumps(request, ensure_ascii=False),
        user_id=context.state["hussh:user_id"],
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=_TIMEOUT_SECONDS,
    )
    return ParticipantIntake.model_validate(result)


def _quoted(phrase: str, text: str) -> bool:
    """Whether these are whole words, or one whole address, the owner typed."""
    if "@" in phrase:
        return phrase.casefold() in typed_addresses(text)
    wanted = normalize_spoken_name(phrase)
    return bool(wanted) and f" {wanted} " in f" {normalize_spoken_name(text)} "


def typed_addresses(text: str) -> set[str]:
    """Every whole mailbox in ``text``, casefolded. Part of an address is never one."""
    found = re.findall(r"[^\s<>()\[\]{},;:\"'“”‘’|]+@[^\s<>()\[\]{},;:\"'“”‘’|@]+", text)
    return {address.strip(".!?*_`").casefold() for address in found}


async def read_participants(
    context: Any, *, change: Literal["create", "edit"], messages: list[str], on_list: list[str]
) -> ParticipantIntake | None:
    """The people these messages ask for, or None when they could not be read."""
    request = {
        "change": change,
        "messages": [{"index": index, "text": text} for index, text in enumerate(messages)],
        "already_on_list": on_list,
    }
    for _ in range(_ATTEMPTS):
        try:
            intake = await _ask(context, request)
        except Exception as exc:  # noqa: BLE001 - an unread request never becomes "nobody"
            logger.info("calendar.participant_intake outcome=failed error=%s", type(exc).__name__)
            continue
        if all(
            one.message_index < len(messages) and _quoted(one.phrase, messages[one.message_index])
            for one in intake.participants
        ):
            logger.info(
                "calendar.participant_intake outcome=read people=%d", len(intake.participants)
            )
            return intake
        logger.info("calendar.participant_intake outcome=unquoted")
    return None


__all__ = ["Participant", "ParticipantIntake", "read_participants", "typed_addresses"]
