# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pod-scoped ADK BaseToolset for One Direct Messages and Circle Chat.

Reads strictly through the Hub's signed, sealed owner feeds (``messages`` and
``circle_chat``) when running in a DB-less Private Pod. Outbound sends are
strictly confirmation-gated inline proposals with client directives and never
fall back to email or ask for an email address.
"""

from __future__ import annotations

import asyncio
import logging
import os
import secrets
import uuid
from collections.abc import Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from typing import Any, Protocol

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.approval_policy import always_allowed, approval_note
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    STATE_INVOCATION_TOOLS_EXECUTED,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode
from hushh_mcp.services.owner_time import owner_zone

logger = logging.getLogger(__name__)


class MessagesReadPort(Protocol):
    """Owner-scoped read boundary for Direct Messages threads."""

    async def read_messages(self, owner_id: str) -> dict[str, Any]: ...


class CircleChatReadPort(Protocol):
    """Owner-scoped read boundary for Circles, full member rosters, and Circle Chat."""

    async def read_circle_chat(self, owner_id: str) -> dict[str, Any]: ...


class OwnerFeedMessagesPort:
    """MessagesReadPort backed by the Hub's signed, sealed 'messages' owner feed."""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    def _resolve_client(self) -> Any:
        if self._client is None:
            from hushh_mcp.services.pod_owner_feed_client import owner_feed_client

            resolved = owner_feed_client()
        elif callable(self._client) and not hasattr(self._client, "read"):
            resolved = self._client()
        else:
            resolved = self._client
        if resolved is None:
            raise RuntimeError("Messages owner feed client is unavailable.")
        return resolved

    async def read_messages(self, owner_id: str) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            raise PermissionError("Messages owner is required.")
        client = self._resolve_client()
        projection = await asyncio.to_thread(client.read, "messages", clean_owner)
        if not isinstance(projection, dict):
            raise RuntimeError("Messages owner feed projection is invalid.")
        return projection


class OwnerFeedCircleChatPort:
    """CircleChatReadPort backed by the Hub's signed, sealed 'circle_chat' owner feed."""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    def _resolve_client(self) -> Any:
        if self._client is None:
            from hushh_mcp.services.pod_owner_feed_client import owner_feed_client

            resolved = owner_feed_client()
        elif callable(self._client) and not hasattr(self._client, "read"):
            resolved = self._client()
        else:
            resolved = self._client
        if resolved is None:
            raise RuntimeError("Circle chat owner feed client is unavailable.")
        return resolved

    async def read_circle_chat(self, owner_id: str) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            raise PermissionError("Circle chat owner is required.")
        client = self._resolve_client()
        projection = await asyncio.to_thread(client.read, "circle_chat", clean_owner)
        if not isinstance(projection, dict):
            raise RuntimeError("Circle chat owner feed projection is invalid.")
        return projection


_messages_port: ContextVar[MessagesReadPort | None] = ContextVar("pod_messages_port", default=None)
_circle_chat_port: ContextVar[CircleChatReadPort | None] = ContextVar(
    "pod_circle_chat_port", default=None
)


@contextmanager
def pod_messages_circle_scope(
    *,
    messages_port: MessagesReadPort | None = None,
    circle_chat_port: CircleChatReadPort | None = None,
):
    """Bind request-scoped Direct Messages and Circle Chat read ports."""
    m_token = _messages_port.set(messages_port)
    c_token = _circle_chat_port.set(circle_chat_port)
    try:
        yield
    finally:
        _circle_chat_port.reset(c_token)
        _messages_port.reset(m_token)


def _clean_text(value: object, *, limit: int) -> str:
    text = " ".join(str(value or "").split()).strip()
    return "".join(ch for ch in text if ch.isprintable())[:limit].strip()


def _clean_body(value: object, *, limit: int = 2000) -> str:
    raw = str(value or "").strip()
    return "".join(ch for ch in raw if ch.isprintable() or ch in ("\n", "\t"))[:limit].strip()


_TIMESTAMP_KEYS = frozenset({"createdAt", "editedAt", "last_message_at"})


def _in_owner_time(value: Any, tool_context: ToolContext) -> Any:
    """Restate UTC timestamps on the owner's clock, so chat names the day their thread shows."""
    zone = owner_zone(str(tool_context.state.get("hussh:timezone") or "").strip())

    def walk(node: Any, key: str = "") -> Any:
        if isinstance(node, dict):
            return {name: walk(child, name) for name, child in node.items()}
        if isinstance(node, list):
            return [walk(child) for child in node]
        if key not in _TIMESTAMP_KEYS or not isinstance(node, str):
            return node
        try:
            moment = datetime.fromisoformat(node)
        except ValueError:
            return node
        return moment.astimezone(zone).isoformat() if moment.tzinfo else node

    return walk(value)


