"""Exact account and envelope bindings for the Mail workspace's Send button."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from email.utils import parseaddr
from typing import Any
from uuid import uuid4

from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.gmail_mailbox_actions import _error
from hushh_mcp.services.pod_gmail_local import PodGmailConnection


def changed():
    return _error("GMAIL_MAILBOX_CONNECTION_CHANGED", "Review this email and mailbox again.")


def held_mailbox(box: dict[str, str]) -> credentials.ConnectorCredential:
    held = credentials.active_mail_account(box["account"])
    if (
        not held
        or held.status != credentials.STATUS_CONNECTED
        or held.credential_id != box["connection"]
    ):
        raise changed()
    if not credentials.connector_permissions(held)["capabilities"]["manage"]:
        raise _error("GMAIL_MODIFY_PERMISSION_REQUIRED", "Allow Gmail sending first.", 403)
    return held


def _default_mailbox(credential_id: str) -> credentials.ConnectorCredential:
    held = credentials.active_connector_credential("gmail")
    if (
        not held
        or held.status != credentials.STATUS_CONNECTED
        or held.credential_id != credential_id
    ):
        raise changed()
    return held


async def verified_mailbox(
    owner: str, box: dict[str, str]
) -> tuple[credentials.ConnectorCredential, PodGmailConnection]:
    if box["owner"] != owner:
        raise changed()
    await credentials.ensure_loaded()
    held = await credentials.read_login(held_mailbox, box)
    connection = PodGmailConnection(owner, local_grant=held)
    address = held.account_email
    if not address:
        _, row = await connection._ensure_access_token(user_id=owner)
        address = row["google_email"]
    if not address or address.casefold() != box["address"].casefold():
        raise changed()
    return held, connection


def bind_review(
    box: dict[str, str],
    draft: dict,
    selection: dict | None = None,
    files: list | None = None,
    thread_id: str = "",
) -> dict[str, Any]:
    """The opaque source locks the thread. Check the actual provider thread again on dispatch."""
    source = selection or {}
    terms = [
        box["owner"],
        box["account"],
        box["connection"],
        box["address"].lower(),
        source.get("source", ""),
        bool(source.get("reply_all")),
        bool(source.get("hand_over")),
        draft["to"],
        draft["cc"],
        draft["bcc"],
        draft["subject"],
        draft["body"],
        draft.get("html_body") or "",
        [[f["name"], f["mime"], f["size"], f["sha256"]] for f in files or []],
    ]
    digest = hashlib.sha256(
        json.dumps(terms, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()
    return {
        "mailbox": box,
        "review_hash": digest,
        "thread_id": thread_id,
        "rfc_id": f"<{uuid4().hex}@mail.hussh.si>",
    }


async def sent_copy(owner: str, proposal: dict, require_access: Any) -> dict | None:
    """Only an exact unique Sent copy can resolve a lost response. Absence proves nothing."""
    box = proposal["mailbox"]
    if box:
        held, connection = await verified_mailbox(owner, box)
        address = box["address"]
    else:
        # An ordinary send goes from the default mailbox, so that is where its copy is.
        await credentials.ensure_loaded()
        held = await credentials.read_login(_default_mailbox, proposal["credential_id"])
        connection = PodGmailConnection(owner, local_grant=held)
        address = ""

    def still_held() -> None:
        if box:
            held_mailbox(box)
        else:
            _default_mailbox(proposal["credential_id"])

    if held.account_subject != proposal["google_sub"]:
        raise changed()
    await require_access()
    token, row = await connection._ensure_access_token(user_id=owner)
    address = address or held.account_email or row["google_email"]
    await require_access()
    still_held()
    base = "https://gmail.googleapis.com/gmail/v1/users/me/messages"
    listing = await connection._http_get_json(
        base,
        token=token,
        params={
            "labelIds": "SENT",
            "q": "rfc822msgid:" + proposal["rfc_id"][1:-1],
            "maxResults": 2,
        },
    )
    rows = listing.get("messages") or []
    if len(rows) != 1 or listing.get("nextPageToken"):
        return None
    identity = rows[0].get("id")
    if not isinstance(identity, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,256}", identity):
        return None
    await require_access()
    still_held()
    item = await connection._http_get_json(
        f"{base}/{identity}",
        token=token,
        params={"format": "metadata", "metadataHeaders": ["Message-ID", "From"]},
    )
    await require_access()
    still_held()
    headers = {row["name"].lower(): row["value"] for row in item["payload"]["headers"]}
    if (
        item.get("id") != identity
        or "SENT" not in item.get("labelIds", [])
        or headers.get("message-id") != proposal["rfc_id"]
        or parseaddr(headers.get("from", ""))[1].casefold() != address.casefold()
        or (proposal["thread_id"] and item.get("threadId") != proposal["thread_id"])
    ):
        return None
    from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
    from hushh_mcp.services.mail_source_identity import seal_source_id

    source = seal_source_id(
        key=await asyncio.to_thread(resolve_pod_log_key),
        owner_user_id=owner,
        account=held.gmail_mailbox_id,
        message_id=identity,
    )
    return {"message_id": identity, "source": source, "review_hash": proposal["review_hash"]}
