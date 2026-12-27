"""Bounded search of keyed, display-safe history, without a plaintext index."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
from collections.abc import Awaitable, Callable
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
from hushh_mcp.one_adk.conversation_identity import main_chat_role
from hushh_mcp.one_adk.history_descriptors import (
    _event_text,
    _safe_agent_history_metadata,
    _session_category_projection,
    _session_title,
    _submitted_source_id,
)
from hushh_mcp.one_adk.history_projection import _call_providers, project_conversation_history


class InvalidSearchCursor(ValueError):
    pass


class ConversationSearchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(min_length=1, max_length=128)
    cursor: str | None = Field(default=None, max_length=1024)


def _cursor(value: dict[str, str]) -> str:
    return base64.urlsafe_b64encode(json.dumps(value, separators=(",", ":")).encode()).decode()


def _read_cursor(value: str | None) -> dict[str, str]:
    if not value:
        return {}
    try:
        decoded = json.loads(base64.b64decode(value, altchars=b"-_", validate=True))
        if (
            not isinstance(decoded, dict)
            or not set(decoded) <= {"after", "session", "before", "queryHash"}
            or any(
                not isinstance(v, str)
                or not re.fullmatch(
                    r"[A-Za-z0-9_\-:.]{1," + str(256 if key in {"after", "session"} else 160) + "}",
                    v,
                )
                for key, v in decoded.items()
            )
            or ("before" in decoded and "session" not in decoded)
        ):
            raise ValueError
        return decoded
    except (ValueError, UnicodeError, TypeError):
        raise InvalidSearchCursor("Invalid search continuation") from None


def _visible_text(row: dict[str, Any]) -> str:
    metadata = row.get("metadata") or {}
    if metadata.get("consentAccessEnded"):
        return ""
    text = row.get("content") or ""
    if metadata.get("kind") == "selection" and metadata.get("display"):
        return str(metadata["display"])
    if row.get("role") == "user" and re.match(r"^I selected:.*do not guess", text, re.S):
        return "Your selection"
    return text


def _visible_title(session: Any, messages: list[dict[str, Any]]) -> str:
    state = session.state or {}
    if (
        main_chat_role(session) is True
        or state.get("hussh:thread_title")
        or state.get("hussh:thread_summary_title")
    ):
        return _session_title(session)[:160]
    # Sanitize before truncating: a legacy seed's terminal marker can occur
    # beyond the first 80 characters of the stored first-user-message title.
    return next(
        (
            _visible_text(row)[:80]
            for row in messages
            if row.get("role") == "user" and _visible_text(row)
        ),
        "New conversation",
    )


def _excerpt(text: str, query: str) -> str:
    text = " ".join(text.split())
    folded_at = text.casefold().find(query.casefold())
    offset = 0
    at = 0
    for index, char in enumerate(text):
        offset += len(char.casefold())
        if offset > folded_at:
            at = index
            break
    start = max(0, at - 48)
    end = min(len(text), start + 220)
    return ("…" if start else "") + text[start:end] + ("…" if end < len(text) else "")


async def search_conversations(
    input: ConversationSearchRequest,
    *,
    owner: str,
    sessions: Any,
    consent: Callable[[Any], Awaitable[tuple[dict[str, str], dict[str, str]]]],
    check_access: Callable[[], Awaitable[None]],
    disconnected: Callable[[], Awaitable[bool]],
    without_deleted: Callable[[Any], Awaitable[tuple[Any, frozenset[str]]]] | None = None,
) -> dict[str, Any]:
    query = " ".join(input.query.split())
    if not query:
        return {"results": [], "nextCursor": None, "incomplete": False}
    cursor = _read_cursor(input.cursor)
    query_hash = hashlib.sha256(query.casefold().encode()).hexdigest()
    if cursor and cursor.get("queryHash") != query_hash:
        raise InvalidSearchCursor("Search query changed")
    after = cursor.get("after", "")
    await check_access()
    if await disconnected():
        raise asyncio.CancelledError("Search cancelled")
    batch = []
    if session_id := cursor.get("session"):
        session = await sessions.get_session(
            app_name=ONE_APP_NAME, user_id=owner, session_id=session_id
        )
        if session is not None:
            batch.append(session)
        else:
            after = session_id  # A deleted match is never adopted by another owner.
    page, after_page, unreadable = await sessions.scan_sessions_page(
        app_name=ONE_APP_NAME,
        user_id=owner,
        after_session_id=cursor.get("session", after),
        limit=4 if batch else 5,
    )
    batch.extend(page)
    results = []
    continuation = None
    for index, session in enumerate(batch):
        if await disconnected():
            raise asyncio.CancelledError("Search cancelled")
        await check_access()
        hidden: frozenset[str] = frozenset()
        if without_deleted is not None:
            session, hidden = await without_deleted(session)
        before = cursor.get("before") if session.id == cursor.get("session") else None
        consent_by_invocation, consent_ended = await consent(session)
        submitted = {value for event in session.events if (value := _submitted_source_id(event))}
        providers = _call_providers(session.events)
        projection = await asyncio.to_thread(
            project_conversation_history,
            session.events,
            session.id,
            len(session.events) + 1,
            session_state=session.state,
            consent_by_invocation=consent_by_invocation,
            consent_ended=consent_ended,
            project_event=lambda event, submitted=submitted, providers=providers: (
                _event_text(event),
                _safe_agent_history_metadata(event, submitted, providers),
            ),
        )
        messages = [row for row in projection["messages"] if row["id"] not in hidden]
        pool = messages
        if before:
            position = next((index for index, row in enumerate(pool) if row["id"] == before), None)
            if position is None:
                raise InvalidSearchCursor("Search history changed; start again")
            pool = pool[:position]
        # Search each decoded session once, including its oldest messages. A
        # recent-message window would repeatedly decrypt/project a long chat
        # for every empty page and turn a miss into quadratic work.
        category, source = _session_category_projection(session)
        conversation = {
            "id": session.id,
            "title": _visible_title(session, messages),
            "is_main_chat": main_chat_role(session),
            "category": category,
            "category_source": source,
            "status": "active",
            "message_count": len(session.events),
            "updated_at": session.last_update_time,
            "last_message_at": session.last_update_time,
        }
        rows = list(reversed(pool))
        matching = False
        for position, row in enumerate(rows):
            text = _visible_text(row)
            # Only the same user/assistant prose the person may currently read.
            if (
                row.get("role") in {"user", "assistant"}
                and query.casefold() in " ".join(text.split()).casefold()
            ):
                matching = True
                results.append(
                    {
                        "conversation": conversation,
                        "messageId": row["id"],
                        "excerpt": _excerpt(text, query),
                        "createdAt": row.get("created_at"),
                    }
                )
            if len(results) == 20:
                if position + 1 < len(rows):
                    continuation = {"session": session.id, "before": row["id"]}
                elif index + 1 < len(batch) or after_page:
                    continuation = {"after": session.id}
                break
        if len(results) == 20:
            break
        if (
            not before
            and not matching
            and (
                query.casefold() in str(conversation["title"]).casefold()
                or query.casefold() in str(category).casefold()
            )
        ):
            results.append(
                {"conversation": conversation, "messageId": None, "excerpt": "", "createdAt": None}
            )
        if len(results) == 20:
            continuation = {"after": session.id} if index + 1 < len(batch) or after_page else None
            break
    else:
        continuation = {"after": after_page} if after_page else None
    await check_access()
    return {
        "results": results,
        "nextCursor": _cursor({**continuation, "queryHash": query_hash}) if continuation else None,
        "incomplete": unreadable,
    }
