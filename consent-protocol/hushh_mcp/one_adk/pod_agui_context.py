"""Request-owned dependencies for direct, encrypted One chat in an owner pod."""

from __future__ import annotations

import asyncio
import logging
import os
import tempfile
import time
from collections.abc import Awaitable, Callable
from contextlib import contextmanager, nullcontext
from contextvars import Context
from functools import cached_property
from pathlib import Path
from typing import TYPE_CHECKING, Any
from weakref import WeakSet

from fastapi import HTTPException

from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.pod_adk_session_repository import (
    PodAdkSessionProjection,
    PodAdkSessionRepository,
)
from hushh_mcp.services.chat_key import bind_request_chat_key_owner, request_has_chat_key
from hushh_mcp.services.sandbox_timing import pod_phase

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from google.adk.agents import LlmAgent

    from api.routes.one.pod_turn import PodTurnRequest
    from hushh_mcp.one_adk.native_pod_chat import AdmittedNativePodTurn
    from hushh_mcp.one_adk.pod_chat_memory import PodChatMemory

logger = logging.getLogger(__name__)

_projection: PodAdkSessionProjection | None = None
_FIRST_REPLY_PREPARED: WeakSet[Any] = WeakSet()
_FIRST_REPLY_TASKS: set[asyncio.Task[None]] = set()
_TERMINAL_MANAGERS: dict[tuple[str, str, str], Any] = {}


