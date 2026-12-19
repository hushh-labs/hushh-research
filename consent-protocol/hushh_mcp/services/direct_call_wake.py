"""Platform-specific incoming-call wake-up contracts.

An adapter may schedule a hint, never authorize or answer a call. Canonical
call and device checks remain in the calling authority and delivery worker.
"""

from __future__ import annotations

import os
from typing import Protocol

from hushh_mcp.services import direct_call_tasks, direct_call_voip
from hushh_mcp.services.direct_call_authority import CallAuthority


class WakeAdapter(Protocol):
    def capability(self, release_available: bool) -> dict: ...
    def enqueue(self, authority: CallAuthority, call: dict) -> None: ...


class WebActiveSession:
    def capability(self, release_available: bool) -> dict:
        return {"available": release_available, "incoming": "active-session"}

    def enqueue(self, authority: CallAuthority, call: dict) -> None:
        # The active web session reads the authenticated inbox, no push exists.
        pass


class IosPushKit:
    def capability(self, release_available: bool) -> dict:
        return {
            "available": release_available
            and os.getenv("DIRECT_CALLS_VOIP_WORKER_QUALIFIED") == "1"
            and direct_call_tasks.available()
            and direct_call_voip.available(),
            "incoming": "pushkit",
        }

    def enqueue(self, authority: CallAuthority, call: dict) -> None:
        direct_call_voip.enqueue(authority, call)


class AndroidFutureAdapter:
    def capability(self, release_available: bool) -> dict:
        return {"available": False, "incoming": "not-implemented"}

    def enqueue(self, authority: CallAuthority, call: dict) -> None:
        pass


_ADAPTERS: dict[str, WakeAdapter] = {
    "web": WebActiveSession(),
    "ios": IosPushKit(),
    "android": AndroidFutureAdapter(),
}


def capabilities(release_available: bool) -> dict:
    return {name: adapter.capability(release_available) for name, adapter in _ADAPTERS.items()}


def enqueue(authority: CallAuthority, call: dict) -> None:
    for adapter in _ADAPTERS.values():
        adapter.enqueue(authority, call)
