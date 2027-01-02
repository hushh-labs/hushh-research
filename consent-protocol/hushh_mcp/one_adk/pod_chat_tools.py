# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pod-scoped ADK BaseToolset for listing, searching, renaming, switching, and clearing/deleting chats."""

from __future__ import annotations

import re
import secrets
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Literal

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.conversation_identity import main_chat_role, recent_chats
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    owner_typed_turn_untainted,
)
from hushh_mcp.one_adk.history_descriptors import (
    _event_text,
    _session_category_projection,
    _session_title,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode
from hushh_mcp.services.pod_memory_document import MemoryDeletionFence, current_deletion_fence

_CONVERSATION_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,256}$")
_ONE_APP_NAME = "hussh_one"
_FENCED_TITLE = "Conversation"
#: The fence could not be read. Chat discovery then shows nothing rather than risk
#: bringing a deleted fact back.
_FENCE_UNAVAILABLE_RESULT: dict[str, str] = {
    "status": "unavailable",
    "code": "MEMORY_DELETION_FENCE_UNAVAILABLE",
    "message": "Chat history is unavailable right now. Try again shortly.",
}


@dataclass(frozen=True)
class PodChatSessionAccess:
    """Request-scoped owner access to encrypted pod chat sessions."""

    owner_id: str
    sessions: Any
    require_access: Callable[[], Awaitable[None]]
    main_conversation_id: str = ""
    propose_task: Callable[..., Awaitable[dict]] | None = None
    log: Any = None

    async def readable(self, sessions: list[Any]) -> list[Any]:
        from hushh_mcp.services.pod_chat_message_delete import readable_sessions

        return list(await readable_sessions(self.log, self.owner_id, sessions))


_pod_chat_access: ContextVar[PodChatSessionAccess | None] = ContextVar(
    "pod_chat_session_access", default=None
)


@contextmanager
def pod_chat_session_scope(access: PodChatSessionAccess):
    """Bind the verified owner session store for the duration of a single pod turn."""
    token = _pod_chat_access.set(access)
    try:
        yield
    finally:
        _pod_chat_access.reset(token)


def _clean_text(value: object, *, limit: int) -> str:
    text = " ".join(str(value or "").split()).strip()
    filtered = "".join(ch for ch in text if ch.isprintable())
    return filtered[:limit].strip()


def _admitted_owner(tool_context: ToolContext) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "POD_CHAT_AUTH_REQUIRED",
            "message": "Chat management requires an authenticated chat session.",
        }
    if state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return None, {
            "status": "blocked",
            "code": "POD_CHAT_TYPED_ONLY",
            "message": "Chat management is available only inside typed chat.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "POD_CHAT_OWNER_REQUIRED",
            "message": "Sign in as the owner to manage conversations.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "POD_CHAT_OWNER_MISMATCH",
            "message": "Conversation owner mismatch.",
        }
    return owner, None


async def _require_session_access(
    tool_context: ToolContext,
) -> tuple[PodChatSessionAccess | None, dict[str, Any] | None]:
    owner, err = _admitted_owner(tool_context)
    if err is not None or owner is None:
        return None, err
    access = _pod_chat_access.get()
    if access is None:
        return None, {
            "status": "unavailable",
            "code": "POD_CHAT_SESSIONS_UNAVAILABLE",
            "message": "Encrypted chat history is unavailable outside an active pod turn.",
        }
    if access.owner_id != owner:
        return None, {
            "status": "blocked",
            "code": "POD_CHAT_OWNER_MISMATCH",
            "message": "Conversation owner mismatch.",
        }
    try:
        await access.require_access()
    except Exception:  # noqa: BLE001
        return None, {
            "status": "blocked",
            "code": "POD_CHAT_ACCESS_REFUSED",
            "message": "Could not verify current session access.",
        }
    return access, None


def _unresolved_role() -> dict[str, str]:
    return {
        "status": "blocked",
        "code": "CHAT_IDENTITY_UNRESOLVED",
        "message": "I could not verify this chat’s role. Nothing changed.",
    }


