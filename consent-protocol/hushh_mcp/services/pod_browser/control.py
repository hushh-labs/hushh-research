"""Exclusive browser control and bounded dispatch; no parallel approval ledger."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Literal
from urllib.parse import urlsplit

from .contracts import (
    BrowserAction,
    BrowserAuthorityPort,
    BrowserBinding,
    BrowserExecutionPort,
    BrowserExecutionScope,
    BrowserFrame,
    BrowserReadiness,
    BrowserRefused,
    BrowserViewport,
)
from .dispatch_journal import settle_interrupted_action
from .downloads import BrowserDownloads
from .geometry import require_frame_geometry, viewport_for_action
from .network import public_origin
from .session_state import RememberedState
from .source_links import source_link

# Automatic continuation: each segment is 60 agent actions. While a segment
# makes progress (new screens or pages) the next one starts without the owner,
# up to AUTO_ACTION_CAP. Owner handback can still extend to OWNER_ACTION_CAP.
SEGMENT_ACTIONS = 60
AUTO_ACTION_CAP = 180
OWNER_ACTION_CAP = 240
ACTIVE_SECONDS_CAP = 900
# A loop: this many agent actions in a row without an unseen screen or page.
NO_PROGRESS_ACTIONS = 20
_SEGMENT_PROGRESS_MIN = 3
_MAX_SEEN_FRAMES = 512

logger = logging.getLogger(__name__)

# Refusals guaranteed to occur BEFORE any mutating input or remote side effect
# is dispatched to Chromium. Post-input/post-navigation failures (such as
# BROWSER_ACTION_FAILED or BROWSER_NAVIGATION_TIMEOUT) are deliberately excluded
# so ambiguous effects stay uncertain=True and cannot be blindly replayed.
# Dispatch ledger settlement still runs and fails closed to outcome_uncertain
# if ledger settlement itself fails.
_PRE_DISPATCH_SAFE_REFUSALS: frozenset[str] = frozenset(
    {
        "BROWSER_NATIVE_ACTION_UNSUPPORTED",
        "BROWSER_COORDINATES_INVALID",
        "BROWSER_ACTION_INVALID",
        "BROWSER_WAIT_LIMIT",
        "BROWSER_TAB_NOT_FOUND",
        "BROWSER_TAB_LIMIT_REACHED",
        "BROWSER_NO_HISTORY",
    }
)


class BrowserControl:
    def __init__(
        self,
        *,
        binding: BrowserBinding,
        readiness: BrowserReadiness,
        executor: BrowserExecutionPort,
        authority: BrowserAuthorityPort,
        wall_clock: Callable[[], float] = time.time,
        clock: Callable[[], float] = time.monotonic,
        on_change: Callable[[], None] | None = None,
    ) -> None:
        self.binding = binding
        self.readiness = readiness
        self._executor = executor
        self._authority = authority
        self._wall_clock = wall_clock
        self._clock = clock
        self._on_change = on_change
        self._lock = asyncio.Lock()
        self._mode: Literal["agent", "owner", "stopped", "uncertain"] = "agent"
        self._epoch = 1
        self._sequence = 0
        self._actions = 0
        self._max_actions = SEGMENT_ACTIONS
        self._seen_frames: set[bytes] = set()
        self._stale_actions = 0
        self._segment_progress = 0
        self._native_calls: set[str] = set()
        self._active_seconds = 0.0
        self._agent_started = clock()
        self._last_activity = clock()
        # One holds a finished browser: no model runs, no working time is spent,
        # and owner input stays refused until the owner takes over.
        self._standby = False
        self._held_by_agent = False
        self._initialized = False
        self._frame: BrowserFrame | None = None
        self._visited_origins: list[str] = []
        self._visited_pages: list[str] = []
        self._revision = 1
        self._outcome_uncertain = False
        self._viewport = BrowserViewport()
        self._secret_entry = False
        self._live_screencast: tuple[int, int, int, bytes] | None = None
        self._screencast_observers: set[asyncio.Event] = set()
        self.credentials = None
        bind_scope = getattr(executor, "bind_scope_validator", None)
        if bind_scope is not None:
            bind_scope(self.require_execution_scope)
        bind_sc = getattr(executor, "bind_screencast_sink", None)
        if callable(bind_sc):
            bind_sc(self._on_screencast_frame)

    def _on_screencast_frame(self, seq: int, width: int, height: int, payload: bytes | str) -> None:
        if (
            self._secret_entry
            or self._mode in {"stopped", "uncertain"}
            or (width, height) != (self._viewport.width, self._viewport.height)
        ):
            return
        try:
            jpeg = (
                base64.b64decode(payload, validate=True)
                if isinstance(payload, str)
                else bytes(payload)
            )
        except Exception:
            return
        if not (8 <= len(jpeg) <= 2 * 1024 * 1024) or not jpeg.startswith(b"\xff\xd8\xff"):
            return
        self._live_screencast = (int(seq), int(width), int(height), jpeg)
        for ev in tuple(self._screencast_observers):
            ev.set()

    @property
    def latest_screencast(self) -> tuple[int, int, int, bytes] | None:
        return None if self._secret_entry else self._live_screencast

    def require_execution_scope(self, scope: BrowserExecutionScope) -> None:
        scope.remaining(self._wall_clock)
        if scope.control_epoch != self._epoch or scope.actor != self._mode:
            raise BrowserRefused("BROWSER_CONTROL_CHANGED")

    def require_action_budget(self, actor: str) -> None:
        if actor != "agent":
            return
        if self._stale_actions >= NO_PROGRESS_ACTIONS:
            raise BrowserRefused("BROWSER_NO_PROGRESS")
        active_seconds = self._active_seconds + max(0.0, self._clock() - self._agent_started)
        if active_seconds >= ACTIVE_SECONDS_CAP:
            raise BrowserRefused("BROWSER_CONTINUATION_REQUIRED")
        if self._actions < self._max_actions:
            return
        if self._max_actions < AUTO_ACTION_CAP and self._segment_progress >= _SEGMENT_PROGRESS_MIN:
            # Progress was made: continue automatically, never past the cap.
            self._max_actions = min(AUTO_ACTION_CAP, self._max_actions + SEGMENT_ACTIONS)
            self._segment_progress = 0
            return
        raise BrowserRefused("BROWSER_CONTINUATION_REQUIRED")

    def remaining_seconds(self) -> float:
        """Wall-clock time left on this task's binding."""
        return float(self.binding.expires_at) - self._wall_clock()

    @property
    def action_ceiling(self) -> int:
        """Most agent actions this task can reach without another owner handback."""
        return max(self._max_actions, AUTO_ACTION_CAP)

    def _record_progress(self, frame: BrowserFrame, *, new_page: bool) -> None:
        digest = hashlib.sha256(frame.png).digest()
        novel = new_page or digest not in self._seen_frames
        if digest not in self._seen_frames and len(self._seen_frames) < _MAX_SEEN_FRAMES:
            self._seen_frames.add(digest)
        if novel:
            self._stale_actions = 0
            self._segment_progress += 1
        else:
            self._stale_actions += 1

    def extend_action_budget(self, bonus: int = 60) -> int:
        """Grant +60 continuation steps on explicit owner handback (capped at 240 total)."""
        step = max(0, min(int(bonus), SEGMENT_ACTIONS))
        self._max_actions = min(OWNER_ACTION_CAP, max(self._max_actions, self._actions + step))
        self._stale_actions = 0
        return self._max_actions

    async def refresh_tabs(self):
        """Fetch fresh tab metadata across in-process or IPC-connected executors."""
        async_fn = getattr(self._executor, "refresh_tabs", None)
        if callable(async_fn):
            try:
                return tuple(await async_fn())
            except BrowserRefused:
                return self.tabs
        return self.tabs

    def admit_native_call(self, call_id: str) -> None:
        if not isinstance(call_id, str) or not 1 <= len(call_id) <= 256:
            raise BrowserRefused("BROWSER_NATIVE_CALL_INVALID")
        if call_id in self._native_calls or len(self._native_calls) >= 128:
            raise BrowserRefused("BROWSER_ACTION_REPLAY")
        self._native_calls.add(call_id)

    @property
    def viewport(self) -> BrowserViewport:
        return self._viewport

    @property
    def tabs(self):
        fn = getattr(self._executor, "list_tabs", None)
        return tuple(fn()) if callable(fn) else ()

    @property
    def downloads(self) -> BrowserDownloads | None:
        value = getattr(self._executor, "downloads", None)
        return value if isinstance(value, BrowserDownloads) else None

    @property
    def outcome_uncertain(self) -> bool:
        return self._outcome_uncertain

    @property
    def revision(self) -> int:
        return self._revision

    @property
    def control_owner(self) -> Literal["agent", "owner", "stopped", "uncertain"]:
        return self._mode

    @property
    def standby(self) -> bool:
        """One holds an open browser with nothing to do until the next command."""
        return self._standby and self._mode == "agent"

    @property
    def held_by_agent(self) -> bool:
        """The owner handed a finished browser back; it returns to standby after each goal."""
        return self._held_by_agent and self._mode == "agent"

    @property
    def latest_frame(self) -> BrowserFrame | None:
        """Memory-only owner preview; never a model observation grant."""
        return None if self._secret_entry else self._frame

    async def probe_cursor(self, x: int, y: int):
        """Non-mutating owner hover cursor probe; never blocks active execution."""
        if (
            self._secret_entry
            or self._mode != "owner"
            or not self._initialized
            or self._lock.locked()
            or not (0 <= x <= 1919 and 0 <= y <= 1079)
        ):
            return None
        probe_fn = getattr(self._executor, "probe_hover_cursor", None)
        if not callable(probe_fn):
            return None
        try:
            return await probe_fn(x, y)
        except Exception:
            return None

    @property
    def visited_origins(self) -> tuple[str, ...]:
        return tuple(self._visited_origins)

    @property
    def visited_pages(self) -> tuple[str, ...]:
        """Sanitized page links in first-seen order, bounded; rendered frames only."""
        return tuple(self._visited_pages)

    def _record_frame_origin(self, frame: BrowserFrame) -> bool:
        """Record the frame's origin and page link; True when the page is new."""
        if frame.url == "about:blank":
            return False
        link = source_link(frame.url)
        new_page = link is not None and link not in self._visited_pages
        if link is not None and new_page:
            self._visited_pages.append(link)
            if len(self._visited_pages) > 12:
                del self._visited_pages[0]
        try:
            parsed = urlsplit(frame.url)
            origin = public_origin(f"{parsed.scheme}://{parsed.netloc}")
        except Exception:
            return new_page
        if origin in self._visited_origins:
            self._visited_origins.remove(origin)
        self._visited_origins.insert(0, origin)
        if len(self._visited_origins) > 20:
            del self._visited_origins[20:]
        return new_page

    def _notify(self) -> None:
        if self._on_change is not None:
            self._on_change()

    @property
    def control_epoch(self) -> int:
        return self._epoch

    @property
    def next_sequence(self) -> int:
        return self._sequence + 1

    async def _check(self) -> None:
        self.readiness.require_ready()
        if self.binding.expires_at <= self._wall_clock():
            raise BrowserRefused("BROWSER_AUTHORIZATION_EXPIRED")
        await self._authority.check_binding(self.binding)
        if self._mode in {"stopped", "uncertain"}:
            raise BrowserRefused("BROWSER_" + self._mode.upper())

    async def initialize(self) -> None:
        async with self._lock:
            await self._check()
            if not self._initialized:
                async with asyncio.timeout(30):
                    await self._executor.initialize()
                await self._check()
                self._initialized = True

    async def execute(
        self,
        action: BrowserAction,
        *,
        actor: Literal["agent", "owner"] = "agent",
        native_focus: bool = False,
    ) -> BrowserFrame:
        async with self._lock:
            await self._check()
            if self._secret_entry:
                raise BrowserRefused("BROWSER_MODEL_OBSERVATION_PAUSED")
            if actor != self._mode or action.control_epoch != self._epoch or self.standby:
                raise BrowserRefused("BROWSER_CONTROL_CHANGED")
            qualified_native_focus = native_focus and (
                (
                    self.readiness.cloud == "azure"
                    and self.readiness.model_transport
                    == "hushh_mcp.runtime_providers.azure_browser_adk.AzureBrowserAdkModel"
                )
                or (
                    self.readiness.model_transport_verified
                    and self.readiness.model_transport == "google.adk.models.google_llm.Gemini"
                )
            )
            if actor != "owner" and (
                action.operation == "resize" or action.focus_existing and not qualified_native_focus
            ):
                raise BrowserRefused("BROWSER_OWNER_INPUT_REQUIRED")
            expected = viewport_for_action(self.viewport, action)
            if action.sequence != self.next_sequence:
                raise BrowserRefused("BROWSER_ACTION_REPLAY")
            if not self._initialized:
                raise BrowserRefused("BROWSER_NOT_INITIALIZED")
            if action.operation == "navigate":
                if action.url is None:
                    raise BrowserRefused("BROWSER_ACTION_INVALID")
                public_origin(action.url)
            elif action.operation == "new_tab" and action.url is not None:
                public_origin(action.url)
            self.require_action_budget(actor)
            # Admission and exact approval apply even when the model omits its
            # native safety_decision. Typing may transmit before any submit.
            scope = BrowserExecutionScope(
                sequence=action.sequence,
                control_epoch=action.control_epoch,
                actor=actor,
                deadline_at=min(float(self.binding.expires_at), self._wall_clock() + 330),
            )
            async with asyncio.timeout(scope.remaining(self._wall_clock)):
                await self._authority.authorize_action(self.binding, action, scope=scope)
            await self._check()
            if actor != self._mode or action.control_epoch != self._epoch:
                raise BrowserRefused("BROWSER_CONTROL_CHANGED")
            effect = action.operation not in {"observe", "hover", "scroll", "switch_tab"}
            if effect:
                await self._authority.journal_dispatch(self.binding, action)
                await self._check()
                if actor != self._mode or action.control_epoch != self._epoch:
                    await self._authority.settle_dispatch(self.binding, action, uncertain=False)
                    raise BrowserRefused("BROWSER_CONTROL_CHANGED")
            dispatch_action = action
            if action.operation == "resize":
                # Fence old coordinates and decoded frames before any layout effect.
                self._epoch += 1
                self._frame = None
                self._live_screencast = None
                self._viewport = expected
                self._revision += 1
                # The reviewed owner command used the previous viewport epoch.
                # Its private execution/network scope must use the newly fenced
                # epoch. The ledger still settles the original exact command.
                scope = scope.model_copy(update={"control_epoch": self._epoch})
                dispatch_action = action.model_copy(update={"control_epoch": self._epoch})
            # Consume sequence BEFORE dispatch. A lost result cannot be replayed.
            self._sequence = action.sequence
            if actor == "agent":
                self._actions += 1
            result_confirmed = settled = False
            try:
                async with asyncio.timeout(scope.remaining(self._wall_clock)):
                    frame = await self._executor.execute(dispatch_action, scope=scope)
                require_frame_geometry(frame, action, expected)
                result_confirmed = True
                if effect:
                    await self._authority.settle_dispatch(self.binding, action, uncertain=False)
                    settled = True
                # A confirmed effect and permission to disclose its frame are
                # separate. Takeover/revocation still fences the observation.
                await self._check()
                self.require_execution_scope(scope)
                self._viewport = expected
                self._frame = frame
                new_page = self._record_frame_origin(frame)
                if actor == "agent":
                    self._record_progress(frame, new_page=new_page)
                self._revision += 1
                self._notify()
                return frame
            except BaseException as exc:
                code = exc.code if isinstance(exc, BrowserRefused) else None
                uncertain = code == "BROWSER_OUTCOME_UNCERTAIN"
                pre_dispatch_refusal = (
                    not uncertain
                    and isinstance(exc, BrowserRefused)
                    and code in _PRE_DISPATCH_SAFE_REFUSALS
                )
                if effect and not settled:
                    settled = await settle_interrupted_action(
                        self._authority,
                        self.binding,
                        action,
                        confirmed=result_confirmed or pre_dispatch_refusal,
                    )
                    uncertain = uncertain or not settled
                # Content-free diagnostic only: use reason= so OAuth code= redaction preserves enum codes.
                logger.warning(
                    "pod_browser.control.execute_error op=%s actor=%s exc_type=%s reason=%s uncertain=%s",
                    action.operation,
                    actor,
                    type(exc).__name__,
                    code or "none",
                    uncertain,
                )
                if uncertain:
                    self._outcome_uncertain = True
                    if self._mode != "stopped":
                        self._mode = "uncertain"
                        self._revision += 1
                        self._notify()
                raise
            finally:
                # Watching frames is not activity; an unattended preview must
                # not defeat the idle teardown. Model actions remain bounded.
                if action.operation != "observe" or actor == "agent":
                    self._last_activity = self._clock()

    async def take_control(self, *, interrupt: Callable[[], Awaitable[None]] | None = None) -> int:
        await self._check()
        if self._secret_entry:
            raise BrowserRefused("BROWSER_CREDENTIAL_ENTRY_ACTIVE")
        if self._mode == "agent" and not self._standby:
            self._active_seconds += max(0.0, self._clock() - self._agent_started)
        self._standby = self._held_by_agent = False
        # Publish the observation/input fence before joining an active action.
        self._mode = "owner"
        self._epoch += 1
        self._revision += 1
        self._notify()
        # Join startup before cancelling the model worker: cancellation closes a
        # partially initialized executor. The owner fence already blocks screens.
        if not self._initialized:
            await self.initialize()
        # Join the model only after the epoch fence, but before waiting for its
        # action lock. A blocked network/review action must be interruptible.
        if interrupt is not None:
            await interrupt()
        async with self._lock:
            await self._check()
            self._last_activity = self._clock()
            return self._epoch

    async def require_model_observation(self, *, expected_epoch: int | None = None) -> int:
        """Recheck before ADK sees a tool frame AND before each provider request."""
        await self._check()
        if (
            self._secret_entry
            or (self.credentials is not None and self.credentials.owner_pending)
            or self._mode != "agent"
            or self._standby
            or (expected_epoch is not None and self._epoch != expected_epoch)
        ):
            raise BrowserRefused("BROWSER_MODEL_OBSERVATION_PAUSED")
        return self._epoch

    async def begin_secret_entry(self, epoch: int, *, interrupt=None) -> int:
        await self._check()
        if self._secret_entry or epoch != self._epoch:
            raise BrowserRefused("BROWSER_CONTROL_CHANGED")
        self._secret_entry = True
        self._last_activity = self._clock()
        self._epoch += 1
        self._revision += 1
        self._frame = None
        self._live_screencast = None
        self._notify()
        if interrupt is not None:
            try:
                await interrupt()
            except BaseException:
                await asyncio.shield(self.abort_secret_entry(uncertain=False))
                raise
        return self._epoch

    async def finish_secret_entry(self, epoch: int) -> None:
        await self._check()
        if not self._secret_entry or self._epoch != epoch:
            raise BrowserRefused("BROWSER_CONTROL_CHANGED")
        clear = getattr(self._executor, "require_clear_secret_inputs", None)
        if clear is None:
            raise BrowserRefused("BROWSER_SECRET_CLEANUP_UNCONFIRMED")
        await clear()
        action = BrowserAction(
            operation="observe", sequence=self.next_sequence, control_epoch=epoch
        )
        scope = BrowserExecutionScope(
            sequence=action.sequence,
            control_epoch=epoch,
            actor=self._mode,
            deadline_at=min(self.binding.expires_at, self._wall_clock() + 30),
        )
        await self._authority.authorize_action(self.binding, action, scope=scope)
        frame = await self._executor.execute(action, scope=scope)
        await self._check()
        self.require_execution_scope(scope)
        require_frame_geometry(frame, action, self.viewport)
        self._sequence, self._frame = action.sequence, frame
        self._record_frame_origin(frame)
        self._secret_entry = False
        self._revision += 1
        self._notify()

    async def abort_secret_entry(self, *, uncertain: bool) -> None:
        self._outcome_uncertain |= uncertain
        self._mode = "uncertain" if uncertain else "stopped"
        self._epoch += 1
        self._revision += 1
        self._frame = None
        self._notify()
        await self._executor.close()

    async def export_session(self, approved_origins: frozenset[str]) -> RememberedState:
        """Owner-only retention path, excluded from ADK tools and observations."""
        async with self._lock:
            await self._check()
            if self._mode != "owner" or not self._initialized:
                raise BrowserRefused("BROWSER_OWNER_CONTROL_REQUIRED")
            export = getattr(self._executor, "export_session", None)
            if export is None:
                raise BrowserRefused("BROWSER_SESSION_UNAVAILABLE")
            async with asyncio.timeout(30):
                state = await export(approved_origins)
            await self._check()
            if not isinstance(state, RememberedState):
                raise BrowserRefused("BROWSER_SESSION_STATE_REFUSED")
            return state.for_origins(approved_origins)

    async def import_session(
        self, state: RememberedState, approved_origins: frozenset[str]
    ) -> None:
        """Pass as BrowserSessions' guarded installation callback after reuse approval."""
        async with self._lock:
            await self._check()
            if self._mode != "owner" or not self._initialized:
                raise BrowserRefused("BROWSER_OWNER_CONTROL_REQUIRED")
            install = getattr(self._executor, "import_session", None)
            if install is None:
                raise BrowserRefused("BROWSER_SESSION_UNAVAILABLE")
            async with asyncio.timeout(30):
                await install(state.for_origins(approved_origins), approved_origins)
            await self._check()

    async def enter_standby(self) -> None:
        """A goal finished while One holds the browser: keep it open, spend nothing."""
        async with self._lock:
            await self._check()
            if not self.held_by_agent or self._standby:
                raise BrowserRefused("BROWSER_CONTROL_CHANGED")
            self._active_seconds += max(0.0, self._clock() - self._agent_started)
            self._standby = True
            self._revision += 1
            self._last_activity = self._clock()
            self._notify()

    async def leave_standby(self) -> None:
        """A new owner command starts work in the browser One already holds."""
        async with self._lock:
            await self._check()
            if not self.standby:
                raise BrowserRefused("BROWSER_CONTROL_CHANGED")
            self._standby = False
            self._agent_started = self._last_activity = self._clock()
            self._stale_actions = 0
            self._revision += 1
            self._notify()

    async def resume_agent(self, *, standby: bool = False) -> BrowserFrame:
        """Hand the browser back to One, working or (``standby``) waiting for a command."""
        async with self._lock:
            await self._check()
            if self._mode != "owner":
                raise BrowserRefused("BROWSER_CONTROL_CHANGED")
            if self._secret_entry:
                raise BrowserRefused("BROWSER_SECRET_FIELDS_NOT_CLEARED")
            clear = getattr(self._executor, "require_clear_secret_inputs", None)
            if clear is not None:
                await clear()
            # Observe under owner control first. No credential-entry frames are
            # delivered to the model until explicit handback succeeds.
            action = BrowserAction(
                operation="observe", sequence=self.next_sequence, control_epoch=self._epoch
            )
            scope = BrowserExecutionScope(
                sequence=action.sequence,
                control_epoch=action.control_epoch,
                actor="owner",
                deadline_at=min(float(self.binding.expires_at), self._wall_clock() + 30),
            )
            await self._authority.authorize_action(self.binding, action, scope=scope)
            async with asyncio.timeout(scope.remaining(self._wall_clock)):
                frame = await self._executor.execute(action, scope=scope)
            require_frame_geometry(frame, action, self.viewport)
            await self._check()
            self._sequence = action.sequence
            self._frame = frame
            self._record_frame_origin(frame)
            if self.credentials is not None:
                self.credentials.owner_pending = False
                self.credentials.selection = None
            self._mode = "agent"
            self._standby = self._held_by_agent = standby
            self._agent_started = self._clock()
            self._stale_actions = 0
            self._epoch += 1
            self._revision += 1
            self._last_activity = self._clock()
            self._notify()
            return frame

    async def stop(self) -> None:
        # Fence immediately, before waiting for an outstanding call. The driver
        # close interrupts its network and browser; already delivered effects
        # remain in the owning journal.
        self._mode = "stopped"
        self._epoch += 1
        self._revision += 1
        self._frame = None
        self._live_screencast = None
        self._notify()
        await self._executor.close()
        async with self._lock:
            self._initialized = False

    async def close_if_idle(self) -> bool:
        async with self._lock:
            if self._clock() - self._last_activity < 600:
                return False
            self._mode = "stopped"
            self._epoch += 1
            self._revision += 1
            self._frame = None
            self._live_screencast = None
            self._notify()
            await self._executor.close()
            self._initialized = False
            return True
