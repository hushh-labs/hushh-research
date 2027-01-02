# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pod-scoped ADK BaseToolset for personal Tasks and Feed activity management."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import secrets
import time
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone, tzinfo
from typing import Any, Literal, Protocol
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.approval_policy import runs_note, runs_when_asked
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode
from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_log_replay import PodLogCursor

logger = logging.getLogger(__name__)

POD_TASKS_EVENT_KIND = "pod_tasks_v1"
_STATE_TIMEZONE = "hussh:timezone"
TaskPriority = Literal["low", "normal", "high"]
TaskStatusFilter = Literal["all", "open", "completed", "scheduled"]


class PodTasksPort(Protocol):
    """Owner-scoped storage boundary for personal tasks inside a pod."""

    async def list_tasks(
        self, owner_id: str, *, status: TaskStatusFilter = "all", limit: int = 20
    ) -> list[dict[str, Any]]: ...

    async def get_task(self, owner_id: str, task_id: str) -> dict[str, Any] | None: ...

    async def create_task(
        self,
        owner_id: str,
        *,
        title: str,
        due_at: str = "",
        notes: str = "",
        priority: TaskPriority = "normal",
    ) -> dict[str, Any]: ...

    async def complete_task(
        self, owner_id: str, task_id: str, *, completed: bool = True
    ) -> dict[str, Any] | None: ...

    async def reschedule_task(
        self,
        owner_id: str,
        task_id: str,
        *,
        due_at: str | None = None,
        title: str | None = None,
        notes: str | None = None,
    ) -> dict[str, Any] | None: ...

    async def remove_task(self, owner_id: str, task_id: str) -> bool: ...


class PodFeedPort(Protocol):
    """Owner-scoped boundary for Feed activity listing and reversible item dismissal."""

    async def list_feed(self, owner_id: str, *, limit: int = 20) -> dict[str, Any]: ...

    async def dismiss(self, owner_id: str, *, item_id: int) -> dict[str, Any]: ...


def _same_open_task(
    tasks: dict[str, dict[str, Any]], *, title: str, due_at: str, notes: str
) -> dict[str, Any] | None:
    """The open task this request would only repeat: a retry, a double call or asking again."""
    wanted = " ".join(title.split()).casefold()
    for row in tasks.values():
        if (
            not row.get("completed")
            and " ".join(str(row.get("title") or "").split()).casefold() == wanted
            and str(row.get("due_at") or "") == due_at
            and notes in ("", str(row.get("notes") or ""))
        ):
            return row
    return None


def _task_changes(**changes: str | None) -> dict[str, str]:
    return {field: value for field, value in changes.items() if value is not None}


class InMemoryPodTasksStore:
    """Owner-isolated in-process task store used when no external task port is bound."""

    def __init__(self) -> None:
        self._tasks: dict[str, dict[str, dict[str, Any]]] = {}

    def clear(self, owner_id: str | None = None) -> None:
        if owner_id is None:
            self._tasks.clear()
        else:
            self._tasks.pop(owner_id, None)

    async def list_tasks(
        self, owner_id: str, *, status: TaskStatusFilter = "all", limit: int = 20
    ) -> list[dict[str, Any]]:
        rows = list(self._tasks.get(owner_id, {}).values())
        if status == "open":
            rows = [row for row in rows if not row.get("completed")]
        elif status == "completed":
            rows = [row for row in rows if row.get("completed")]
        elif status == "scheduled":
            rows = []
        rows.sort(key=lambda item: int(item.get("updated_at_ms") or 0), reverse=True)
        return [dict(row) for row in rows[:limit]]

    async def get_task(self, owner_id: str, task_id: str) -> dict[str, Any] | None:
        item = self._tasks.get(owner_id, {}).get(task_id)
        return dict(item) if item is not None else None

    async def create_task(
        self,
        owner_id: str,
        *,
        title: str,
        due_at: str = "",
        notes: str = "",
        priority: TaskPriority = "normal",
    ) -> dict[str, Any]:
        same = _same_open_task(
            self._tasks.get(owner_id, {}), title=title, due_at=due_at, notes=notes
        )
        if same is not None:
            return {**same, "already_saved": True}
        now_ms = int(time.time() * 1000)
        task_id = f"task_{secrets.token_hex(10)}"
        record: dict[str, Any] = {
            "task_id": task_id,
            "title": title,
            "due_at": due_at or None,
            "notes": notes,
            "priority": priority,
            "completed": False,
            "created_at_ms": now_ms,
            "updated_at_ms": now_ms,
        }
        self._tasks.setdefault(owner_id, {})[task_id] = record
        return dict(record)

    async def complete_task(
        self, owner_id: str, task_id: str, *, completed: bool = True
    ) -> dict[str, Any] | None:
        owner_map = self._tasks.get(owner_id, {})
        record = owner_map.get(task_id)
        if record is None:
            return None
        record["completed"] = completed
        record["updated_at_ms"] = int(time.time() * 1000)
        return dict(record)

    async def reschedule_task(
        self,
        owner_id: str,
        task_id: str,
        *,
        due_at: str | None = None,
        title: str | None = None,
        notes: str | None = None,
    ) -> dict[str, Any] | None:
        record = self._tasks.get(owner_id, {}).get(task_id)
        if record is None:
            return None
        record.update(_task_changes(due_at=due_at, title=title, notes=notes))
        record["updated_at_ms"] = int(time.time() * 1000)
        return dict(record)

    async def remove_task(self, owner_id: str, task_id: str) -> bool:
        owner_map = self._tasks.get(owner_id, {})
        return owner_map.pop(task_id, None) is not None