def _visible_chat_rows(
    session: Any, events: list[Any], deletion_fence: MemoryDeletionFence | None
) -> list[dict[str, str]]:
    """Only complete, visible, owner-local messages may cross chat boundaries.

    The fence has no default, so no reader can forget to hide what the owner deleted.
    """
    from hushh_mcp.one_adk.consent_redaction import redaction_for_history
    from hushh_mcp.one_adk.conversation_search import _visible_text
    from hushh_mcp.one_adk.history_projection import project_conversation_history

    # The destination has no grant lineage for another chat's shared information.
    # Exclude every tagged turn, including currently live grants, before projection.
    tagged, _ = redaction_for_history(session.state)
    events = [
        event
        for event in events
        if event.invocation_id
        and event.invocation_id not in tagged
        and event.id
        and _CONVERSATION_ID_RE.fullmatch(event.id)
        and not (event.partial or event.interrupted or event.error_code or event.error_message)
    ]
    history = project_conversation_history(
        events,
        session.id,
        len(events),
        session_state=session.state,
        project_event=lambda event: (_event_text(event), None),
    )
    return [
        {"id": row["id"], "role": row["role"], "text": text}
        for row in history["messages"]
        if (text := _visible_text(row))
        and not (deletion_fence is not None and deletion_fence.matches_text(text))
    ]


def _discovery_session(session: Any, rows: list[dict[str, str]]) -> Any:
    # Title fallback and category inference both read events. Do not let either
    # reintroduce a hidden opening, a selection payload or an excluded tool.
    visible = {row["id"]: row["text"] for row in rows if row["role"] == "user"}
    users = [event for event in session.events if event.author == "user" and _event_text(event)]
    safe = [event for event in users if visible.get(event.id) == _event_text(event)]
    state = dict(session.state)
    if not safe or safe[0] is not users[0]:
        state.pop("hussh:thread_summary_title", None)
    return session.model_copy(update={"events": safe, "state": state})


def _chat_tool_title(session: Any, deletion_fence: MemoryDeletionFence | None) -> str:
    if not session.state.get("hussh:thread_title"):
        rows = _visible_chat_rows(session, session.events, deletion_fence)
        session = _discovery_session(session, rows)
    title = _session_title(session)
    if deletion_fence is not None and deletion_fence.matches_text(title):
        return _FENCED_TITLE
    return title


def _session_summary(
    session: Any,
    *,
    current_id: str,
    access: PodChatSessionAccess,
    rows: list[dict[str, str]],
) -> dict[str, Any]:
    is_main = main_chat_role(session, access.main_conversation_id)
    session = _discovery_session(session, rows)
    category, category_source = (
        (None, "pinned") if is_main else _session_category_projection(session)
    )
    return {
        "conversation_id": str(session.id),
        "title": "One" if is_main else _session_title(session),
        "category": category,
        "category_source": category_source,
        "is_main_chat": is_main,
        "is_current": bool(current_id and str(session.id) == current_id),
        "message_count": len(rows),
        "updated_at": getattr(session, "last_update_time", None),
    }


def _excerpt(text: str, query: str) -> str:
    normalized = " ".join(text.split())
    idx = normalized.casefold().find(query.casefold())
    if idx < 0:
        return normalized[:180]
    start = max(0, idx - 48)
    end = min(len(normalized), start + 200)
    prefix = "..." if start > 0 else ""
    suffix = "..." if end < len(normalized) else ""
    return f"{prefix}{normalized[start:end]}{suffix}"


def _owned_sessions(sessions: list[Any], access: PodChatSessionAccess) -> list[Any]:
    return [
        session
        for session in sessions
        if session.user_id == access.owner_id
        and session.app_name == _ONE_APP_NAME
        and _CONVERSATION_ID_RE.fullmatch(session.id)
    ]


