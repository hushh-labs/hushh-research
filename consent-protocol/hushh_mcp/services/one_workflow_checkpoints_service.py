"""Zero-PII client-reported incomplete-work checkpoint service (Tier-B reminders).

Hussh One keeps draft prose, resume text, portfolio balances, and GPS fixes
strictly encrypted on the client or inside the owner's PKM vault. This service
stores ONLY opaque workflow checkpoints (subagent key, workflow kind, opaque
entity ref, safe internal resume path, and timing bounds) so the lifecycle
reminder engine can nudge the owner when high-intent work is left unfinished,
and clears the checkpoint immediately when the user saves, submits, or dismisses.

Message Agent and Feed workflows are strictly forbidden here.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from db.connection import get_pool
from hushh_mcp.services.account_deletion_lifecycle_service import AccountDeletionLifecycleService

ALLOWED_LIFECYCLE_SUBAGENTS: frozenset[str] = frozenset(
    {
        "location",
        "mail",
        "calendar",
        "finance",
        "files",
        "consent",
        "connect",
        "wallet",
        "memory",
        "career",
    }
)

BLOCKED_LIFECYCLE_SUBAGENTS: frozenset[str] = frozenset(
    {
        "messages",
        "message",
        "chat",
        "circle_chat",
        "direct_message",
        "feed",
        "notifications",
    }
)

_SAFE_METADATA_KEYS: frozenset[str] = frozenset(
    {
        "duration_minutes",
        "item_count",
        "step_code",
        "workflow_label_code",
    }
)

_WORKFLOW_KIND_RE = re.compile(r"^[a-z][a-z0-9_.-]{2,95}$")
_ENTITY_REF_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_MIN_REMIND_AFTER_MINUTES = 5
_MAX_REMIND_AFTER_MINUTES = 7 * 24 * 60
_MIN_TTL_MINUTES = 30
_MAX_TTL_MINUTES = 14 * 24 * 60


def normalize_subagent_key(raw: str | None) -> str:
    key = str(raw or "").strip().lower()
    if key in BLOCKED_LIFECYCLE_SUBAGENTS:
        raise ValueError(f"Subagent '{key}' is permanently excluded from lifecycle reminder emails")
    if key not in ALLOWED_LIFECYCLE_SUBAGENTS:
        raise ValueError(f"Unsupported lifecycle subagent: {key!r}")
    return key


def normalize_resume_path(raw: str | None) -> str:
    path = str(raw or "").strip()
    if not path or len(path) > 256:
        raise ValueError("Invalid resume path length")
    if "://" in path or ".." in path or any(ord(ch) < 32 for ch in path):
        raise ValueError("Resume path must be a clean internal route")
    if not (
        path == "/one"
        or path.startswith("/one/")
        or path.startswith("/one?")
        or path.startswith("/ria/")
    ):
        raise ValueError("Resume path must target an authenticated One or Advisor route")
    if path.startswith("/one/messages") or path.startswith("/one/feed"):
        raise ValueError("Message and Feed routes are excluded from lifecycle reminders")
    return path


def sanitize_safe_metadata(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Keep strictly scalar, non-PII metadata keys; reject raw text/PII fields."""
    if not raw:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("metadata_safe must be an object")
    clean: dict[str, Any] = {}
    for key, value in raw.items():
        if key not in _SAFE_METADATA_KEYS:
            continue
        if isinstance(value, bool):
            continue
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            clean[key] = int(value) if isinstance(value, int) else round(float(value), 2)
        elif isinstance(value, str):
            trimmed = value.strip()
            if trimmed and len(trimmed) <= 48 and re.fullmatch(r"[A-Za-z0-9_.-]+", trimmed):
                clean[key] = trimmed
    return clean


async def _require_active_owner(conn: Any, user_id: str) -> None:
    if user_id not in await AccountDeletionLifecycleService.active_projection_user_ids(
        conn, user_ids=[user_id]
    ):
        raise PermissionError("Account unavailable")


