# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh

"""Mail that came in after the last finished check, listed by sender and subject only.

A brief is written from emails One has read. When newer ones are still waiting, the answer lists
them instead of only saying that there are some.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

import httpx

from hushh_mcp.services.gmail_metadata_reader import (
    GmailMetadataError,
    GmailMetadataReader,
    in_listing_order,
)
from hushh_mcp.services.pod_mail_sync_state import conversation_ref

logger = logging.getLogger(__name__)
NEW_SHOWN = 5
_SECONDS = 3.0
_BUDGET = 512 * 1024
_HEADERS = ["From", "Subject", "Date"]


class NewMailReader(GmailMetadataReader):
    async def came_after(
        self, moment: int | None, waiting: Sequence[str] = ()
    ) -> tuple[list[dict[str, Any]], bool]:
        """The Inbox conversations newer than `moment`, newest first, and whether there are more.

        `waiting` are conversations One already listed and has not read.
        """

        async def body(client: httpx.AsyncClient, token: str) -> tuple[list[dict[str, Any]], bool]:
            listed: list[str] = []
            if moment:
                page = await self._get(
                    client,
                    token,
                    "/threads",
                    {
                        "labelIds": ["INBOX"],
                        "q": f"after:{moment}",
                        "maxResults": NEW_SHOWN + 1,
                        "fields": "threads(id)",
                    },
                )
                listed = [str(thread.get("id") or "") for thread in page.get("threads") or []]
            wanted = list(dict.fromkeys(filter(None, [*listed, *waiting])))

            async def fetch(identity: str) -> dict[str, Any]:
                try:
                    thread: dict[str, Any] = await self._get(
                        client,
                        token,
                        f"/threads/{identity}",
                        {
                            "format": "metadata",
                            "metadataHeaders": _HEADERS,
                            "fields": "messages(id,threadId,internalDate,labelIds,payload/headers)",
                        },
                        recheck=False,
                    )
                except GmailMetadataError:
                    return {}
                return thread

            rows = []
            for thread in await in_listing_order(wanted[: NEW_SHOWN + 1], fetch):
                came = [m for m in thread.get("messages") or [] if "INBOX" in m.get("labelIds", [])]
                if came:
                    newest = max(came, key=lambda m: int(m.get("internalDate") or 0))
                    item = self._message_item(newest, "inbox")
                    talk = conversation_ref(str(newest.get("threadId") or ""))
                    rows.append({**item, "message_id": newest["id"], "conversation": talk})
            rows.sort(key=lambda row: str(row["received_at"] or ""), reverse=True)
            return rows[:NEW_SHOWN], len(wanted) > NEW_SHOWN

        found: tuple[list[dict[str, Any]], bool] = await self._session(
            body, reads_bodies=False, budget=_BUDGET, deadline=_SECONDS
        )
        return found


async def new_mail(
    owner: str,
    held: Any,
    require_access: Callable[[], Awaitable[None]],
    *,
    moment: int | None,
    waiting: Sequence[str] = (),
) -> tuple[list[dict[str, Any]], bool] | None:
    """The newer mail of one mailbox. None when it could not be listed."""
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection

    if not moment and not waiting:
        return None
    try:
        return await NewMailReader(
            gmail=PodGmailConnection(owner, local_grant=held),
            user_id=owner,
            require_access=require_access,
            expect_account=held.account_subject,
        ).came_after(moment, waiting)
    except GmailMetadataError as exc:
        logger.info("mail_new.unlisted reason=%s", exc.code)
        return None