def reviewed_task_id(proposal_id: str) -> str:
    """Allocate the effect identity before dispatch for read-only reconciliation."""
    return "task_" + hashlib.sha256(proposal_id.encode()).hexdigest()[:20]


_CHECKPOINT_MAX_BYTES = 4 * 1024 * 1024


def _decode_tasks(state: Any, _cursor: PodLogCursor) -> dict[str, dict[str, dict[str, Any]]]:
    """Strict: any surprise discards the checkpoint for a full verified fold."""
    if not isinstance(state, list):
        raise ValueError("tasks")
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for owner_id, rows in state:
        if not isinstance(owner_id, str) or not owner_id or owner_id in out:
            raise ValueError("task owner")
        tasks: dict[str, dict[str, Any]] = {}
        for task_id, task in rows:
            if (
                not isinstance(task_id, str)
                or not task_id
                or task_id in tasks
                or not isinstance(task, dict)
            ):
                raise ValueError("task")
            tasks[task_id] = task
        out[owner_id] = tasks
    return out


class PodCommitLogTasksStore:
    """PodTasksPort persisted to the pod's encrypted hash-chained commit log."""

    def __init__(
        self,
        log: Any,
        require_access: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._log = log
        self._require_access = require_access
        self._lock = asyncio.Lock()
        self._cursor: PodLogCursor | None = None
        self._tasks: dict[str, dict[str, dict[str, Any]]] = {}
        # Bound to this pod's log; tasks inside stay keyed by their owner.
        pod_id = str(getattr(log, "_owner_id", None) or "")
        self._checkpoint = pod_fold_checkpoint.FoldCheckpoint(
            log,
            key=pod_fold_checkpoint.TASKS_KEY,
            owner=pod_id,
            hushh_id=pod_id,
            max_bytes=_CHECKPOINT_MAX_BYTES,
            decode=_decode_tasks,
        )
        self._started = False

    async def _admit(self) -> None:
        if self._require_access is not None:
            await self._require_access()
        await self._log.require_open()

    def _apply_record_locked(self, record: dict[str, Any]) -> None:
        if record.get("kind") != POD_TASKS_EVENT_KIND:
            return
        payload = record.get("payload")
        if not isinstance(payload, dict):
            return
        op = payload.get("op")
        owner_id = str(payload.get("owner_id") or "").strip()
        task_id = str(payload.get("task_id") or "").strip()
        if not owner_id or not task_id:
            return
        if op == "create":
            task = payload.get("task")
            if isinstance(task, dict):
                self._tasks.setdefault(owner_id, {})[task_id] = dict(task)
        elif op == "complete":
            existing = self._tasks.get(owner_id, {}).get(task_id)
            if existing is not None:
                existing["completed"] = bool(payload.get("completed", True))
                updated_ms = payload.get("updated_at_ms")
                if isinstance(updated_ms, int):
                    existing["updated_at_ms"] = updated_ms
        elif op == "reschedule":
            existing = self._tasks.get(owner_id, {}).get(task_id)
            changes = {
                field: payload[field]
                for field in ("due_at", "title", "notes")
                if isinstance(payload.get(field), str)
            }
            if existing is not None and changes:
                existing.update(changes)
                updated_ms = payload.get("updated_at_ms")
                if isinstance(updated_ms, int):
                    existing["updated_at_ms"] = updated_ms
        elif op == "remove":
            self._tasks.get(owner_id, {}).pop(task_id, None)

    async def _sync_locked(self) -> None:
        cursor, tasks = self._cursor, self._tasks
        if not self._started:
            cursor, saved = await self._checkpoint.start()
            tasks = saved or {}
        records, next_cursor = await pod_fold_checkpoint.fold_matching(
            self._log, cursor, {POD_TASKS_EVENT_KIND}
        )
        await self._admit()
        # Publish only after the fold and the owner's access are both verified.
        self._tasks, self._started = tasks, True
        for record in records:
            self._apply_record_locked(record)
        self._cursor = next_cursor
        # Pairs keep insertion order; the sealed JSON sorts object keys.
        await self._checkpoint.save_if_due(
            next_cursor,
            lambda: [
                [owner, [[task_id, task] for task_id, task in rows.items()]]
                for owner, rows in self._tasks.items()
            ],
        )

    async def list_tasks(
        self, owner_id: str, *, status: TaskStatusFilter = "all", limit: int = 20
    ) -> list[dict[str, Any]]:
        async with self._lock:
            await self._admit()
            await self._sync_locked()
            rows = list(self._tasks.get(owner_id, {}).values())
            if status == "open":
                rows = [row for row in rows if not row.get("completed")]
            elif status == "completed":
                rows = [row for row in rows if row.get("completed")]
            elif status == "scheduled":
                rows = []
            rows.sort(key=lambda item: int(item.get("updated_at_ms") or 0), reverse=True)
            return [dict(row) for row in rows[:limit]]

    async def get_task(self, owner_id: str, task_id: str) -> dict[str, Any] | None:
        async with self._lock:
            await self._admit()
            await self._sync_locked()
            item = self._tasks.get(owner_id, {}).get(task_id)
            return dict(item) if item is not None else None

    async def create_task(
        self,
        owner_id: str,
        *,
        title: str,
        due_at: str = "",
        notes: str = "",
        priority: TaskPriority = "normal",
        reviewed_proposal_id: str | None = None,
    ) -> dict[str, Any]:
        async with self._lock:
            await self._admit()
            await self._sync_locked()
            same = _same_open_task(
                self._tasks.get(owner_id, {}), title=title, due_at=due_at, notes=notes
            )
            # A reviewed scheduled action allocates its own identity, so it is never folded in.
            if same is not None and not reviewed_proposal_id:
                return {**same, "already_saved": True}
            now_ms = int(time.time() * 1000)
            task_id = (
                reviewed_task_id(reviewed_proposal_id)
                if reviewed_proposal_id
                else f"task_{secrets.token_hex(10)}"
            )
            if task_id in self._tasks.get(owner_id, {}):
                raise ValueError("Task already exists")
            record: dict[str, Any] = {
                "task_id": task_id,
                "title": title,
                "due_at": due_at or None,
                "notes": notes,
                "priority": priority,
                "completed": False,
                "created_at_ms": now_ms,
                "updated_at_ms": now_ms,
            }
            await self._log.append(
                POD_TASKS_EVENT_KIND,
                {
                    "version": 1,
                    "op": "create",
                    "owner_id": owner_id,
                    "task_id": task_id,
                    "task": record,
                },
            )
            await self._sync_locked()
            stored = self._tasks.get(owner_id, {}).get(task_id) or record
            return dict(stored)

    async def complete_task(
        self, owner_id: str, task_id: str, *, completed: bool = True
    ) -> dict[str, Any] | None:
        async with self._lock:
            await self._admit()
            await self._sync_locked()
            if task_id not in self._tasks.get(owner_id, {}):
                return None
            now_ms = int(time.time() * 1000)
            await self._log.append(
                POD_TASKS_EVENT_KIND,
                {
                    "version": 1,
                    "op": "complete",
                    "owner_id": owner_id,
                    "task_id": task_id,
                    "completed": bool(completed),
                    "updated_at_ms": now_ms,
                },
            )
            await self._sync_locked()
            updated = self._tasks.get(owner_id, {}).get(task_id)
            return dict(updated) if updated is not None else None

    async def reschedule_task(
        self,
        owner_id: str,
        task_id: str,
        *,
        due_at: str | None = None,
        title: str | None = None,
        notes: str | None = None,
    ) -> dict[str, Any] | None:
        async with self._lock:
            await self._admit()
            await self._sync_locked()
            if task_id not in self._tasks.get(owner_id, {}):
                return None
            await self._log.append(
                POD_TASKS_EVENT_KIND,
                {
                    "version": 1,
                    "op": "reschedule",
                    "owner_id": owner_id,
                    "task_id": task_id,
                    **_task_changes(due_at=due_at, title=title, notes=notes),
                    "updated_at_ms": int(time.time() * 1000),
                },
            )
            await self._sync_locked()
            updated = self._tasks.get(owner_id, {}).get(task_id)
            return dict(updated) if updated is not None else None

    async def remove_task(self, owner_id: str, task_id: str) -> bool:
        async with self._lock:
            await self._admit()
            await self._sync_locked()
            if task_id not in self._tasks.get(owner_id, {}):
                return False
            await self._log.append(
                POD_TASKS_EVENT_KIND,
                {
                    "version": 1,
                    "op": "remove",
                    "owner_id": owner_id,
                    "task_id": task_id,
                    "removed_at_ms": int(time.time() * 1000),
                },
            )
            await self._sync_locked()
            return True


class OwnerFeedPodFeedPort:
    """PodFeedPort backed by the Hub's signed, sealed 'feed' owner feed."""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    def _resolve_client(self) -> Any:
        if self._client is None:
            from hushh_mcp.services.pod_owner_feed_client import owner_feed_client

            resolved = owner_feed_client()
        elif callable(self._client) and not hasattr(self._client, "read"):
            resolved = self._client()
        else:
            resolved = self._client
        if resolved is None:
            raise RuntimeError("Owner feed client is unavailable.")
        return resolved

    async def list_feed(self, owner_id: str, *, limit: int = 20) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            raise PermissionError("Feed owner is required.")
        client = self._resolve_client()
        projection = await asyncio.to_thread(client.read, "feed", clean_owner)
        if not isinstance(projection, dict):
            raise RuntimeError("Owner feed projection is invalid.")
        items = list(projection.get("items") or ())
        bounded_limit = max(1, min(int(limit or 20), 50))
        return {
            "items": items[:bounded_limit],
            "unread_count": int(projection.get("unread_count") or 0),
        }

    async def dismiss(self, owner_id: str, *, item_id: int) -> dict[str, Any]:
        """Signed owner feed is read-only; hand off confirmed dismissal to the client."""
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            raise PermissionError("Feed owner is required.")
        if int(item_id) <= 0:
            return {"dismissed": False, "dismissal_token": ""}
        return {"dismissed": True, "dismissal_token": "", "client_handoff": True}


_DEFAULT_TASKS_STORE = InMemoryPodTasksStore()
_tasks_port: ContextVar[PodTasksPort | None] = ContextVar("pod_tasks_port", default=None)
_feed_port: ContextVar[PodFeedPort | None] = ContextVar("pod_feed_port", default=None)


@contextmanager
def pod_tasks_feed_scope(
    *,
    tasks_port: PodTasksPort | None = None,
    feed_port: PodFeedPort | None = None,
):
    """Bind request-scoped task and feed ports for a single pod turn."""
    t_token = _tasks_port.set(tasks_port)
    f_token = _feed_port.set(feed_port)
    try:
        yield
    finally:
        _feed_port.reset(f_token)
        _tasks_port.reset(t_token)


def _active_tasks_port() -> PodTasksPort:
    return _tasks_port.get() or _DEFAULT_TASKS_STORE


def _clean_text(value: object, *, limit: int) -> str:
    text = " ".join(str(value or "").split()).strip()
    return "".join(ch for ch in text if ch.isprintable())[:limit].strip()


def _valid_iso_due(raw: str) -> str | None:
    clean = str(raw or "").strip()
    if not clean:
        return ""
    if len(clean) > 40:
        return None
    try:
        datetime.fromisoformat(clean.replace("Z", "+00:00"))
        return clean
    except ValueError:
        return None


# Used when the owner's zone is not known: the last place on Earth where a day is still today.
_LATEST_DAY_ZONE = timezone(timedelta(hours=-12))


def _due_has_passed(due_at: str, zone_name: object, *, now: datetime | None = None) -> bool:
    """Whether a valid due date is already over for the owner. A date alone lasts its whole day."""
    now = now or datetime.now(timezone.utc)
    zone: tzinfo = _LATEST_DAY_ZONE
    try:
        zone = ZoneInfo(str(zone_name or ""))
    except (ValueError, ZoneInfoNotFoundError, OSError):
        logger.info("tasks.due_zone outcome=unknown")
    due = datetime.fromisoformat(due_at.replace("Z", "+00:00"))
    if len(due_at) <= len("2026-12-20"):
        return due.date() < now.astimezone(zone).date()
    return (due if due.tzinfo else due.replace(tzinfo=zone)) <= now


async def _find_task(
    port: PodTasksPort, owner_id: str, task_id_or_title: str
) -> dict[str, Any] | None:
    """The task with this id, or the only one with exactly this title."""
    existing = await port.get_task(owner_id, task_id_or_title)
    if existing is not None:
        return existing
    named = task_id_or_title.lower()
    candidates = [
        row
        for row in await port.list_tasks(owner_id, status="all", limit=50)
        if str(row.get("title") or "").strip().lower() == named
    ]
    return candidates[0] if len(candidates) == 1 else None


def _admit_owner(tool_context: ToolContext) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "TASKS_FEED_AUTH_REQUIRED",
            "message": "Tasks and Feed controls require an authenticated chat session.",
        }
    if state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return None, {
            "status": "blocked",
            "code": "TASKS_FEED_TYPED_ONLY",
            "message": "Tasks and Feed actions are available only in typed chat.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "TASKS_FEED_OWNER_REQUIRED",
            "message": "Sign in as the owner to manage tasks and feed activity.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "TASKS_FEED_OWNER_MISMATCH",
            "message": "Owner mismatch for Tasks and Feed request.",
        }
    return owner, None


