"""The pod's OWN personal knowledge model: local SQLite, rebuilt from its own log.

WHAT THIS CLOSES
----------------
``PodPkmStore`` has existed, been oracle-conformant, and been covered by tests
since it was written. It was also constructed **nowhere outside tests and one
simulation script**, so no running pod has ever used it. Meanwhile
``pod_turn`` grounds each turn from ``pkmContext``: a string, capped at 20,000
characters, computed by the hub from Postgres and pushed into the pod on every
single turn.

That is the thin-client shape the north star names as an acceptable transitional
step and never the destination: a pod that forwards to a central database is a
thin client with a local model. This module is the seam that lets a pod be
grounded by its own holdings instead.

THE ARCHITECTURE, RESTATED SO THE CODE MATCHES IT
-------------------------------------------------
    the sealed commit log   = the system of record (the pod's own bucket)
    local SQLite            = an INDEX, rebuilt from that log, disposable
    hushh                   = the control plane that connects the two, and the
                              authority for consent issuance and audit

Nothing here weakens the last line. The pod still holds no database credential,
still cannot issue consent, and still asks the hub to verify a token. What moves
is only where the pod's own PKM lives: in the pod, from the pod's own log.

WHY REBUILD-ON-BOOT IS THE RIGHT SHAPE HERE
-------------------------------------------
Cloud Run's filesystem is an in-memory tmpfs, so the SQLite file does not
survive a restart and its bytes count against the container's memory limit.
That sounds like a problem and is actually the design: the log is the truth, the
index is derived, and ``PodPkmStore.rebuild`` reconstructs it with the same
ciphertext, revisions and commit ids. An economy-tier pod scaled to zero
therefore rebuilds on its next cold start, which is exactly the durability story
the commit log was written to provide.

The honest cost: rebuild replays the whole log, so cold-start time grows with
history. That is measured rather than assumed (see ``rebuild_stats``), and when
it stops being acceptable the answer is a snapshot record in the log, not a
warm instance nobody is paying for.

ONE POD, ONE OWNER, ENFORCED
----------------------------
``PodPkmStore.rebuild`` already requires ``owner_user_id`` and filters records on
it, because a shared bucket plus a shared key would otherwise let one pod rebuild
another person's PKM into its own index. This resolver keeps that guarantee at
the layer above: it caches exactly one store, for exactly one owner, and a
request for a different owner is a loud refusal rather than a second rebuild.
A pod serves one person; being asked for a second is a fault, not a cache miss.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from dataclasses import dataclass
from typing import Any, Optional

from hushh_mcp.services.pod_commit_log import PodLogFenced

logger = logging.getLogger(__name__)

#: Where the derived index lives. A tmpfs path on Cloud Run, which is correct:
#: the index is disposable and the log is the record.
_SQLITE_PATH_ENV = "POD_PKM_SQLITE_PATH"
# Browser is a separate process identity in the same pod. The derived index
# includes plaintext summaries, so even disposable SQLite/WAL need a private
# directory. Recovery remains the sealed log, not a persistent local disk.
_DEFAULT_SQLITE_PATH = "/tmp/hussh-pod-private/pkm.sqlite3"  # noqa: S108  # nosec B108

#: Ships dark, like every other pod capability. Off means the hub keeps pushing
#: `pkmContext` exactly as it does today, so enabling this is a decision rather
#: than a side effect of deploying.
_ENABLED_ENV = "POD_LOCAL_PKM_ENABLED"


class PodPkmOwnerMismatch(RuntimeError):
    """This pod was asked for a different person's PKM than the one it serves."""


@dataclass(frozen=True)
class RebuildStats:
    """What the last rebuild actually cost. Reported, not estimated.

    Cold-start time grows with log length, and the only honest way to know when
    that stops being acceptable is to measure it every time rather than to
    reason about it once.
    """

    owner_user_id: str
    records_replayed: int
    duration_ms: int
    sqlite_path: str


_STORE: Optional[Any] = None
_OWNER: Optional[str] = None
_STATS: Optional[RebuildStats] = None
_INITIALIZATION: Optional[asyncio.Task[Optional[Any]]] = None
_BACKGROUND: set[asyncio.Task[Optional[Any]]] = set()


def local_pkm_enabled() -> bool:
    raw = os.getenv(_ENABLED_ENV)
    if raw is not None:
        return str(raw).strip().lower() in {"1", "true", "yes", "on"}
    from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime  # noqa: PLC0415

    return bool(hosted_ace_runtime())


def sqlite_path() -> str:
    return str(os.getenv(_SQLITE_PATH_ENV) or "").strip() or _DEFAULT_SQLITE_PATH