async def list_chats(
    tool_context: ToolContext,
    limit: int = 20,
) -> dict[str, Any]:
    """List the owner's encrypted conversations sorted by most recent activity."""
    access, err = await _require_session_access(tool_context)
    if err is not None or access is None:
        return err or {"status": "unavailable", "code": "POD_CHAT_SESSIONS_UNAVAILABLE"}
    bounded_limit = max(1, min(int(limit or 20), 50))
    current_id = str(tool_context.state.get("hussh:conversation_id") or "")
    deletion_fence = await current_deletion_fence(access.owner_id)
    if deletion_fence is not None and deletion_fence.unreadable:
        return dict(_FENCE_UNAVAILABLE_RESULT)
    response = await access.sessions.list_sessions(app_name=_ONE_APP_NAME, user_id=access.owner_id)
    sessions = recent_chats(
        _owned_sessions(response.sessions, access), bounded_limit, access.main_conversation_id
    )
    sessions = await access.readable(sessions)
    await access.require_access()
    return {
        "status": "ok",
        "source": "pod_chat_history",
        "count": len(sessions),
        "chats": [
            _fenced_summary(
                session,
                current_id=current_id,
                access=access,
                rows=_visible_chat_rows(session, session.events, deletion_fence),
                deletion_fence=deletion_fence,
            )
            for session in sessions
        ],
    }


def _fenced_summary(
    session: Any,
    *,
    current_id: str,
    access: PodChatSessionAccess,
    rows: list[dict[str, str]],
    deletion_fence: Any,
) -> dict[str, Any]:
    """A chat summary whose title and category never carry a deleted fact."""
    summary = _session_summary(session, current_id=current_id, access=access, rows=rows)
    if deletion_fence is None:
        return summary
    if deletion_fence.matches_text(str(summary["title"] or "")):
        summary["title"] = _FENCED_TITLE
    if deletion_fence.matches_text(str(summary["category"] or "")):
        summary["category"] = None
    return summary


async def search_chats(
    query: str,
    tool_context: ToolContext,
    limit: int = 10,
) -> dict[str, Any]:
    """Search the owner's encrypted conversations by title, category, or visible message text."""
    access, err = await _require_session_access(tool_context)
    if err is not None or access is None:
        return err or {"status": "unavailable", "code": "POD_CHAT_SESSIONS_UNAVAILABLE"}
    clean_query = _clean_text(query, limit=128)
    if not clean_query:
        return {
            "status": "invalid_argument",
            "code": "CHAT_SEARCH_QUERY_REQUIRED",
            "message": "Provide a search phrase to find matching conversations.",
        }
    bounded_limit = max(1, min(int(limit or 10), 20))
    folded = clean_query.casefold()
    current_id = str(tool_context.state.get("hussh:conversation_id") or "")
    deletion_fence = await current_deletion_fence(access.owner_id)
    if deletion_fence is not None and deletion_fence.unreadable:
        return dict(_FENCE_UNAVAILABLE_RESULT)

    response = await access.sessions.list_sessions(app_name=_ONE_APP_NAME, user_id=access.owner_id)
    sessions = sorted(
        _owned_sessions(response.sessions, access),
        key=lambda item: float(getattr(item, "last_update_time", 0.0) or 0.0),
        reverse=True,
    )
    matches: list[dict[str, Any]] = []
    for session in await access.readable(sessions):
        if len(matches) >= bounded_limit:
            break
        rows = _visible_chat_rows(session, session.events, deletion_fence)
        summary = _fenced_summary(
            session,
            current_id=current_id,
            access=access,
            rows=rows,
            deletion_fence=deletion_fence,
        )
        matched_excerpt = ""
        matched_message_id: str | None = None
        for row in reversed(rows):
            text = row["text"]
            if text and folded in " ".join(text.split()).casefold():
                matched_excerpt = _excerpt(text, clean_query)
                matched_message_id = row["id"]
                break
        title_text = str(summary["title"] or "")
        category_text = str(summary["category"] or "")
        title_hit = folded in title_text.casefold()
        category_hit = folded in category_text.casefold()
        if matched_excerpt or title_hit or category_hit:
            matches.append(
                {
                    **summary,
                    "excerpt": matched_excerpt,
                    "message_id": matched_message_id,
                }
            )
    await access.require_access()
    return {
        "status": "ok",
        "source": "pod_chat_history",
        "query": clean_query,
        "count": len(matches),
        "matches": matches,
    }


