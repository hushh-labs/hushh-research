"""Adapt Firebase-keyed chat to the existing single-owner pod memory authority."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable, Collection
from typing import Any

from google.adk.memory.base_memory_service import BaseMemoryService

logger = logging.getLogger(__name__)
_memory_replay: tuple[Any, Any] | None = None
_WIKI_HYGIENE_MIN_INTERVAL_SECONDS = 300.0
_LAST_WIKI_HYGIENE_AT: dict[str, float] = {}
# Time for a review that ran out of budget to record that it did.
_CATCH_UP_REVIEW_CLOSE_GRACE_SECONDS = 10.0
_FRESH_INCARNATION_CATCH_UP_WAIT_SECONDS = 4.0
_GOALS_GROUNDING_TIMEOUT_SECONDS = 1.5
# Goals reads still running, by log identity and owner. The running task holds its
# log, so an identity cannot be reused while its entry exists.
_GOALS_READS: dict[tuple[int, str, str], asyncio.Task[Any]] = {}
_BACKGROUND_REVIEW_TASKS: set[asyncio.Task[Any]] = set()
_ACTIVE_OWNER_REVIEW_TASKS: dict[str, asyncio.Task[Any]] = {}
_CAUGHT_UP_INCARNATIONS: set[tuple[str, Any]] = set()


def _memory_store(context: Any) -> dict[str, Any]:
    """Whose memory this turn uses and the log that keeps it."""
    return {
        "owner_user_id": str(getattr(context, "owner", "") or "").strip(),
        "hushh_id": str(getattr(context, "hushh_id", "") or "").strip(),
        "log": getattr(getattr(getattr(context, "authority", None), "_store", None), "log", None),
    }


async def _hydrate_memory_deletion_fence(context: Any) -> Any:
    """Load the owner's deletions before anything older can reach the turn."""
    from hushh_mcp.services.pod_memory_document import current_deletion_fence

    return await current_deletion_fence(**_memory_store(context))


async def _hydrate_page_sensitivity(context: Any) -> dict[str, str] | None:
    """Load the owner's stored page sensitivity map from the pod's sealed copy."""
    from hushh_mcp.services.pod_memory_document import read_memory_document

    store_args = _memory_store(context)
    log = store_args.get("log")
    if log is None or not store_args.get("owner_user_id") or not store_args.get("hushh_id"):
        return None
    try:
        doc = await read_memory_document(
            log,
            hushh_id=store_args["hushh_id"],
            owner_user_id=store_args["owner_user_id"],
            background=False,
        )
        return doc.page_sensitivity if doc is not None else None
    except Exception:  # noqa: BLE001 - fail closed (empty map hides all non-core pages)
        return {}


def _shared_goals_read(log: Any, *, hushh_id: str, owner: str) -> asyncio.Task[Any]:
    """Join this owner's running goals read, or start one that outlives the turn.

    A first read folds the whole log and saves its verified place only at the end.
    Cancelling it at the turn's time limit discards that work, so every later turn
    starts from zero and times out again. A goals save waits for the same snapshot
    lock, so a joined read never misses a save that has already completed.
    """
    from hushh_mcp.services.pod_goals_projection import read_pod_goals_projection

    key = (id(log), hushh_id, owner)
    running = _GOALS_READS.get(key)
    if running is not None and not running.done():
        return running
    started = time.monotonic()
    task: asyncio.Task[Any] = asyncio.create_task(
        read_pod_goals_projection(log, hushh_id=hushh_id, owner_user_id=owner, background=False),
        name="pod_goals_grounding_read",
    )
    _GOALS_READS[key] = task

    def _settle(done: asyncio.Task[Any]) -> None:
        if _GOALS_READS.get(key) is done:
            _GOALS_READS.pop(key, None)
        # Reading the exception here also covers a read whose turn already moved on.
        failed = asyncio.CancelledError() if done.cancelled() else done.exception()
        elapsed_ms = (time.monotonic() - started) * 1000
        if elapsed_ms >= _GOALS_GROUNDING_TIMEOUT_SECONDS * 1000:
            logger.info(
                "pod_chat.goals_read_finished_late elapsed_ms=%d outcome=%s",
                elapsed_ms,
                "ok" if failed is None else type(failed).__name__,
            )

    task.add_done_callback(_settle)
    return task