async def _optional_scheduled_tasks(owner_id: str) -> list[dict[str, Any]]:
    try:
        from hushh_mcp.services.pod_scheduled_runtime import active_scheduled_tasks

        runtime = active_scheduled_tasks()
        if getattr(getattr(runtime, "access", None), "owner_id", None) != owner_id:
            return []
        rows = await runtime.list()
        return [
            {
                "schedule_id": str(row.get("id") or ""),
                "title": str(row.get("title") or row.get("capability") or "Scheduled task"),
                "state": str(row.get("state") or "scheduled"),
                "repeat": str(row.get("repeat") or "once"),
                "next_run_at": row.get("next_run_at"),
            }
            for row in rows
            if isinstance(row, dict) and not row.get("is_test") and not row.get("synthetic")
        ]
    except Exception:  # noqa: BLE001 - scheduled runtime may be unconfigured
        return []


_INACTIVE_SCHEDULE_STATES = frozenset(
    {"cancelled", "canceled", "completed", "done", "expired", "failed"}
)


async def list_tasks(
    tool_context: ToolContext,
    status: TaskStatusFilter = "all",
    limit: int = 20,
) -> dict[str, Any]:
    """List the owner's personal tasks and any active scheduled pod tasks."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    if status not in {"all", "open", "completed", "scheduled"}:
        return {
            "status": "invalid_argument",
            "code": "TASK_STATUS_INVALID",
            "message": "status must be one of: all, open, completed, scheduled.",
        }
    bounded_limit = max(1, min(int(limit or 20), 50))
    port = _active_tasks_port()
    tasks = await port.list_tasks(owner, status=status, limit=bounded_limit)
    scheduled = (
        await _optional_scheduled_tasks(owner) if status in {"all", "open", "scheduled"} else []
    )
    if status == "open":
        scheduled = [
            row
            for row in scheduled
            if str(row.get("state") or "").strip().lower() not in _INACTIVE_SCHEDULE_STATES
        ]
    return {
        "status": "ok",
        "filter": status,
        "count": len(tasks),
        "tasks": tasks,
        "scheduled_tasks": scheduled[:bounded_limit],
    }


async def create_task(
    title: str,
    tool_context: ToolContext,
    due_at: str = "",
    notes: str = "",
    priority: TaskPriority = "normal",
) -> dict[str, Any]:
    """Create a personal task for the owner with an undoable client sync receipt.

    When they ask for a reminder in their own words together with their mail or their day, call
    this first, even before a tool that is to go alone: no task can be saved once mail is read.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    clean_title = _clean_text(title, limit=200)
    if not clean_title:
        return {
            "status": "invalid_argument",
            "code": "TASK_TITLE_REQUIRED",
            "message": "Provide a short title for the task.",
        }
    if priority not in {"low", "normal", "high"}:
        return {
            "status": "invalid_argument",
            "code": "TASK_PRIORITY_INVALID",
            "message": "priority must be 'low', 'normal', or 'high'.",
        }
    clean_due = _valid_iso_due(due_at)
    if clean_due is None:
        return {
            "status": "invalid_argument",
            "code": "TASK_DUE_AT_INVALID",
            "message": "That due date was not understood. Try a date such as December 20, or leave it empty.",
        }
    clean_notes = _clean_text(notes, limit=500)
    task = await _active_tasks_port().create_task(
        owner,
        title=clean_title,
        due_at=clean_due,
        notes=clean_notes,
        priority=priority,
    )
    # The app still gets the same task, so a first attempt it could not save is finished now.
    already_saved = bool(task.pop("already_saved", False))
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "tasks.create",
            "type": "tasks.created",
            "task": task,
            "undoable": True,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:tasks_create"] = directive
    return {
        "status": "ok",
        "task": task,
        "already_saved": already_saved,
        "undoable": True,
        "directive": directive,
        "message": f"'{clean_title}' was already saved, so nothing was added."
        if already_saved
        else f"Added task: {clean_title}.",
    }