class PodChatContext:
    async def _propose_task(self, **fields):
        from hushh_mcp.services.pod_chat_task_journal import Propose
        from hushh_mcp.services.pod_chat_tasks import ChatTasks

        proposal = Propose(**fields)
        task = await ChatTasks(self, proposal.conversation_id).propose(proposal)
        await self.require_access()
        return {"status": task.state, "task_id": str(task.task_id), "confirmation_required": True}

    async def _finish_snapshot(self, _input: Any) -> None:
        await self.require_access()
        # Native chat awaits both phases. AG-UI detaches its post-turn hook.
        started = time.monotonic()
        await self.projection.snapshot(force_save=False)
        pod_phase("chat_snapshot", started)
        await self.require_access()

    async def _finish_post_turn(self, memory: Any, input: Any) -> None:
        await self.require_access()
        started = time.monotonic()
        await self.projection.snapshot(force_save=True)
        pod_phase("chat_checkpoint", started)
        from hushh_mcp.one_adk.native_pod_chat import AdmittedNativePodTurn
        from hushh_mcp.one_adk.pod_chat_titles import schedule_title
        from hushh_mcp.one_adk.pod_chat_transport import pod_chat_draining

        if not pod_chat_draining() and isinstance(getattr(input, "thread_id", None), str):
            native = isinstance(input, AdmittedNativePodTurn)
            if not native or input.decision is None:
                schedule_title(
                    self,
                    input.thread_id,
                    run_id=input.run_id if native else None,
                    model=getattr(self, "_title_model", None),
                )
        wrote = False
        if memory is not None:
            wrote = bool(await memory.commit(input))
        if wrote:
            await self.require_access()
            projection = getattr(self.authority, "recovery_projection", None)
            if projection is not None:
                await projection.recover(self.log, force_save=True)
            await self.require_access()

    async def _finish_turn(self, memory: Any, input: Any) -> None:
        await self._finish_snapshot(input)
        await self._finish_post_turn(memory, input)

    def __init__(
        self, authorization: str | None, *, needs_key: bool = True, browser_runtime: Any = None
    ) -> None:
        from api.routes.one.pod_session import verified_session
        from hushh_mcp.services.pod_memory_service import _resolve_log
        from hushh_mcp.services.pod_session_authority import ROLE_APP, SCOPE_PKM_READ

        self.authorization = authorization
        self.authority, self.claims = verified_session(
            authorization, role=ROLE_APP, scope=SCOPE_PKM_READ
        )
        self.owner = str(self.claims.get("user_id") or "")
        self.hushh_id = str(self.claims.get("hushh_id") or "")
        if not self.owner or not self.hushh_id or self.hushh_id != os.environ.get("HUSSH_ID"):
            raise HTTPException(403, detail={"code": "POD_CHAT_OWNER_MISMATCH"})
        global _projection
        authority_log = getattr(getattr(self.authority, "_store", None), "_log", None)
        if _projection is not None:
            self.log = _projection.log
        elif (
            authority_log is not None and getattr(authority_log, "_owner_id", None) == self.hushh_id
        ):
            self.log = authority_log
        else:
            self.log = _resolve_log()
        if self.log is None or self.log._owner_id != self.hushh_id:
            raise HTTPException(503, detail={"code": "POD_CHAT_RECOVERY_UNAVAILABLE"})
        bind_request_chat_key_owner(self.owner)
        if needs_key and not request_has_chat_key(self.owner):
            raise HTTPException(403, detail={"code": "CHAT_KEY_REQUIRED"})
        if _projection is None:
            _projection = PodAdkSessionProjection(
                owner_id=self.owner, hushh_id=self.hushh_id, log=self.log
            )
        if _projection.owner_id != self.owner or _projection.hushh_id != self.hushh_id:
            raise HTTPException(403, detail={"code": "POD_CHAT_OWNER_MISMATCH"})
        self.projection = _projection
        self.sessions = EncryptedAdkSessionService(
            repository=PodAdkSessionRepository(
                projection=_projection, require_access=self._require_session_access
            )
        )
        self.runtime: Any = None
        from hushh_mcp.services.pod_mcp_approval import PodMcpApprovalPort

        self.mcp_approval = PodMcpApprovalPort(self)
        from hushh_mcp.services.pod_action_checkpoints import MCP_OBJECT, PodActionCheckpointStorage
        from hushh_mcp.services.pod_mcp_pending import PodMcpPendingStore

        self.mcp_pending = PodMcpPendingStore(
            PodActionCheckpointStorage(
                owner=self.owner,
                hushh_id=self.hushh_id,
                store=self.log._store,
                require_access=self.require_access,
                slot=MCP_OBJECT,
            )
        )
        from hushh_mcp.services.pod_browser.task_runtime import BrowserTaskRuntime
        from hushh_mcp.services.pod_upgrade_admission import pod_incarnation

        self.browser_runtime = (
            browser_runtime if isinstance(browser_runtime, BrowserTaskRuntime) else None
        )
        self._browser_incarnation = pod_incarnation()

    @property
    def subject_id(self) -> str:
        """The signed-in device this request came from."""
        return str(getattr(self, "claims", {}).get("subject_id") or "")

    async def _browser_access(self) -> None:
        from hushh_mcp.services.pod_session_authority import SCOPE_BROWSER_INVOKE

        await self._require_browser_session(SCOPE_BROWSER_INVOKE)

    async def _browser_history_access(self) -> None:
        from hushh_mcp.services.pod_session_authority import SCOPE_BROWSER_OBSERVE

        await self._require_browser_session(SCOPE_BROWSER_OBSERVE)

    async def _require_browser_session(self, scope: str) -> None:
        from api.routes.one.pod_session import verified_session
        from hushh_mcp.services.pod_browser.contracts import BrowserRefused
        from hushh_mcp.services.pod_session_authority import (
            ROLE_APP,
            PodSessionRefused,
        )
        from hushh_mcp.services.pod_upgrade_admission import pod_incarnation

        try:
            await self.require_access()
            authority, claims = verified_session(self.authorization, role=ROLE_APP, scope=scope)
            if (
                authority is not self.authority
                or claims != self.claims
                or authority.environment not in {"dev", "development", "uat"}
                or pod_incarnation() != self._browser_incarnation
            ):
                raise BrowserRefused("BROWSER_OWNER_REFUSED")
        except (HTTPException, PodSessionRefused):
            raise BrowserRefused("BROWSER_OWNER_REFUSED") from None

    def _browser_scope(self):
        from hushh_mcp.one_adk.computer_use_agent import browser_task_invocation
        from hushh_mcp.services.pod_browser.task_contracts import BrowserOwnerAccess
        from hushh_mcp.services.pod_session_authority import SCOPE_BROWSER_INVOKE

        runtime = getattr(self, "browser_runtime", None)
        if (
            runtime is None
            or not runtime.capability().available
            or SCOPE_BROWSER_INVOKE not in set(self.claims.get("scopes") or [])
            or self.authority.environment not in {"dev", "development", "uat"}
        ):
            return nullcontext()
        raw_conv = getattr(self, "_active_conversation_id", None)
        clean_conv = (
            raw_conv
            if isinstance(raw_conv, str)
            and 1 <= len(raw_conv) <= 256
            and all(ch.isalnum() or ch in "_.:-" for ch in raw_conv)
            else None
        )
        owner = BrowserOwnerAccess(
            owner_id=self.owner,
            pod_id=self.hushh_id,
            incarnation=self._browser_incarnation,
            expires_at=int(self.claims["exp"]),
            check=self._browser_access,
            environment="uat" if self.authority.environment == "uat" else "development",
            conversation_id=clean_conv,
        )
        return browser_task_invocation(runtime, owner)

    def _terminal_scope(self):
        from hushh_mcp.one_adk.terminal_tools import (
            TerminalOwnerAccess,
            terminal_session_invocation,
        )
        from hushh_mcp.services.agent_sandbox.process_session_manager import (
            SandboxProcessSessionManager,
        )
        from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime
        from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT

        scopes = set(getattr(self, "claims", {}).get("scopes") or [])
        terminal_enabled = hosted_ace_runtime() or os.getenv(
            "HUSSH_SANDBOX_TERMINAL_ENABLED", ""
        ).strip().lower() in {"1", "true"}
        if not terminal_enabled or SCOPE_POD_ACT not in scopes:
            return nullcontext()
        owner = str(getattr(self, "owner", "") or "").strip()
        hushh_id = str(getattr(self, "hushh_id", "") or "").strip()
        if not owner or not hushh_id:
            return nullcontext()
        lease_id = (os.getenv("HUSSH_LEASE_ID") or "lease_active").strip() or "lease_active"
        key = (owner, hushh_id, lease_id)
        manager = _TERMINAL_MANAGERS.get(key)
        if manager is None:
            workspace_root = Path("/workspace")
            if not (workspace_root.is_dir() and os.access(workspace_root, os.W_OK)):
                workspace_root = Path(tempfile.gettempdir()) / f"hussh-workspace-{hushh_id}"
                workspace_root.mkdir(parents=True, exist_ok=True)
            egress_proxy = (os.getenv("HTTP_PROXY") or os.getenv("HTTPS_PROXY") or "").strip()
            manager = SandboxProcessSessionManager(
                workspace_root,
                egress_proxy_url=egress_proxy or None,
            )
            _TERMINAL_MANAGERS[key] = manager
        access = TerminalOwnerAccess(
            owner_id=owner,
            lease_id=lease_id,
            workspace_id=f"ws_{hushh_id[:16]}",
            credential_approval_verified=False,
            subject_id=self.subject_id,
        )
        return terminal_session_invocation(manager, access)

    async def _require_session_access(self) -> None:
        """Revalidate this request's authority; the repository owns its log fence."""
        from api.routes.one.pod_session import _refuse, verified_session
        from hushh_mcp.services.pod_session_authority import (
            ROLE_APP,
            SCOPE_PKM_READ,
            PodSessionRefused,
            schedule_fenced_pod_retirement,
        )

        authority, claims = verified_session(
            self.authorization, role=ROLE_APP, scope=SCOPE_PKM_READ
        )
        if authority is not self.authority or claims != self.claims:
            raise HTTPException(403, detail={"code": "POD_CHAT_SESSION_CHANGED"})
        try:
            await authority.require_held()
        except PodSessionRefused as exc:
            if exc.code == "fenced":
                schedule_fenced_pod_retirement("chat_session_refused")
            raise _refuse(exc) from exc

    async def require_access(self) -> None:
        await self._require_session_access()
        await self.log.require_open()

    async def _files_access(self, *, manage: bool = False) -> None:
        from api.routes.one.pod_session import verified_session
        from hushh_mcp.services.pod_session_authority import ROLE_APP

        await self.require_access()
        verified_session(
            self.authorization, role=ROLE_APP, scope="files.manage" if manage else "files.read"
        )

    async def _files_manage(self) -> None:
        await self._files_access(manage=True)

    async def _mcp_owner_admission(self, context: Any) -> bool:
        from secrets import compare_digest

        from hushh_mcp.one_adk.request_secrets import resolve_request_secret

        await self.require_access()
        return context.user_id == self.owner and compare_digest(
            resolve_request_secret(context.state.get("hussh:consent_token")),
            self.authority.local_token(self.claims),
        )

    def prepare_first_reply(self) -> None:
        """Once per agent start, read saved details in the background.

        The first read without a sealed summary covers the whole history, so it
        starts when the app opens instead of when the first message arrives.
        """
        if self.log in _FIRST_REPLY_PREPARED:
            return
        _FIRST_REPLY_PREPARED.add(self.log)
        # An empty context: the request's chat key must not outlive the request.
        task = asyncio.create_task(self._prepare_first_reply(), context=Context())
        _FIRST_REPLY_TASKS.add(task)
        task.add_done_callback(_FIRST_REPLY_TASKS.discard)

    async def _prepare_first_reply(self) -> None:
        from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
        from hushh_mcp.services.pod_agent_chat_store import PodAgentChatStore
        from hushh_mcp.services.pod_pkm_resolver import resolve_pod_pkm_store

        started = time.monotonic()
        try:
            # One after the other: each may hold a full history read.
            await self._core_files.list_overrides(self.owner)
            await resolve_pod_pkm_store(self.owner)
            # Without a starting point the first Send reads the whole history and
            # can pass its deadline on a large account.
            await PodActionProposalStore(
                log_resolver=lambda: self.log, hushh_id=self.hushh_id
            ).prepare()
            await PodAgentChatStore(
                owner_user_id=self.owner,
                hushh_id=self.hushh_id,
                log=self.log,
                require_access=self.require_access,
                agent_id="agent_one",
            ).prepare()
        except Exception as exc:  # noqa: BLE001 - the first message reads for itself
            _FIRST_REPLY_PREPARED.discard(self.log)
            logger.warning("pod_chat.first_reply_prepare_failed kind=%s", type(exc).__name__)
            return
        logger.info(
            "pod_chat.first_reply_prepared duration_ms=%d",
            int((time.monotonic() - started) * 1000),
        )

    @cached_property
    def _core_files(self):
        # AG-UI prepares and runs the same request in separate runtime scopes.
        from hushh_mcp.one_adk.core_files_tools import PodCommitLogCoreFilesStore

        return PodCommitLogCoreFilesStore(self.log, self.require_access)

    @cached_property
    def _personal_ledger(self):
        from hushh_mcp.one_adk.pod_personal_ledger import PodCommitLogPersonalLedgerStore

        return PodCommitLogPersonalLedgerStore(self.log, self.require_access)

    @contextmanager
    def runtime_scope(self):
        from hushh_mcp.adk_bridge.dispatch import bind_specialist_runtime
        from hushh_mcp.one_adk.core_files_tools import pod_core_files_scope
        from hushh_mcp.one_adk.mcp_call_approval import bind_mcp_approval_port
        from hushh_mcp.one_adk.mcp_pending_call import private_pending_call_scope
        from hushh_mcp.one_adk.pod_chat_tools import (
            PodChatSessionAccess,
            pod_chat_session_scope,
        )
        from hushh_mcp.one_adk.pod_personal_ledger import pod_personal_ledger_scope
        from hushh_mcp.one_adk.tasks_feed_tools import (
            OwnerFeedPodFeedPort,
            PodCommitLogTasksStore,
            pod_tasks_feed_scope,
        )
        from hushh_mcp.services.pod_files.runtime import files_access

        if self.runtime is None:
            raise RuntimeError("Pod chat runtime is unavailable.")
        with (
            bind_specialist_runtime(self.runtime),
            bind_mcp_approval_port(self.mcp_approval),
            private_pending_call_scope(self.mcp_pending),
            pod_chat_session_scope(
                PodChatSessionAccess(
                    owner_id=self.owner,
                    sessions=self.sessions,
                    require_access=self.require_access,
                    propose_task=self._propose_task,
                    log=self.log,
                )
            ),
            pod_tasks_feed_scope(
                tasks_port=PodCommitLogTasksStore(self.log, self.require_access),
                feed_port=OwnerFeedPodFeedPort(),
            ),
            pod_core_files_scope(self._core_files),
            pod_personal_ledger_scope(self._personal_ledger),
            files_access(self._files_access, manage=self._files_manage),
            self._browser_scope(),
            self._terminal_scope(),
        ):
            yield

    async def _prepare_text_head(
        self, options: PodTurnRequest, *, include_client_receipt_tools: bool = True
    ) -> tuple[LlmAgent, PodChatMemory | None, Callable[[Any], Awaitable[None]]]:
        """Resolve the owner-authorized model, specialist runtime, and turn memory."""
        from api.routes.one.pod_turn import (
            _require_local_puppy_admission,
            _resolve_model,
            _resolve_owner_target,
        )
        from hushh_mcp.one_adk.agent_tree import build_one_text_agent
        from hushh_mcp.one_adk.text_runtime import _runtime_model
        from hushh_mcp.services.pod_specialist_runtime import build_pod_specialist_runtime

        await self.require_access()
        token = self.authority.local_token(self.claims)
        provider, model = _resolve_model(options)
        if provider == "puppy":
            await _require_local_puppy_admission(
                self.claims,
                str(options.puppy_device_id or ""),
                user_id=self.owner,
                hushh_id=self.hushh_id,
            )
            options = options.model_copy(update={"runtime_credential": token})
        options, (provider, model, mode) = _resolve_owner_target(options, provider, model)
        self.runtime = build_pod_specialist_runtime(
            user_id=self.owner,
            hushh_id=self.hushh_id,
            session_owner_id=self.owner,
            consent_token=token,
            provider=provider,
            model=model,
            runtime_mode=mode,
            credential=options.runtime_credential,
            credential_transport=options.runtime_credential_transport,
            vertex_project=options.vertex_project,
            vertex_location=options.vertex_location,
            data_door_grants=options.data_door_grants or {},
            puppy_device_id=options.puppy_device_id,
            verifier=self.authority.local_verifier(self.claims),
        )
        owner_model = _runtime_model(
            runtime_model=model,
            runtime_provider=provider,
            runtime_mode=mode,
            runtime_credential=options.runtime_credential,
            puppy_device_id=options.puppy_device_id,
            runtime_credential_transport=(
                "vertex_api_key"
                if options.runtime_credential_transport == "vertex_api_key"
                else "developer_api"
            ),
            runtime_vertex_project=options.vertex_project,
            runtime_vertex_location=options.vertex_location,
        )
        self._title_model = owner_model
        from hushh_mcp.one_adk.pod_chat_memory import _memory_store, build_memory_hooks
        from hushh_mcp.services.pod_memory_document import has_memory_document

        # ``native_app_setup`` took about 1 s on Dev (2026-12-18) with no breakdown.
        # Numbers only, correlated by the edge request number.
        started = time.monotonic()
        await self._core_files.list_overrides(self.owner)
        pod_phase("native_head_core_files", started)
        started = time.monotonic()
        # An old tab does not say it uses one memory.md, so the pod checks for itself.
        single_memory = options.single_memory or await has_memory_document(**_memory_store(self))
        memory, prepare = await build_memory_hooks(
            self,
            owner_model=owner_model,
            provider=provider,
            model=model,
            single_memory=single_memory,
        )
        pod_phase("native_head_memory_hooks", started)

        from hushh_mcp.services.pod_consent_read import PodConsentReadPort

        started = time.monotonic()
        with self._browser_scope(), self._terminal_scope():
            head = build_one_text_agent(
                model=owner_model,
                allow_workspace_tools=False,
                allow_private_mcp=True,
                include_thought_summaries=True,
                include_client_receipt_tools=include_client_receipt_tools,
                consent_bundle_lookup=PodConsentReadPort(self).lookup,
                single_memory=single_memory,
            )
        pod_phase("native_head_agent_build", started)

        async def prepare_chat(turn: Any) -> None:
            from hushh_mcp.one_adk.conversation_identity import REQUEST_MAIN_CHAT

            # Both transports prepare before their normal get-or-create.
            # The per-request service applies this only on first creation.
            if turn.state.pop(REQUEST_MAIN_CHAT, False) is True:
                self.sessions.request_main_chat(user_id=self.owner, session_id=turn.thread_id)
            await prepare(turn)

        return head, memory, prepare_chat

    def stream_native(
        self, options: PodTurnRequest, turn: AdmittedNativePodTurn
    ) -> AsyncGenerator[bytes, None]:
        from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME, _PrivateLiveAccessPlugin
        from hushh_mcp.one_adk.chat_adk_app import build_native_visual_chat_app
        from hushh_mcp.one_adk.finance_a2ui import STATE_DEV_FINANCE_VISUALS
        from hushh_mcp.one_adk.native_pod_chat import run_native_pod_chat

        self._active_conversation_id = turn.thread_id

        async def prepare():
            from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
            from hushh_mcp.one_adk.empty_reply_retry import empty_reply_retry_plugins

            head, memory, prepare_memory = await self._prepare_text_head(
                options, include_client_receipt_tools=False
            )
            if turn.portfolio_read is not None:
                from google.adk.tools import FunctionTool

                head.tools.append(FunctionTool(turn.portfolio_read.read_portfolio_context))
            if turn.plaid_read is not None:
                from google.adk.tools import FunctionTool

                head.tools.extend(
                    [
                        FunctionTool(turn.plaid_read.read_plaid_mirror),
                        FunctionTool(turn.plaid_read.sync_plaid_connector),
                    ]
                )
            if turn.receipt_read is not None:
                head.tools.extend(turn.receipt_read.tools())
            app = build_native_visual_chat_app(
                head,
                app_name=ONE_APP_NAME,
                plugins=[
                    _PrivateLiveAccessPlugin(self.require_access),
                    *product_activity_plugins("agent_one"),
                    *empty_reply_retry_plugins(),
                ],
                finance_only=turn.state.get(STATE_DEV_FINANCE_VISUALS) is True,
            )
            return app, memory, prepare_memory

        return run_native_pod_chat(self, turn, prepare=prepare, settle=self._finish_turn)

    async def build_agent(self, options: PodTurnRequest):
        from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
        from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME, _PrivateLiveAccessPlugin
        from hushh_mcp.one_adk.agui_factory import build_authenticated_agui
        from hushh_mcp.one_adk.empty_reply_retry import empty_reply_retry_plugins
        from hushh_mcp.one_adk.pod_agui_lifetime import PodTimedADKAgent
        from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService

        head, memory, prepare = await self._prepare_text_head(options)
        agent = build_authenticated_agui(
            head,
            self.sessions,
            app_name=ONE_APP_NAME,
            user_id_extractor=lambda _: self.owner,
            agent_class=PodTimedADKAgent,
            max_concurrent_executions=1,
            memory_service=memory,
            artifact_service=PodEncryptedArtifactService(owner_id=self.owner),
            plugins=[
                _PrivateLiveAccessPlugin(self.require_access),
                *product_activity_plugins("agent_one"),
                *empty_reply_retry_plugins(),
            ],
        )
        agent.configure_pod_turn(
            require_access=self.require_access,
            runtime_scope=self.runtime_scope,
            before_run=prepare,
            after_run=self._finish_snapshot,
            post_run=lambda input: self._finish_post_turn(memory, input),
            mcp_owner_admission=self._mcp_owner_admission,
        )
        return agent