async def _hydrate_pod_goals_grounding(context: Any) -> str:
    """Read the owner's projected Goals and Tasks plan for foreground pod chat turns."""
    from hushh_mcp.services.pod_commit_log import PodLogFenced
    from hushh_mcp.services.pod_goals_projection import format_pod_goals_grounding

    owner = str(getattr(context, "owner", "") or "").strip()
    hushh_id = str(getattr(context, "hushh_id", "") or "").strip()
    if not owner or not hushh_id:
        return ""
    log = getattr(context, "log", None)
    if log is None:
        log = getattr(getattr(getattr(context, "authority", None), "_store", None), "log", None)
    if log is None:
        return ""
    try:
        read = _shared_goals_read(log, hushh_id=hushh_id, owner=owner)
        # Unlike ``wait_for``, ``wait`` leaves the read running at the time limit.
        await asyncio.wait({read}, timeout=_GOALS_GROUNDING_TIMEOUT_SECONDS)
        if not read.done():
            raise TimeoutError
        if read.cancelled():
            raise RuntimeError("goals read cancelled")
        plan, _ = read.result()
        return format_pod_goals_grounding(plan) or ""
    except PodLogFenced:
        raise
    except Exception as exc:  # noqa: BLE001 - ordinary missing/unreadable goals projection degrades safely
        logger.warning(
            "pod_chat.goals_grounding_failed kind=%s",
            type(exc).__name__,
        )
        return ""


async def cancel_pending_catch_up_reviews() -> int:
    """Cancel and drain any in-flight background memory catch-up tasks cleanly."""
    pending = [task for task in tuple(_BACKGROUND_REVIEW_TASKS) if not task.done()]
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    _BACKGROUND_REVIEW_TASKS.clear()
    _ACTIVE_OWNER_REVIEW_TASKS.clear()
    _CAUGHT_UP_INCARNATIONS.clear()
    return len(pending)