def _admit_owner(tool_context: ToolContext) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "MESSAGES_AUTH_REQUIRED",
            "message": "Messages and Circle tools require an authenticated chat session.",
        }
    if state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return None, {
            "status": "blocked",
            "code": "MESSAGES_TYPED_ONLY",
            "message": "Messages and Circle tools are available only in typed chat.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "MESSAGES_OWNER_REQUIRED",
            "message": "Sign in as the owner to read or draft One messages.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "MESSAGES_OWNER_MISMATCH",
            "message": "Owner mismatch for Messages request.",
        }
    return owner, None


async def _load_messages_state(owner_id: str) -> dict[str, Any]:
    port = _messages_port.get()
    if port is not None:
        return await port.read_messages(owner_id)
    if pod_mode():
        return await OwnerFeedMessagesPort().read_messages(owner_id)
    from hushh_mcp.services.pod_data_door import _read_messages, project_messages_state

    return dict(project_messages_state(await _read_messages(owner_id)))


async def _load_circle_chat_state(owner_id: str) -> dict[str, Any]:
    port = _circle_chat_port.get()
    if port is not None:
        return await port.read_circle_chat(owner_id)
    if pod_mode():
        return await OwnerFeedCircleChatPort().read_circle_chat(owner_id)
    from hushh_mcp.services.pod_data_door import _read_circle_chat, project_circle_chat_state

    return dict(project_circle_chat_state(await _read_circle_chat(owner_id)))


