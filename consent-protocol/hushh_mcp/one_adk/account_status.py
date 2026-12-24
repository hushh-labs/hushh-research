"""Which accounts are connected this turn, and how One starts when it is asked for help.

The list is the one the turn already checked, so knowing it costs no tool call. An
account that could not be checked is named in neither list: One must never tell an owner
that something they connected is missing.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from hushh_mcp.one_adk.plaid_connector_tools import is_plaid_fast_unconnected
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_CONNECTED_WORKSPACE_PROVIDERS,
    STATE_MISSING_WORKSPACE_PROVIDERS,
)

_NAMES = {
    "gmail": "Gmail",
    "calendar": "Google Calendar",
    "drive": "Google Drive",
    "contacts": "Google Contacts",
    "plaid": "bank accounts",
}
_WHEN_MISSING = (
    " When a request needs an account that is not connected, call no read for it and never guess "
    "what is in it. Say in one short sentence what connecting it lets you do here, then add one "
    "last line in exactly this form, naming each account the request needs. The app takes the "
    "line out and shows its Connect button, and only their tap connects it:\n"
    "[[connect: gmail | calendar]]"
)
WHERE_TO_START = (
    "\n\nWHERE TO START: when they ask how you can help, what you can do or where to begin, "
    "never list features. If Google Calendar is connected, first read calendar_events for the "
    "rest of today, once. From that, SAVED GOALS AND TASKS and what this chat left open, name two "
    "or three real things you can move forward now, one short sentence each. With nothing to go "
    "on, offer easy starts: planning today, remembering something, or connecting a missing "
    "account and what it gives them. If they name areas, answer only for those, one plain "
    "sentence each, in words like 'let someone you choose see where you are for an hour', never "
    "pins, Circles or public links, and close with the connect line for any that need a missing "
    "account. Otherwise end with the next steps line: three buttons, your two best starts, then "
    "'Show everything you can do'. Only that request gets the full list."
)


def _listed(providers: Any) -> list[str]:
    if not isinstance(providers, Iterable) or isinstance(providers, (str, bytes)):
        return []
    return [name for name in _NAMES if name in set(providers)]


def missing_accounts(state: Any) -> list[str]:
    """Accounts this turn checked and found not connected."""
    missing = _listed(state.get(STATE_MISSING_WORKSPACE_PROVIDERS))
    return [*missing, *(["plaid"] if is_plaid_fast_unconnected(state) else [])]


def account_status_instruction(state: Any) -> str:
    """One line of verified facts, and what to do about a missing account."""
    if not callable(getattr(state, "get", None)):
        return ""
    linked = _listed(state.get(STATE_CONNECTED_WORKSPACE_PROVIDERS))
    missing = missing_accounts(state)
    if not missing:
        return ""
    facts = "\n\nACCOUNTS (checked this turn)."
    if linked:
        facts += f" Connected: {', '.join(_NAMES[name] for name in linked)}."
    providers = ", ".join(f"{_NAMES[name]} (provider '{name}')" for name in missing)
    return f"{facts} Not connected right now: {providers}.{_WHEN_MISSING}"


__all__ = ["WHERE_TO_START", "account_status_instruction", "missing_accounts"]