async def rename_chat(
    conversation_id: str,
    title: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Rename a secondary conversation cleanly; Main Chat retains its canonical name."""
    access, err = await _require_session_access(tool_context)
    if err is not None or access is None:
        return err or {"status": "unavailable", "code": "POD_CHAT_SESSIONS_UNAVAILABLE"}
    clean_id = str(conversation_id or "").strip()
    if not _CONVERSATION_ID_RE.fullmatch(clean_id):
        return {
            "status": "invalid_argument",
            "code": "CHAT_ID_INVALID",
            "message": "Provide a valid conversation identifier.",
        }
    clean_title = _clean_text(title, limit=160)
    if not clean_title:
        return {
            "status": "invalid_argument",
            "code": "CHAT_TITLE_REQUIRED",
            "message": "Provide a non-empty title for the conversation.",
        }
    existing = await access.sessions.get_session(
        app_name=_ONE_APP_NAME, user_id=access.owner_id, session_id=clean_id
    )
    if existing is None:
        return {
            "status": "not_found",
            "code": "CHAT_NOT_FOUND",
            "message": "That conversation could not be found.",
        }
    role = main_chat_role(existing, access.main_conversation_id)
    if role is None:
        return _unresolved_role()
    if role:
        return {
            "status": "blocked",
            "code": "MAIN_CHAT_RENAME_PROTECTED",
            "message": "Main Chat keeps its home title and cannot be renamed.",
        }
    from hushh_mcp.one_adk.encrypted_session_service import (
        ConversationTitleConflict,
        prior_title_state,
        title_revision,
    )

    deletion_fence = await current_deletion_fence(access.owner_id)
    [existing] = await access.readable([existing])
    previous_title = _chat_tool_title(existing, deletion_fence)
    try:
        updated = await access.sessions.set_title(
            app_name=_ONE_APP_NAME,
            user_id=access.owner_id,
            session_id=clean_id,
            title=clean_title,
        )
    except ConversationTitleConflict:
        return {"status": "blocked", "code": "CHAT_TITLE_CHANGED"}
    if updated is None:
        return {
            "status": "not_found",
            "code": "CHAT_NOT_FOUND",
            "message": "That conversation could not be found.",
        }
    await access.require_access()
    from hushh_mcp.one_adk.pod_chat_transport import notify_conversation_title_changed

    notify_conversation_title_changed(access.owner_id, updated.id)
    [updated] = await access.readable([updated])
    new_title = _chat_tool_title(updated, None)  # The owner's own words, typed just now.
    revision = title_revision(updated)
    if revision is not None:
        previous_title = _chat_tool_title(
            updated.model_copy(update={"state": prior_title_state(updated)}), deletion_fence
        )
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.rename_conversation",
            "type": "chat.renamed",
            "conversationId": clean_id,
            "title": new_title,
            "previousTitle": previous_title,
            "titleRevision": revision,
            "undoable": revision is not None,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:chat_rename"] = directive
    return {
        "status": "ok",
        "conversation_id": clean_id,
        "title": new_title,
        "previous_title": previous_title,
        "undoable": revision is not None,
        "directive": directive,
    }


def _opens_after_reply(what: str) -> str:
    # The app changes chats only after this reply settles, so the reply is
    # kept and One must not report an outcome the app has not reached yet.
    return (
        f"The app does this when your reply finishes. Say you are {what} in a few "
        "words; do not say it is already open. The app shows the result."
    )


async def switch_chat(
    conversation_id: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Emit a typed client navigation action to switch the active chat view to another thread."""
    access, err = await _require_session_access(tool_context)
    if err is not None or access is None:
        return err or {"status": "unavailable", "code": "POD_CHAT_SESSIONS_UNAVAILABLE"}
    clean_id = str(conversation_id or "").strip()
    if not _CONVERSATION_ID_RE.fullmatch(clean_id):
        return {
            "status": "invalid_argument",
            "code": "CHAT_ID_INVALID",
            "message": "Provide a valid conversation identifier.",
        }
    session = await access.sessions.get_session(
        app_name=_ONE_APP_NAME, user_id=access.owner_id, session_id=clean_id
    )
    await access.require_access()
    if session is None:
        return {
            "status": "not_found",
            "code": "CHAT_NOT_FOUND",
            "message": "That conversation could not be found.",
        }
    is_main = main_chat_role(session, access.main_conversation_id)
    deletion_fence = await current_deletion_fence(access.owner_id)
    [session] = await access.readable([session])
    title = "One" if is_main else _chat_tool_title(session, deletion_fence)

    route = "/one" if is_main else f"/one?conversation={clean_id}"
    # Switching chats is one tap and one tap back. The owner's own typed
    # request runs it; after outside text was read this turn, keep the card.
    needs_confirmation = not owner_typed_turn_untainted(tool_context)
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.switch_conversation",
            "type": "chat.switch",
            "conversationId": clean_id,
            "title": title,
            "isMainChat": is_main,
            "route": route,
            "needsConfirmation": needs_confirmation,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:chat_switch"] = directive
    return {
        "status": "ok",
        "action": "switch_chat",
        "conversation_id": clean_id,
        "title": title,
        "is_main_chat": is_main,
        "route": route,
        "directive": directive,
        "message": (
            f"Confirm to open {title or 'that conversation'}."
            if needs_confirmation
            else _opens_after_reply(f"opening {title or 'that conversation'}")
        ),
    }


async def start_new_chat(
    tool_context: ToolContext,
    title: str | None = None,
) -> dict[str, Any]:
    """Offer a new draft. Its title is saved after the first successful turn."""
    owner, err = _admitted_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "POD_CHAT_OWNER_REQUIRED"}
    clean_title = _clean_text(title, limit=160) if title else ""
    needs_confirmation = not owner_typed_turn_untainted(tool_context)
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.start_new",
            "type": "chat.new",
            "title": clean_title or None,
            "route": "/one?new=1",
            "needsConfirmation": needs_confirmation,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:chat_new"] = directive
    return {
        "status": "ok",
        "action": "start_new_chat",
        "title": clean_title or None,
        "route": "/one?new=1",
        "directive": directive,
        "message": (
            (
                f"Confirm to start a draft. Its title '{clean_title}' will be saved after the first reply."
                if clean_title
                else "Confirm to start a fresh chat."
            )
            if needs_confirmation
            else _opens_after_reply("starting a new chat")
        ),
    }