def _match_circle(
    circles: list[dict[str, Any]], circle_name: str
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    needle = _clean_text(circle_name, limit=80).lower()
    if not needle:
        return (circles[0] if len(circles) == 1 else None), circles
    exact = [c for c in circles if str(c.get("name") or "").strip().lower() == needle]
    if len(exact) == 1:
        return exact[0], exact
    if exact:
        return None, exact
    partial = [c for c in circles if needle in str(c.get("name") or "").strip().lower()]
    if len(partial) == 1:
        return partial[0], partial
    return None, partial


def _match_conversation(
    conversations: list[dict[str, Any]], ref: str
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    needle = _clean_text(ref, limit=120).lower()
    if not needle:
        return None, []
    for conv in conversations:
        cid = str(conv.get("conversationId") or "").strip().lower()
        pref = str(conv.get("peerPersonRef") or "").strip().lower()
        if cid == needle or (pref and pref == needle):
            return conv, [conv]
    exact = [
        c for c in conversations if str(c.get("peerDisplayName") or "").strip().lower() == needle
    ]
    if len(exact) == 1:
        return exact[0], exact
    if exact:
        return None, exact
    partial = [
        c for c in conversations if needle in str(c.get("peerDisplayName") or "").strip().lower()
    ]
    if len(partial) == 1:
        return partial[0], partial
    return None, partial


async def list_recent_messages(
    tool_context: ToolContext,
    limit: int = 10,
) -> dict[str, Any]:
    """List the owner's recent One Direct Message threads with unread counts and latest previews."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "MESSAGES_AUTH_REQUIRED"}
    bounded_limit = max(1, min(int(limit or 10), 25))
    try:
        state = await _load_messages_state(owner)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "messages_circle_tools.list_recent_messages_failed error=%s", type(exc).__name__
        )
        return {
            "status": "unavailable",
            "code": "MESSAGES_UNAVAILABLE",
            "message": "Your One direct messages are temporarily unavailable right now. Please try again in a moment.",
        }
    conversations = list(state.get("conversations") or [])[:bounded_limit]
    summaries = [
        {
            "conversation_id": c.get("conversationId"),
            "person_ref": c.get("peerPersonRef"),
            "person_name": c.get("peerDisplayName"),
            "can_send": bool(c.get("canSend", True)),
            "unread_count": int(c.get("unreadCount") or 0),
            "last_message_at": c.get("lastMessageAt"),
            "latest_message": c.get("latestMessage"),
        }
        for c in conversations
        if isinstance(c, dict)
    ]
    return {
        "status": "ok",
        "channel": "one_direct_message",
        "unread_count": int(state.get("unreadCount") or 0),
        "count": len(summaries),
        "threads": _in_owner_time(summaries, tool_context),
    }


async def read_message_thread(
    thread_id_or_person: str,
    tool_context: ToolContext,
    limit: int = 15,
) -> dict[str, Any]:
    """Read recent messages from a specific One Direct Message thread by person name or thread ID."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "MESSAGES_AUTH_REQUIRED"}
    clean_ref = _clean_text(thread_id_or_person, limit=120)
    if not clean_ref:
        return {
            "status": "invalid_argument",
            "code": "MESSAGE_THREAD_REQUIRED",
            "message": "Provide a person's name or conversation ID to read the message thread.",
        }
    bounded_limit = max(1, min(int(limit or 15), 25))
    try:
        state = await _load_messages_state(owner)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "messages_circle_tools.read_message_thread_failed error=%s", type(exc).__name__
        )
        return {
            "status": "unavailable",
            "code": "MESSAGES_UNAVAILABLE",
            "message": "Your One direct messages are temporarily unavailable right now.",
        }
    conversations = [c for c in (state.get("conversations") or []) if isinstance(c, dict)]
    matched, candidates = _match_conversation(conversations, clean_ref)
    if matched is None:
        if len(candidates) > 1:
            return {
                "status": "ambiguous",
                "code": "MESSAGE_THREAD_AMBIGUOUS",
                "candidates": [
                    {
                        "conversation_id": c.get("conversationId"),
                        "person_name": c.get("peerDisplayName"),
                    }
                    for c in candidates[:5]
                ],
                "message": "Multiple direct message threads match that name. Choose the exact person.",
            }
        return {
            "status": "not_found",
            "code": "MESSAGE_THREAD_NOT_FOUND",
            "message": f"No One direct message thread matching '{clean_ref}' was found.",
        }
    messages = list(matched.get("recentMessages") or [])[-bounded_limit:]
    return {
        "status": "ok",
        "channel": "one_direct_message",
        "conversation_id": matched.get("conversationId"),
        "person_ref": matched.get("peerPersonRef"),
        "person_name": matched.get("peerDisplayName"),
        "can_send": bool(matched.get("canSend", True)),
        "unread_count": int(matched.get("unreadCount") or 0),
        "count": len(messages),
        "messages": _in_owner_time(messages, tool_context),
    }


def _is_chat_circle(circle: dict[str, Any]) -> bool:
    """Match Messages UI Circles visibility: exclude Trusted/SMS system circles."""
    return not bool(circle.get("isSystem") or circle.get("systemKind"))


async def list_circle_messages(
    tool_context: ToolContext,
    circle_name: str = "",
    limit: int = 15,
) -> dict[str, Any]:
    """List recent Circle Chat activity and metadata for one Circle or across all Circles."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "MESSAGES_AUTH_REQUIRED"}
    bounded_limit = max(1, min(int(limit or 15), 25))
    try:
        state = await _load_circle_chat_state(owner)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "messages_circle_tools.list_circle_messages_failed error=%s", type(exc).__name__
        )
        return {
            "status": "unavailable",
            "code": "CIRCLE_CHAT_UNAVAILABLE",
            "message": "Circle chat is temporarily unavailable right now. Please try again in a moment.",
        }
    all_circles = [
        c for c in (state.get("circles") or []) if isinstance(c, dict) and _is_chat_circle(c)
    ]
    clean_name = _clean_text(circle_name, limit=80)
    if clean_name:
        matched, candidates = _match_circle(all_circles, clean_name)
        if matched is None:
            if len(candidates) > 1:
                return {
                    "status": "ambiguous",
                    "code": "CIRCLE_AMBIGUOUS",
                    "circles": [str(c.get("name") or "") for c in candidates[:10]],
                    "message": "Multiple circles match that name. Choose one circle name.",
                }
            return {
                "status": "not_found",
                "code": "CIRCLE_NOT_FOUND",
                "available_circles": [str(c.get("name") or "") for c in all_circles],
                "message": f"No circle named '{clean_name}' was found.",
            }
        recent = list(matched.get("recentMessages") or [])[-bounded_limit:]
        return {
            "status": "ok",
            "channel": "one_circle_chat",
            "circle_id": matched.get("circleId"),
            "circle_name": matched.get("name"),
            "member_count": int(matched.get("memberCount") or 0),
            "unread_count": int(matched.get("unreadCount") or 0),
            "muted": bool(matched.get("muted")),
            "count": len(recent),
            "messages": _in_owner_time(recent, tool_context),
            "encryption_note": (
                "Circle chat messages are end-to-end encrypted on your devices; "
                "open the Circle thread in One to decrypt message bodies."
                if any(m.get("encrypted") and not m.get("content") for m in recent)
                else None
            ),
        }

    overview = [
        {
            "circle_id": c.get("circleId"),
            "circle_name": c.get("name"),
            "member_count": int(c.get("memberCount") or 0),
            "unread_count": int(c.get("unreadCount") or 0),
            "latest_sequence": int(c.get("latestSequence") or 0),
            "muted": bool(c.get("muted")),
            "recent_messages": list(c.get("recentMessages") or [])[-bounded_limit:],
        }
        for c in all_circles
    ]
    total_unread = sum(int(c.get("unreadCount") or 0) for c in all_circles)
    return {
        "status": "ok",
        "channel": "one_circle_chat",
        "unread_count": total_unread,
        "count": len(overview),
        "circles": _in_owner_time(overview, tool_context),
    }


def verified_circle_rosters(state: dict[str, Any]) -> list[dict[str, Any]]:
    """Require complete membership evidence before describing or proposing an audience."""
    circles = state.get("circles")
    if state.get("rosterIncomplete", False) is not False or not isinstance(circles, list):
        raise ValueError("roster unavailable")
    for circle in circles:
        members = circle.get("members")
        if (
            not isinstance(members, list)
            or not members
            or circle.get("memberCount", len(members)) != len(members)
        ):
            raise ValueError("roster incomplete")
        for member in members:
            if member.get("isSelf") is True:
                continue
            name = member.get("displayName")
            if not isinstance(name, str) or not name.strip() or name.strip() == "Circle member":
                raise ValueError("member unavailable")
    return circles


async def list_circle_members(
    tool_context: ToolContext,
    circle_name: str = "",
) -> dict[str, Any]:
    """List every active member of a named Circle (such as Trusted or Family) or all Circles by name."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "MESSAGES_AUTH_REQUIRED"}
    try:
        all_circles = verified_circle_rosters(await _load_circle_chat_state(owner))
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "messages_circle_tools.list_circle_members_failed error=%s", type(exc).__name__
        )
        return {
            "status": "unavailable",
            "code": "CIRCLE_ROSTER_UNAVAILABLE",
            "message": "Your circle member roster is temporarily unavailable right now.",
        }
    clean_name = _clean_text(circle_name, limit=80)

    def _format_circle(circle: dict[str, Any]) -> dict[str, Any]:
        members = [m for m in (circle.get("members") or []) if isinstance(m, dict)]
        name_counts: dict[str, int] = {}
        for m in members:
            key = str(m.get("displayName") or "Circle member").strip().casefold()
            name_counts[key] = name_counts.get(key, 0) + 1
        seen_non_self: dict[str, int] = {}
        member_names: list[str] = []
        member_labels: list[str] = []
        other_member_names: list[str] = []
        for m in members:
            raw_name = str(m.get("displayName") or "Circle member").strip() or "Circle member"
            key = raw_name.casefold()
            member_names.append(raw_name)
            if bool(m.get("isSelf")):
                member_labels.append(f"{raw_name} (You)")
            else:
                if name_counts.get(key, 0) > 1:
                    seen_non_self[key] = seen_non_self.get(key, 0) + 1
                    labeled = (
                        f"{raw_name} (Account {seen_non_self[key]})"
                        if seen_non_self[key] > 1
                        else raw_name
                    )
                else:
                    labeled = raw_name
                member_labels.append(labeled)
                other_member_names.append(labeled)
        total_count = max(int(circle.get("memberCount") or 0), len(members))
        return {
            "circle_id": circle.get("circleId"),
            "circle_name": circle.get("name"),
            "kind": circle.get("kind"),
            "role": circle.get("role"),
            "member_count": total_count,
            "total_member_count": total_count,
            "other_member_count": len(other_member_names),
            "has_other_members": len(other_member_names) > 0,
            "shareable_for_location": len(other_member_names) > 0,
            "member_names": member_names,
            "member_labels": member_labels,
            "other_member_names": other_member_names,
            "members": [
                {
                    "display_name": str(m.get("displayName") or "Circle member"),
                    "person_ref": m.get("personRef"),
                    "role": str(m.get("role") or "member"),
                    "is_owner": bool(m.get("isOwner")),
                    "is_self": bool(m.get("isSelf")),
                    "relationship": str(m.get("relationship") or "none"),
                }
                for m in members
            ],
        }

    if clean_name:
        matched, candidates = _match_circle(all_circles, clean_name)
        if matched is None:
            if len(candidates) > 1:
                return {
                    "status": "ambiguous",
                    "code": "CIRCLE_AMBIGUOUS",
                    "circles": [str(c.get("name") or "") for c in candidates[:10]],
                    "message": "Multiple circles match that name. Specify which circle you want to inspect.",
                }
            return {
                "status": "not_found",
                "code": "CIRCLE_NOT_FOUND",
                "available_circles": [str(c.get("name") or "") for c in all_circles],
                "message": f"No circle named '{clean_name}' was found.",
            }
        formatted = _format_circle(matched)
        return {"status": "ok", **formatted}

    formatted_all = [_format_circle(c) for c in all_circles]
    return {
        "status": "ok",
        "count": len(formatted_all),
        "circles": formatted_all,
    }