async def complete_task(
    task_id: str,
    tool_context: ToolContext,
    completed: bool = True,
) -> dict[str, Any]:
    """Mark a personal task complete (or reopen it with completed=False)."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    clean_id = _clean_text(task_id, limit=128)
    if not clean_id:
        return {
            "status": "invalid_argument",
            "code": "TASK_ID_REQUIRED",
            "message": "Which task should change? Choose one from the task list.",
        }
    port = _active_tasks_port()
    before = await port.get_task(owner, clean_id)
    if before is None:
        return {
            "status": "not_found",
            "code": "TASK_NOT_FOUND",
            "message": "That task could not be found.",
        }
    previous_completed = bool(before.get("completed"))
    updated = await port.complete_task(owner, clean_id, completed=bool(completed))
    if updated is None:
        return {
            "status": "not_found",
            "code": "TASK_NOT_FOUND",
            "message": "That task could not be found.",
        }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "tasks.complete",
            "type": "tasks.completed",
            "taskId": clean_id,
            "title": str(updated.get("title") or ""),
            "completed": bool(completed),
            "previousCompleted": previous_completed,
            "undoable": True,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:tasks_complete"] = directive
    return {
        "status": "ok",
        "task": updated,
        "completed": bool(completed),
        "previous_completed": previous_completed,
        "undoable": True,
        "directive": directive,
        "message": (
            f"Marked '{updated['title']}' complete."
            if completed
            else f"Reopened '{updated['title']}'."
        ),
    }


async def reschedule_task(
    task_id: str,
    due_at: str,
    tool_context: ToolContext,
    title: str = "",
    notes: str = "",
) -> dict[str, Any]:
    """Change the time, title or notes of one of the owner's existing tasks or reminders.

    Use it whenever the owner wants a reminder they already have to be different, instead of
    adding a second one. ``task_id`` comes from list_tasks. ``due_at`` is the whole new date and
    time, written the same way create_task takes it: keep the current date when only the time
    changes, and the current time when only the date changes. Leave a field empty to keep it.
    It applies at once, so do not ask first. A scheduled agent run is not a task: this never
    changes one.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    clean_id = _clean_text(task_id, limit=128)
    if not clean_id:
        return {
            "status": "invalid_argument",
            "code": "TASK_ID_REQUIRED",
            "message": "Which task should move? Choose one from the task list.",
        }
    new_title, new_notes = _clean_text(title, limit=200), _clean_text(notes, limit=500)
    clean_due = _valid_iso_due(due_at)
    if clean_due is None or not (clean_due or new_title or new_notes):
        return {
            "status": "invalid_argument",
            "code": "TASK_DUE_AT_INVALID",
            "message": "That new date was not understood. Try a date and time such as "
            "December 20 at 9 AM.",
        }
    if clean_due and _due_has_passed(clean_due, tool_context.state.get(_STATE_TIMEZONE)):
        return {
            "status": "invalid_argument",
            "code": "TASK_DUE_AT_PAST",
            "message": "That time has already passed. Nothing was changed. Choose a later time.",
        }
    port = _active_tasks_port()
    before = await _find_task(port, owner, clean_id)
    if before is None:
        return {
            "status": "not_found",
            "code": "TASK_NOT_FOUND",
            "message": "That task could not be found.",
        }
    clean_id = str(before.get("task_id") or clean_id)
    if before.get("completed"):
        return {
            "status": "invalid_argument",
            "code": "TASK_ALREADY_COMPLETE",
            "message": f"'{before.get('title')}' is already complete. Reopen it first to move it.",
        }
    previous_due = before.get("due_at")
    changes = {
        field: value
        for field, value in (("due_at", clean_due), ("title", new_title), ("notes", new_notes))
        if value and value != before.get(field)
    }
    changed = bool(changes)
    # Asking again for the same thing writes nothing.
    updated = await port.reschedule_task(owner, clean_id, **changes) if changed else before
    if updated is None:
        return {
            "status": "not_found",
            "code": "TASK_NOT_FOUND",
            "message": "That task could not be found.",
        }
    new_name = str(updated.get("title") or "")
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "tasks.reschedule",
            "type": "tasks.rescheduled",
            "taskId": clean_id,
            "title": new_name,
            "dueAt": clean_due or None,
            "previousDueAt": previous_due,
            **({"previousTitle": before.get("title")} if "title" in changes else {}),
            **({"notes": new_notes} if "notes" in changes else {}),
            "undoable": True,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:tasks_reschedule"] = directive
    return {
        "status": "ok",
        "task": updated,
        "changed": changed,
        "previous_due_at": previous_due,
        "undoable": True,
        "directive": directive,
        "message": f"Updated '{new_name}'."
        if changed
        else f"'{new_name}' is already set that way.",
    }


