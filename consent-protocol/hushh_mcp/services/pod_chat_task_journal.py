"""Owner-key sealed chat tasks in the existing Private Pod commit log."""

from __future__ import annotations

import asyncio
import os
import time
from typing import TYPE_CHECKING, Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

if TYPE_CHECKING:
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext

from hushh_mcp.services.chat_key import ChatCipher, chat_aad
from hushh_mcp.services.pod_commit_log import PodLogConflict

KIND = "pod_chat_task_v1"
ChatId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.:-]{1,256}$")]
RequestText = Annotated[str, StringConstraints(min_length=1, max_length=2000, pattern=r"\S")]
Scope = Literal["read_chat", "save_note", "create_task"]


def enabled() -> bool:
    default = "1" if os.getenv("HUSHH_DEPLOY_ENV") in {"dev", "development", "local"} else "0"
    return os.getenv("ONE_CHAT_TASKS_ENABLED", default).lower() in {"1", "true"}


def now_ms() -> int:
    return int(time.time() * 1000)


class Busy(Exception):
    pass


class Refused(Exception):
    pass


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: ChatId


class Propose(Command):
    operation: Literal["propose"]
    task_id: UUID
    child_conversation_id: ChatId | None = None
    child_title: str | None = Field(default=None, max_length=160, min_length=1)

    request: RequestText
    scope: Scope = "read_chat"

    @field_validator("child_title")
    @classmethod
    def clean_title(cls, title: str | None) -> str | None:
        if title is not None:
            if not title.strip() or not title.isprintable():
                raise ValueError("Provide a single-line chat title.")
            return title.strip()
        return None


class Status(Command):
    operation: Literal["status"]
    task_id: UUID | None = None


class Revision(Command):
    task_id: UUID
    revision: int = Field(ge=1, strict=True)


class Control(Revision):
    operation: Literal["cancel", "reconcile"]


class Steer(Revision):
    operation: Literal["steer"]
    request: RequestText


class Confirm(Revision):
    operation: Literal["confirm"]
    runtimeCredential: str | None = Field(None, max_length=12000, repr=False, exclude=True)
    runtimeCredentialTransport: Literal["developer_api", "vertex_api_key"] = "developer_api"
    vertexProject: str | None = Field(None, max_length=64)
    vertexLocation: str | None = Field(None, max_length=64)


class Approve(Revision):
    operation: Literal["approve"]
    proposal_id: str = Field(pattern="^gchat_[A-Za-z0-9_-]{32}$")


class Review(BaseModel):
    proposal_id: str
    note: RequestText


class Task(Propose):
    owner_id: str
    pod_id: str
    child_conversation_id: ChatId
    new_chat: bool
    revision: int = 1
    attempt: int = 0
    expires_at_ms: int
    lease_until_ms: int = 0
    # Older workers could append without comparing the approval's log head.
    fenced_create: bool = False
    state: Literal[
        "proposed",
        "running",
        "completed",
        "failed",
        "unknown",
        "expired",
        "cancelled",
        "pending_review",
        "saving",
    ] = "proposed"
    result: str | None = None
    effect_id: str | None = None
    verified: bool = False
    source_message_ids: list[ChatId] = Field(default_factory=list)
    pending_review: Review | None = None

    def proposal_identity(self) -> tuple:
        return (
            self.request,
            self.scope,
            self.child_conversation_id,
            self.new_chat,
            self.child_title,
        )

    def public(self) -> dict:
        return self.model_dump(
            mode="json",
            exclude={"operation", "owner_id", "pod_id", "lease_until_ms", "fenced_create"},
        )

    def current(self) -> Task:
        now = now_ms()
        if self.state in {"running", "saving"} and self.lease_until_ms <= now:
            return self.model_copy(update={"state": "unknown"})
        if self.state in {"proposed", "pending_review"} and self.expires_at_ms <= now:
            return self.model_copy(update={"state": "expired", "pending_review": None})
        return self


