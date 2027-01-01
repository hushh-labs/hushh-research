"""Owner-scoped, tool-free summaries for encrypted chat history labels."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator

from hushh_mcp.consent.pii_sanitizer import sanitize_log_value
from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn

logger = logging.getLogger(__name__)
MANUAL_TITLE = "hussh:thread_title"
GENERATED_TITLE = "hussh:thread_summary_title"
TITLE_ATTEMPTS = "hussh:thread_title_attempts"
NEW_CHAT_TITLE = "New chat"
MAX_TITLE_TURNS = 3
# These separators are allowed only inside a plain title word.
_WORD_SEPARATORS = str.maketrans({"'": " ", "’": " ", "-": " "})
# Content-free, bounded process-local backoff; never cache prompts or keys.
_retry_after: OrderedDict[str, float] = OrderedDict()


# Fixed non-private alphanumeric domain terms allowed in generated titles.
_ALLOWED_ALPHANUMERIC_WORDS = frozenset({"q1", "q2", "q3", "q4", "401k"})


class ConversationTitle(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str
    title: str | None = Field(max_length=32)

    @field_validator("title")
    @classmethod
    def concise_complete_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if value != value.strip():
            raise ValueError("Title must not have leading or trailing whitespace")
        if value.casefold() == NEW_CHAT_TITLE.casefold():
            raise ValueError("Title must not be the placeholder label")
        words = value.split(" ")
        if not 2 <= len(words) <= 6:
            raise ValueError("Title must be a plain phrase of two to six words")
        for index, word in enumerate(words):
            if word == "&":
                if index == 0 or index == len(words) - 1 or words[index - 1] == "&":
                    raise ValueError("Title must be a plain phrase of two to six words")
                continue
            if word.casefold() in _ALLOWED_ALPHANUMERIC_WORDS:
                continue
            parts = word.translate(_WORD_SEPARATORS).split(" ")
            if not parts or not all(part and part.isascii() and part.isalpha() for part in parts):
                raise ValueError("Title must be a plain phrase of two to six words")
        if not any(ch.isascii() and ch.isalpha() for ch in value):
            raise ValueError("Title must be a plain phrase of two to six words")
        if clean_title_input(value) != value:
            raise ValueError("Title must not contain private identifiers or secrets")
        return value


class ConversationTitles(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: list[ConversationTitle] = Field(max_length=20)


def clean_title_input(text: str) -> str:
    """Remove identifiers and secrets before sending the bounded model input."""
    from hushh_mcp.consent.secret_patterns import find_secret_spans
    from hushh_mcp.one_adk.consent_safe_summarizer import scrub_sensitive_text

    cleaned = scrub_sensitive_text(text)
    for span in reversed(find_secret_spans(cleaned)):
        cleaned = cleaned[: span.start] + "[private]" + cleaned[span.end :]
    return sanitize_log_value(cleaned)


def title_copies_owner(title: str, user_lines: list[str]) -> bool:
    def words(value: str) -> str:
        folded = "".join(
            ch if ("a" <= ch <= "z" or "0" <= ch <= "9") else " " for ch in value.casefold()
        )
        return " ".join(folded.split())

    title_words = words(title)
    if not title_words:
        return False
    normalized = f" {title_words} "
    return any(normalized in f" {words(line)} " for line in user_lines)


def opening_prompt(session: Any) -> str:
    # Only the owner's opening words. Assistant replies may contain subsequently
    # revoked shared information; tool results and thoughts never enter a title.
    for event in session.events:
        if event.author != "user":
            continue
        parts = getattr(getattr(event, "content", None), "parts", None) or []
        text = "\n".join(
            part.text
            for part in parts
            if getattr(part, "text", None) and not getattr(part, "thought", False)
        ).strip()
        if text:
            return clean_title_input(text)[:1500]
    return ""


async def generate_titles(
    *,
    openings: list[dict[str, Any]],
    owner: str,
    token: str,
    model: Any = None,
    timeout: float = 12,
) -> ConversationTitles:
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents" / "one" / "agent.yaml")
    )
    gene = next(child for child in manifest.subagents if child.id == "one_conversation_title")
    agent = build_single_turn_agent(gene, output_schema=ConversationTitles, model=model)
    result = await run_single_turn(
        agent,
        prompt_parts=json.dumps({"conversations": openings}, ensure_ascii=False),
        user_id=owner,
        consent_token=token,
        timeout_seconds=timeout,
    )

    if not isinstance(result, ConversationTitles):
        raise ValueError("Invalid title response")
    return result


async def ensure_conversation_titles(
    *, sessions: list[Any], service: Any, owner: str, token: str
) -> None:
    """Repair untitled history in one bounded model call under the live chat key."""
    if os.getenv("ONE_CHAT_TITLE_SUMMARIES_ENABLED", "true").lower() == "false":
        logger.info("one.chat_titles outcome=disabled")
        return
    pending: dict[str, Any] = {}
    openings = []
    for session in sessions[:20]:
        if session.user_id != owner:
            continue
        if session.state.get(MANUAL_TITLE) or session.state.get(GENERATED_TITLE):
            continue
        text = opening_prompt(session)
        if text:
            ref = f"c{len(pending)}"
            pending[ref] = session
            openings.append({"ref": ref, "opening": text})
    if not openings or not token:
        return
    retry_key = hashlib.sha256(owner.encode()).hexdigest()
    now = time.monotonic()
    if _retry_after.get(retry_key, 0) > now:
        return
    _retry_after[retry_key] = now + 60
    _retry_after.move_to_end(retry_key)
    while len(_retry_after) > 1024:
        _retry_after.popitem(last=False)
    try:
        result = await generate_titles(openings=openings, owner=owner, token=token)
        if not isinstance(result, ConversationTitles):
            raise ValueError("Invalid title response")
        refs = [item.ref for item in result.items]
        if len(refs) != len(set(refs)) or set(refs) != set(pending):
            raise ValueError("Title response must cover exactly the supplied conversations")
    except Exception as error:
        logger.warning("one.chat_titles outcome=model_failed error_type=%s", type(error).__name__)
        return
    _retry_after.pop(retry_key, None)
    for item in result.items:
        session = pending[item.ref]
        try:
            opening = openings[int(item.ref[1:])]["opening"]
            if item.title is None or title_copies_owner(item.title, [opening]):
                continue
            saved = await service.set_title(
                app_name=session.app_name,
                user_id=owner,
                session_id=session.id,
                title=item.title,
                generated=True,
            )
            if saved is not None:
                for key in (MANUAL_TITLE, GENERATED_TITLE):
                    if saved.state.get(key):
                        session.state[key] = saved.state[key]
        except Exception as error:
            logger.warning(
                "one.chat_titles outcome=save_failed error_type=%s", type(error).__name__
            )
    logger.info("one.chat_titles outcome=completed count=%s", len(result.items))
