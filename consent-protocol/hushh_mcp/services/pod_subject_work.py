# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""What each signed-in device is doing right now, so revoking it ends that work.

``RevokedDevicePlugin`` refuses the next tool of a revoked device. This ends the step
that is running. Only that device's work is listed under it, never another's.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable, Coroutine, Iterator
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import Any

logger = logging.getLogger(__name__)

_WORK: dict[str, set[Callable[[], object]]] = {}
#: The device this work is for. Tasks and threads the work starts inherit it.
CURRENT_SUBJECT: ContextVar[str] = ContextVar("pod_subject", default="")


class SubjectRevoked(Exception):
    """The device that asked for this work was removed while it ran."""


def subject_revoked(subject_id: str) -> bool:
    """A process with no session authority admits no devices, so it has none to revoke."""
    from hushh_mcp.services.pod_session_authority import active_session_authority

    authority = active_session_authority() if subject_id else None
    return authority is not None and not authority.is_trusted(subject_id)


@contextmanager
def ends_on_revoke(subject_id: str, end: Callable[[], object] | None = None) -> Iterator[None]:
    """Call ``end`` if ``subject_id`` is revoked. By default, cancel the current task.

    ``end`` returns True when a step may already have finished. A cancelled task always
    says so: what it sent out of this process cannot be pulled back.
    """
    token: Token[str] | None = None
    if end is None:
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("Work that ends on revoke requires an active task.")
        end = task.cancel
        token = CURRENT_SUBJECT.set(subject_id)
    try:
        if not subject_id:
            yield
            return
        work = _WORK.setdefault(subject_id, set())
        work.add(end)
        try:
            if subject_revoked(subject_id):  # Revoked after it was admitted, before this line.
                end()
            yield
        finally:
            work.discard(end)
            if not work and _WORK.get(subject_id) is work:
                del _WORK[subject_id]
    finally:
        if token is not None:
            CURRENT_SUBJECT.reset(token)


async def run_until_revoked[Result](subject_id: str, work: Coroutine[Any, Any, Result]) -> Result:
    """Run ``work`` as its own task, so ending it leaves the request free to answer."""
    token = CURRENT_SUBJECT.set(subject_id)
    try:
        task = asyncio.create_task(work)
    finally:
        CURRENT_SUBJECT.reset(token)
    try:
        with ends_on_revoke(subject_id, task.cancel):
            return await task
    except asyncio.CancelledError:
        if (caller := asyncio.current_task()) is None or caller.cancelling():
            raise
        raise SubjectRevoked from None


def end_subject_work(subject_id: str) -> bool:
    """End everything ``subject_id`` is running. True when a step may already have finished."""
    from hushh_mcp.one_adk.queued_input import registry

    registry.return_subject(subject_id)
    uncertain = False
    for end in list(_WORK.get(subject_id, ())):
        try:
            uncertain |= end() is True
        except Exception as exc:  # noqa: BLE001 - the tombstone already refuses its next step
            uncertain = True
            logger.warning("pod_subject_work.end_failed kind=%s", type(exc).__name__)
    return uncertain


__all__ = [
    "CURRENT_SUBJECT",
    "SubjectRevoked",
    "end_subject_work",
    "ends_on_revoke",
    "run_until_revoked",
    "subject_revoked",
]