def rebuild_stats() -> Optional[RebuildStats]:
    """What the last rebuild cost, or None if no rebuild has happened."""
    return _STATS


def reset_for_tests() -> None:
    """Drop the cached store. Test-only; a running pod never needs this."""
    global _STORE, _OWNER, _STATS, _INITIALIZATION
    _INITIALIZATION = None
    _STORE = None
    _OWNER = None
    _STATS = None


async def resolve_pod_pkm_store(owner_user_id: str, *, log: Any = None) -> Optional[Any]:
    """This pod's local PKM store for its owner, or None when unavailable.

    Returns None (never raises) for every ordinary reason a pod cannot serve its
    own PKM: the flag is off, the pod has no durable log configured, or the log
    could not be read. The caller falls back to the hub's pushed context, which
    is the behaviour every pod has today, so a pod that cannot do this is exactly
    as capable as it was before rather than broken.

    It DOES raise on an erasure fence or owner mismatch: neither is an ordinary
    availability failure that permits fallback.
    A pod serves one person; being asked for a second means either a recycled pod
    or a routing fault, and quietly rebuilding a different person's index is the
    one outcome that must never be reachable by accident.
    """
    global _OWNER, _INITIALIZATION

    owner = str(owner_user_id or "").strip()
    if not owner or not local_pkm_enabled():
        return None
    # The caller supplies the consent-verified Firebase owner UID. Reserve it
    # before any suspension or hydration; a failed rebuild cannot retarget this
    # process to another owner or another owner's partially initialized file.
    if _OWNER is not None and _OWNER != owner:
        raise PodPkmOwnerMismatch("pod PKM owner mismatch")
    _OWNER = owner
    if _STORE is not None:
        await _STORE.require_open()
        return _STORE
    # Assignment happens before the first await, so same-owner callers join one
    # initialization. The task, not a caller's lock, owns its lifetime: cancelling
    # a waiter must not release serialization while a SQLite thread still runs.
    if _INITIALIZATION is None or _INITIALIZATION.done():
        _INITIALIZATION = asyncio.create_task(_initialize_pod_pkm_store(owner, log=log))
    return await asyncio.shield(_INITIALIZATION)


def _background_done(task: asyncio.Task[Optional[Any]]) -> None:
    _BACKGROUND.discard(task)
    if not task.cancelled() and task.exception() is not None:
        # An erasure fence or another owner: the next caller that waits is refused.
        logger.warning("pod_pkm.background_build_refused")


async def ready_pod_pkm_store(owner_user_id: str, *, log: Any = None) -> Optional[Any]:
    """The store if it is already built; otherwise start building it and return None.

    For a chat turn about to start: the first build reads the person's saved history,
    and a reply must not wait for it. A finance tool that needs the store still waits
    through :func:`resolve_pod_pkm_store`, which joins this same build.
    """
    if _STORE is not None:
        return await resolve_pod_pkm_store(owner_user_id, log=log)
    task = asyncio.create_task(resolve_pod_pkm_store(owner_user_id, log=log))
    _BACKGROUND.add(task)
    task.add_done_callback(_background_done)
    return None


async def _initialize_pod_pkm_store(owner: str, *, log: Any) -> Optional[Any]:
    global _STORE, _STATS

    commit_log = log
    if commit_log is None:
        try:
            from hushh_mcp.services.pod_storage import (  # noqa: PLC0415
                BACKEND_COMMIT_LOG,
                resolve_pod_storage,
            )

            # Off the event loop: resolving storage unwraps the log key over
            # the network (broker_dek_envelope), which froze the agent 1.3 s.
            storage = await asyncio.to_thread(resolve_pod_storage)
            if getattr(storage, "backend_id", "") != BACKEND_COMMIT_LOG:
                # No durable log means there is nothing to rebuild an index FROM.
                # Not an error: a pod without durable storage has always been
                # grounded by the hub, and still is.
                logger.info("pod_pkm.no_durable_log -- local PKM unavailable, hub grounding stands")
                return None
            commit_log = getattr(storage, "_log", None)
        except Exception:  # noqa: BLE001 - an unreadable log must not break a turn
            logger.warning("pod_pkm.storage_unavailable")
            return None
    if commit_log is None:
        return None

    started = time.monotonic()
    try:
        from hushh_mcp.services.pod_pkm_file import prepare_index_path
        from hushh_mcp.services.pod_pkm_store import PodPkmStore  # noqa: PLC0415

        path = prepare_index_path(sqlite_path())
        store = await PodPkmStore.rebuild(commit_log, path, owner_user_id=owner)
    except PodLogFenced:
        raise
    except Exception:  # noqa: BLE001 - a failed rebuild degrades to hub grounding
        # Deliberately loud in the log and quiet to the caller. A tampered log
        # raises here (chain verification lives inside `replay`), and refusing to
        # materialise altered history is the correct outcome -- but it must not
        # also take the person's turn down with it.
        logger.warning("pod_pkm.rebuild_failed")
        return None

    duration_ms = int((time.monotonic() - started) * 1000)
    replayed = store.replayed_record_count

    # Rebuild can suspend while another process fences this log. Do not publish
    # stale readiness after observing closure. Statistics reuse the verified
    # rebuild count rather than scanning the encrypted log a second time.
    await store.require_open()
    _STORE = store
    _STATS = RebuildStats(
        owner_user_id=owner,
        records_replayed=replayed,
        duration_ms=duration_ms,
        sqlite_path=path,
    )
    logger.info(
        "pod_pkm.rebuilt records=%d duration_ms=%d",
        replayed,
        duration_ms,
    )
    return store


