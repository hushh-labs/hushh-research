"""Durable owner AI identity; keys are reopened only in invocation memory."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from hushh_mcp.services.pod_ai_selection import (
    AiSelection,
    ai_selection_revision,
    read_ai_selection,
)
from hushh_mcp.services.pod_scheduled_checkpoint import ScheduledModelBinding
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

if TYPE_CHECKING:
    from hushh_mcp.adk_bridge.dispatch import SpecialistRuntime
    from hushh_mcp.services.pod_scheduled_authority import ScheduledInvocationAuthority


@dataclass(frozen=True)
class ScheduledModel:
    binding: ScheduledModelBinding
    _kwargs: dict[str, Any] = field(repr=False)

    def build(self) -> Any:
        from hushh_mcp.one_adk.text_runtime import _runtime_model

        try:
            return _runtime_model(**self._kwargs)
        except (ValueError, RuntimeError):
            raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE") from None

    def specialist_runtime(
        self,
        invocation: ScheduledInvocationAuthority,
        token: str,
        *,
        check: Callable[[], Awaitable[None]],
    ) -> SpecialistRuntime:
        from hushh_mcp.services.pod_specialist_runtime import build_pod_specialist_runtime

        return build_pod_specialist_runtime(
            user_id=invocation.owner_id,
            hushh_id=invocation.pod_id,
            session_owner_id=invocation.owner_id,
            consent_token=token,
            provider=self.binding.provider,
            model=self.binding.model,
            runtime_mode=self.binding.runtime_mode,
            credential=self._kwargs.get("runtime_credential"),
            credential_transport=self._kwargs.get("runtime_credential_transport", "developer_api"),
            vertex_project=self._kwargs.get("runtime_vertex_project"),
            vertex_location=self._kwargs.get("runtime_vertex_location"),
            data_door_grants={},
            verifier=invocation.verify,
            owner_read_admission=invocation.owner_read_admission,
            invocation_deadline_ms=invocation.deadline_ms,
            provider_access=check,
        )


def _selected(selection: AiSelection, default_model: str, floor: int) -> ScheduledModel:
    from hushh_mcp.services.pod_ai_selection_check import selection_model

    if (
        selection.issued_at_ms <= 0
        or selection.issued_at_ms > floor
        or not selection.selection_id
        or not selection.api_key
    ):
        raise ScheduleRefused("SCHEDULE_MODEL_SELECTION_INVALID")
    provider = selection.provider
    model = selection_model(provider, selection.model, gemini_default=default_model)
    credential = selection.api_key
    transport = selection.transport or "developer_api"
    if provider == "azure_openai":
        from hushh_mcp.runtime_providers.owner_azure_key import credential_bundle

        credential = credential_bundle(
            endpoint=selection.azure_endpoint or "", deployment=model, api_key=selection.api_key
        )
        destination = {"endpoint": selection.azure_endpoint or "", "transport": "api_key"}
    elif provider == "openai":
        from hushh_mcp.runtime_providers.owner_openai import OPENAI_API_BASE_URL

        destination = {"endpoint": OPENAI_API_BASE_URL, "transport": "api_key"}
    elif provider == "anthropic":
        from hushh_mcp.runtime_providers.owner_anthropic import ANTHROPIC_API_BASE_URL

        destination = {"endpoint": ANTHROPIC_API_BASE_URL, "transport": "api_key"}
    elif provider == "gemini":
        destination = {"transport": transport}
        if transport == "vertex_api_key":
            destination.update(
                project=selection.vertex_project or "", location=selection.vertex_location or ""
            )
        elif transport == "developer_api":
            destination["endpoint"] = "https://generativelanguage.googleapis.com/"
        else:
            raise ScheduleRefused("SCHEDULE_MODEL_SELECTION_INVALID")
    else:
        raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
    binding = ScheduledModelBinding(
        provider=provider,
        model=model,
        runtime_mode="byok",
        selection_revision=floor,
        selection_id=selection.selection_id,
        selection_issued_at_ms=selection.issued_at_ms,
        destination=destination,
    )
    return ScheduledModel(
        binding,
        {
            "runtime_provider": provider,
            "runtime_model": model,
            "runtime_mode": "byok",
            "runtime_credential": credential,
            "runtime_credential_transport": transport,
            "runtime_vertex_project": selection.vertex_project,
            "runtime_vertex_location": selection.vertex_location,
        },
    )


def _default(default_provider: str, default_model: str, floor: int) -> ScheduledModel:
    from hushh_mcp.runtime_providers.azure_openai import azure_openai_topology
    from hushh_mcp.runtime_settings import pod_sentinel_model_enabled, pod_user_adc_enabled

    provider: Literal["gemini", "azure_openai"]
    azure = azure_openai_topology()
    if azure is not None:
        from hushh_mcp.services.pod_workload_identity import workload_client_id

        provider, model, mode = "azure_openai", azure.deployment, "user_azure_mi"
        destination = {
            "endpoint": azure.endpoint,
            "workload_client_id": workload_client_id(),
            "transport": "managed_identity",
        }
    elif pod_sentinel_model_enabled():
        if default_provider != "gemini":
            raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
        from hushh_mcp.runtime_providers.gemini_config import resolve_fleet_model_name
        from hushh_mcp.runtime_providers.sentinel_gemini import (
            sentinel_vertex_location,
            sentinel_vertex_project,
        )

        provider, model, mode = "gemini", resolve_fleet_model_name(default_model), "sentinel_vertex"
        destination = {
            "project": sentinel_vertex_project(),
            "location": sentinel_vertex_location(),
            "transport": "sentinel_vertex",
        }
    elif pod_user_adc_enabled():
        if default_provider != "gemini":
            raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
        from hushh_mcp.runtime_providers.factory import ManagedGeminiRuntimeBinding
        from hushh_mcp.services.pod_inference_bridge import owner_inference_bridge

        configured = ManagedGeminiRuntimeBinding.from_environment()
        if configured.auth_mode != "vertex_adc":
            raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
        bridge = owner_inference_bridge()
        from hushh_mcp.runtime_providers.gemini_config import resolve_fleet_model_name

        provider, model, mode = "gemini", resolve_fleet_model_name(default_model), "user_adc"
        destination = {
            "project": bridge.project if bridge else configured.project,
            "location": configured.primary_location,
            "transport": "vertex_adc",
        }
        if bridge:
            destination["service_account"] = bridge.service_account
    else:
        # No per-turn credential, implicit managed fallback or device grant can
        # turn into unattended processing authority.
        raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
    binding = ScheduledModelBinding(
        provider=provider,
        model=model,
        runtime_mode=mode,
        selection_revision=floor,
        destination=destination,
    )
    return ScheduledModel(
        binding,
        {
            "runtime_provider": provider,
            "runtime_model": model,
            "runtime_mode": mode,
            "runtime_credential": None,
            "managed_location": destination.get("location"),
        },
    )


def _followed_model(
    provider: str, default_model: str, expected: ScheduledModelBinding | None
) -> str:
    """The model work runs on when no sealed selection names one.

    New work takes the owner's current choice. Approved work keeps the exact model it
    was approved on while that model is still offered, so a new default or a different
    chat choice neither stops it nor moves it to a model the owner did not approve.
    """
    from hushh_mcp.runtime_providers.model_catalog import is_selectable_text_model
    from hushh_mcp.services.pod_text_model import owner_text_model

    if (
        provider == "gemini"
        and expected is not None
        and expected.provider == "gemini"
        and is_selectable_text_model(expected.model)
    ):
        return str(expected.model)
    return str(owner_text_model(provider, default_model))


async def approval_model_name(
    log: Any, *, pod_id: str, check: Callable[[], Awaitable[None]]
) -> str:
    """The model newly approved work runs on, as the owner's model picker names it."""
    from hushh_mcp.runtime_providers.model_catalog import text_model_label

    resolved = await resolve_scheduled_model(log, pod_id=pod_id, check=check)
    return text_model_label(resolved.binding.model)


