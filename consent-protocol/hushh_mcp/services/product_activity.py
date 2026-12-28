"""Bounded observation sink; domain ledgers remain the only effect authority."""

from __future__ import annotations

import asyncio
import hashlib
import os
import threading
from collections.abc import AsyncIterator, Coroutine, Iterator
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.services.plg_catalog import action_descriptor, activity_catalog

PHASES = frozenset({"started", "returned", "failed", "cancelled", "blocked"})
SURFACES = frozenset({"chat", "voice", "direct_ui", "scheduled_task"})
DAILY_LIMIT = 500
OBSERVE_CAPACITY = threading.BoundedSemaphore(4)
_PENDING_SPAN_TASKS: set[asyncio.Task[None]] = set()
_MAX_PENDING_SPAN_TASKS = 64
_CURRENT_EXECUTION_SURFACE: ContextVar[str | None] = ContextVar(
    "product_activity_execution_surface", default=None
)


def current_execution_surface() -> str | None:
    """Return the normalized execution surface bound to the current async task, if any."""
    return _CURRENT_EXECUTION_SURFACE.get()


@contextmanager
def bind_execution_surface(surface: str | None) -> Iterator[None]:
    """Bind an execution surface across a specialist call without altering its signature."""
    token = _CURRENT_EXECUTION_SURFACE.set(normalize_execution_surface(surface))
    try:
        yield
    finally:
        _CURRENT_EXECUTION_SURFACE.reset(token)


def _schedule_span_task(coro: Coroutine[Any, Any, None]) -> None:
    """Schedule a bounded, strongly-referenced background telemetry task."""
    if len(_PENDING_SPAN_TASKS) >= _MAX_PENDING_SPAN_TASKS:
        coro.close()
        return
    try:
        task = asyncio.create_task(coro)
    except RuntimeError:
        coro.close()
        return
    _PENDING_SPAN_TASKS.add(task)
    task.add_done_callback(_PENDING_SPAN_TASKS.discard)


async def flush_span_tasks(*, timeout: float = 0.5) -> None:
    """Drain bounded background span observation tasks without raising."""
    if not _PENDING_SPAN_TASKS:
        return
    try:
        await asyncio.wait(tuple(_PENDING_SPAN_TASKS), timeout=timeout)
    except Exception:  # noqa: BLE001 - telemetry drain never affects callers
        return


_INSERT_OBSERVATION_SQL: dict[tuple[bool, bool], str] = {
    (False, False): """INSERT INTO one_product_activity_observations
          (event_id,user_id,generation,agent_id,action_id,catalog_revision,source,phase,operation_key,observed_at,expires_at)
          SELECT :event,:uid,CAST(:generation AS UUID),:agent,:action,:catalog,:source,:phase,:operation,:at,:at + INTERVAL '7 days'
          FROM one_product_activity_epochs epoch
          WHERE epoch.user_id=:uid AND epoch.generation=CAST(:generation AS UUID)
            AND (SELECT COUNT(*) FROM one_product_activity_observations
              WHERE user_id=:uid AND observed_at>=:day_start) < :cap
          ON CONFLICT(event_id) DO NOTHING RETURNING event_id""",
    (True, False): """INSERT INTO one_product_activity_observations
          (event_id,user_id,generation,agent_id,action_id,catalog_revision,source,phase,operation_key,observed_at,expires_at,event_result)
          SELECT :event,:uid,CAST(:generation AS UUID),:agent,:action,:catalog,:source,:phase,:operation,:at,:at + INTERVAL '7 days',:event_result
          FROM one_product_activity_epochs epoch
          WHERE epoch.user_id=:uid AND epoch.generation=CAST(:generation AS UUID)
            AND (SELECT COUNT(*) FROM one_product_activity_observations
              WHERE user_id=:uid AND observed_at>=:day_start) < :cap
          ON CONFLICT(event_id) DO NOTHING RETURNING event_id""",
    (False, True): """INSERT INTO one_product_activity_observations
          (event_id,user_id,generation,agent_id,action_id,catalog_revision,source,phase,operation_key,observed_at,expires_at,surface)
          SELECT :event,:uid,CAST(:generation AS UUID),:agent,:action,:catalog,:source,:phase,:operation,:at,:at + INTERVAL '7 days',:surface
          FROM one_product_activity_epochs epoch
          WHERE epoch.user_id=:uid AND epoch.generation=CAST(:generation AS UUID)
            AND (SELECT COUNT(*) FROM one_product_activity_observations
              WHERE user_id=:uid AND observed_at>=:day_start) < :cap
          ON CONFLICT(event_id) DO NOTHING RETURNING event_id""",
    (True, True): """INSERT INTO one_product_activity_observations
          (event_id,user_id,generation,agent_id,action_id,catalog_revision,source,phase,operation_key,observed_at,expires_at,event_result,surface)
          SELECT :event,:uid,CAST(:generation AS UUID),:agent,:action,:catalog,:source,:phase,:operation,:at,:at + INTERVAL '7 days',:event_result,:surface
          FROM one_product_activity_epochs epoch
          WHERE epoch.user_id=:uid AND epoch.generation=CAST(:generation AS UUID)
            AND (SELECT COUNT(*) FROM one_product_activity_observations
              WHERE user_id=:uid AND observed_at>=:day_start) < :cap
          ON CONFLICT(event_id) DO NOTHING RETURNING event_id""",
}