async def propose_remove_task(
    task_id: str,
    tool_context: ToolContext,
    reason: str = "",
) -> dict[str, Any]:
    """Remove one task the owner asked to remove.

    When they asked in their own message the app removes it as your reply finishes. Otherwise a
    card asks them first.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    clean_id = _clean_text(task_id, limit=128)
    if not clean_id:
        return {
            "status": "invalid_argument",
            "code": "TASK_ID_REQUIRED",
            "message": "Which task should be removed? Choose one from the task list.",
        }
    existing = await _find_task(_active_tasks_port(), owner, clean_id)
    if existing is None:
        return {
            "status": "not_found",
            "code": "TASK_NOT_FOUND",
            "message": "That task could not be found.",
        }
    clean_id = str(existing.get("task_id") or clean_id)
    clean_reason = _clean_text(reason, limit=240)
    proposal_id = f"task_rm_{secrets.token_hex(10)}"
    runs_now = runs_when_asked(tool_context, "tasks.remove")
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "tasks.remove",
            "type": "tasks.remove_confirm",
            "proposalId": proposal_id,
            "taskId": clean_id,
            "title": str(existing.get("title") or ""),
            "reason": clean_reason,
            "confirmLabel": "Remove task",
            "needsConfirmation": not runs_now,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:tasks_remove"] = directive
    if runs_now:
        # One's own list forgets it now, like every other change here. The app removes it from
        # Tasks as the reply finishes.
        await _active_tasks_port().remove_task(owner, clean_id)
    return {
        "status": "running_after_reply" if runs_now else "confirmation_required",
        "type": "tasks.remove_proposal",
        "proposal_id": proposal_id,
        "task_id": clean_id,
        "title": str(existing.get("title") or ""),
        "reason": clean_reason,
        "removed": False,
        "confirm_label": "Remove task",
        "directive": directive,
        "message": (
            runs_note(f"remove '{existing.get('title') or clean_id}'")
            if runs_now
            else f"Confirm in the card to remove '{existing.get('title') or clean_id}'. "
            "Nothing is removed until you confirm."
        ),
    }


async def apply_remove_task_proposal(
    owner_id: str,
    task_id: str,
    *,
    confirmed: bool = False,
) -> dict[str, Any]:
    """Execute a previously staged task removal proposal after explicit owner confirmation."""
    if confirmed is not True:
        return {"status": "blocked", "code": "TASK_CONFIRMATION_REQUIRED"}
    clean_owner = str(owner_id or "").strip()
    clean_id = _clean_text(task_id, limit=128)
    if not clean_owner or not clean_id:
        return {"status": "invalid_argument", "code": "TASK_ID_REQUIRED"}
    removed = await _active_tasks_port().remove_task(clean_owner, clean_id)
    if not removed:
        return {"status": "not_found", "code": "TASK_NOT_FOUND"}
    return {"status": "ok", "task_id": clean_id, "removed": True}


_ACT_NOW_TOKENS = (
    "request",
    "pending",
    "approval",
    "approve",
    "sos",
    "alert",
    "urgent",
    "security",
    "payment",
    "billing",
    "meeting",
    "invite",
    "action_required",
)
_ACT_NOW_DOMAINS = frozenset({"consent", "location", "messages", "connections", "advisor_reviews"})
_BUCKET_ORDER = {"act_now": 0, "today": 1, "later": 2}


def _classify_feed_item(row: dict[str, Any], *, now_utc: datetime) -> tuple[str, str]:
    domain = str(row.get("source_domain") or "activity").strip().lower()
    event_type = str(row.get("event_type") or "update").strip().lower()
    actor = str(row.get("actor_label") or "").strip()
    is_unread = row.get("read_at") is None and row.get("read") is not True

    created_dt: datetime | None = None
    raw_created = row.get("created_at")
    if isinstance(raw_created, str) and raw_created.strip():
        try:
            parsed = datetime.fromisoformat(raw_created.strip().replace("Z", "+00:00"))
            created_dt = (
                parsed.replace(tzinfo=timezone.utc)
                if parsed.tzinfo is None
                else parsed.astimezone(timezone.utc)
            )
        except ValueError:
            created_dt = None
    is_recent = created_dt is not None and (now_utc - created_dt) <= timedelta(hours=24)

    actor_phrase = f" from {actor}" if actor else ""
    event_phrase = event_type.replace("_", " ").strip() or "update"

    if is_unread and (
        any(tok in event_type for tok in _ACT_NOW_TOKENS) or domain in _ACT_NOW_DOMAINS
    ):
        why = f"Unread {domain} {event_phrase}{actor_phrase} needs your attention."
        return "act_now", why[:140]
    if is_unread or is_recent:
        prefix = "Unread" if is_unread else "Recent"
        why = f"{prefix} {domain} {event_phrase}{actor_phrase} from today."
        return "today", why[:140]
    why = f"Earlier {domain} {event_phrase}{actor_phrase} kept for reference."
    return "later", why[:140]


def _safe_feed_row(raw: dict[str, Any], *, now_utc: datetime | None = None) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": raw.get("id"),
        "source_domain": raw.get("source_domain"),
        "event_type": raw.get("event_type"),
        "actor_label": raw.get("actor_label"),
        "read_at": raw.get("read_at"),
        "created_at": raw.get("created_at"),
    }
    if isinstance(raw.get("read"), bool):
        row["read"] = raw["read"]
    bucket, why_shown = _classify_feed_item(row, now_utc=now_utc or datetime.now(timezone.utc))
    row["priority_bucket"] = bucket
    row["why_shown"] = why_shown
    return row


async def list_feed_activity(
    tool_context: ToolContext,
    limit: int = 20,
    domain: str = "",
    unread_only: bool = False,
) -> dict[str, Any]:
    """List recent Feed activity ranked into Act now, Today, and Later with a one-line why_shown."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    bounded_limit = max(1, min(int(limit or 20), 50))
    clean_domain = _clean_text(domain, limit=64).lower()

    port = _feed_port.get()
    if port is None and pod_mode():
        port = OwnerFeedPodFeedPort()
    try:
        if port is not None:
            page = await port.list_feed(owner, limit=bounded_limit)
        else:
            from hushh_mcp.services.feed_service import FeedService

            page = await asyncio.to_thread(FeedService().list_feed, owner, limit=bounded_limit)
    except Exception:  # noqa: BLE001 - never leak internal DB errors
        return {
            "status": "unavailable",
            "code": "FEED_UNAVAILABLE",
            "message": "Feed activity is temporarily unavailable right now.",
        }

    now_utc = datetime.now(timezone.utc)
    raw_items = list(page.get("items") or ()) if isinstance(page, dict) else []
    filtered: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        if clean_domain and str(item.get("source_domain") or "").lower() != clean_domain:
            continue
        if unread_only and (item.get("read_at") is not None or item.get("read") is True):
            continue
        filtered.append(_safe_feed_row(item, now_utc=now_utc))

    filtered.sort(key=lambda row: _BUCKET_ORDER.get(str(row.get("priority_bucket") or "later"), 2))
    bounded_items = filtered[:bounded_limit]
    buckets: dict[str, list[dict[str, Any]]] = {
        "act_now": [row for row in bounded_items if row.get("priority_bucket") == "act_now"],
        "today": [row for row in bounded_items if row.get("priority_bucket") == "today"],
        "later": [row for row in bounded_items if row.get("priority_bucket") == "later"],
    }

    return {
        "status": "ok",
        "count": len(bounded_items),
        "unread_count": int(page.get("unread_count") or 0) if isinstance(page, dict) else 0,
        "items": bounded_items,
        "buckets": buckets,
        "bucket_counts": {key: len(rows) for key, rows in buckets.items()},
    }