class PodChatMemory(BaseMemoryService):
    def __init__(
        self,
        context: Any,
        service: Any,
        *,
        wiki_library: Any = None,
        catch_up_wait_seconds: float = _FRESH_INCARNATION_CATCH_UP_WAIT_SECONDS,
    ) -> None:
        self.context, self.service = context, service
        self.wiki_library = wiki_library
        self._prior_event_ids: set[str] = set()
        self._catch_up_task: asyncio.Task[Any] | None = None
        self._catch_up_wait_seconds = max(0.0, float(catch_up_wait_seconds))

    def _should_await_fresh_incarnation_catch_up(self) -> bool:
        """Await bounded catch-up once per fresh pod incarnation so restart-recall works on v1/BYOC."""
        authority = getattr(self.context, "authority", None)
        incarnation = getattr(authority, "epoch", None)
        if incarnation is None or self._catch_up_wait_seconds <= 0:
            return False
        owner_key = str(getattr(self.context, "hushh_id", "") or getattr(self.context, "owner", ""))
        incarnation_key = (owner_key, incarnation)
        if incarnation_key in _CAUGHT_UP_INCARNATIONS:
            return False
        _CAUGHT_UP_INCARNATIONS.add(incarnation_key)
        return True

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
        from hushh_mcp.services.pod_config import active_pod_config
        from hushh_mcp.services.pod_subject_work import ends_on_revoke

        review_policy = review_policy_for_session(getattr(self.context, "claims", None))

        # The review must reach its own limit first. Stopped from outside, it leaves
        # no checkpoint, and every later turn pays for the same records again.
        timeout_seconds = (
            active_pod_config().memory_review_budget_seconds + _CATCH_UP_REVIEW_CLOSE_GRACE_SECONDS
        )

        async def _run_catch_up() -> None:
            try:
                await self.context.require_access()
                with ends_on_revoke(getattr(self.context, "subject_id", "")):
                    await asyncio.wait_for(
                        _catch_up_memory_review(
                            memory_service=self.service,
                            model=model,
                            runtime_provider=provider,
                            runtime_model=model_id,
                            session_owner_id=self.context.hushh_id,
                            review_policy=review_policy,
                        ),
                        timeout=timeout_seconds,
                    )
            except asyncio.CancelledError:
                raise
            except TimeoutError:
                logger.warning(
                    "pod_chat.catch_up_review_timeout timeout_s=%.1f",
                    timeout_seconds,
                )
            except Exception as exc:  # noqa: BLE001 - background review must never disrupt turns
                logger.warning(
                    "pod_chat.catch_up_review_failed kind=%s",
                    type(exc).__name__,
                )

        task = asyncio.create_task(_run_catch_up(), name="pod_catch_up_review")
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
                    "pod_chat.catch_up_review_unhandled kind=%s",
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

    async def _add_session_to_memory_with_status(
        self, session, *, already_saved: Collection[str] = ()
    ) -> bool:
        """Save what may outlive this chat. ``already_saved`` are the ids of earlier events.

        They are read, so an earlier draft still counts, and they are not saved again.
        """
        if session.user_id != self.context.owner:
            raise PermissionError("Pod memory owner mismatch.")
        if self.service is None:
            return False
        from hushh_mcp.one_adk.account_context_contract import (
            PRIVATE_ACCOUNT_ANSWER,
            account_private_invocations,
        )
        from hushh_mcp.one_adk.action_lifecycle import lasting_events, with_app_receipts
        from hushh_mcp.one_adk.consent_redaction import tagged_bundles
        from hushh_mcp.one_adk.portfolio_context_contract import (
            PRIVATE_PORTFOLIO_ANSWER,
            portfolio_private_invocations,
        )

        await self.context.require_access()
        # A draft or an open question is not something that happened to the owner. Read before
        # anything is left out below, so no earlier step of the action is missing here.
        lasting = lasting_events(await with_app_receipts(session.events, owner=self.context.owner))
        # Consent-derived turns remain in grant-aware conversation recovery;
        # ordinary durable memory loses that lineage and must not ingest them.
        tagged = {
            invocation for ids in tagged_bundles(session.state).values() for invocation in ids
        }
        tagged |= account_private_invocations(session.state, session.events)
        tagged |= portfolio_private_invocations(session.state, session.events)
        events = [
            event
            for event in lasting
            if event.id not in already_saved
            and event.invocation_id not in tagged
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
        from hushh_mcp.one_adk.state_keys import STATE_GOALS_GROUNDING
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
            wiki_hot_read: asyncio.Task[str],
            migration_read: asyncio.Task[str],
            catch_up_task: asyncio.Task[Any] | None,
            await_catch_up: bool,
        ) -> str | None:
            """The classic digest, read only when the turn will use it.

            A primary Personal Wiki with a hot digest replaces it, so it waits
            for those two reads and is never fetched just to be dropped. With
            no hot digest it starts as soon as that read returns. On a fresh
            pod incarnation with unreviewed events, awaits a bounded catch-up
            window so restart-recall sees facts persisted before restart.
            """
            if self.service is None:
                return None
            if await wiki_hot_read and is_wiki_serving_primary(await migration_read):
                return None
            if await_catch_up and catch_up_task is not None and not catch_up_task.done():
                try:
                    await asyncio.wait_for(
                        asyncio.shield(catch_up_task),
                        timeout=self._catch_up_wait_seconds,
                    )
                except TimeoutError:
                    logger.info(
                        "pod_chat.fresh_incarnation_catch_up_wait_elapsed timeout_s=%.1f",
                        self._catch_up_wait_seconds,
                    )
                except Exception:  # noqa: BLE001 - catch-up errors must never block digest reads
                    pass
            return await _memory_digest(self.service)

        await self.context.require_access()
        from hushh_mcp.one_adk.chat_memory import MEMORY_DELETION_EPOCH_KEY

        catch_up_task: asyncio.Task[Any] | None = None
        await_catch_up = False
        if self.service is not None:
            catch_up_task = self._schedule_catch_up_memory_review(
                model=model,
                provider=provider,
                model_id=model_id,
            )
            if catch_up_task is not None and not catch_up_task.done():
                await_catch_up = self._should_await_fresh_incarnation_catch_up()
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
                fence_read = reads.create_task(_hydrate_memory_deletion_fence(self.context))
                goals_read = reads.create_task(_hydrate_pod_goals_grounding(self.context))
                wiki_hot_read = reads.create_task(wiki_hot_digest())
                migration_read = reads.create_task(read_pod_wiki_migration_state(self.wiki_library))
                classic_read = reads.create_task(
                    classic_digest(wiki_hot_read, migration_read, catch_up_task, await_catch_up)
                )
        except BaseExceptionGroup as failed:
            # Keep the caller's contract: the original refusal, never a group.
            error = failed.exceptions[0]
            raise error from error.__cause__
        previous = previous_read.result()
        self._prior_event_ids = {event.id for event in previous.events} if previous else set()
        fence = fence_read.result()
        if fence is not None and fence.epoch > 0:
            input.state[MEMORY_DELETION_EPOCH_KEY] = fence.epoch
        goals_grounding = goals_read.result()
        if goals_grounding:
            input.state[STATE_GOALS_GROUNDING] = goals_grounding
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
        # The existing memory service owns extraction and provider consent.
        # No second memory store or synthetic owner capability is introduced.
        wrote = False
        try:
            wrote = await self._add_session_to_memory_with_status(
                session, already_saved=self._prior_event_ids
            )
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
        from hushh_mcp.one_adk.chat_memory import MEMORY_DELETION_EPOCH_KEY, SHARED_CHAT_KEY
        from hushh_mcp.one_adk.state_keys import (
            STATE_GOALS_GROUNDING,
            STATE_PAGE_SENSITIVITY,
            STATE_SINGLE_MEMORY,
        )
        from hushh_mcp.one_adk.wiki_recall_tools import (
            STATE_WIKI_CLIENT_READY,
            STATE_WIKI_HOT_DIGEST,
            STATE_WIKI_RESULT,
        )

        await self.context.require_access()
        fence, goals_grounding, pod_sensitivity = await asyncio.gather(
            _hydrate_memory_deletion_fence(self.context),
            _hydrate_pod_goals_grounding(self.context),
            _hydrate_page_sensitivity(self.context),
        )
        # Merge turn-snapshot sensitivity with Pod sensitivity fail-closed:
        # - Only the current turn's captured policy may authorize "standard" pages (a stale Pod
        #   "standard" label NEVER promotes a page missing/unknown in the current turn to "standard").
        # - Pod "private" ALWAYS overrides a stale Turn "standard" across both slug and wpg_ aliases.
        # - If the turn supplies no policy map at all, default fail-closed to {}.
        from hushh_mcp.one_adk.memory_page_tools import memory_page_id

        raw_turn_sens = input.state.get(STATE_PAGE_SENSITIVITY)
        turn_sensitivity = raw_turn_sens if isinstance(raw_turn_sens, dict) else None
        if turn_sensitivity is not None:
            merged_sensitivity: dict[str, str] = {}
            for raw_key, raw_label in turn_sensitivity.items():
                key = str(raw_key or "").strip().lower()
                if not key:
                    continue
                label = (
                    "standard" if str(raw_label or "").strip().lower() == "standard" else "private"
                )
                merged_sensitivity[key] = (
                    "private"
                    if merged_sensitivity.get(key) == "private" or label != "standard"
                    else "standard"
                )
            if isinstance(pod_sensitivity, dict):
                for raw_key, raw_label in pod_sensitivity.items():
                    key = str(raw_key or "").strip().lower()
                    if not key:
                        continue
                    label = (
                        "standard"
                        if str(raw_label or "").strip().lower() == "standard"
                        else "private"
                    )
                    # Overlay ONLY "private" from Pod so stale Pod "standard" never fills current unknowns.
                    if label != "standard":
                        merged_sensitivity[key] = "private"
            # Propagate private across slug <-> wpg_ page_id aliases so a standard alias never overrides private.
            for key, label in list(merged_sensitivity.items()):
                if not key.startswith("wpg_"):
                    alias = memory_page_id(key)
                    if label == "private" or merged_sensitivity.get(alias) == "private":
                        merged_sensitivity[key] = "private"
                        merged_sensitivity[alias] = "private"
            effective_sensitivity: dict[str, str] = merged_sensitivity
        else:
            effective_sensitivity = {}
        updates: dict[str, Any] = {
            STATE_SINGLE_MEMORY: True,
            STATE_PAGE_SENSITIVITY: effective_sensitivity,
            SHARED_CHAT_KEY: self.summarizes,
            # Saved session state: an earlier turn may have switched these on.
            STATE_MEMORY_AVAILABLE: False,
            STATE_MEMORY_DIGEST: "",
            STATE_WIKI_HOT_DIGEST: "",
            STATE_WIKI_CLIENT_READY: False,
            STATE_WIKI_RESULT: "",
            STATE_GOALS_GROUNDING: goals_grounding,
        }
        if fence is not None and fence.epoch > 0:
            updates[MEMORY_DELETION_EPOCH_KEY] = fence.epoch
        input.state.update(updates)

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
        else:
            from hushh_mcp.one_adk.state_keys import STATE_GOALS_GROUNDING

            goals_grounding = await _hydrate_pod_goals_grounding(context)
            if goals_grounding:
                input.state[STATE_GOALS_GROUNDING] = goals_grounding

    return memory, prepare
