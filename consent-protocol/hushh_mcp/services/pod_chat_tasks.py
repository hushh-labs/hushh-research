"""Owner controls, execution fencing and reconciliation for typed Pod chat tasks."""

from __future__ import annotations

from uuid import uuid4

from google.adk.events import Event

from hushh_mcp.one_adk.chat_task import run_chat_task
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.one_adk.pod_chat_inspection import _excerpts
from hushh_mcp.one_adk.pod_chat_tools import _ONE_APP_NAME, _visible_chat_rows
from hushh_mcp.one_adk.tasks_feed_tools import (
    POD_TASKS_EVENT_KIND,
    PodCommitLogTasksStore,
    _clean_text,
    reviewed_task_id,
)
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
from hushh_mcp.services.pod_chat_task_journal import (
    Approve,
    Command,
    Confirm,
    Journal,
    Propose,
    Refused,
    Review,
    Revision,
    Status,
    Steer,
    Task,
    enabled,
    now_ms,
)
from hushh_mcp.services.pod_fold_checkpoint import fold_matching
from hushh_mcp.services.pod_memory_document import current_deletion_fence
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT


def owner_model(command: Confirm):
    from api.routes.one.pod_turn import PodTurnRequest, _resolve_model, _resolve_owner_target
    from hushh_mcp.one_adk.text_runtime import _runtime_model

    options = PodTurnRequest(
        message="Chat task",
        runtimeCredential=command.runtimeCredential,
        runtimeCredentialTransport=command.runtimeCredentialTransport,
        vertexProject=command.vertexProject,
        vertexLocation=command.vertexLocation,
    )
    options, (provider, model, mode) = _resolve_owner_target(options, *_resolve_model(options))
    return _runtime_model(
        runtime_model=model,
        runtime_mode=mode,
        runtime_provider=provider,
        runtime_credential=options.runtime_credential,
        runtime_credential_transport=options.runtime_credential_transport,
        runtime_vertex_project=options.vertex_project,
        runtime_vertex_location=options.vertex_location,
    )


class _ReviewedCreateLog:
    """Keep the existing personal-task writer, but fence its one approved append."""

    def __init__(self, journal: Journal, approval: Task):
        self.journal = journal
        self.approval = approval
        self.require_open = journal.owner.log.require_open
        self.fold_since = journal.owner.log.fold_since

    async def append(self, kind: str, payload: dict):
        task = self.approval
        review = task.pending_review
        row = payload.get("task") or {}
        if (
            kind != POD_TASKS_EVENT_KIND
            or payload.get("op") != "create"
            or task.scope != "create_task"
            or task.state != "saving"
            or not review
            or payload.get("owner_id") != task.owner_id
            or payload.get("task_id") != reviewed_task_id(review.proposal_id)
            or row.get("task_id") != payload["task_id"]
            or row.get("title") != review.note
            or row.get("priority") != "normal"
            or row.get("due_at") is not None
            or row.get("notes") != ""
        ):
            raise Refused()
        latest, seq = await self.journal.snapshot()
        await self.journal.owner.require_access()
        if (
            not enabled()
            or latest.get(task.task_id) != task
            or now_ms() >= min(task.lease_until_ms, task.expires_at_ms)
        ):
            raise Refused()
        return await self.journal.owner.log.append(kind, payload, expected_seq=seq)


