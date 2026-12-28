# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh

"""What the app needs to open an email in One from a chat answer: where it is, and its files.

The app opens an email, and downloads its files, with the same sealed name the Mail page uses. The
name works for this owner only, and every read it leads to checks access again. None of this is
given to a model or kept in the chat's history.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

import httpx

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.gmail_metadata_reader import (
    GmailMetadataError,
    GmailMetadataReader,
    _extract_attachment_details,
    attached_files,
    in_listing_order,
)
from hushh_mcp.services.mail_source_identity import seal_source_id

logger = logging.getLogger(__name__)
MAIN_MAILBOX = "default"
# File names make an answer better. They are never worth waiting long for.
_FILES_SECONDS = 3.0
_FILES_BUDGET = 2 * 1024 * 1024
_PART = "mimeType,filename,body(size,attachmentId)"
_FILE_FIELDS = f"id,payload({_PART},parts({_PART},parts({_PART},parts({_PART}))))"


class MailFilesReader(GmailMetadataReader):
    """The names and sizes of the files on a few emails. Never their text."""

    async def files(self, message_ids: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
        """The files of each email that could be read. An email left out was not checked."""

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, list[dict[str, Any]]]:
            async def fetch(identity: str) -> dict[str, Any]:
                try:
                    message: dict[str, Any] = await self._get(
                        client,
                        token,
                        f"/messages/{identity}",
                        {"format": "full", "fields": _FILE_FIELDS},
                        recheck=False,
                    )
                except GmailMetadataError:
                    return {}
                return message

            found: dict[str, list[dict[str, Any]]] = {}
            for message in await in_listing_order(list(message_ids), fetch):
                if message.get("id") in message_ids:
                    details = _extract_attachment_details(message.get("payload"))
                    found[message["id"]] = [
                        {
                            "index": file["index"],
                            "name": file["filename"][:255],
                            "size": file["size_bytes"],
                            "type": file["mime_type"],
                        }
                        for file in attached_files({"attachment_details": details})
                    ]
            return found

        files: dict[str, list[dict[str, Any]]] = await self._session(
            body, reads_bodies=False, budget=_FILES_BUDGET, deadline=_FILES_SECONDS
        )
        return files


async def _login(slot: str, main: Callable[[], Any]) -> Any:
    """The login the Mail page would open this mailbox with, if it has one."""
    if slot == MAIN_MAILBOX:
        held = await store.read_login(main)
        slot = store.public_account_id(held) if held else ""
    held = await store.read_login(store.active_mail_account, slot) if slot else None
    return held if held and held.status == store.STATUS_CONNECTED else None


async def _files(
    owner: str, held: Any, message_ids: list[str], require_access: Callable[[], Awaitable[None]]
) -> dict[str, list[dict[str, Any]]]:
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection

    try:
        return await MailFilesReader(
            gmail=PodGmailConnection(owner, local_grant=held),
            user_id=owner,
            require_access=require_access,
            expect_account=held.account_subject,
        ).files(message_ids)
    except GmailMetadataError as exc:
        logger.info("mail_places.files_unread reason=%s", exc.code)
        return {}


async def mail_places(
    owner: str,
    emails: Sequence[tuple[str, str]],
    *,
    main: Callable[[], Any],
    require_access: Callable[[], Awaitable[None]],
) -> list[dict[str, Any] | None]:
    """The place and the files of each `(mailbox, message id)`, in order.

    None for an email in a mailbox the Mail page cannot open here. Such an email still opens by
    asking One to read it. `files` is left out when they were not checked.
    """
    from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key

    nowhere: list[dict[str, Any] | None] = [None] * len(emails)
    if not any(message_id for _, message_id in emails):
        return nowhere
    await require_access()
    try:
        await store.ensure_loaded()
        held = {slot: await _login(slot, main) for slot in {slot for slot, _ in emails}}
        logins = {slot: login for slot, login in held.items() if login}
        if not logins:
            return nowhere
        key, *files = await asyncio.gather(
            asyncio.to_thread(resolve_pod_log_key),
            *(
                _files(owner, login, [i for s, i in emails if s == slot and i], require_access)
                for slot, login in logins.items()
            ),
        )
        read = dict(zip(logins, files, strict=True))
        places: list[dict[str, Any] | None] = []
        for slot, message_id in emails:
            login = logins.get(slot)
            if not login or not message_id:
                places.append(None)
                continue
            named = read[slot].get(message_id)
            places.append(
                {
                    "source": seal_source_id(
                        key=key,
                        owner_user_id=owner,
                        account=login.gmail_mailbox_id,
                        message_id=message_id,
                    ),
                    "account": store.public_account_id(login),
                    "connection": login.credential_id,
                    "address": login.account_email or "",
                    **({} if named is None else {"files": named}),
                }
            )
        return places
    except PermissionError:
        raise
    except Exception as exc:  # noqa: BLE001 - the answer is still right without a shortcut
        logger.info("mail_places.unavailable reason=%s", type(exc).__name__[:23])
        return nowhere
