"""One-tap disclosure to the unlocked owner. Review never authorizes a send."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import secrets
from time import time as now
from typing import Any

from hushh_mcp.one_adk import person_history as history
from hushh_mcp.one_adk.private_chat_state import read_private, write_private

ACTION = "connect.review_address"
DIRECTIVE = f"hussh:pending_directive:{ACTION}"
_TTL = 300


async def grant(owner: str, source: str) -> tuple[str, ...]:
    if source == history.CONTACTS:
        return history.contacts_grant()
    if source == history.PAST_MEETING:
        from hushh_mcp.agents.calendar.tools import get_google_calendar_service

        connections = get_google_calendar_service().connections
        return await connections.read_grant_binding(user_id=owner, service="calendar") or ()
    if source == history.PAST_EMAIL:
        from hushh_mcp.agents.email import chat_tools
        from hushh_mcp.services import pod_connector_credentials as store
        from hushh_mcp.services.pod_gmail_local import PodGmailConnection, _satisfies

        # History merges mailboxes. A change to any participating login invalidates the offer.
        await chat_tools._ensure_pod_mail_credentials_loaded()
        services = [
            chat_tools.get_gmail_receipts_service(),
            *(
                chat_tools._make_additional_gmail_service(owner, account)
                for account in await chat_tools._additional_gmail_accounts(owner)
            ),
        ]
        ids = []
        for service in services:
            if not isinstance(service, PodGmailConnection):
                return ()
            held = await store.read_login(service._credential)
            if not held or held.status != store.STATUS_CONNECTED or not _satisfies(held, "read"):
                return ()
            ids.append(
                json.dumps(
                    [
                        held.credential_id,
                        held.account_subject,
                        held.connected_at_ms,
                        sorted(held.granted_scopes),
                    ]
                )
            )
        return tuple(sorted(ids))
    return ()


def _digest(handle: str, *values: Any) -> str:
    return hashlib.sha256(json.dumps([handle, *values]).encode()).hexdigest()


def valid(slots: Any) -> bool:
    return (
        isinstance(slots, dict)
        and set(slots) == {"choices", "expires"}
        and type(slots["expires"]) is int
        and now() < slots["expires"] <= now() + _TTL + 5
        and isinstance(slots["choices"], list)
        and 1 <= len(slots["choices"]) <= 5
        and all(
            isinstance(row, dict)
            and set(row) == {"id", "hint"}
            and isinstance(row["id"], str)
            and re.fullmatch("[0-9a-f]{32}", row["id"])
            and isinstance(row["hint"], str)
            and 0 < len(row["hint"]) <= 120
            and "@" not in row["hint"]
            for row in slots["choices"]
        )
    )


def retire(context: Any) -> None:
    write_private(context.state, ACTION, None)
    context.state[DIRECTIVE] = None


async def offer(context: Any, owner: str, people: list[Any]) -> bool:
    state = getattr(context, "state", None)
    if state is None:
        return False
    retire(context)
    chat = state.get("hussh:conversation_id")
    if not chat or state.get("temp:one_execution_surface") != "typed_chat":
        return False
    rows = [
        (p.name, row) for p in people if p.status == "address_from_history" for row in p.history
    ]
    if not rows:
        return False
    expires = int(now()) + _TTL
    choices, records = [], {}
    bindings: dict[str, tuple[str, ...]] = {}
    hints = history.mailbox_hints(row["email"] for _, row in rows)
    for (name, row), hint in list(zip(rows, hints, strict=True))[:5]:
        source = row["source"]
        if source not in bindings:
            try:
                bindings[source] = await asyncio.wait_for(grant(owner, source), 1)
            except Exception:  # noqa: BLE001 - no valid grant means no disclosure
                bindings[source] = ()
        if not bindings[source]:
            continue
        handle = secrets.token_hex(16)
        records[handle] = {
            "scope": [owner, chat, ACTION],
            "expires": expires,
            "source": source,
            "query": name,
            "hint": hint,
            "turn": getattr(context, "invocation_id", ""),
            "grant": _digest(handle, bindings[source]),
            "choice": _digest(handle, row["email"], row["name"]),
        }
        choices.append({"id": handle, "hint": hint})
    slots = {"choices": choices, "expires": expires}
    # An owner limit can change while a provider grant is being checked.
    from hushh_mcp.one_adk.person_lookup import search_scope

    if not valid(slots) or search_scope(context) in {"connections", "mutuals"}:
        return False
    write_private(state, ACTION, records)
    state[DIRECTIVE] = {
        "kind": "action",
        "payload": {"actionId": ACTION, "slots": slots, "needsConfirmation": True},
    }
    return True


async def reveal(
    context: Any,
    state: dict[str, Any],
    owner: str,
    chat: str,
    handle: str,
    *,
    live_turns: set[str] | None = None,
) -> str | None:
    held = (read_private(state.get, ACTION) or {}).get(handle)
    if (
        not held
        or held["scope"] != [owner, chat, ACTION]
        or not now() < held["expires"] <= now() + _TTL + 5
        or (live_turns is not None and held["turn"] not in live_turns)
    ):
        return None
    source, name = held["source"], held["query"]
    reader = {
        history.PAST_MEETING: history._meetings,
        history.PAST_EMAIL: history._mail,
        history.CONTACTS: history._contacts,
    }.get(source)
    before = await grant(owner, source)
    if not reader or not before or not hmac.compare_digest(held["grant"], _digest(handle, before)):
        return None
    found = await reader(context, owner, [name])
    if (
        before != await grant(owner, source)
        or held["expires"] <= now()
        or (read_private(state.get, ACTION) or {}).get(handle) != held
    ):
        return None
    for row in found.get(name, []):
        if row["source"] == source and hmac.compare_digest(
            held["choice"], _digest(handle, row["email"], row["name"])
        ):
            return row["email"]
    return None
