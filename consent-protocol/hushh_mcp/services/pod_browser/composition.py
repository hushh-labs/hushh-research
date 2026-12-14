"""Startup composition of the qualified, public Browser pilot.

The existing release carries reviewed image qualification separately from owner
activation/policy. Startup binds both after authenticated recovery. Interactive
login, retained sessions and selected PKM require their exact owner approvals and
qualified deployment policy; public-only policies continue to refuse them.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

from hushh_mcp.services.pod_ai_selection import ai_selection_revision
from hushh_mcp.services.pod_session_authority import active_session_authority
from hushh_mcp.services.pod_storage import resolve_pod_object_store
from hushh_mcp.services.pod_upgrade_admission import ADMISSION

from .adk_task import NativeAdkBrowserModel
from .contracts import BrowserBinding, BrowserRefused
from .delivery import GcpBrowserDelivery
from .deployment import BrowserDeployment, recovered_browser_deployment
from .dispatch_journal import BrowserDispatchJournal
from .execution_authority import (
    BrowserExecutionAuthority,
    PublicResearchNetworkAuthority,
)
from .information import ScopedProjectionReader
from .information_export import PodScopedExports
from .inpod_launcher import InPodBrowserLauncher, PooledInPodBrowserLauncher
from .owner_model import resolve_owner_browser_model
from .review_client import PodBrowserReviews
from .session_erasure import SessionMutationState, browser_custody_key
from .sessions import BrowserSessions
from .task_contracts import BrowserOwnerAccess
from .task_runtime import BrowserTaskRuntime


class PodBrowserComposition:
    def __init__(
        self,
        *,
        deployment: BrowserDeployment,
        authority,
        log,
        dek: bytes,
        session_lock: asyncio.Lock | None = None,
        session_mutations: SessionMutationState | None = None,
    ) -> None:
        deployment.require_current(authority)
        if log is None or not isinstance(dek, bytes) or len(dek) != 32:
            raise BrowserRefused("BROWSER_RECOVERY_UNAVAILABLE")
        self._deployment, self._authority, self._log = deployment, authority, log
        self._key = browser_custody_key(dek)
        if (
            session_mutations is not None
            and session_lock is not None
            and session_mutations.lock is not session_lock
        ):
            raise BrowserRefused("BROWSER_SESSION_FENCE_UNAVAILABLE")
        self._session_mutations = (
            session_mutations
            if session_mutations is not None
            else SessionMutationState(session_lock)
        )
        self._lock = asyncio.Lock()
        self._owner: str | None = None
        self._runtime: BrowserTaskRuntime | None = None
        self._journal: BrowserDispatchJournal | None = None
        self._closed = False
        self._closing = False
        self._delivery = self._make_delivery()
        if self._delivery is not None:
            self._delivery.require_ready()
        # Pooled supervisor slots in the same owner container, after custody/qualification.
        self._launcher = PooledInPodBrowserLauncher(
            readiness=deployment.readiness,
            network_authority=self._network,
            open_public_web=deployment.public_policy.open_public_web,
            max_concurrent=max(
                1, min(6, int(os.getenv("HUSSH_MAX_CONCURRENT_BROWSER_TASKS", "4") or "4"))
            ),
            slot_factory=lambda **kw: InPodBrowserLauncher.from_container(**kw),
        )

    def _make_delivery(self):
        from browser_runtime.qualification import get_host_capability

        capability = get_host_capability(self._deployment.host_kind)
        if capability is None:
            raise BrowserRefused("BROWSER_TASK_DELIVERY_UNQUALIFIED")
        if capability.delivery_strategy == "resident_inpod":
            return None
        if capability.provider == "gcp" and capability.delivery_strategy == "http_push_task":
            return GcpBrowserDelivery(resolve_pod_object_store())
        if capability.provider == "azure" and capability.delivery_strategy == "queue_pull_loop":
            from .azure_delivery import AzureBrowserDelivery

            return AzureBrowserDelivery()
        raise BrowserRefused("BROWSER_TASK_DELIVERY_UNQUALIFIED")

    def _network(self, binding, consent, authority):
        if self._journal is None:
            raise BrowserRefused("BROWSER_RECOVERY_UNAVAILABLE")
        private_check = getattr(authority, "has_private_context", None)
        return PublicResearchNetworkAuthority(
            binding,
            consent,
            self._journal,
            self._deployment.public_policy,
            has_private_context=private_check if callable(private_check) else None,
        )

    async def _held(self) -> None:
        if self._closed or self._closing:
            raise BrowserRefused("BROWSER_STOPPED")
        self._deployment.require_current(self._authority)
        await self._authority.require_held()
        await self._log.require_open()

    async def bind(self, access: BrowserOwnerAccess) -> BrowserTaskRuntime:
        await access.check()
        await self._held()
        if (
            access.pod_id != self._deployment.pod_id
            or access.incarnation != self._deployment.incarnation
        ):
            raise BrowserRefused("BROWSER_OWNER_REFUSED")
        async with self._lock:
            # close() may have won this lock while the admitted caller waited.
            # Never publish a runtime backed by an already closed launcher.
            await self._held()
            if self._owner is not None and access.owner_id != self._owner:
                raise BrowserRefused("BROWSER_OWNER_REFUSED")
            if self._runtime is not None:
                return self._runtime
            selected = resolve_owner_browser_model(self._held)
            await selected.require_current()
            model = selected.model
            transport = f"{type(model).__module__}.{type(model).__qualname__}"
            ready = self._deployment.readiness
            if (
                self._deployment.host_kind == "gcp_ace"
                and getattr(self._authority, "environment", "") in {"dev", "development", "uat"}
                and not os.getenv("HUSSH_BROWSER_QUALIFICATION_JSON", "")
                and transport == ready.model_transport
                and isinstance(getattr(model, "model", None), str)
                and 1 <= len(model.model) <= 128
            ):
                if model.model != ready.model_name:
                    ready = ready.model_copy(update={"model_name": model.model})
                    self._deployment = self._deployment.model_copy(update={"readiness": ready})
                    self._launcher.readiness = ready
            if (model.model, transport) != (ready.model_name, ready.model_transport):
                raise BrowserRefused("BROWSER_MODEL_TRANSPORT_UNVERIFIED")
            owner_id = access.owner_id
            revision = ai_selection_revision()

            def available() -> None:
                if self._closed or self._closing:
                    raise BrowserRefused("BROWSER_STOPPED")
                self._deployment.require_current(self._authority)
                if ai_selection_revision() != revision:
                    raise BrowserRefused("BROWSER_MODEL_SELECTION_CHANGED")

            async def bound(binding: BrowserBinding) -> None:
                await selected.require_current()
                if (binding.owner_id, binding.pod_id, binding.incarnation) != (
                    owner_id,
                    self._deployment.pod_id,
                    self._deployment.incarnation,
                ):
                    raise BrowserRefused("BROWSER_BINDING_REFUSED")

            from hushh_mcp.hushh_adk.manifest import ManifestLoader
            from hushh_mcp.services.pod_hub_client import PodHubClient

            journal = BrowserDispatchJournal(
                self._log, key=self._key, owner_id=owner_id, pod_id=access.pod_id
            )
            reviews = PodBrowserReviews(
                key=self._key,
                pod_key_id=self._authority.pod_key_id,
                environment=self._authority.environment,
                epoch=self._authority.epoch,
                check_binding=bound,
                client=PodHubClient(timeout_seconds=10),
            )
            manifest = ManifestLoader.load(
                str(Path(__file__).resolve().parents[2] / "agents/computer_use/agent.yaml")
            )
            await access.check()
            await selected.require_current()
            store = resolve_pod_object_store()
            from .credential_transient import production_credential_source

            credential_source = production_credential_source(
                log=self._log,
                owner_id=owner_id,
                pod_id=access.pod_id,
                incarnation=access.incarnation,
                check=self._held,
            )

            async def session_allowed():
                from hushh_mcp.services.pod_config import resolve_pod_config

                await self._held()
                if (
                    await resolve_pod_config(self._log, hushh_id=access.pod_id)
                ).session_only_lockdown:
                    raise BrowserRefused("BROWSER_SESSION_ONLY")

            def sessions(consent):
                return BrowserSessions(
                    owner_id=owner_id,
                    store=store,
                    log=self._log,
                    custody_key=self._key,
                    consent=consent,
                    readiness=ready,
                    fence_live_contexts=runtime.fence_live_contexts,
                    check_session_allowed=session_allowed,
                    mutations=self._session_mutations,
                )

            runtime = BrowserTaskRuntime(
                owner_id=owner_id,
                pod_id=access.pod_id,
                incarnation=access.incarnation,
                launcher=self._launcher,
                model=NativeAdkBrowserModel(manifest, model),
                reviews=reviews,
                source=ScopedProjectionReader(
                    PodScopedExports(PodHubClient(timeout_seconds=10), bound)
                ),
                authority_factory=lambda binding, consent: BrowserExecutionAuthority(
                    binding, consent, journal, self._deployment.public_policy
                ),
                log=self._log,
                admission=ADMISSION,
                availability_check=available,
                sessions_factory=sessions,
                public_research_only=not self._deployment.public_policy.interactive,
                open_public_web=self._deployment.public_policy.open_public_web,
                delivery=self._delivery,
                credential_source=credential_source,
                session_context_check=session_allowed,
                session_mutations=self._session_mutations,
                environment=(
                    "uat" if getattr(self._authority, "environment", "") == "uat" else "development"
                ),
            )
            self._journal, self._owner, self._runtime = journal, owner_id, runtime
            return runtime

    async def close(self) -> None:
        async with self._lock:
            if self._closed:
                return
            self._closing = True
            try:
                if self._runtime is not None:
                    await self._runtime.drain()
            finally:
                await self._launcher.close()
                self._closed = True
                self._key = b""


def configure_browser_startup(
    *, authority, log, dek, session_lock=None, session_mutations=None
) -> PodBrowserComposition | None:
    if os.getenv("POD_COMPUTER_USE_ENABLED", "").lower() not in {"1", "true"}:
        return None
    deployment = recovered_browser_deployment(authority)
    return PodBrowserComposition(
        deployment=deployment,
        authority=authority,
        log=log,
        dek=dek,
        session_lock=session_lock,
        session_mutations=session_mutations,
    )


async def bind_browser_owner(app, access: BrowserOwnerAccess) -> None:
    composition = getattr(app.state, "browser_composition", None)
    if not isinstance(composition, PodBrowserComposition):
        return
    try:
        app.state.browser_task_runtime = await composition.bind(access)
    except BrowserRefused as exc:
        # Discovery remains useful when a cloud/model gate is not qualified.
        # Never replace a previously bound runtime with a different owner.
        app.state.browser_unavailable_code = exc.code


def install_browser_startup(app, *, log, dek: bytes, logger) -> None:
    """Adopt the restricted launcher only after the pod's authenticated recovery."""
    from .inpod_launcher import discard_bootstrap_channel

    try:
        authority = active_session_authority()
        if authority is None:
            raise BrowserRefused("BROWSER_RECOVERY_UNAVAILABLE")
        cleanup = getattr(app.state, "browser_session_cleanup", None)
        composition = configure_browser_startup(
            authority=authority,
            log=log,
            dek=dek,
            session_mutations=cleanup.mutations if cleanup is not None else None,
        )
        app.state.browser_composition = composition
    except BrowserRefused as exc:
        discard_bootstrap_channel()
        app.state.browser_unavailable_code = exc.code
        logger.warning("pod.browser_unavailable code=%s", exc.code)


async def hold_browser_delivery(app, payload: dict, *, check) -> dict:
    """A delivery attaches to memory; it never reconstructs a goal after restart."""
    from hushh_mcp.services.pod_role import require_serving_role

    from .delivery import BrowserDelivery, hold_delivery

    delivery = BrowserDelivery.model_validate(payload)

    async def current():
        await check()
        await require_serving_role()

    await current()
    composition = getattr(app.state, "browser_composition", None)
    runtime = getattr(app.state, "browser_task_runtime", None)
    if not isinstance(composition, PodBrowserComposition) or not isinstance(
        runtime, BrowserTaskRuntime
    ):
        return {"state": "interrupted"}
    await composition._held()
    return await hold_delivery(runtime, delivery, check=current)
