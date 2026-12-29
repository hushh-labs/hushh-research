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


def _requests(action: str, item: dict[str, Any]) -> list[tuple[str, dict[str, Any] | None]]:
    thread = f"/threads/{item['thread_id']}"
    if action == "star":
        # Gmail stars one message. The conversation shows a star when any message has one.
        return [(f"/messages/{item['message_id']}/modify", _LABELS["star"])]
    if action == "trash":
        return [(f"{thread}/trash", None)]
    if action in ("unarchive", "untrash"):
        # Only the messages that were in the Inbox go back, never the owner's own replies.
        # Gmail does not put a recovered conversation back in the Inbox by itself.
        inbox = item.get("inbox") or []
        back = [("/messages/batchModify", {"ids": inbox, **_LABELS["unarchive"]})] if inbox else []
        if action == "untrash":
            return [(f"{thread}/untrash", None), *back]
        if "inbox" in item:
            return back
    return [(f"{thread}/modify", _LABELS[action])]


async def change_conversations(
    token: str,
    action: str,
    conversations: Sequence[dict[str, Any]],
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, str]:
    """``{message_id: done | failed | unknown}`` for one change to each conversation.

    Raises only when Gmail refused the permission itself and nothing at all was changed.
    """
    threads = {item["thread_id"]: item for item in conversations}
    outcome = dict.fromkeys(threads, "failed")
    refusals: set[int] = set()
    slots = asyncio.Semaphore(_CONCURRENCY)

    async def change(client: httpx.AsyncClient, item: dict[str, Any]) -> None:
        thread_id = item["thread_id"]
        async with slots:
            for step, (path, body) in enumerate(_requests(action, item)):
                # Unknown from the moment Gmail is asked until it answers.
                outcome[thread_id] = "unknown"
                try:
                    response = await client.post(_BASE + path, json=body)
                except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                    if step == 0:
                        outcome[thread_id] = "failed"
                    return
                except httpx.HTTPError:
                    return
                if response.status_code not in {200, 204}:
                    # A client error is a refusal. After a first step, the change is half made.
                    if response.status_code < 500 and step == 0:
                        outcome[thread_id] = "failed"
                        refusals.add(429 if gmail_busy(response) else response.status_code)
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