#: The same ceiling the relay puts on `pkmContext`. Matched deliberately: the
#: pod's own grounding and the browser's pushed grounding land in the same
#: parameter, and a longer one from this path would be silently truncated
#: somewhere less obvious.
_GROUNDING_MAX_CHARS = 20000


async def local_grounding(owner_user_id: str, *, log: Any = None) -> Optional[str]:
    """Grounding built from THIS pod's own index, or None if it cannot be.

    Why this exists: `pkmContext` originates in the BROWSER and the hub only
    forwards it, so a turn with no browser attached arrives with no grounding at
    all. That is every background tick. A pod that can only be grounded by a
    person actively looking at it cannot do the between-conversation work the
    architecture promises.

    Reads the derived index read-only, by path, rather than reaching into the
    engine's internals or adding a method to an oracle-conformant class. The
    resolver already owns that path, so this is it reading its own file.

    Ordinary index availability failures return None. Owner and erasure
    admission failures propagate; they do not authorize a grounding fallback.
    """
    store = await resolve_pod_pkm_store(owner_user_id, log=log)
    if store is None:
        return None
    await store.require_open()

    import json  # noqa: PLC0415
    import sqlite3  # noqa: PLC0415

    if _STATS is None:
        return None
    path = _STATS.sqlite_path
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except Exception:  # noqa: BLE001 - no index file yet is not a fault
        return None
    try:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT available_domains, domain_summaries FROM pkm_index WHERE user_id=?",
            (owner_user_id,),
        ).fetchone()
    except Exception:  # noqa: BLE001
        logger.warning("pod_pkm.index_unreadable")
        return None
    finally:
        conn.close()

    if row is None:
        return None
    try:
        domains = json.loads(row["available_domains"] or "[]")
        summaries = json.loads(row["domain_summaries"] or "{}")
    except Exception:  # noqa: BLE001
        return None

    lines: list[str] = []
    model_blind_domains = {
        "credentials",
        "secrets",
        "runtime_secrets",
        "wallet",
        "kyc_connector",
        "kyc_workflow",
    }
    for domain in domains:
        # Saved sign-in and secret domains have dedicated model-blind brokers. Never
        # reuse even a historical malformed plaintext index as agent grounding.
        if str(domain).strip().lower() in model_blind_domains:
            continue
        summary = (summaries.get(domain) or {}).get("readable_summary")
        if summary:
            lines.append(f"{domain}: {summary}")
    from hushh_mcp.services.pod_memory_document import current_deletion_fence  # noqa: PLC0415

    # A summary can be older than a deletion, and nothing rewrites it. An unreadable
    # fence matches every line, so none is used.
    fence = await current_deletion_fence(
        owner_user_id, hushh_id=str(getattr(store._log, "_owner_id", "") or ""), log=store._log
    )
    lines = [line for line in lines if fence is None or not fence.matches_text(line)]
    if not lines:
        return None

    text = "\n".join(lines)
    if len(text) > _GROUNDING_MAX_CHARS:
        # Truncate at a line boundary and SAY so, rather than handing the model a
        # sentence that stops mid-word and reads as corrupted context.
        clipped: list[str] = []
        used = 0
        for line in lines:
            if used + len(line) + 1 > _GROUNDING_MAX_CHARS - 40:
                break
            clipped.append(line)
            used += len(line) + 1
        clipped.append("(earlier domains omitted for length)")
        text = "\n".join(clipped)
    await store.require_open()
    return text


__all__ = [
    "PodPkmOwnerMismatch",
    "ready_pod_pkm_store",
    "RebuildStats",
    "local_grounding",
    "local_pkm_enabled",
    "rebuild_stats",
    "reset_for_tests",
    "resolve_pod_pkm_store",
    "sqlite_path",
]