def _circle_recipient_matches(
    state: dict[str, Any], needle: str, *, partial: bool, require_connected: bool = False
) -> dict[str, tuple[str, bool]]:
    """Compare distinct people, never treating a missing identity as a non-match."""
    matches: dict[str, tuple[str, bool]] = {}
    for circle in verified_circle_rosters(state):
        for member in circle["members"]:
            if member.get("isSelf") is True:
                continue
            name = member["displayName"]
            normalized = name.strip().casefold() if require_connected else name.strip().lower()
            if normalized == needle or (partial and needle in normalized):
                ref = member.get("personRef")
                if not isinstance(ref, str) or not ref.strip():
                    raise ValueError("member unavailable")
                relationship = member.get("relationship")
                member_can_send = (
                    not require_connected
                    if relationship is None
                    else str(relationship).strip().lower() == "connected"
                )
                clean_ref = ref.strip()
                existing = matches.get(clean_ref)
                if require_connected and existing and existing[1] != member_can_send:
                    raise ValueError("conflicting relationship")
                matches[clean_ref] = (
                    name.strip(),
                    member_can_send if existing is None else (existing[1] or member_can_send),
                )
    return matches


def _memory_read_this_turn(tool_context: ToolContext) -> bool:
    invocation = getattr(tool_context, "invocation_id", None)
    tracker = tool_context.state.get(STATE_INVOCATION_TOOLS_EXECUTED)
    if (
        not invocation
        or not isinstance(tracker, Mapping)
        or tracker.get("invocation") != invocation
    ):
        return False
    return any(
        f"OTHER:{name}" in (tracker.get("domains") or ())
        for name in (
            "search_wiki",
            "read_wiki_page",
            "trace_claim",
            "ask_memory_agent",
            "load_memory",
        )
    )


