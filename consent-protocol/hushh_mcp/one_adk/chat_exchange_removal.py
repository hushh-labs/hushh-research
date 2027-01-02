# SPDX-FileCopyrightText: 2026 Hussh
# SPDX-License-Identifier: Apache-2.0
"""Take a deleted exchange out of the saved conversation itself.

Hiding a message on screen is not deleting it: the model request, the rolling
summary, the trimmed-history digest, search, chat tools and memory writers all
read the saved conversation. Removing the exchange there cleans every reader,
including any added later, instead of asking each one to remember a filter.

An exchange is one ``invocation_id``: the owner's message, tool calls, tool
results, receipts and One's reply. A tool result saved by a later invocation
belongs with its call, so both go; a provider rejects one without the other.

These functions are pure. ``EncryptedAdkSessionService.remove_deleted_messages``
commits the result with the same compare-and-swap as every other write.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable
from dataclasses import dataclass
from typing import Any

from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.one_adk.chat_memory import CHECKPOINT_KEY
from hushh_mcp.one_adk.conversation_titles import GENERATED_TITLE, TITLE_ATTEMPTS
from hushh_mcp.one_adk.rolling_horizon import (
    ROLLING_DIGEST_MEMORY_EPOCH_KEY,
    ROLLING_DIGEST_TURN_COUNT_KEY,
    ROLLING_THREAD_DIGEST_STATE_KEY,
)

REMOVED_NOTE = "Message deleted."
# The request a turn came from, and a message that joined a running turn.
_APP_IDS = ("runId", "clientMessageId")
# State that names or guards the conversation outlives any one exchange. Dropping
# a guard could show shared or private information again.
_LASTING_STATE = frozenset(
    {
        CHECKPOINT_KEY,
        ROLLING_THREAD_DIGEST_STATE_KEY,
        ROLLING_DIGEST_TURN_COUNT_KEY,
        ROLLING_DIGEST_MEMORY_EPOCH_KEY,
        GENERATED_TITLE,
        TITLE_ATTEMPTS,
        "hussh:thread_title",
        "hussh:thread_category",
        "hussh:rename_receipt",
        "hussh:is_main_chat",
        "hussh:user_id",
        "hussh:conversation_id",
        "hussh:timezone",
        "hussh:chat_task_id",
        "hussh:goal_run",
        "hussh:chat_token_calibration_v1",
    }
)
_LASTING_PREFIXES = ("temp:", "app:", "user:", "hussh:consent_", "hussh:hidden_turn:")


@dataclass(frozen=True)
class RemovedMessages:
    """What left the conversation, by opaque id only."""

    message_ids: frozenset[str] = frozenset()
    invocation_ids: frozenset[str] = frozenset()

    def __bool__(self) -> bool:
        return bool(self.message_ids or self.invocation_ids)


def _names(event: Event) -> set[str]:
    """Every id the app may use for this event: saved id, turn, request or joined message."""
    metadata = event.custom_metadata or {}
    ids = (event.id, event.invocation_id, *(metadata.get(key) for key in _APP_IDS))
    return {value for value in ids if isinstance(value, str) and value}


def _call_ids(event: Event) -> set[str]:
    ids = set()
    for part in getattr(event.content, "parts", None) or []:
        for item in (part.function_call, part.function_response):
            if item is not None and item.id:
                ids.add(str(item.id))
    return ids


def _matches(event: Event, wanted: Collection[str]) -> bool:
    if not wanted:
        return False
    if _names(event) & set(wanted):
        return True
    # A row without a saved id is listed as "<invocation>:<position>".
    invocation = str(event.invocation_id or "")
    return bool(
        not event.id
        and invocation
        and any(value.rpartition(":")[0] == invocation for value in wanted)
    )


def _exchange(events: list[Event], wanted: Collection[str]) -> set[int]:
    """Positions of every event in the wanted exchanges, tool pairs kept whole."""
    if not wanted:
        return set()
    # Providers can reuse a call id after a result. Link a result only to its
    # outstanding call, never to every invocation that used the same string.
    pending: dict[str, int] = {}
    links: dict[int, set[int]] = {}
    turns: dict[str, int] = {}
    chosen: set[int] = set()

    def link(left: int, right: int) -> None:
        if left != right:
            links.setdefault(left, set()).add(right)
            links.setdefault(right, set()).add(left)

    for index, event in enumerate(events):
        if _matches(event, wanted):
            chosen.add(index)
        if event.invocation_id:
            link(index, turns.setdefault(event.invocation_id, index))
        for part in getattr(event.content, "parts", None) or []:
            call, response = part.function_call, part.function_response
            if call and call.id:
                pending[call.id] = index
            if response and response.id:
                link(index, pending.pop(response.id, index))

    frontier = list(chosen)
    while frontier:
        for other in links.get(frontier.pop(), ()):
            if other not in chosen:
                chosen.add(other)
                frontier.append(other)
    return chosen


def _is_owner_message(event: Event) -> bool:
    parts = getattr(event.content, "parts", None) or []
    return event.author == "user" and bool(parts) and not any(p.function_response for p in parts)


def _forget_derived_state(session: Session, state: dict[str, Any], touched: list[int]) -> None:
    """Drop summaries, digests and titles that may repeat the touched events."""
    events, first = session.events, touched[0]
    checkpoint = state.get(CHECKPOINT_KEY)
    if isinstance(checkpoint, dict):
        cutoff = next(
            (at for at, item in enumerate(events) if item.id == checkpoint.get("cutoff")), None
        )
        if cutoff is None or first <= cutoff:
            state.pop(CHECKPOINT_KEY)
    turns_before = sum(1 for item in events[:first] if _is_owner_message(item))
    # Storage may have trimmed older turns since the digest was made, which only
    # lowers this position, so a covered turn is never mistaken for a newer one.
    covered = int(state.get(ROLLING_DIGEST_TURN_COUNT_KEY) or 0)
    # A legacy one-sided mark can touch the reply after its owner was counted.
    if covered and (
        turns_before < covered or (turns_before == covered and not _is_owner_message(events[first]))
    ):
        for key in (
            ROLLING_THREAD_DIGEST_STATE_KEY,
            ROLLING_DIGEST_TURN_COUNT_KEY,
            ROLLING_DIGEST_MEMORY_EPOCH_KEY,
        ):
            state.pop(key, None)
    attempt = state.get(TITLE_ATTEMPTS) or {}
    source_ids = attempt.get("source_ids")
    title_source = (
        any(events[index].id in source_ids for index in touched)
        if source_ids is not None
        else turns_before == 0
    )
    if title_source:
        state.pop(GENERATED_TITLE, None)
        state.pop(TITLE_ATTEMPTS, None)
    elif attempt:
        # A pending evaluation also checks the visible sources before committing.
        state[TITLE_ATTEMPTS] = {
            **attempt,
            "active": None,
            "source_ids": source_ids,
        }


def _undo_left_behind_state(
    state: dict[str, Any], events: list[Event], removed: Collection[int]
) -> None:
    """Return state the removed exchange wrote last to what an earlier turn had."""
    writer: dict[str, int] = {}
    kept: dict[str, Any] = {}
    for index, event in enumerate(events):
        for key, value in (event.actions.state_delta or {}).items():
            writer[key] = index
            if index not in removed:
                kept[key] = value
    for key, index in writer.items():
        if index not in removed or key in _LASTING_STATE or "private_invocations" in key:
            continue
        # On/off switches and counters carry no words from the exchange.
        if key.startswith(_LASTING_PREFIXES) or not isinstance(state.get(key), (str, list, dict)):
            continue
        if key in kept:
            state[key] = kept[key]
        else:
            state.pop(key)


def _without_words(event: Event) -> Event:
    """The same event with its words and tool payloads gone; tool pairs stay valid."""
    content = event.content or types.Content(role="model")
    parts = []
    for part in content.parts or []:
        if part.function_call is not None:
            call = part.function_call.model_copy(update={"args": {}})
            parts.append(types.Part(function_call=call))
        elif part.function_response is not None:
            reply = part.function_response.model_copy(update={"response": {"status": "deleted"}})
            parts.append(types.Part(function_response=reply))
    if not parts:
        parts = [types.Part(text=REMOVED_NOTE)]
    return event.model_copy(update={"content": types.Content(role=content.role, parts=parts)})


def _blank_single_messages(events: list[Event], wanted: Collection[str]) -> dict[int, Event]:
    """Old deletes covered one side only. The other side is still on screen, so it stays."""
    marked = {
        index
        for index, event in enumerate(events)
        if event.id in wanted and getattr(event.content, "parts", None)
    }
    replies = {events[i].invocation_id for i in marked if events[i].author != "user"} - {"", None}
    blanked = {}
    for index, event in enumerate(events):
        tools = event.invocation_id in replies and bool(_call_ids(event))
        if index in marked or tools:
            changed = _without_words(event)
            if changed.content != event.content:
                blanked[index] = changed
    return blanked


def without_deleted(
    session: Session, *, exchanges: Iterable[str] = (), single_messages: Iterable[str] = ()
) -> tuple[Session, RemovedMessages] | None:
    """The conversation without what the owner deleted, or None when nothing is left to do."""
    events = list(session.events)
    removed = _exchange(events, frozenset(exchanges))
    blanked = {
        index: event
        for index, event in _blank_single_messages(events, frozenset(single_messages)).items()
        if index not in removed
    }
    touched = sorted(removed | blanked.keys())
    if not touched:
        return None
    state = dict(session.state)
    _forget_derived_state(session, state, touched)
    _undo_left_behind_state(state, events, removed)
    remaining = [blanked.get(at, event) for at, event in enumerate(events) if at not in removed]
    receipt = RemovedMessages(
        message_ids=frozenset(events[at].id for at in touched if events[at].id),
        invocation_ids=frozenset(
            str(events[at].invocation_id) for at in removed if events[at].invocation_id
        ),
    )
    return session.model_copy(update={"events": remaining, "state": state}), receipt


__all__ = ["REMOVED_NOTE", "RemovedMessages", "without_deleted"]