class ChatTasks:
    def __init__(self, owner: PodChatContext, conversation_id: str):
        self.owner = owner
        self.log = Journal(owner, conversation_id)
        self.personal = PodCommitLogTasksStore(owner.log, owner.require_access)
        self.proposals = PodActionProposalStore(
            log_resolver=lambda: owner.log, hushh_id=owner.hushh_id
        )

    async def session(self, chat: str, *, create_for: Task | None = None):
        keys = dict(app_name=_ONE_APP_NAME, user_id=self.owner.owner, session_id=chat)
        session = await self.owner.sessions.get_session(**keys)
        if session is None and create_for:
            await self.owner.sessions.create_session(
                **keys,
                state={
                    "hussh:thread_title": create_for.child_title or "Chat task",
                    "hussh:chat_task_id": str(create_for.task_id),
                },
            )
            session = await self.owner.sessions.get_session(**keys)
            if not session or session.state.get("hussh:thread_title") != (
                create_for.child_title or "Chat task"
            ):
                raise Refused()
        if not session or (session.app_name, session.user_id, session.id) != (
            _ONE_APP_NAME,
            self.owner.owner,
            chat,
        ):
            raise Refused()
        if create_for and session.state.get("hussh:chat_task_id") != str(create_for.task_id):
            raise Refused()
        return session

    async def propose(self, command: Propose) -> Task:
        if (
            command.conversation_id != self.log.conversation_id
            or SCOPE_POD_ACT not in self.owner.claims.get("scopes", ())
            or not enabled()
            or command.child_conversation_id == command.conversation_id
            or (command.child_conversation_id and command.child_title is not None)
        ):
            raise Refused()
        existing = None
        if command.child_conversation_id:
            await self.session(command.child_conversation_id)
        else:
            tasks, _ = await self.log.snapshot()
            existing = tasks.get(command.task_id)
            if existing and not existing.new_chat:
                raise Refused()
        child = command.child_conversation_id or (
            existing.child_conversation_id if existing else str(uuid4())
        )
        return await self.log.put(
            Task(
                **command.model_dump(exclude={"child_conversation_id"}),
                owner_id=self.owner.owner,
                pod_id=self.owner.hushh_id,
                child_conversation_id=child,
                new_chat=command.child_conversation_id is None,
                expires_at_ms=now_ms() + 600000,
            )
        )

    async def check(self, task: Task):
        latest, _ = await self.log.snapshot()
        if not enabled() or latest.get(task.task_id) != task or now_ms() >= task.expires_at_ms:
            raise Refused()
        await self.session(task.conversation_id)
        child = await self.session(task.child_conversation_id)
        await self.owner.require_access()
        if task.state == "pending_review":
            sources = task.source_message_ids
            if task.new_chat:
                if sources:
                    raise Refused()
            else:
                if not 1 <= len(sources) <= 6 or len(set(sources)) != len(sources):
                    raise Refused()
                # Further turns may have pushed reviewed messages out of the excerpt window.
                fence = await current_deletion_fence(self.owner.owner)
                visible = [row["id"] for row in _visible_chat_rows(child, child.events, fence)]
                if any(visible.count(mid) != 1 for mid in sources):
                    raise Refused()

    async def run(self, task: Task, command: Confirm) -> Task:
        if task.state != "proposed" or not enabled():
            raise Refused()
        model = owner_model(command)
        fence = None if task.new_chat else await current_deletion_fence(self.owner.owner)
        if fence is not None and fence.unreadable:
            raise Refused()  # Before the task starts, so the owner can confirm it again.
        task = await self.log.advance(
            task,
            state="running",
            attempt=task.attempt + 1,
            lease_until_ms=min(task.expires_at_ms, now_ms() + 75000),
        )
        try:
            child = await self.session(
                task.child_conversation_id, create_for=task if task.new_chat else None
            )
            await self.check(task)
            # New chats grant instructions only, even after independently added turns.
            excerpts = (
                {"messages": [], "truncated": False} if task.new_chat else _excerpts(child, fence)
            )
            if not task.new_chat and not excerpts["messages"]:
                return await self.log.advance(task, state="failed")
            answer = await run_chat_task(
                owner_id=task.owner_id,
                model=model,
                request=task.request,
                excerpts=excerpts,
                scope=task.scope,
                check=lambda: self.check(task),
            )
            await self.check(task)
            if answer.outcome == "unsupported":
                return await self.log.advance(task, state="failed", result=answer.text)
            if task.scope in {"save_note", "create_task"}:
                if (
                    task.scope == "create_task"
                    and _clean_text(answer.text, limit=200) != answer.text
                ):
                    return await self.log.advance(task, state="failed")
                binding = self.binding(task)
                sealed = self.log.seal(answer.text, binding)
                issued = await self.proposals.issue(
                    kind="chat_task",
                    owner_id=task.owner_id,
                    payload={"binding": binding, "scope": task.scope, **sealed},
                    ttl_s=max(1, (task.expires_at_ms - now_ms()) // 1000),
                )
                return await self.log.advance(
                    task,
                    state="pending_review",
                    expires_at_ms=min(task.expires_at_ms, issued["expires_at_ms"]),
                    pending_review=Review(proposal_id=issued["proposal_id"], note=answer.text),
                    source_message_ids=answer.source_message_ids,
                )
            return await self.log.advance(
                task,
                state="completed",
                verified=True,
                result=answer.text,
                source_message_ids=answer.source_message_ids,
            )
        except Refused:
            raise
        except Exception:
            return await self.log.advance(task, state="failed")

    @staticmethod
    def binding(task: Task) -> str:
        return f"{task.task_id}:{task.child_conversation_id}:{task.attempt}:{task.scope}"

    async def save(self, task: Task, command: Approve) -> Task:
        review = task.pending_review
        if (
            task.state != "pending_review"
            or SCOPE_POD_ACT not in self.owner.claims["scopes"]
            or task.scope not in {"create_task", "save_note"}
            or not review
            or command.proposal_id != review.proposal_id
        ):
            raise Refused()
        await self.check(task)
        binding = self.binding(task)
        args = dict(owner_id=task.owner_id, proposal_id=review.proposal_id, kind="chat_task")
        payload = await self.proposals.peek(**args)
        if (
            not payload
            or payload["binding"] != binding
            or payload["scope"] != task.scope
            or self.log.open(payload, binding) != review.note
        ):
            raise Refused()
        task = await self.log.advance(
            task,
            state="saving",
            lease_until_ms=now_ms() + 30000,
            fenced_create=task.scope == "create_task",
        )
        await self.check(task)
        try:
            if task.scope == "save_note":
                await self.proposals.save_checkpoint_note(**args, occurrence_id=binding)
            elif await self.proposals.claim(**args) == payload:
                await self.check(task)
                writer = PodCommitLogTasksStore(
                    _ReviewedCreateLog(self.log, task), self.owner.require_access
                )
                await writer.create_task(
                    task.owner_id, title=review.note, reviewed_proposal_id=review.proposal_id
                )

            return await self.verify(task)
        except Exception:
            return await self.log.advance(task, state="unknown")

    async def _resolve_missing_create(self, task: Task, effect_id: str) -> Task:
        # A removed task also disappears from get_task(). Only a verified, complete
        # history with no record for this identity can prove it never landed.
        review = task.pending_review
        if not task.fenced_create or not review:
            return task
        # Always from record 1, never from a checkpoint: the to-do checkpoint holds only
        # surviving tasks, so a created-then-removed task would look like it never landed.
        records, cursor = await fold_matching(self.owner.log, None, {POD_TASKS_EVENT_KIND})
        if not cursor or any(
            record["payload"].get("owner_id") == task.owner_id
            and record["payload"].get("task_id") == effect_id
            for record in records
        ):
            return task
        failed = task.model_copy(
            update=dict(
                state="failed", revision=task.revision + 1, pending_review=None, fenced_create=False
            )
        )
        await self.log.put(failed, task, observed_seq=cursor.seq)
        await self.proposals.settle(proposal_id=review.proposal_id, status="failed")
        return failed

    async def verify(self, task: Task) -> Task:
        review = task.pending_review
        if not review:
            return await self.log.advance(task, state="failed")
        binding = self.binding(task)
        observed_seq = None
        effect_id = review.proposal_id
        if task.scope == "create_task":
            effect_id = reviewed_task_id(review.proposal_id)
            # A removal after readback must invalidate the completion write.
            _, observed_seq = await self.log.snapshot()
            row = await self.personal.get_task(task.owner_id, effect_id)
            if row is None and task.state == "unknown":
                return await self._resolve_missing_create(task, effect_id)
            verified = row and row["task_id"] == effect_id and row["title"] == review.note
        elif task.scope == "save_note":
            saved = await self.proposals.saved_chat_note(
                owner_id=task.owner_id, binding=binding, proposal_id=review.proposal_id
            )
            verified = saved and self.log.open(saved, binding) == review.note
        else:
            raise Refused()
        if not verified:
            return (
                task if task.state == "unknown" else await self.log.advance(task, state="unknown")
            )
        completed = task.model_copy(
            update=dict(
                revision=task.revision + 1,
                state="completed",
                verified=True,
                effect_id=effect_id,
                fenced_create=False,
                result=review.note,
                pending_review=None,
            )
        )
        await self.log.put(completed, task, observed_seq=observed_seq)
        if task.scope == "create_task":
            await self.proposals.settle(proposal_id=review.proposal_id, status="executed")
        return completed

    async def receipts(self, task: Task):
        if task.state not in {"completed", "failed", "cancelled"} or not task.attempt:
            return
        identity = f"task-{task.task_id}-{task.revision}"
        metadata = task.public()
        if task.child_title is None:
            # Older receipts omitted the optional title.
            metadata.pop("child_title", None)
        for chat in (task.conversation_id, task.child_conversation_id):
            await self.owner.require_access()
            event = Event(
                author="one",
                invocation_id=identity,
                id=identity,
                custom_metadata={"chat_task": metadata},
            )
            child = chat == task.child_conversation_id
            saved = await self.owner.sessions.append_event_once(
                app_name=_ONE_APP_NAME,
                user_id=task.owner_id,
                session_id=chat,
                event=event,
                skip_missing=child,
                expected_chat_task_id=str(task.task_id) if child and task.new_chat else None,
            )
            if child and saved is None:
                # A stop can win before creation, or the owner can delete the
                # target. The mandatory parent receipt remains authoritative.
                continue
            if saved.custom_metadata != event.custom_metadata or saved.content is not None:
                raise Refused()

    async def execute(self, command: Command) -> list[Task]:
        if command.conversation_id != self.log.conversation_id:
            raise Refused()
        await self.owner.require_access()
        await self.session(command.conversation_id)
        if isinstance(command, Propose):
            return [await self.propose(command)]
        if isinstance(command, Status) and command.task_id is not None:
            rows, _ = await self.log.snapshot(task_id=command.task_id)
            if command.task_id not in rows:
                raise Refused()
            return [rows[command.task_id]]
        tasks, _ = await self.log.snapshot()
        if isinstance(command, Status):
            closed = {"completed", "cancelled", "expired", "failed"}
            active = [task for task in tasks.values() if task.state not in closed]
            recent = [task for task in tasks.values() if task.state in closed]
            return active + recent[:50]
        if not isinstance(command, Revision):
            raise Refused()
        task = tasks.get(command.task_id)
        if not task or task.revision != command.revision:
            raise Refused()
        previous = task
        if isinstance(command, Confirm):
            task = await self.owner.projection.chat_tasks.dispatch(
                task, lambda: self.run(task, command)
            )
        elif isinstance(command, Approve):
            task = await self.save(task, command)
        elif command.operation == "reconcile":
            if task.state == "unknown":
                task = await self.verify(task)
        elif task.state not in {"proposed", "running", "pending_review"}:
            raise Refused()
        elif isinstance(command, Steer):
            task = await self.log.advance(
                task,
                state="proposed",
                request=command.request,
                pending_review=None,
                source_message_ids=[],
            )
        else:
            task = await self.log.advance(task, state="cancelled", pending_review=None)
        if previous.state == "running" and command.operation in {"cancel", "steer"}:
            # The encrypted revision fence must win before local cancellation.
            self.owner.projection.chat_tasks.interrupt(previous)
        await self.receipts(task)
        return [task]
