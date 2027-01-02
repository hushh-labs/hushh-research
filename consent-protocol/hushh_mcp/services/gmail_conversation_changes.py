"""Change whole Gmail conversations, and say exactly which ones changed.

Every change here can be undone, and nothing is deleted for good. Each conversation is
asked for once and ends as ``done``, ``failed`` (Gmail refused, or was never asked) or
``unknown`` (Gmail was asked and no answer came back). An unknown change is never retried.
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from typing import Any, Literal

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.services.gmail_mailbox_actions import _BASE, _error, gmail_busy

ConversationAction = Literal[
    "archive", "unarchive", "star", "unstar", "mark_read", "mark_unread", "trash", "untrash"
]
_CONCURRENCY = 8
_SECONDS = 25
_LABELS: dict[str, dict[str, list[str]]] = {
    "archive": {"removeLabelIds": ["INBOX"]},
    "unarchive": {"addLabelIds": ["INBOX"]},
    "star": {"addLabelIds": ["STARRED"]},
    "unstar": {"removeLabelIds": ["STARRED"]},
    "mark_read": {"removeLabelIds": ["UNREAD"]},
    "mark_unread": {"addLabelIds": ["UNREAD"]},
}


_Request = tuple[str, dict[str, Any] | None]


def _stages(action: str, item: dict[str, Any], undo: bool) -> list[list[_Request]]:
    """The requests of one change. Each stage starts once all of the one before it was confirmed."""
    thread = f"/threads/{item['thread_id']}"
    if action == "star":
        # Gmail stars one message. The conversation shows a star when any message has one.
        return [[(f"/messages/{item['message_id']}/modify", _LABELS["star"])]]
    if action not in ("unarchive", "trash", "untrash"):
        return [[(f"{thread}/modify", _LABELS[action])]]
    # Only the messages that were in the Inbox go back, never the owner's own replies.
    # Gmail does not put a recovered conversation back in the Inbox by itself.
    inbox = item.get("inbox") or []
    back = [[("/messages/batchModify", {"ids": inbox, **_LABELS["unarchive"]})]] if inbox else []
    if action == "unarchive":
        return back if "inbox" in item else [[(f"{thread}/modify", _LABELS[action])]]
    moved = item.get("moved", "all") if undo else "all"
    move = [(f"{thread}/{action}", None)]
    if moved != "all":
        # Gmail moves a whole conversation or one message, so a part of it goes one by one.
        move = [(f"/messages/{identity}/{action}", None) for identity in moved]
    if action == "trash":
        return [move]
    if undo and item.get("spam"):
        back.append([("/messages/batchModify", {"ids": item["spam"], "addLabelIds": ["SPAM"]})])
    return [move, *back]


async def change_conversations(
    token: str,
    action: str,
    conversations: Sequence[dict[str, Any]],
    *,
    undo: bool = False,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, str]:
    """``{message_id: done | failed | unknown}`` for one change to each conversation.

    ``undo`` takes back exactly what an earlier change moved, where the conversation says so.
    Raises only when Gmail refused the permission itself and nothing at all was changed.
    """
    threads = {item["thread_id"]: item for item in conversations}
    outcome = dict.fromkeys(threads, "failed")
    refusals: set[int] = set()
    # A conversation keeps its slot until it is finished, so running out of time leaves few half made.
    slots = asyncio.Semaphore(_CONCURRENCY)
    asks = asyncio.Semaphore(_CONCURRENCY)

    async def ask(client: httpx.AsyncClient, thread_id: str, request: _Request) -> str:
        path, body = request
        async with asks:
            # Unknown from the moment Gmail is asked until it answers.
            outcome[thread_id] = "unknown"
            try:
                response = await client.post(_BASE + path, json=body)
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                return "failed"
            except httpx.HTTPError:
                return "unknown"
        if response.status_code in {200, 204}:
            return "done"
        if response.status_code >= 500:
            return "unknown"
        refusals.add(429 if gmail_busy(response) else response.status_code)
        return "failed"

    async def change(client: httpx.AsyncClient, item: dict[str, Any]) -> None:
        thread_id = item["thread_id"]
        async with slots:
            for step, stage in enumerate(_stages(action, item, undo)):
                answers = set(await asyncio.gather(*(ask(client, thread_id, one) for one in stage)))
                if answers - {"done"}:
                    # After a first step, or with a part of this one done, the change is half made.
                    if step == 0 and answers == {"failed"}:
                        outcome[thread_id] = "failed"
                    return
            outcome[thread_id] = "done"

    # HTTPX spans would otherwise record provider IDs from the URL.
    with suppress_instrumentation():
        async with httpx.AsyncClient(
            transport=transport,
            timeout=15,
            follow_redirects=False,
            headers={"Authorization": f"Bearer {token}"},
        ) as client:
            tasks = [asyncio.create_task(change(client, item)) for item in threads.values()]
            _, late = await asyncio.wait(tasks, timeout=_SECONDS)
            for task in late:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    if set(outcome.values()) == {"failed"}:
        if 401 in refusals:
            raise _error("GMAIL_RECONNECT_REQUIRED", "Reconnect Gmail to continue.")
        if refusals == {403}:
            raise _error(
                "GMAIL_MODIFY_PERMISSION_REQUIRED",
                "Allow Gmail changes before organizing mail.",
                403,
            )
    return {item["message_id"]: outcome[item["thread_id"]] for item in conversations}