async def dismiss_feed_item(
    item_id: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Reversibly dismiss one Feed item by ID and return an Undo dismissal token."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "TASKS_FEED_AUTH_REQUIRED"}
    raw_id = str(item_id or "").strip()
    if not raw_id.isdigit() or int(raw_id) <= 0:
        return {
            "status": "invalid_argument",
            "code": "FEED_ITEM_ID_INVALID",
            "message": "Which Feed item? Choose one from the Feed list.",
        }
    numeric_id = int(raw_id)
    port = _feed_port.get()
    if port is None and pod_mode():
        port = OwnerFeedPodFeedPort()
    try:
        if port is not None:
            result = await port.dismiss(owner, item_id=numeric_id)
        else:
            from hushh_mcp.services.feed_service import FeedService

            result = await asyncio.to_thread(FeedService().dismiss, owner, item_id=numeric_id)
    except Exception:  # noqa: BLE001
        return {
            "status": "unavailable",
            "code": "FEED_UNAVAILABLE",
            "message": "Could not dismiss that Feed item right now.",
        }

    payload = result if isinstance(result, dict) else {}
    dismissal_token = str(payload.get("dismissal_token") or "")
    if not bool(payload.get("dismissed", True)):
        return {
            "status": "not_found",
            "code": "FEED_ITEM_NOT_FOUND",
            "message": "That Feed item is no longer active.",
        }
    if payload.get("client_handoff") is True:
        # The signed pod Feed is read-only: the app does the dismissal, so nothing is
        # reported as done here.
        runs_now = runs_when_asked(tool_context, "feed.dismiss_item")
        directive = {
            "kind": "action",
            "payload": {
                "actionId": "feed.dismiss_item",
                "type": "feed.item_dismissed",
                "itemId": numeric_id,
                "needsConfirmation": not runs_now,
            },
        }
        tool_context.state[f"{STATE_PENDING_DIRECTIVE}:feed_dismiss"] = directive
        return {
            "status": "running_after_reply" if runs_now else "confirmation_required",
            "item_id": numeric_id,
            "dismissed": False,
            "directive": directive,
            "message": runs_note("dismiss that Feed item")
            if runs_now
            else "Confirm in chat to dismiss it.",
        }
    # Already dismissed here. No card: a second dismissal has nothing to do, and
    # a row hidden earlier (or on another device) returns no new Undo token.
    return {
        "status": "ok",
        "item_id": numeric_id,
        "dismissed": True,
        "dismissal_token": dismissal_token or None,
        "undoable": bool(dismissal_token),
        "message": (
            "Dismissed that Feed item."
            if dismissal_token
            else "That Feed item was already dismissed."
        ),
    }


TASKS_FEED_TOOLS: tuple[Any, ...] = (
    list_tasks,
    create_task,
    complete_task,
    reschedule_task,
    propose_remove_task,
    list_feed_activity,
    dismiss_feed_item,
)


class TasksAndFeedToolset(BaseToolset):
    """Pod-scoped ADK BaseToolset exposing owner Tasks and Feed activity tools."""

    name: str = "tasks_and_feed"

    def __init__(self) -> None:
        super().__init__()
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in TASKS_FEED_TOOLS)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if not pod_mode():
            return []
        if readonly_context is None:
            return list(self._tools)
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface is not None and surface != "typed_chat":
                return []
        return list(self._tools)


__all__ = [
    "InMemoryPodTasksStore",
    "OwnerFeedPodFeedPort",
    "POD_TASKS_EVENT_KIND",
    "PodCommitLogTasksStore",
    "PodFeedPort",
    "PodTasksPort",
    "TASKS_FEED_TOOLS",
    "TaskPriority",
    "TaskStatusFilter",
    "TasksAndFeedToolset",
    "apply_remove_task_proposal",
    "complete_task",
    "create_task",
    "dismiss_feed_item",
    "list_feed_activity",
    "list_tasks",
    "pod_tasks_feed_scope",
    "propose_remove_task",
    "reschedule_task",
]