def normalize_execution_surface(raw: str | None) -> str | None:
    """Map runtime execution surface identifiers to the closed observation enum."""
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    if cleaned in {"chat", "typed_chat", "specialist_chat"}:
        return "chat"
    if cleaned in {"voice", "live_voice", "live_audio"}:
        return "voice"
    if cleaned == "direct_ui":
        return "direct_ui"
    if cleaned in {"scheduled_task", "scheduled_goal", "scheduled"}:
        return "scheduled_task"
    return None


def registered_uat_enabled() -> bool:
    """UAT enrollment follows registered identity, not a manually maintained cohort."""
    from api.utils.firebase_auth import current_auth_lane

    return (
        current_auth_lane() == "uat"
        and os.getenv("GOOGLE_CLOUD_PROJECT") == "hushh-pda-uat"
        and os.getenv("ONE_PLG_ACTIVITY_ENABLED") == "true"
        and os.getenv("ONE_PLG_ACTIVITY_UAT_ENABLED") == "true"
        and os.getenv("ONE_PLG_ACTIVITY_ALL_REGISTERED") != "true"
    )


def _registered_profile(conn, user_id: str) -> bool:
    """A UID or anonymous auth spine alone never admits expanded collection.

    Read the canonical identity shadow after its lifecycle barrier. Auth-only
    accounts remain visible in the audience directory, with no activity baseline
    until normal identity warmup has recorded a registered contact.
    """
    if os.getenv("ONE_PLG_ACTIVITY_ALL_REGISTERED") != "true" and not registered_uat_enabled():
        return True
    return bool(
        conn.execute(
            text(
                "SELECT EXISTS(SELECT 1 FROM actor_identity_cache WHERE user_id=:uid "
                "AND (NULLIF(BTRIM(email),'') IS NOT NULL OR "
                "(phone_verified=TRUE AND NULLIF(BTRIM(phone_number),'') IS NOT NULL)))"
            ),
            {"uid": user_id},
        ).scalar()
    )


def enabled_for(user_id: str) -> bool:
    if os.getenv("ONE_PLG_ACTIVITY_ENABLED") != "true":
        return False
    if not user_id or len(user_id) > 128:
        return False
    from api.utils.firebase_auth import current_auth_lane

    lane = current_auth_lane()
    if lane == "uat":
        # The lifecycle-locked identity check in admission/observe still rejects
        # anonymous identities. This switch grants neither reads nor email delivery.
        return registered_uat_enabled()
    if lane == "dev":
        # Dev retains its explicit cohort. Never reuse production enrollment.
        allowed = {
            uid.strip()
            for uid in os.getenv(f"ONE_PLG_ACTIVITY_{lane.upper()}_ACCOUNT_IDS", "").split(",")
            if uid.strip()
        }
        return (
            os.getenv("GOOGLE_CLOUD_PROJECT") == f"hushh-pda-{lane}"
            and os.getenv(f"ONE_PLG_ACTIVITY_{lane.upper()}_ENABLED") == "true"
            and os.getenv("ONE_PLG_ACTIVITY_ALL_REGISTERED") != "true"
            and 1 <= len(allowed) <= 100
            and user_id in allowed
        )
    if (
        os.getenv("ONE_PLG_ACTIVITY_ALL_REGISTERED") == "true"
        and os.getenv("GOOGLE_CLOUD_PROJECT") != "hushh-pda"
    ):
        return False
    if os.getenv("ONE_PLG_ACTIVITY_ALL_REGISTERED") != "true":
        allowed = {
            uid.strip()
            for uid in os.getenv("ONE_PLG_EXPORT_ACCOUNT_IDS", "").split(",")
            if uid.strip()
        }
        if not 1 <= len(allowed) <= 100 or user_id not in allowed:
            return False
    return lane == "production"