async def upsert_workflow_checkpoint(
    *,
    owner_user_id: str,
    subagent_key: str,
    workflow_kind: str,
    entity_ref: str,
    resume_path: str,
    remind_after_minutes: int = 120,
    ttl_minutes: int = 24 * 60,
    metadata_safe: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Record or refresh a zero-PII incomplete-work checkpoint for the owner."""
    norm_subagent = normalize_subagent_key(subagent_key)
    norm_kind = str(workflow_kind or "").strip().lower()
    if not _WORKFLOW_KIND_RE.fullmatch(norm_kind):
        raise ValueError("Invalid workflow_kind")
    norm_ref = str(entity_ref or "").strip()
    if not _ENTITY_REF_RE.fullmatch(norm_ref):
        raise ValueError("Invalid entity_ref")
    norm_path = normalize_resume_path(resume_path)
    safe_meta = sanitize_safe_metadata(metadata_safe)

    remind_mins = max(
        _MIN_REMIND_AFTER_MINUTES, min(int(remind_after_minutes), _MAX_REMIND_AFTER_MINUTES)
    )
    ttl_mins = max(max(_MIN_TTL_MINUTES, remind_mins + 15), min(int(ttl_minutes), _MAX_TTL_MINUTES))

    now = datetime.now(timezone.utc)
    remind_at = now + timedelta(minutes=remind_mins)
    expires_at = now + timedelta(minutes=ttl_mins)

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        await _require_active_owner(conn, owner_user_id)
        await conn.execute(
            "INSERT INTO public.actor_profiles(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
            owner_user_id,
            timeout=5,
        )
        row = await conn.fetchrow(
            """
            INSERT INTO public.one_workflow_resume_checkpoints (
              owner_user_id, subagent_key, workflow_kind, entity_ref,
              resume_path, metadata_safe, started_at, remind_after, expires_at,
              completed_at, dismissed_at, updated_at
            ) VALUES (
              $1, $2, $3, $4,
              $5, $6::jsonb, $7, $8, $9,
              NULL, NULL, $7
            )
            ON CONFLICT (owner_user_id, subagent_key, workflow_kind, entity_ref)
            DO UPDATE SET
              resume_path = EXCLUDED.resume_path,
              metadata_safe = EXCLUDED.metadata_safe,
              started_at = EXCLUDED.started_at,
              remind_after = EXCLUDED.remind_after,
              expires_at = EXCLUDED.expires_at,
              completed_at = NULL,
              dismissed_at = NULL,
              updated_at = EXCLUDED.updated_at
            RETURNING id, subagent_key, workflow_kind, entity_ref, resume_path,
                      remind_after, expires_at, completed_at, dismissed_at
            """,
            owner_user_id,
            norm_subagent,
            norm_kind,
            norm_ref,
            norm_path,
            json.dumps(safe_meta),
            now,
            remind_at,
            expires_at,
            timeout=5,
        )
    return _public_checkpoint(row)


async def resolve_workflow_checkpoint(
    *,
    owner_user_id: str,
    subagent_key: str,
    workflow_kind: str,
    entity_ref: str,
    action: str = "complete",
) -> dict[str, Any]:
    """Mark an open checkpoint completed or dismissed and suppress pending outbox rows."""
    norm_subagent = normalize_subagent_key(subagent_key)
    norm_kind = str(workflow_kind or "").strip().lower()
    if not _WORKFLOW_KIND_RE.fullmatch(norm_kind):
        raise ValueError("Invalid workflow_kind")
    norm_ref = str(entity_ref or "").strip()
    if not _ENTITY_REF_RE.fullmatch(norm_ref):
        raise ValueError("Invalid entity_ref")
    if action not in {"complete", "dismiss"}:
        raise ValueError("action must be 'complete' or 'dismiss'")

    now = datetime.now(timezone.utc)
    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        await _require_active_owner(conn, owner_user_id)
        if action == "complete":
            row = await conn.fetchrow(
                """
                UPDATE public.one_workflow_resume_checkpoints
                   SET completed_at = COALESCE(completed_at, $5), updated_at = $5
                 WHERE owner_user_id = $1 AND subagent_key = $2
                   AND workflow_kind = $3 AND entity_ref = $4
                RETURNING id, subagent_key, workflow_kind, entity_ref, resume_path,
                          remind_after, expires_at, completed_at, dismissed_at
                """,
                owner_user_id,
                norm_subagent,
                norm_kind,
                norm_ref,
                now,
                timeout=5,
            )
            suppress_reason = "checkpoint_completed"
        else:
            row = await conn.fetchrow(
                """
                UPDATE public.one_workflow_resume_checkpoints
                   SET dismissed_at = COALESCE(dismissed_at, $5), updated_at = $5
                 WHERE owner_user_id = $1 AND subagent_key = $2
                   AND workflow_kind = $3 AND entity_ref = $4
                RETURNING id, subagent_key, workflow_kind, entity_ref, resume_path,
                          remind_after, expires_at, completed_at, dismissed_at
                """,
                owner_user_id,
                norm_subagent,
                norm_kind,
                norm_ref,
                now,
                timeout=5,
            )
            suppress_reason = "checkpoint_dismissed"

        if row is not None:
            await conn.execute(
                """
                UPDATE public.one_lifecycle_email_outbox
                   SET status = 'suppressed', suppress_reason = $3, updated_at = NOW()
                 WHERE owner_user_id = $1
                   AND entity_id = $2
                   AND status = 'pending'
                """,
                owner_user_id,
                str(row["id"]),
                suppress_reason,
                timeout=5,
            )
    return {"resolved": row is not None, "checkpoint": _public_checkpoint(row) if row else None}


def _public_checkpoint(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "subagentKey": str(row["subagent_key"]),
        "workflowKind": str(row["workflow_kind"]),
        "entityRef": str(row["entity_ref"]),
        "resumePath": str(row["resume_path"]),
        "remindAfter": row["remind_after"].isoformat() if row["remind_after"] else None,
        "expiresAt": row["expires_at"].isoformat() if row["expires_at"] else None,
        "completedAt": row["completed_at"].isoformat() if row["completed_at"] else None,
        "dismissedAt": row["dismissed_at"].isoformat() if row["dismissed_at"] else None,
    }
