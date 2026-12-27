"""Owner-scoped standing approvals in the encrypted, conditional pod log."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from typing import Any

from hushh_mcp.one_adk.approval_policy import ALWAYS_ALLOW_CATEGORIES
from hushh_mcp.services.pod_commit_log import PodLogConflict
from hushh_mcp.services.pod_log_fold import fold_kinds

_KIND = "chat_approvals_v1"


async def current(owner: Any) -> tuple[dict[str, Any], int]:
    scope = [owner.hushh_id, owner.owner]

    def newest(previous: dict[str, Any], batch: Sequence[dict[str, Any]]) -> dict[str, Any]:
        for record in batch:
            payload = record["payload"]
            if payload.get("scope") == scope:
                previous = {
                    "revision": payload["revision"],
                    "allowed": sorted(ALWAYS_ALLOW_CATEGORIES.intersection(payload["allowed"])),
                }
        return previous

    return await fold_kinds(
        owner.log,
        kinds=frozenset({_KIND}),
        key=(_KIND, *scope),
        initial={"revision": 0, "allowed": []},
        reducer=newest,
    )


async def change(owner: Any, revision: int, category: str, enabled: bool) -> dict[str, Any]:
    # A blanket revocation uses one version and one write, even on a new device.
    clear = category == "all" and enabled is False
    if not clear and (category not in ALWAYS_ALLOW_CATEGORIES or type(enabled) is not bool):
        raise ValueError("Unknown approval.")
    for _ in range(3):
        previous, head = await current(owner)
        allowed = set(previous["allowed"])
        if previous["revision"] != revision:
            already_applied = not allowed if clear else (category in allowed) == enabled
            if already_applied:
                return previous
            raise PodLogConflict("Preferences changed.")
        if clear:
            allowed.clear()
        elif enabled:
            allowed.add(category)
        else:
            allowed.discard(category)
        updated = {"revision": revision + 1, "allowed": sorted(allowed)}
        await owner.require_access()
        try:
            await owner.log.append(
                _KIND,
                {"scope": [owner.hushh_id, owner.owner], **updated},
                expected_seq=head,
            )
            return updated
        except PodLogConflict:
            continue
    raise PodLogConflict("Preferences changed.")


async def admit(owner: Any, state: dict[str, Any]) -> None:
    """Never promote a legacy device hint. Unavailable storage leaves the card manual."""
    state["temp:one_verified_approvals"] = []
    screen = state.get("hussh:voice_context")
    if not isinstance(screen, dict):
        return
    settings = screen.get("voice_settings", {})
    if not isinstance(settings, dict):
        return
    settings.pop("always_allow", None)
    if settings.get("require_tap_confirmation") is True:
        return
    try:
        record, _ = await asyncio.wait_for(current(owner), timeout=1.5)
    except Exception:  # noqa: BLE001 - no authority on read failure
        return
    state["temp:one_verified_approvals"] = record["allowed"]