def require_same_ai_choice(approved: Any, current: ScheduledModelBinding) -> None:
    """An update may bring a newer default model. The AI the owner chose may not change with it."""
    try:
        before = ScheduledModelBinding.model_validate(approved)
    except ValueError:
        raise ScheduleRefused("SCHEDULE_TERMS_CHANGED") from None
    if before.model_dump(exclude={"model"}) != current.model_dump(exclude={"model"}):
        raise ScheduleRefused("SCHEDULE_MODEL_CHANGED")


async def resolve_scheduled_model(
    log,
    *,
    pod_id: str,
    check: Callable[[], Awaitable[None]],
    expected: ScheduledModelBinding | None = None,
) -> ScheduledModel:
    from hushh_mcp.services.agent_chat_service import load_one_agent_runtime_manifest
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    await check()
    if (
        not personal_sandbox_workspace_runtime()
        or log is None
        or getattr(log, "_owner_id", None) != pod_id
    ):
        raise ScheduleRefused("SCHEDULE_MODEL_OWNER_REFUSED")
    await log.require_open()
    revision = ai_selection_revision()
    try:
        selection, floor = await read_ai_selection(log, hushh_id=pod_id)
        if expected is not None and (
            expected.selection_revision != floor
            or expected.selection_id != (selection.selection_id if selection else None)
            or expected.selection_issued_at_ms != (selection.issued_at_ms if selection else None)
        ):
            raise ScheduleRefused("SCHEDULE_MODEL_CHANGED")
        manifest = load_one_agent_runtime_manifest()
        default_provider = str(manifest.model.provider or "").strip().lower()
        default_model = str(manifest.model.name or "").strip()
        if not default_model:
            raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
        default_model = _followed_model(default_provider, default_model, expected)
        result = (
            _selected(selection, default_model, floor)
            if selection
            else _default(default_provider, default_model, floor)
        )
    except ScheduleRefused:
        raise
    except (ValueError, RuntimeError):
        raise ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE") from None
    await check()
    if revision != ai_selection_revision() or (expected is not None and result.binding != expected):
        raise ScheduleRefused("SCHEDULE_MODEL_CHANGED")
    return result
