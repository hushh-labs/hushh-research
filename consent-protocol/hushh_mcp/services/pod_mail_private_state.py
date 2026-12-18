"""Compare-and-set for client-encrypted Mail information in the owner log."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from hushh_mcp.services.pod_commit_log import PodLogConflict
from hushh_mcp.services.pod_log_fold import fold_kinds

_KIND = "mail_private_state_v1"


_Newest = dict[tuple[str, ...], dict[str, Any]]


def _scope_key(scope: Any) -> tuple[str, ...] | None:
    if not isinstance(scope, list) or not all(isinstance(part, str) for part in scope):
        return None
    return tuple(scope)


def _newest_by_scope(state: _Newest, batch: Sequence[dict[str, Any]]) -> _Newest:
    """Each scope's newest payload; older revisions can never be read again."""
    newest = dict(state)
    for record in batch:
        payload = record["payload"]
        key = _scope_key(payload.get("scope")) if isinstance(payload, dict) else None
        if key is not None:
            newest[key] = payload
    return newest


async def latest_mail_state(log: Any, scope: list[str]) -> tuple[dict[str, Any] | None, int]:
    """The newest state for ``scope`` and the head it covers.

    Folded incrementally per log, keeping only each scope's newest payload, so a
    read no longer decrypts and holds every Mail receipt in the history.
    """
    newest, head_seq = await fold_kinds(
        log,
        kinds=frozenset({_KIND}),
        key="mail_private_state_newest",
        initial={},
        reducer=_newest_by_scope,
    )
    key = _scope_key(scope)
    payload = newest.get(key) if key is not None else None
    if payload is None:
        return None, head_seq
    return {"revision": payload["revision"], "sealed": payload["sealed"]}, head_seq


async def save_mail_state(
    log: Any,
    scope: list[str],
    expected_revision: int,
    sealed: dict[str, str],
    require_current: Callable[[], Awaitable[None]],
) -> int:
    for _ in range(3):
        current, head = await latest_mail_state(log, scope)
        revision = current["revision"] if current else 0
        if revision != expected_revision:
            raise PodLogConflict("Mail information advanced.")
        await require_current()
        try:
            await log.append(
                _KIND,
                {"scope": scope, "revision": revision + 1, "sealed": sealed},
                expected_seq=head,
            )
            return revision + 1
        except PodLogConflict:
            # Other kinds of records can advance the same owner log.
            continue
    raise PodLogConflict("The private storage head advanced.")