def admission(user_id: str) -> dict | None:
    if not enabled_for(user_id):
        return None
    # Optional SDK observation must stay importable by offline evaluators.
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        AccountDeletionLifecycleService,
    )

    with get_db_connection() as conn:
        conn.execute(text("SET LOCAL statement_timeout='200ms'"))
        conn.execute(text("SET LOCAL lock_timeout='100ms'"))
        AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[user_id])
        if not _registered_profile(conn, user_id):
            return None
        row = conn.execute(
            text("""INSERT INTO one_product_activity_epochs(user_id) VALUES (:uid)
          ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id
          RETURNING generation,started_at"""),
            {"uid": user_id},
        ).fetchone()
    return {"generation": str(row.generation), "startedAt": row.started_at.isoformat()}


def observe(
    user_id: str,
    generation: str,
    action_id: str,
    phase: str,
    source: str,
    operation_id: str,
    *,
    event_result: str | None = None,
    surface: str | None = None,
) -> bool:
    if not enabled_for(user_id):
        return False
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        AccountDeletionLifecycleService,
    )

    descriptor = action_descriptor(action_id)
    if (
        (
            event_result is not None
            and (
                event_result not in {"success", "error", "expected_error"}
                or source != "client_reported"
                or not action_id.startswith("observation:")
            )
        )
        or (surface is not None and surface not in SURFACES)
        or not descriptor
        or descriptor["proof"] != source
        or phase not in PHASES
        or source not in {"client_reported", "execution_observed"}
        or (source == "client_reported" and descriptor["kind"] != "action")
        or len(operation_id) > 256
        or not operation_id
    ):
        raise ValueError("Invalid product observation")
    UUID(generation)
    event_id = hashlib.sha256(
        f"{user_id}:{generation}:{source}:{action_id}:{phase}:{operation_id}".encode()
    ).hexdigest()
    # Generic feature observations have independent IDs, not paired executions.
    # Retain correlation only for the dispatch/SDK contract that shares an ID.
    operation_key = (
        hashlib.sha256(
            f"{user_id}:{generation}:{source}:{action_id}:{operation_id}".encode()
        ).hexdigest()
        if not action_id.startswith("observation:")
        else None
    )
    now = datetime.now(timezone.utc)
    with get_db_connection() as conn:
        conn.execute(text("SET LOCAL statement_timeout='200ms'"))
        conn.execute(text("SET LOCAL lock_timeout='100ms'"))
        AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[user_id])
        if not _registered_profile(conn, user_id):
            return False
        # Serialize the small daily pilot budget. This lock grants no action authority.
        conn.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:uid,365))"), {"uid": user_id}
        )
        # Optional expansions (event_result, surface): old schemas and rolled-back
        # columns keep accepting observations as unknown. Use the same table lock as
        # INSERT before checking capability, so a concurrent rollback cannot race it.
        supports_result = False
        supports_surface = False
        if event_result is not None or surface is not None:
            conn.execute(
                text("LOCK TABLE public.one_product_activity_observations IN ROW EXCLUSIVE MODE")
            )
            supported_rows = conn.execute(
                text("""SELECT attname FROM pg_attribute
              WHERE attrelid='public.one_product_activity_observations'::regclass
                AND attname IN ('event_result', 'surface')
                AND atttypid='text'::regtype
                AND NOT attisdropped""")
            ).fetchall()
            supported = {row[0] for row in supported_rows}
            supports_result = event_result is not None and "event_result" in supported
            supports_surface = surface is not None and "surface" in supported
            if supports_surface and surface == "scheduled_task":
                constraint_def = conn.execute(
                    text("""SELECT pg_get_constraintdef(oid) FROM pg_constraint
                  WHERE conrelid='public.one_product_activity_observations'::regclass
                    AND conname='one_product_activity_observations_surface_check'""")
                ).scalar()
                if isinstance(constraint_def, str) and "'scheduled_task'" not in constraint_def:
                    supports_surface = False
        insert_sql = _INSERT_OBSERVATION_SQL[(supports_result, supports_surface)]
        result = conn.execute(
            text(insert_sql),
            {
                "event_result": event_result,
                "surface": surface,
                "event": event_id,
                "operation": operation_key,
                "uid": user_id,
                "generation": generation,
                "agent": descriptor["agentId"],
                "action": action_id,
                "catalog": activity_catalog()["revision"],
                "source": source,
                "phase": phase,
                "at": now,
                "day_start": now.replace(hour=0, minute=0, second=0, microsecond=0),
                "cap": DAILY_LIMIT,
            },
        )
        return bool(result.fetchone())