async def propose_clear_or_delete_chat(
    conversation_id: str,
    tool_context: ToolContext,
    mode: Literal["clear", "delete"] = "delete",
    reason: str = "",
) -> dict[str, Any]:
    """Prepare a confirmation-gated proposal to clear Main Chat or delete a secondary conversation.

    Main Chat is always cleared (never deleted) so the owner's primary thread remains intact.
    Secondary conversations default to delete and also support clear when requested.
    Nothing changes until the owner explicitly confirms the staged card.
    """
    owner, err = _admitted_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "POD_CHAT_OWNER_REQUIRED"}
    clean_id = str(conversation_id or "").strip()
    if not _CONVERSATION_ID_RE.fullmatch(clean_id):
        return {
            "status": "invalid_argument",
            "code": "CHAT_ID_INVALID",
            "message": "Provide a valid conversation identifier.",
        }
    if mode not in {"clear", "delete"}:
        return {
            "status": "invalid_argument",
            "code": "CHAT_MODE_INVALID",
            "message": "mode must be 'clear' or 'delete'.",
        }
    clean_reason = _clean_text(reason, limit=240)
    access, error = await _require_session_access(tool_context)
    if error or access is None:
        return error or _unresolved_role()
    session = await access.sessions.get_session(
        app_name=_ONE_APP_NAME, user_id=access.owner_id, session_id=clean_id
    )
    if session is None:
        return {"status": "not_found", "code": "CHAT_NOT_FOUND"}
    is_main = main_chat_role(session, access.main_conversation_id)
    if is_main is None:
        return _unresolved_role()
    deletion_fence = await current_deletion_fence(access.owner_id)
    [session] = await access.readable([session])
    title = "One" if is_main else _chat_tool_title(session, deletion_fence)
    await access.require_access()

    effective_mode: Literal["clear", "delete"] = "clear" if is_main else mode
    proposal_id = f"chat_{effective_mode}_{secrets.token_hex(10)}"
    if is_main:
        confirm_label = "Clear Main Chat"
        summary = "Clear messages in Main Chat (your Main Chat thread stays intact)."
    elif effective_mode == "clear":
        confirm_label = "Clear conversation"
        summary = f"Clear messages in '{title or clean_id}'."
    else:
        confirm_label = "Delete conversation"
        summary = f"Permanently delete '{title or clean_id}'."

    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.clear_main" if is_main else f"chat.{effective_mode}_conversation",
            "type": "chat.clear_or_delete_confirm",
            "proposalId": proposal_id,
            "conversationId": clean_id,
            "title": title,
            "isMainChat": is_main,
            "mode": effective_mode,
            "requestedMode": mode,
            "reason": clean_reason,
            "summary": summary,
            "confirmLabel": confirm_label,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:chat_clear_or_delete"] = directive
    return {
        "status": "confirmation_required",
        "type": "chat.clear_or_delete_proposal",
        "proposal_id": proposal_id,
        "conversation_id": clean_id,
        "title": title,
        "is_main_chat": is_main,
        "main_chat_preserved": is_main,
        "mode": effective_mode,
        "requested_mode": mode,
        "reason": clean_reason,
        "confirm_label": confirm_label,
        "directive": directive,
        "message": f"{summary} Nothing changes until you tap {confirm_label}.",
    }