async def _verified_memory_items(owner: str, items: list[str]) -> bool:
    """Only the owner's current saved statements may appear on a sharing card."""
    from hushh_mcp.one_adk.memory_page_tools import MemoryDocumentPages
    from hushh_mcp.services.pod_memory_document import (
        get_cached_deletion_fence,
        read_memory_document,
    )
    from hushh_mcp.services.pod_memory_service import _resolve_log

    if (
        not items
        or any(not isinstance(item, str) or not item or len(item) > 2000 for item in items)
        or len(set(items)) != len(items)
    ):
        return False
    hushh_id = (os.getenv("HUSSH_ID") or "").strip()
    try:
        document = await read_memory_document(
            await asyncio.to_thread(_resolve_log), hushh_id=hushh_id, owner_user_id=owner
        )
        fence = get_cached_deletion_fence(owner_user_id=owner, hushh_id=hushh_id)
        if not document or not document.markdown or not fence or fence.unreadable:
            return False
        active = {
            claim["statement"]
            for page in MemoryDocumentPages(document.markdown).pages
            for claim in page["claims"]
            if claim["status"] == "active"
        }
        active.difference_update(document.pending_facts)
        return all(item in active and not fence.matches_text(item) for item in items)
    except Exception as exc:  # noqa: BLE001 - never substitute a supplied or cached memory copy
        logger.warning("messages_circle_tools.memory_unavailable error=%s", type(exc).__name__)
        return False


def _exact_recipient(
    conversations: list[dict[str, Any]], name: str, thread: str
) -> list[dict[str, Any]]:
    """A thread must identify its named peer. A name alone cannot act as a reference."""
    matches = []
    for conversation in conversations:
        if thread and thread != conversation.get("conversationId"):
            continue
        peer = conversation.get("peerDisplayName")
        if not isinstance(peer, str) or not peer.strip() or peer.strip() == "Hussh member":
            raise ValueError("recipient unavailable")
        if not name or name.casefold() == peer.strip().casefold():
            matches.append(conversation)
    return matches


def _needs_message_tap(context: Any) -> bool:
    # An unavailable intent check can still open a review, but must not
    # let standing permission or a typed answer deliver a possible draft.
    from hushh_mcp.one_adk.turn_dispatch import current_plan

    return bool((current_plan(context) or {}).get("unavailable"))


