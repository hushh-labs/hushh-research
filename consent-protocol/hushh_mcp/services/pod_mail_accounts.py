"""Account identity and selection inside the owner's existing connector log.

The legacy Gmail slot remains the default. Additional mailboxes have separate
slots; public account IDs never contain email addresses or provider subjects.
"""

from __future__ import annotations

import hashlib
import re
from typing import TYPE_CHECKING, Any, Mapping

if TYPE_CHECKING:
    from hushh_mcp.services.pod_connector_credentials import ConnectorCredential

ACCOUNT_ID = re.compile(r"^[a-f0-9]{32}$")
MAX_ACCOUNTS = 20
MULTI_ACCOUNT_CONNECTORS: frozenset[str] = frozenset({"gmail", "calendar", "drive", "contacts"})


def credential_key(connector_id: str, account_id: str = "") -> str:
    if account_id and (
        connector_id not in MULTI_ACCOUNT_CONNECTORS or not ACCOUNT_ID.fullmatch(account_id)
    ):
        raise ValueError("invalid account slot")
    return f"{connector_id}:{account_id}" if account_id else connector_id


def public_account_id(credential: Any) -> str:
    connector_id = getattr(credential, "connector_id", "gmail") or "gmail"
    return (
        credential.account_id
        or hashlib.sha256(
            f"google:{connector_id}:{credential.account_subject}".encode()
        ).hexdigest()[:32]
    )


def find_account(
    current: Mapping[str, ConnectorCredential], account_id: str, connector_id: str = "gmail"
) -> ConnectorCredential | None:
    return next(
        (
            item
            for item in current.values()
            if item.connector_id == connector_id and public_account_id(item) == account_id
        ),
        None,
    )


def _unique_credential(accounts: list, opened: Any, previous: Any) -> None:
    if any(
        item is not previous and item.credential_id == opened.credential_id for item in accounts
    ):
        raise ValueError("MAIL_ACCOUNT_CHANGED")


def connection_slot(current: Mapping[str, Any], opened: Any, subject: str) -> tuple[str, Any]:
    """Resolve only from verified identity, inside the log's compare-and-set."""
    cid = str(getattr(opened, "connector_id", "gmail") or "gmail")
    accounts = [item for item in current.values() if item.connector_id == cid]
    if opened.mail_account is None:
        previous = current.get(cid)
        if cid in MULTI_ACCOUNT_CONNECTORS and any(
            item.account_subject == subject and item is not previous for item in accounts
        ):
            raise ValueError("MAIL_ACCOUNT_ALREADY_CONNECTED")
        if cid in MULTI_ACCOUNT_CONNECTORS:
            _unique_credential(accounts, opened, previous)
        return "", previous
    intent = opened.mail_account
    if intent["mode"] == "reconnect":
        previous = find_account(current, intent["accountId"], cid)
        if previous is None or previous.credential_id != intent["credentialId"]:
            raise ValueError("MAIL_ACCOUNT_CHANGED")
        if previous.account_subject != subject:
            raise ValueError("MAIL_ACCOUNT_MISMATCH")
        _unique_credential(accounts, opened, previous)
        return previous.account_id, previous
    if any(item.account_subject == subject for item in accounts):
        raise ValueError("MAIL_ACCOUNT_ALREADY_CONNECTED")
    _unique_credential(accounts, opened, None)
    if len(accounts) >= MAX_ACCOUNTS:
        raise ValueError("MAIL_ACCOUNT_LIMIT")
    # Preserve the default slot for existing single-account callers; never overwrite
    # the primary slot when an additional account is added.
    account_id = hashlib.sha256(f"google:{cid}:{subject}".encode()).hexdigest()[:32]
    return (account_id if current.get(cid) is not None else ""), None