async def propose_chat_task(
    request: str,
    scope: Literal["read_chat", "save_note", "create_task"],
    tool_context: ToolContext,
    child_conversation_id: str | None = None,
    child_title: str | None = None,
) -> dict[str, Any]:
    """Offer one task for owner review. Use an exact other chat ID or omit for a new chat.
    Only give a child_title if the owner requested a name for a new chat.
    Read only recent owner-local messages. Saving a Pod note or creating a personal task needs a second review.
    This cannot authorize a run or an action. Ask the owner to review in Chat tasks.
    """
    from uuid import NAMESPACE_URL, uuid5

    from hushh_mcp.one_adk import queued_input
    from hushh_mcp.one_adk.external_read_boundary import external_read_active
    from hushh_mcp.services.chat_key import request_has_chat_key

    run = queued_input.current_run()
    access, error = await _require_session_access(tool_context)
    if (
        error
        or not access
        or not access.propose_task
        or not pod_mode()
        or not run
        or not run.run_id
        or external_read_active(tool_context)
        or run.owner_id != access.owner_id
        or not request_has_chat_key(run.owner_id)
        or run.conversation_id != tool_context.state.get("hussh:conversation_id")
        or tool_context.session.app_name != _ONE_APP_NAME
        or tool_context.session.id != run.conversation_id
        or tool_context.session.user_id != run.owner_id
    ):
        return {"status": "blocked"}
    try:
        return await access.propose_task(
            operation="propose",
            request=request,
            scope=scope,
            conversation_id=run.conversation_id,
            child_conversation_id=child_conversation_id,
            child_title=child_title,
            task_id=uuid5(NAMESPACE_URL, f"one:chat-task:{run.run_id}"),
        )
    except Exception:
        return {"status": "unavailable"}


CHAT_MANAGEMENT_TOOLS: tuple[Any, ...] = (
    list_chats,
    search_chats,
    rename_chat,
    switch_chat,
    start_new_chat,
    propose_clear_or_delete_chat,
)


class ChatManagementToolset(BaseToolset):
    """Pod-scoped ADK BaseToolset exposing encrypted chat history management tools."""

    name: str = "chat_management"

    def __init__(self) -> None:
        super().__init__()
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in CHAT_MANAGEMENT_TOOLS)
        from hushh_mcp.services.pod_chat_task_journal import enabled

        if enabled():
            self._tools += (FunctionTool(propose_chat_task),)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if not pod_mode():
            return []
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface is not None and surface != "typed_chat":
                return []
        return [
            tool
            for tool in self._tools
            if tool.name != "propose_chat_task"
            or (callable(getter) and getter(STATE_EXECUTION_SURFACE) == "typed_chat")
        ]


__all__ = [
    "CHAT_MANAGEMENT_TOOLS",
    "ChatManagementToolset",
    "PodChatSessionAccess",
    "list_chats",
    "pod_chat_session_scope",
    "propose_clear_or_delete_chat",
    "rename_chat",
    "search_chats",
    "start_new_chat",
    "switch_chat",
]
