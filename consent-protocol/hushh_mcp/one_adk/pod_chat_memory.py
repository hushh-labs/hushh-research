"""Adapt Firebase-keyed chat to the existing single-owner pod memory authority."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from google.adk.memory.base_memory_service import BaseMemoryService

logger = logging.getLogger(__name__)
_memory_replay: tuple[Any, Any] | None = None
_WIKI_HYGIENE_MIN_INTERVAL_SECONDS = 300.0
_LAST_WIKI_HYGIENE_AT: dict[str, float] = {}
_CATCH_UP_REVIEW_TASK_TIMEOUT_SECONDS = 45.0
_BACKGROUND_REVIEW_TASKS: set[asyncio.Task[Any]] = set()
_ACTIVE_OWNER_REVIEW_TASKS: dict[str, asyncio.Task[Any]] = {}


async def cancel_pending_catch_up_reviews() -> int:
    """Cancel and drain any in-flight background memory catch-up tasks cleanly."""
    pending = [task for task in tuple(_BACKGROUND_REVIEW_TASKS) if not task.done()]
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    _BACKGROUND_REVIEW_TASKS.clear()
    _ACTIVE_OWNER_REVIEW_TASKS.clear()
    return len(pending)


class PodChatMemory(BaseMemoryService):
    def __init__(self, context: Any, service: Any, *, wiki_library: Any = None) -> None:
        self.context, self.service = context, service
        self.wiki_library = wiki_library
        self._prior_event_ids: set[str] = set()
        self._catch_up_task: asyncio.Task[Any] | None = None

    def _schedule_catch_up_memory_review(
        self,
        *,
        model: Any,
        provider: str,
        model_id: str,
    ) -> asyncio.Task[Any] | None:
        """Schedule bounded fire-and-forget memory catch-up off the pre-turn critical path."""
        if self.service is None:
            return None
        pending = getattr(self.service, "unreviewed_count", None)
        if callable(pending):
            try:
                if int(pending()) <= 0:
                    return None
            except Exception:  # noqa: BLE001 - fall through safely
                pass

        owner_key = str(getattr(self.context, "hushh_id", "") or getattr(self.context, "owner", ""))
        existing = _ACTIVE_OWNER_REVIEW_TASKS.get(owner_key)
        if existing is not None and not existing.done():
            self._catch_up_task = existing
            return existing

        from api.routes.one.pod_memory import review_policy_for_session
        from hushh_mcp.one_adk.text_runtime import _catch_up_memory_review

        review_policy = review_policy_for_session(getattr(self.context, "claims", None))

        async def _run_catch_up() -> None:
            try:
                await self.context.require_access()
                await asyncio.wait_for(
                    _catch_up_memory_review(
                        memory_service=self.service,
                        model=model,
                        runtime_provider=provider,
                        runtime_model=model_id,
                        session_owner_id=self.context.hushh_id,
                        review_policy=review_policy,
                    ),
                    timeout=_CATCH_UP_REVIEW_TASK_TIMEOUT_SECONDS,
                )
            except asyncio.CancelledError:
                raise
            except TimeoutError:
                logger.warning(
                    "pod_chat.catch_up_review_timeout owner=%s timeout_s=%.1f",
                    owner_key,
                    _CATCH_UP_REVIEW_TASK_TIMEOUT_SECONDS,
                )
            except Exception as exc:  # noqa: BLE001 - background review must never disrupt turns
                logger.warning(
                    "pod_chat.catch_up_review_failed owner=%s kind=%s",
                    owner_key,
                    type(exc).__name__,
                )

        task = asyncio.create_task(_run_catch_up(), name=f"pod_catch_up_review:{owner_key}")
        _BACKGROUND_REVIEW_TASKS.add(task)
        _ACTIVE_OWNER_REVIEW_TASKS[owner_key] = task
        self._catch_up_task = task

        def _cleanup(done_task: asyncio.Task[Any]) -> None:
            _BACKGROUND_REVIEW_TASKS.discard(done_task)
            if _ACTIVE_OWNER_REVIEW_TASKS.get(owner_key) is done_task:
                _ACTIVE_OWNER_REVIEW_TASKS.pop(owner_key, None)
            if done_task.cancelled():
                return
            exc = done_task.exception()
            if exc is not None:
                logger.warning(
                    "pod_chat.catch_up_review_unhandled owner=%s kind=%s",
                    owner_key,
                    type(exc).__name__,
                )

        task.add_done_callback(_cleanup)
        return task

    async def cancel_catch_up(self) -> None:
        """Cancel this instance's background memory catch-up task if still running."""
        task = self._catch_up_task
        if task is None or task.done():
            return
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    async def search_memory(self, *, app_name: str, user_id: str, query: str):
        if user_id != self.context.owner:
            raise PermissionError("Pod memory owner mismatch.")
        await self.context.require_access()
        if self.service is None:
            from google.adk.memory.base_memory_service import SearchMemoryResponse

            return SearchMemoryResponse(memories=[])
        result = await self.service.search_memory(
            app_name=app_name, user_id=self.context.hushh_id, query=query
        )
        await self.context.require_access()
        return result

    async def _add_session_to_memory_with_status(self, session) -> bool:
        if session.user_id != self.context.owner:
            raise PermissionError("Pod memory owner mismatch.")
        if self.service is None:
            return False
        from hushh_mcp.one_adk.account_context_contract import (
            PRIVATE_ACCOUNT_ANSWER,
            account_private_invocations,
        )
        from hushh_mcp.one_adk.consent_redaction import tagged_bundles
        from hushh_mcp.one_adk.portfolio_context_contract import (
            PRIVATE_PORTFOLIO_ANSWER,
            portfolio_private_invocations,
        )

        await self.context.require_access()
        # Consent-derived turns remain in grant-aware conversation recovery;
        # ordinary durable memory loses that lineage and must not ingest them.
        tagged = {
            invocation for ids in tagged_bundles(session.state).values() for invocation in ids
        }
        tagged |= account_private_invocations(session.state, session.events)
        tagged |= portfolio_private_invocations(session.state, session.events)
        events = [
            event
            for event in session.events
            if event.invocation_id not in tagged
            and (not tagged or event.invocation_id)
            and not (
                event.author == "one"
                and any(
                    getattr(part, "text", None)
                    in (PRIVATE_ACCOUNT_ANSWER, PRIVATE_PORTFOLIO_ANSWER)
                    for part in (getattr(event.content, "parts", None) or [])
                )
            )
        ]
        if not events:
            return False
        await self.service.add_session_to_memory(
            session.model_copy(update={"user_id": self.context.hushh_id, "events": events})
        )
        return True

    async def add_session_to_memory(self, session) -> None:
        await self._add_session_to_memory_with_status(session)

    async def prepare(self, input, *, model: Any, provider: str, model_id: str) -> None:
        from hushh_mcp.one_adk.agent_tree import (
            ONE_APP_NAME,
            STATE_MEMORY_AVAILABLE,
            STATE_MEMORY_DIGEST,
        )
        from hushh_mcp.one_adk.text_runtime import _memory_digest
        from hushh_mcp.one_adk.wiki_recall_tools import (
            STATE_WIKI_HOT_DIGEST,
            build_wiki_hot_digest_context,
            is_wiki_serving_primary,
            read_fenced_pod_wiki_hot_digest,
            read_pod_wiki_migration_state,
        )

        async def wiki_hot_digest() -> str:
            digest = await read_fenced_pod_wiki_hot_digest()
            if not digest and self.wiki_library is not None:
                try:
                    digest = await build_wiki_hot_digest_context(self.wiki_library)
                except Exception as exc:
                    logger.warning("pod_chat.wiki_digest_failed kind=%s", type(exc).__name__)
            return digest

        async def classic_digest(
            wiki_hot_read: asyncio.Task[str], migration_read: asyncio.Task[str]
        ) -> str | None:
            """The classic digest, read only when the turn will use it.

            A primary Personal Wiki with a hot digest replaces it, so it waits
            for those two reads and is never fetched just to be dropped. With
            no hot digest it starts as soon as that read returns.
            """
            if self.service is None:
                return None
            if await wiki_hot_read and is_wiki_serving_primary(await migration_read):
                return None
            return await _memory_digest(self.service)

        await self.context.require_access()
        if self.service is not None:
            # Schedule catch-up review asynchronously off the pre-turn critical path so
            # first-token latency is never blocked waiting on background memory review.
            self._schedule_catch_up_memory_review(
                model=model,
                provider=provider,
                model_id=model_id,
            )
        # Owner reads, each a storage round trip or more, run together: the turn
        # waits for the slowest instead of their sum (Dev 2026-12-18: 1,975 ms in
        # sequence). The digests fail closed to empty; a session read failure
        # cancels the rest.
        try:
            async with asyncio.TaskGroup() as reads:
                previous_read = reads.create_task(
                    self.context.sessions.get_session(
                        app_name=ONE_APP_NAME,
                        user_id=self.context.owner,
                        session_id=input.thread_id,
                    )
                )
                wiki_hot_read = reads.create_task(wiki_hot_digest())
                migration_read = reads.create_task(read_pod_wiki_migration_state(self.wiki_library))
                classic_read = reads.create_task(classic_digest(wiki_hot_read, migration_read))
        except BaseExceptionGroup as failed:
            # Keep the caller's contract: the original refusal, never a group.
            error = failed.exceptions[0]
            raise error from error.__cause__
        previous = previous_read.result()
        self._prior_event_ids = {event.id for event in previous.events} if previous else set()
        wiki_hot = wiki_hot_read.result()
        classic = classic_read.result()

        if classic is not None:
            input.state[STATE_MEMORY_AVAILABLE] = True
            input.state[STATE_MEMORY_DIGEST] = classic
        else:
            input.state[STATE_MEMORY_AVAILABLE] = False
            input.state[STATE_MEMORY_DIGEST] = ""

        if wiki_hot:
            input.state[STATE_WIKI_HOT_DIGEST] = wiki_hot

    async def commit(self, input) -> bool:
        import hashlib
        import time

        from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
        from hushh_mcp.one_adk.rolling_horizon import persist_rolling_horizon_post_turn

        await self.context.require_access()
        session = await self.context.sessions.get_session(
            app_name=ONE_APP_NAME, user_id=self.context.owner, session_id=input.thread_id
        )
        if session is None:
            raise RuntimeError("Pod conversation recovery unavailable.")

        # 1. Silently distill older turns beyond the verbatim horizon into encrypted state
        try:
            await persist_rolling_horizon_post_turn(
                self.context.sessions,
                app_name=ONE_APP_NAME,
                user_id=self.context.owner,
                session_id=input.thread_id,
                session=session,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("pod_chat.rolling_horizon_failed kind=%s", type(exc).__name__)

        new_events = [event for event in session.events if event.id not in self._prior_event_ids]
        session = session.model_copy(update={"events": new_events})
        # The existing memory service owns extraction and provider consent.
        # No second memory store or synthetic owner capability is introduced.
        wrote = False
        try:
            wrote = await self._add_session_to_memory_with_status(session)
        except Exception as exc:
            logger.warning("pod_chat.memory_write_failed kind=%s", type(exc).__name__)
            wrote = False

        # 2. Continuous bounded background wiki hygiene (grant-pinned deduplication & link/digest refresh)
        # Throttle hygiene sweeps so rapid conversational turns never flood storage with redundant scans.
        now_mono = time.monotonic()
        last_hyg = _LAST_WIKI_HYGIENE_AT.get(self.context.owner)
        hygiene_due = (
            last_hyg is None or (now_mono - last_hyg) >= _WIKI_HYGIENE_MIN_INTERVAL_SECONDS
        )
        if new_events and self.wiki_library is not None and hygiene_due:
            _LAST_WIKI_HYGIENE_AT[self.context.owner] = now_mono
            try:
                from hushh_mcp.services.pod_files.runtime import (
                    require_files_access,
                    wiki_operation,
                )
                from hushh_mcp.services.wiki_memory import (
                    WikiMaintenanceRunner,
                    resolve_owner_protected_grant_scopes,
                )

                protected = await resolve_owner_protected_grant_scopes(self.context.owner)
                await require_files_access(manage=True)
                async with wiki_operation(mutation=True) as wiki:
                    seed = f"bg_hyg:{self.context.owner}:{input.thread_id}:{int(time.time() // 60)}"
                    idem = f"hyg_{hashlib.sha256(seed.encode('utf-8')).hexdigest()[:24]}"
                    await WikiMaintenanceRunner(wiki).run_tick(
                        idempotency_key=idem,
                        max_pages_per_tick=4,
                        protected_scopes=protected,
                    )
            except Exception:  # noqa: BLE001 - continuous hygiene never fails a completed turn
                pass

        return wrote


class PodSingleMemoryChat(PodChatMemory):
    """A turn whose long-term memory is the app's one ``memory.md``.

    The document arrives whole with the message, so the pod's Wiki and saved chat
    memory are neither read nor written. Older messages are covered by the rolling
    summary in ``chat_memory``; a Puppy model keeps its own deterministic digest.
    """

    def __init__(self, context: Any, *, provider: str) -> None:
        super().__init__(context, None)
        self.summarizes = provider != "puppy"

    async def prepare_turn(self, input) -> None:
        from hushh_mcp.one_adk.agent_tree import STATE_MEMORY_AVAILABLE, STATE_MEMORY_DIGEST
        from hushh_mcp.one_adk.chat_memory import SHARED_CHAT_KEY
        from hushh_mcp.one_adk.state_keys import STATE_SINGLE_MEMORY
        from hushh_mcp.one_adk.wiki_recall_tools import STATE_WIKI_HOT_DIGEST

        await self.context.require_access()
        input.state.update(
            {
                STATE_SINGLE_MEMORY: True,
                SHARED_CHAT_KEY: self.summarizes,
                # Saved session state: an earlier turn may have switched these on.
                STATE_MEMORY_AVAILABLE: False,
                STATE_MEMORY_DIGEST: "",
                STATE_WIKI_HOT_DIGEST: "",
            }
        )

    async def commit(self, input) -> bool:
        if not self.summarizes:
            from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
            from hushh_mcp.one_adk.rolling_horizon import persist_rolling_horizon_post_turn

            await self.context.require_access()
            try:
                await persist_rolling_horizon_post_turn(
                    self.context.sessions,
                    app_name=ONE_APP_NAME,
                    user_id=self.context.owner,
                    session_id=input.thread_id,
                )
            except Exception as exc:  # noqa: BLE001 - never fails a completed reply
                logger.warning("pod_chat.rolling_horizon_failed kind=%s", type(exc).__name__)
        return False


async def build_memory_hooks(
    context: Any, *, owner_model: Any, provider: str, model: str, single_memory: bool = False
) -> tuple[PodChatMemory | None, Callable[[Any], Awaitable[None]]]:
    if single_memory:
        single = PodSingleMemoryChat(context, provider=provider)
        return single, single.prepare_turn

    from hushh_mcp.one_adk.text_runtime import _resolve_pod_memory_service
    from hushh_mcp.services.pod_memory_replay import PodMemoryReplay

    global _memory_replay
    if _memory_replay is None or _memory_replay[0] is not context.authority:
        _memory_replay = (
            context.authority,
            getattr(context.authority, "recovery_projection", None)
            or PodMemoryReplay(owner=context.hushh_id, incarnation=context.authority.epoch),
        )
    service = await asyncio.to_thread(
        _resolve_pod_memory_service, replay_projection=_memory_replay[1]
    )
    from hushh_mcp.one_adk.wiki_recall_tools import optional_pod_wiki_library

    wiki_lib = optional_pod_wiki_library()
    memory = (
        PodChatMemory(context, service, wiki_library=wiki_lib)
        if (service is not None or wiki_lib is not None)
        else None
    )

    async def prepare(input):
        if memory is not None:
            await memory.prepare(input, model=owner_model, provider=provider, model_id=model)

    return memory, prepare