def purge_expired(limit: int = 1000) -> int:
    """Bounded maintenance, independent of collection flags and provider calls."""
    with get_db_connection() as conn:
        conn.execute(text("SET LOCAL statement_timeout='1s'"))
        conn.execute(text("SET LOCAL lock_timeout='100ms'"))
        # Migration-first rollout: existing maintenance remains valid before expansion.
        if not conn.execute(
            text("SELECT to_regclass('public.one_product_activity_observations')")
        ).scalar():
            return 0
        budget = min(max(limit, 1), 1000)
        removed = 0
        if conn.execute(text("SELECT to_regclass('public.one_product_value_receipts')")).scalar():
            values = conn.execute(
                text("""DELETE FROM one_product_value_receipts
              WHERE (user_id,generation,agent_id,effect_id) IN (
                SELECT user_id,generation,agent_id,effect_id FROM one_product_value_receipts
                WHERE expires_at<NOW() ORDER BY expires_at LIMIT :limit FOR UPDATE SKIP LOCKED)
              RETURNING effect_id"""),
                {"limit": max(1, budget // 2)},
            )
            removed = len(values.fetchall())
        result = conn.execute(
            text("""DELETE FROM one_product_activity_observations
          WHERE event_id IN (SELECT event_id FROM one_product_activity_observations
            WHERE expires_at<NOW() ORDER BY expires_at LIMIT :limit FOR UPDATE SKIP LOCKED)
          RETURNING event_id"""),
            {"limit": budget - removed},
        )
        return removed + len(result.fetchall())


@asynccontextmanager
async def observe_execution_span(
    user_id: str,
    action_id: str,
    operation_id: str | None = None,
    *,
    blocked_exceptions: tuple[type[BaseException], ...] = (PermissionError,),
    surface: str | None = None,
) -> AsyncIterator[None]:
    """Best-effort bounded execution_observed span for non-ADK specialist turns.

    Preserves the exact admission, epoch pinning, shared capacity, and non-blocking
    background dispatch semantics of ProductActivityPlugin. Never alters specialist
    behavior or propagates telemetry exceptions.
    """
    generation: str | None = None
    op_id: str | None = None
    normalized_surface = normalize_execution_surface(surface)

    def _admit() -> dict | None:
        if not OBSERVE_CAPACITY.acquire(blocking=False):
            return None
        try:
            return admission(user_id)
        finally:
            OBSERVE_CAPACITY.release()

    def _write(phase: str) -> None:
        if not generation or not op_id:
            return
        if not OBSERVE_CAPACITY.acquire(blocking=False):
            return
        try:
            observe(
                user_id,
                generation,
                action_id,
                phase,
                "execution_observed",
                op_id,
                **({"surface": normalized_surface} if normalized_surface is not None else {}),
            )
        finally:
            OBSERVE_CAPACITY.release()

    async def _emit(phase: str) -> None:
        if not generation or not op_id:
            return
        try:
            await asyncio.wait_for(asyncio.to_thread(_write, phase), timeout=0.3)
        except Exception:  # noqa: BLE001 - best-effort telemetry never alters execution
            return

    def _dispatch_phase(phase: str) -> None:
        if not generation or not op_id:
            return
        _schedule_span_task(_emit(phase))

    def _dispatch_subagent_touch() -> None:
        if len(os.getenv("ONE_PLG_WELCOME_EMAIL_SECRET", "")) < 32:
            return

        async def _touch() -> None:
            try:
                from hushh_mcp.services.subagent_discovery_email_service import (
                    record_subagent_touch,
                )

                await record_subagent_touch(user_id, action_id)
            except Exception:  # noqa: BLE001 - discovery touch never affects callers
                return

        _schedule_span_task(_touch())

    try:
        if enabled_for(user_id):
            descriptor = action_descriptor(action_id)
            if descriptor is not None and descriptor.get("proof") == "execution_observed":
                admitted = await asyncio.wait_for(asyncio.to_thread(_admit), timeout=0.3)
                if admitted and admitted.get("generation"):
                    generation = str(admitted["generation"])
                    op_id = (
                        operation_id
                        if operation_id and 1 <= len(operation_id) <= 256
                        else str(uuid4())
                    )
                    _dispatch_phase("started")
    except Exception:  # noqa: BLE001 - telemetry setup never blocks execution
        generation = None
        op_id = None

    try:
        yield
    except asyncio.CancelledError:
        _dispatch_phase("cancelled")
        raise
    except blocked_exceptions:
        _dispatch_phase("blocked")
        raise
    except Exception:
        _dispatch_phase("failed")
        raise
    else:
        _dispatch_phase("returned")
        if generation and op_id:
            _dispatch_subagent_touch()