class ChatTaskProjection:
    """Share verified ciphertext tails across polls under the session projection's lifetime."""

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        # Shared by authenticated sessions for this Pod incarnation. Controls and
        # status reads must remain available while all model slots are busy.
        self.active: dict[tuple[str, UUID], tuple[int, asyncio.Task]] = {}
        try:
            self.capacity = max(0, int(os.environ.get("ONE_CHAT_TASKS_MAX_ACTIVE", "2")))
        except ValueError:
            # Invalid admission settings must not disable status or cancellation.
            self.capacity = 0
        self.cursor = None
        self.latest: dict[str, dict[UUID, dict]] = {}

    async def dispatch(self, task: Task, run):
        key = (task.conversation_id, task.task_id)
        # There is no suspension between admission and recording the new child.
        if key in self.active or len(self.active) >= self.capacity:
            raise Busy()
        child = asyncio.create_task(run())
        self.active[key] = (task.revision + 1, child)
        try:
            return await child
        except asyncio.CancelledError:
            parent = asyncio.current_task()
            if parent is not None and parent.cancelling():
                raise
            raise Refused() from None
        finally:
            self.active.pop(key, None)

    def interrupt(self, previous: Task) -> None:
        active = self.active.get((previous.conversation_id, previous.task_id))
        if active and active[0] == previous.revision:
            active[1].cancel()

    async def snapshot(self, log, conversation_id: str) -> tuple[dict[UUID, dict], int]:
        async with self.lock:
            delta: dict[str, dict[UUID, dict]] = {}

            def collect(row):
                if row["kind"] == KIND:
                    data = row["payload"]
                    delta.setdefault(data["conversation_id"], {}).setdefault(
                        UUID(data["task_id"]), data
                    )

            cursor = await log.fold_since(self.cursor, collect)
            for chat, updates in delta.items():
                old = self.latest.get(chat, {})
                self.latest[chat] = {
                    **updates,
                    **{k: v for k, v in old.items() if k not in updates},
                }
            self.cursor = cursor
            return self.latest.get(conversation_id, {}), cursor.seq if cursor else 0


class Journal:
    def __init__(self, owner: PodChatContext, conversation_id: str):
        self.owner = owner
        self.conversation_id = conversation_id
        self.cipher = ChatCipher()

    def aad(self, key: str) -> str:
        return chat_aad(
            KIND, self.conversation_id, f"{self.owner.hushh_id}:{self.owner.owner}:{key}"
        )

    def seal(self, text: str, key: str) -> dict:
        sealed = self.cipher.seal(text, owner_id=self.owner.owner, aad=self.aad(key))
        return {f"task_{k}": v for k, v in sealed.model_dump().items()}

    def open(self, row: dict, key: str) -> str:
        return self.cipher.open(row, "task", owner_id=self.owner.owner, aad=self.aad(key))

    async def snapshot(self, *, task_id: UUID | None = None) -> tuple[dict[UUID, Task], int]:
        await self.owner.require_access()
        rows, seq = await self.owner.projection.chat_tasks.snapshot(
            self.owner.log, self.conversation_id
        )
        if task_id is not None:
            rows = {task_id: rows[task_id]} if task_id in rows else {}
        tasks = {}
        for key, data in rows.items():
            t = Task.model_validate_json(self.open(data, str(key)))
            if (t.owner_id, t.pod_id, t.task_id, t.conversation_id) != (
                self.owner.owner,
                self.owner.hushh_id,
                key,
                self.conversation_id,
            ):
                raise Refused()
            tasks[key] = t.current()
        return tasks, seq

    async def put(
        self, task: Task, previous: Task | None = None, *, observed_seq: int | None = None
    ) -> Task:
        for _ in range(4):
            tasks, seq = await self.snapshot()
            # Absence is evidence only at the exact head the recovery read.
            # Never rebase a negative finding over a competing task creation.
            if observed_seq is not None and seq != observed_seq:
                raise Refused()
            held = tasks.get(task.task_id)
            if held != previous:
                if (
                    previous is None
                    and held
                    and held.proposal_identity() == task.proposal_identity()
                ):
                    return held
                raise Refused()
            key = str(task.task_id)
            payload = dict(
                task_id=key,
                conversation_id=task.conversation_id,
                **self.seal(
                    task.model_dump_json(exclude=None if task.fenced_create else {"fenced_create"}),
                    key,
                ),
            )
            await self.owner.require_access()
            try:
                await self.owner.log.append(KIND, payload, expected_seq=seq)
                return task
            except PodLogConflict:
                continue
        raise Refused()

    async def advance(self, task: Task, **changes) -> Task:
        return await self.put(
            task.model_copy(update=dict(revision=task.revision + 1, **changes)), task
        )