async def propose_send_message(
    recipient_name: str,
    body: str,
    tool_context: ToolContext,
    thread_id: str = "",
    memory_items: list[str] | None = None,
) -> dict[str, Any]:
    """Stage a confirmation-gated One Direct Message proposal without sending or using email.

    Always routes through One Direct Messages (never falls back to Gmail or asks for an
    email address). Nothing is sent until the owner approves it.

    To share saved memories you MUST provide memory_items as exact saved statements
    without bullet prefixes. Use the full recipient name or an exact conversation ID.
    Pass an empty body, which is ignored. The owner chooses what to send on the card.
    Never substitute a regular message if the memory selection cannot be verified.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "MESSAGES_AUTH_REQUIRED"}
    clean_recipient = _clean_text(recipient_name, limit=160)
    sharing = memory_items is not None
    tap_only = sharing or _needs_message_tap(tool_context)
    if not sharing and _memory_read_this_turn(tool_context):
        return {
            "status": "blocked",
            "code": "MESSAGE_MEMORY_ITEMS_REQUIRED",
            "sent": False,
            "message": "Use memory_items to let the owner review the exact saved facts.",
        }
    clean_body = "" if sharing else _clean_body(body, limit=2000)
    clean_thread = _clean_text(thread_id, limit=64)
    if (not clean_recipient and not clean_thread) or (
        sharing and (clean_recipient != recipient_name or clean_thread != thread_id)
    ):
        return {
            "status": "invalid_argument",
            "code": "MESSAGE_RECIPIENT_REQUIRED",
            "sent": False,
            "message": "Choose an exact recipient name or conversation.",
        }
    if not sharing and not clean_body:
        return {
            "status": "invalid_argument",
            "code": "MESSAGE_BODY_REQUIRED",
            "message": "Provide the message text you want to send.",
        }

    resolved_thread_id: str | None = clean_thread or None
    resolved_person_ref: str | None = None
    resolved_name = clean_recipient
    can_send = True
    try:
        from hushh_mcp.one_adk.people_context import message_target

        target = await message_target(tool_context, owner, clean_recipient)
        msg_state = await _load_messages_state(owner)
        if target is not None:
            # The conversation is a channel, not a second chance to guess a person.
            ref, label = target
            candidates = [
                c
                for c in msg_state.get("conversations") or []
                if isinstance(c, dict) and ref and c.get("peerPersonRef") == ref
            ]
            matched = candidates[0] if len(candidates) == 1 else None
            if (
                not ref
                or (
                    clean_thread
                    and (not matched or clean_thread not in (matched.get("conversationId"), ref))
                )
                or (sharing and not matched)
            ):
                return {
                    "status": "blocked",
                    "code": "MESSAGE_RECIPIENT_UNVERIFIED",
                    "sent": False,
                    "next_steps": [{"label": "Show my connections"}, {"label": "Try another name"}],
                    "message": "I couldn't verify that guest in Messages. Choose a connected conversation or another way to reach them.",
                }
            resolved_person_ref, resolved_name = ref, label
        elif sharing:
            conversations = msg_state.get("conversations")
            if not isinstance(conversations, list):
                raise ValueError("conversations unavailable")
            candidates = _exact_recipient(conversations, clean_recipient, clean_thread)
            matched = candidates[0] if len(candidates) == 1 else None
        else:
            conversations = [
                c for c in (msg_state.get("conversations") or []) if isinstance(c, dict)
            ]
            matched, candidates = _match_conversation(
                conversations, clean_thread or clean_recipient
            )
        if matched is None and candidates:
            return {
                "status": "ambiguous",
                "code": "MESSAGE_RECIPIENT_AMBIGUOUS",
                "sent": False,
                "message": "More than one person matches. Please specify the recipient.",
            }
        # _match_conversation also supports fuzzy read searches. Only an
        # actual identifier may bypass name disambiguation for a write.
        if (
            clean_thread
            and matched
            and clean_thread not in (matched.get("conversationId"), matched.get("peerPersonRef"))
        ):
            matched = None
        if matched is not None:
            resolved_thread_id = str(matched.get("conversationId") or "") or resolved_thread_id
            resolved_person_ref = matched.get("peerPersonRef")
            if not isinstance(resolved_person_ref, str) or not resolved_person_ref.strip():
                raise ValueError("recipient unavailable")
            if target is None:
                resolved_name = str(matched.get("peerDisplayName") or resolved_name)
            can_send = (
                matched.get("canSend") is True
                if sharing or target
                else bool(matched.get("canSend", True))
            )
    except Exception as exc:  # noqa: BLE001 - don't guess when the owner feed is unavailable
        logger.warning(
            "messages_circle_tools.propose_send_message_feed_failed error=%s", type(exc).__name__
        )
        return {
            "status": "unavailable",
            "code": "MESSAGES_UNAVAILABLE",
            "sent": False,
            "message": "Messages are temporarily unavailable. Please try again.",
        }

    if clean_recipient and not clean_thread and target is None:
        try:
            circle_state = await _load_circle_chat_state(owner)
            needle = clean_recipient.casefold() if sharing else clean_recipient.lower()
            matches = _circle_recipient_matches(
                circle_state,
                needle,
                partial=not sharing and resolved_name.lower() != needle,
                require_connected=sharing,
            )
            if resolved_person_ref:
                if sharing and resolved_person_ref in matches:
                    can_send = can_send and matches[resolved_person_ref][1]
                matches[resolved_person_ref] = (resolved_name, can_send)
            if len(matches) > 1:
                return {
                    "status": "ambiguous",
                    "code": "MESSAGE_RECIPIENT_AMBIGUOUS",
                    "sent": False,
                    "message": "More than one person matches. Please specify the recipient.",
                }
            if not resolved_person_ref and matches:
                resolved_person_ref, (resolved_name, can_send) = next(iter(matches.items()))
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "messages_circle_tools.propose_send_message_circle_lookup_failed error=%s",
                type(exc).__name__,
            )
            return {
                "status": "unavailable",
                "code": "MESSAGES_UNAVAILABLE",
                "sent": False,
                "message": "I couldn't verify the recipient. Please choose a connected conversation.",
            }

    if not resolved_person_ref:
        return {
            "status": "not_found",
            "code": "MESSAGE_RECIPIENT_NOT_FOUND",
            "sent": False,
            "message": "I couldn't identify that person. Please choose a connected recipient.",
        }

    if not can_send:
        return {
            "status": "blocked",
            "code": "DIRECT_MESSAGE_DISCONNECTED",
            "channel": "one_direct_message",
            "recipient_name": resolved_name,
            "sent": False,
            "message": (
                f"You cannot send a One direct message to {resolved_name} right now "
                "because the connection is no longer active."
            ),
        }

    content: dict[str, Any]
    if memory_items is not None:
        items = memory_items.copy() if isinstance(memory_items, list) else []
        if not await _verified_memory_items(owner, items):
            return {
                "status": "blocked",
                "code": "MESSAGE_MEMORY_ITEMS_UNVERIFIED",
                "sent": False,
                "message": "Choose exact facts from current saved memory and try again.",
            }
        content = {"memoryItems": items, "trustedActivationRequired": True}
        summary = f"Choose what to share with {resolved_name} on the card."
    else:
        content = {"body": clean_body}
        summary = f"Ready to send your One direct message to {resolved_name}."
        if tap_only:
            content["trustedActivationRequired"] = True
        elif target is None and always_allowed(tool_context, "messages.send_direct"):
            content["alwaysAllowed"] = True

    proposal_id = f"dm_send_{secrets.token_hex(10)}"
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "messages.send_direct",
            "type": "messages.send_confirm",
            "proposalId": proposal_id,
            "clientMessageId": str(uuid.uuid4()),
            "channel": "one_direct_message",
            "conversationId": resolved_thread_id,
            "recipientPersonRef": resolved_person_ref,
            "recipientName": resolved_name,
            **content,
            "needsConfirmation": True,
            "confirmLabel": "Send message",
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:dm_send"] = directive
    return {
        "status": "confirmation_required",
        "type": "messages.send_proposal",
        "channel": "one_direct_message",
        "email_required": False,
        "proposal_id": proposal_id,
        "conversation_id": resolved_thread_id,
        "recipient_person_ref": resolved_person_ref,
        "recipient_name": resolved_name,
        **({} if sharing else {"body": clean_body}),
        "requires_confirmation": True,
        "sent": False,
        "confirm_label": "Send message",
        "directive": directive,
        "message": (
            f"{summary} {approval_note('messages.send_direct', 'Send message', tap_only=tap_only)} "
            "Nothing has been sent yet."
        ),
    }


async def propose_send_circle_message(
    circle_name: str,
    body: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Stage a confirmation-gated One Circle Chat message proposal without sending."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "MESSAGES_AUTH_REQUIRED"}
    tap_only = _needs_message_tap(tool_context)
    clean_circle = _clean_text(circle_name, limit=80)
    clean_body = _clean_body(body, limit=2000)
    if not clean_circle:
        return {
            "status": "invalid_argument",
            "code": "CIRCLE_NAME_REQUIRED",
            "message": "Provide the circle name to draft a Circle chat message.",
        }
    if not clean_body:
        return {
            "status": "invalid_argument",
            "code": "MESSAGE_BODY_REQUIRED",
            "message": "Provide the message text you want to post to the circle.",
        }

    try:
        all_circles = [
            c
            for c in verified_circle_rosters(await _load_circle_chat_state(owner))
            if _is_chat_circle(c)
        ]
        matched, candidates = _match_circle(all_circles, clean_circle)
        if matched is None:
            if len(candidates) > 1:
                return {
                    "status": "ambiguous",
                    "code": "CIRCLE_AMBIGUOUS",
                    "circles": [str(c.get("name") or "") for c in candidates[:10]],
                    "sent": False,
                    "message": "Multiple circles match that name. Choose the exact circle before sending.",
                }
            return {
                "status": "not_found",
                "code": "CIRCLE_NOT_FOUND",
                "available_circles": [str(c.get("name") or "") for c in all_circles],
                "sent": False,
                "message": f"No circle named '{clean_circle}' was found.",
            }
        resolved_circle_id = matched.get("circleId")
        resolved_circle_name = matched["name"]
        member_count = len(matched["members"])
        member_names = [m["displayName"] for m in matched["members"] if not m.get("isSelf")]
        if not isinstance(resolved_circle_id, str) or not resolved_circle_id.strip():
            raise ValueError("circle audience unavailable")
        if not member_names:
            return {
                "status": "unavailable",
                "code": "CIRCLE_EMPTY",
                "circle_id": resolved_circle_id,
                "circle_name": resolved_circle_name,
                "member_count": member_count,
                "sent": False,
                "add_members_url": "/one/connect?tab=circles",
                "message": (
                    f"{resolved_circle_name} doesn't have any other members yet, so no message was sent. "
                    "Add members to this circle in Circles (/one/connect?tab=circles) first, then try again."
                ),
            }
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "messages_circle_tools.propose_send_circle_message_failed error=%s", type(exc).__name__
        )
        return {
            "status": "unavailable",
            "code": "CIRCLE_ROSTER_UNAVAILABLE",
            "sent": False,
            "message": "I couldn't verify who is in that circle. Please try again.",
        }

    proposal_id = f"circle_send_{secrets.token_hex(10)}"
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "circle_chat.send",
            "type": "circle_chat.send_confirm",
            **({"trustedActivationRequired": True} if tap_only else {}),
            "proposalId": proposal_id,
            "channel": "one_circle_chat",
            "circleId": resolved_circle_id,
            "circleName": resolved_circle_name,
            "memberCount": member_count,
            "body": clean_body,
            "needsConfirmation": True,
            "confirmLabel": f"Send to {resolved_circle_name}",
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:circle_chat_send"] = directive
    return {
        "status": "confirmation_required",
        "type": "circle_chat.send_proposal",
        "channel": "one_circle_chat",
        "proposal_id": proposal_id,
        "circle_id": resolved_circle_id,
        "circle_name": resolved_circle_name,
        "member_count": member_count,
        "recipient_names": member_names[:10],
        "body": clean_body,
        "requires_confirmation": True,
        "sent": False,
        "confirm_label": f"Send to {resolved_circle_name}",
        "directive": directive,
        "message": (
            f"Ready to post your message to the {resolved_circle_name} circle. "
            f"{approval_note('circle_chat.send', f'Send to {resolved_circle_name}', tap_only=tap_only)} "
            "Nothing has been posted yet."
        ),
    }


MESSAGES_CIRCLE_TOOLS: tuple[Any, ...] = (
    list_recent_messages,
    read_message_thread,
    list_circle_messages,
    list_circle_members,
    propose_send_message,
    propose_send_circle_message,
)


class MessagesAndCircleToolset(BaseToolset):
    """Pod-scoped ADK BaseToolset exposing One Direct Messages and Circle Chat tools."""

    name: str = "messages_and_circle"

    def __init__(self) -> None:
        super().__init__()
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in MESSAGES_CIRCLE_TOOLS)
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
    "CircleChatReadPort",
    "MESSAGES_CIRCLE_TOOLS",
    "MessagesAndCircleToolset",
    "MessagesReadPort",
    "OwnerFeedCircleChatPort",
    "OwnerFeedMessagesPort",
    "list_circle_members",
    "list_circle_messages",
    "list_recent_messages",
    "pod_messages_circle_scope",
    "propose_send_circle_message",
    "propose_send_message",
    "read_message_thread",
]
