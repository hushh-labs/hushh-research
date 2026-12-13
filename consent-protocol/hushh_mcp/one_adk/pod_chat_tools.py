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

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.history_descriptors import (
    _event_text,
    _session_category_projection,
    _session_title,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode

_CONVERSATION_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,256}$")
_ONE_APP_NAME = "hussh_one"


@dataclass(frozen=True)
class PodChatSessionAccess:
    """Request-scoped owner access to encrypted pod chat sessions."""

    owner_id: str
    sessions: Any
    require_access: Callable[[], Awaitable[None]]
    main_conversation_id: str = ""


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


def _is_main_chat_session(
    session: Any,
    *,
    access: PodChatSessionAccess | None = None,
    tool_context: ToolContext | None = None,
) -> bool:
    session_id = str(getattr(session, "id", "") or "")
    state = getattr(session, "state", None) or {}
    if state.get("hussh:is_main_chat") is True:
        return True
    if (
        access is not None
        and access.main_conversation_id
        and session_id == access.main_conversation_id
    ):
        return True
    if tool_context is not None and getattr(tool_context, "state", None) is not None:
        cur_id = str(tool_context.state.get("hussh:conversation_id") or "")
        if (
            session_id
            and session_id == cur_id
            and tool_context.state.get("temp:hussh:is_main_chat") is True
        ):
            return True
    authored = str(state.get("hussh:thread_title") or "").strip().lower()
    return authored == "one"


def _session_summary(
    session: Any,
    *,
    current_id: str,
    access: PodChatSessionAccess | None = None,
    tool_context: ToolContext | None = None,
) -> dict[str, Any]:
    category, category_source = _session_category_projection(session)
    events = getattr(session, "events", None) or []
    is_main = _is_main_chat_session(session, access=access, tool_context=tool_context)
    return {
        "conversation_id": str(session.id),
        "title": "One" if is_main else _session_title(session),
        "category": category,
        "category_source": category_source,
        "is_main_chat": is_main,
        "is_current": bool(current_id and str(session.id) == current_id),
        "message_count": sum(1 for event in events if _event_text(event)),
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
    response = await access.sessions.list_sessions(app_name=_ONE_APP_NAME, user_id=access.owner_id)
    sessions = sorted(
        list(getattr(response, "sessions", None) or ()),
        key=lambda item: float(getattr(item, "last_update_time", 0.0) or 0.0),
        reverse=True,
    )[:bounded_limit]
    await access.require_access()
    return {
        "status": "ok",
        "count": len(sessions),
        "chats": [
            _session_summary(
                session, current_id=current_id, access=access, tool_context=tool_context
            )
            for session in sessions
        ],
    }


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

    response = await access.sessions.list_sessions(app_name=_ONE_APP_NAME, user_id=access.owner_id)
    sessions = sorted(
        list(getattr(response, "sessions", None) or ()),
        key=lambda item: float(getattr(item, "last_update_time", 0.0) or 0.0),
        reverse=True,
    )
    matches: list[dict[str, Any]] = []
    for session in sessions:
        if len(matches) >= bounded_limit:
            break
        summary = _session_summary(
            session, current_id=current_id, access=access, tool_context=tool_context
        )
        matched_excerpt = ""
        matched_message_id: str | None = None
        for event in reversed(list(getattr(session, "events", None) or ())):
            text = _event_text(event)
            if text and folded in " ".join(text.split()).casefold():
                matched_excerpt = _excerpt(text, clean_query)
                matched_message_id = str(getattr(event, "id", "") or "") or None
                break
        title_hit = folded in str(summary["title"]).casefold()
        category_hit = folded in str(summary["category"]).casefold()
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
    if _is_main_chat_session(existing, access=access, tool_context=tool_context):
        return {
            "status": "blocked",
            "code": "MAIN_CHAT_RENAME_PROTECTED",
            "message": "Main Chat keeps its home title and cannot be renamed.",
        }
    previous_title = _session_title(existing)
    updated = await access.sessions.set_title(
        app_name=_ONE_APP_NAME,
        user_id=access.owner_id,
        session_id=clean_id,
        title=clean_title,
    )
    if updated is None:
        return {
            "status": "not_found",
            "code": "CHAT_NOT_FOUND",
            "message": "That conversation could not be found.",
        }
    await access.require_access()
    new_title = _session_title(updated)
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.rename_conversation",
            "type": "chat.renamed",
            "conversationId": clean_id,
            "title": new_title,
            "previousTitle": previous_title,
            "undoable": True,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:chat_rename"] = directive
    return {
        "status": "ok",
        "conversation_id": clean_id,
        "title": new_title,
        "previous_title": previous_title,
        "undoable": True,
        "directive": directive,
    }


async def switch_chat(
    conversation_id: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Emit a typed client navigation action to switch the active chat view to another thread."""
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
    title = ""
    is_main = False
    access = _pod_chat_access.get()
    if access is not None:
        if access.owner_id != owner:
            return {"status": "blocked", "code": "POD_CHAT_OWNER_MISMATCH"}
        await access.require_access()
        session = await access.sessions.get_session(
            app_name=_ONE_APP_NAME, user_id=access.owner_id, session_id=clean_id
        )
        if session is None:
            return {
                "status": "not_found",
                "code": "CHAT_NOT_FOUND",
                "message": "That conversation could not be found.",
            }
        is_main = _is_main_chat_session(session, access=access, tool_context=tool_context)
        title = "One" if is_main else _session_title(session)

    route = "/one" if is_main else f"/one?conversation={clean_id}"
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.switch_conversation",
            "type": "chat.switch",
            "conversationId": clean_id,
            "title": title,
            "isMainChat": is_main,
            "route": route,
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
        "message": f"Switching to {title or 'that conversation'}.",
    }


async def start_new_chat(
    tool_context: ToolContext,
    title: str | None = None,
) -> dict[str, Any]:
    """Emit a typed client action to start a fresh conversation thread."""
    owner, err = _admitted_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "POD_CHAT_OWNER_REQUIRED"}
    clean_title = _clean_text(title, limit=160) if title else ""
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "chat.start_new",
            "type": "chat.new",
            "title": clean_title or None,
            "route": "/one?new=1",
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
            f"Starting a new chat titled '{clean_title}'."
            if clean_title
            else "Starting a fresh chat."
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
    is_main = False
    title = ""
    access = _pod_chat_access.get()
    if access is not None:
        if access.owner_id != owner:
            return {"status": "blocked", "code": "POD_CHAT_OWNER_MISMATCH"}
        await access.require_access()
        session = await access.sessions.get_session(
            app_name=_ONE_APP_NAME, user_id=access.owner_id, session_id=clean_id
        )
        if session is None:
            return {
                "status": "not_found",
                "code": "CHAT_NOT_FOUND",
                "message": "That conversation could not be found.",
            }
        is_main = _is_main_chat_session(session, access=access, tool_context=tool_context)
        title = "One" if is_main else _session_title(session)
    else:
        cur_id = str(tool_context.state.get("hussh:conversation_id") or "")
        is_main = bool(
            clean_id == cur_id and tool_context.state.get("temp:hussh:is_main_chat") is True
        )
        title = "One" if is_main else ""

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
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if not pod_mode():
            return []
        if readonly_context is None:
            return list(self._tools)
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface is not None and surface != "typed_chat":
                return []
        return list(self._tools)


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
