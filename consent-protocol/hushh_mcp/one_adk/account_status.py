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
# One look reads every calendar, every mailbox and the tasks, and says how to answer from
# them, so the guide itself is needed only for named areas or the full list.
_GUIDE_WITH_A_DAY = "\n\nAsked how to help: read_my_day. An area or all: load skill 'how-to-help'."
# With neither calendar nor mail there is nothing to read, so a tool would only add a wait to
# what is often a new owner's first question.
_GUIDE_WITHOUT_A_DAY = (
    "\n\nAsked how to help: never list features. If they name areas, answer only those, one plain "
    "sentence each, in words like 'let someone you choose see where you are for an hour', never "
    "pins or Circles, and end with the connect line for the missing accounts, no next steps line. "
    "Otherwise offer two or three easy starts (plan today, remember something, connect an "
    "account), then the next steps line ending in 'Show everything you can do'. For everything, "
    "load skill 'how-to-help'."
)


def _listed(providers: Any) -> list[str]:
    if not isinstance(providers, Iterable) or isinstance(providers, (str, bytes)):
        return []
    return [name for name in _NAMES if name in set(providers)]


def missing_accounts(state: Any) -> list[str]:
    """Accounts this turn checked and found not connected."""
    missing = _listed(state.get(STATE_MISSING_WORKSPACE_PROVIDERS))
    return [*missing, *(["plaid"] if is_plaid_fast_unconnected(state) else [])]


def where_to_start(state: Any) -> str:
    """How One answers "How can you help me?", by whether it has a day to read."""
    nothing_to_read = {"calendar", "gmail"} <= set(missing_accounts(state))
    return _GUIDE_WITHOUT_A_DAY if nothing_to_read else _GUIDE_WITH_A_DAY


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


__all__ = ["account_status_instruction", "missing_accounts", "where_to_start"]
