"""Authenticated, non-persistent runtime-provider checks for Connections."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from google.genai import types as genai_types
from pydantic import BaseModel, Field, SecretStr

from api.middleware import require_firebase_auth
from api.middlewares.rate_limit import RateLimits, limiter
from api.routes.one.runtime_placement import (
    _require_unassigned_byoc,
    observe_managed_cloud,
    require_byoc_setup_enabled,
)
from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.runtime_providers import build_generate_content_config
from hushh_mcp.runtime_providers.factory import (
    ManagedGeminiRuntimeBinding,
    build_runtime_client,
)
from hushh_mcp.runtime_providers.owner_anthropic import (
    OWNER_ANTHROPIC_MODE,
    OwnerAnthropicModeMismatch,
    build_owner_anthropic_transport,
    owner_anthropic_model,
)
from hushh_mcp.runtime_providers.owner_openai import (
    OWNER_OPENAI_MODE,
    OwnerOpenAIModeMismatch,
    build_owner_openai_transport,
    owner_openai_model,
)
from hushh_mcp.services.ai_connection_gate import on_ai_connection_verified
from hushh_mcp.services.owner_hosting_choice import (
    write_cloud_setup_marker as _write_cloud_setup_marker,
)
from hushh_mcp.services.personal_agent_registry_repo import (
    PersonalAgentRegistryRepo,
    registry_host_snapshot,
)
from hushh_mcp.services.placement_observation import read_optional_placement
from hushh_mcp.services.user_cloud_service import resolve_user_cloud

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/runtime", tags=["One runtime configuration"])

_ONE_RUNTIME_MODEL = (
    ManifestLoader.load(
        str(Path(__file__).resolve().parents[3] / "hushh_mcp" / "agents" / "one" / "agent.yaml")
    )
    .model_config_for_runtime()
    .name
)
_PROBE_TIMEOUT_SECONDS = 8.0
_VERTEX_PROJECT_RE = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
_VERTEX_LOCATION_RE = re.compile(r"^(?:global|us|eu|[a-z]+-[a-z]+[0-9]+)$")


class GeminiCredentialValidationRequest(BaseModel):
    credential: SecretStr = Field(min_length=1, max_length=12_000)
    transport: Literal["developer_api", "vertex_api_key"] = "developer_api"
    vertex_project: str | None = Field(default=None, max_length=30)
    vertex_location: str | None = Field(default=None, max_length=64)


class GeminiCredentialValidationResponse(BaseModel):
    status: Literal["ready"]


class OpenAICredentialValidationRequest(BaseModel):
    credential: SecretStr = Field(min_length=1, max_length=12_000)
    model: str | None = Field(default=None, max_length=128)


class OpenAICredentialValidationResponse(BaseModel):
    status: Literal["ready"]


class AnthropicCredentialValidationRequest(BaseModel):
    credential: SecretStr = Field(min_length=1, max_length=12_000)
    model: str | None = Field(default=None, max_length=128)


class AnthropicCredentialValidationResponse(BaseModel):
    status: Literal["ready"]


class ManagedGeminiReadinessResponse(BaseModel):
    status: Literal["ready"]
    model: str
    location: str | None
    provider: Literal["azure_openai", "vertex"] = "vertex"
    fallback_used: bool = False


_managed_readiness_cache: tuple[float, ManagedGeminiReadinessResponse] | None = None
_managed_readiness_binding: tuple[str, str] | None = None
_MANAGED_READINESS_TTL_SECONDS = 60.0


def _safe_failure_code(exc: Exception) -> str:
    # Classify without logging or reflecting provider text: it can contain
    # request metadata and must never be associated with a user's secret.
    status_code = getattr(exc, "status_code", None)
    if not isinstance(status_code, int) or isinstance(status_code, bool):
        status_code = getattr(getattr(exc, "response", None), "status_code", None)
    if status_code == 429:
        return "quota_exhausted"
    if status_code == 403:
        return "permission_denied"
    if status_code == 401:
        return "invalid_key"
    if status_code == 404:
        return "unsupported_model"
    message = str(exc).lower()
    if any(
        token in message
        for token in (
            "quota",
            "rate limit",
            "resource exhausted",
            "resource_exhausted",
            "too many requests",
            "credit balance is too low",
            "429",
        )
    ):
        return "quota_exhausted"
    if "billing" in message:
        return "billing_required"
    if any(
        token in message
        for token in ("serviceusage", "api has not been used", "api is not enabled")
    ):
        return "api_not_enabled"
    if any(token in message for token in ("permission denied", "forbidden", "403")):
        return "permission_denied"
    if any(token in message for token in ("invalid", "api key", "unauth", "permission")):
        return "invalid_key"
    if "model" in message and any(
        token in message for token in ("not found", "unsupported", "unavailable")
    ):
        return "unsupported_model"
    return "temporary_unavailable"


class ManagedGeminiSelectionResponse(BaseModel):
    status: Literal["ready"]
    model: str
    location: str
    # Whether this selection started the person's private agent. Stated rather than
    # implied: "we are building your agent" and "you are on the shared runtime" are
    # different promises and the UI must be able to tell them apart.
    agentScheduled: bool
    agentReason: str


async def _managed_readiness() -> ManagedGeminiReadinessResponse:
    """Cached, output-suppressed proof that the attached identity can generate."""
    global _managed_readiness_cache, _managed_readiness_binding
    from hushh_mcp.runtime_providers.managed_text import (
        managed_text_binding,
        managed_text_policy,
    )

    try:
        policy = managed_text_policy()
        cache_binding = ("vertex", "")
        if policy is not None:
            descriptor = managed_text_binding(scope="one_text_chat")
            cache_binding = (policy["generation"], descriptor["config_fingerprint"])
        else:
            from hushh_mcp.managed_ai_config import (
                load_managed_runtime_policy,
                sandbox_managed_azure_enabled,
            )

            if sandbox_managed_azure_enabled():
                transport = load_managed_runtime_policy()
                if transport is None:
                    raise ValueError("Sandbox Azure transport is unavailable")
                cache_binding = ("sandbox_azure", transport["config_fingerprint"])
    except Exception:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "MANAGED_GEMINI_NOT_READY",
                "status": "temporary_unavailable",
            },
        ) from None
    now = time.monotonic()
    if (
        _managed_readiness_cache
        and _managed_readiness_binding == cache_binding
        and now - _managed_readiness_cache[0] <= _MANAGED_READINESS_TTL_SECONDS
    ):
        return _managed_readiness_cache[1]
    return await _probe_managed_gemini(policy=policy, cache_binding=cache_binding)


def _cloud_status_unavailable() -> HTTPException:
    return HTTPException(
        status_code=503,
        detail={
            "code": "CLOUD_STATUS_UNAVAILABLE",
            "message": "Cloud status is unavailable. Try again.",
        },
    )


def _cloud_configuration_changed() -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={
            "code": "CLOUD_CONFIGURATION_CHANGED",
            "message": "Cloud setup changed. Refresh and try again.",
        },
    )


@router.post("/managed/select", response_model=ManagedGeminiSelectionResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def select_managed_gemini(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ManagedGeminiSelectionResponse:
    """A person chose the hussh-managed runtime. Verify it, then start their agent.

    THE GAP THIS CLOSES
    -------------------
    Managed is the DEFAULT connection mode, and choosing it used to be an entirely
    client-side act: the webapp wrote the mode into the user's own PKM vault and
    contacted no server route at all. ``GET /managed/readiness`` existed but had zero
    callers anywhere in the webapp. So for the majority of users the server never
    learned an AI connection had been established -- the provisioning gate had
    exactly one caller, the BYOK validate route, and the default onboarding path
    completed with no pod, no error, and nothing anywhere saying so.

    WHY IT PROBES RATHER THAN TAKING THE CLIENT'S WORD
    -------------------------------------------------
    The founder's rule is validate-then-provision, and it has to mean the same thing
    in both modes or it is not a rule. A BYOK key earns a pod by answering a real
    generation request; managed earns one the same way. Accepting "I picked managed"
    as proof would reintroduce exactly the failure the gate exists to prevent -- a
    billable host behind an event that says nothing about whether the agent can think.

    The probe is the same one ``/managed/readiness`` serves, cache included, because
    the managed binding is process-wide: it is the fleet's own identity, so one
    verification genuinely answers for every caller. The gate runs on a cache hit too
    -- it is idempotent by registry status, so the pod decision belongs to the user
    and the probe result belongs to the process.

    A failed probe is a 503 and NO provisioning. That is the honest ordering: a
    person whose runtime cannot generate does not get a host that cannot serve.

    THE BYOC EXCEPTION, WHICH IS THE SAME RULE
    ------------------------------------------
    A person with a PROVEN user-owned cloud never touches the fleet binding: their
    pod generates on their own project's Vertex ADC (``user_adc``), so probing
    hushh's fleet identity answers nothing about THEIR runtime -- and couples their
    journey to hushh's billing state (observed 2026-08-20: fleet Vertex in dunning
    denied every BYOC onboarding despite every BYOC pod being unaffected). Their
    validate-then-provision evidence is the authorization proof itself: hushh
    minted a real token against their bootstrap account (a form cannot set it),
    and the first pod turn asserts ``runtimeMode=user_adc`` end-to-end.
    """
    repo = PersonalAgentRegistryRepo()
    observed, cloud = await observe_managed_cloud(repo, firebase_uid)
    if cloud is not None and cloud.is_user_owned and cloud.is_ready_to_provision:
        # Re-prove the project is still alive AT SCHEDULE TIME, not just once at save.
        # Authorization is sticky (user_cloud_authorized_at), so without this a user who
        # deleted their project after authorizing would schedule a pod into nothing. The
        # bootstrap SA is the one hushh was authorized to impersonate; a fresh probe of it
        # distinguishes a deleted project (GONE) from a revoked grant (FORBIDDEN) from a
        # transient blip (UNKNOWN, which must never strand a working agent).
        from hushh_mcp.services.user_gcp_bootstrap import (  # noqa: PLC0415
            probe_project_liveness,
        )

        bootstrap_sa = (cloud.bootstrap_sa or "").strip()
        if bootstrap_sa:
            liveness = await asyncio.to_thread(probe_project_liveness, bootstrap_sa=bootstrap_sa)
            try:
                current = registry_host_snapshot(await repo.get(firebase_uid))
            except Exception:  # noqa: BLE001 - retain current authority on uncertainty
                raise _cloud_status_unavailable() from None
            current_cloud = await resolve_user_cloud(firebase_uid, registry_row=current)
            if current_cloud is not None and current_cloud.lookup_failed:
                raise _cloud_status_unavailable()
            if current != observed or current_cloud != cloud:
                raise _cloud_configuration_changed()
            if liveness.is_gone:
                # Parked onboarding authority may have no corresponding registry
                # cloud. Never mark an unrelated/absent row from a parked probe.
                if observed and observed.get("deployment_target"):
                    try:
                        recorded = await repo.mark_needs_reinit(firebase_uid, observed=observed)
                    except Exception:  # noqa: BLE001 - no fresh-setup guidance from failed persistence
                        raise _cloud_status_unavailable() from None
                    if not recorded:
                        raise _cloud_configuration_changed()
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "CLOUD_PROJECT_GONE",
                        "message": "We can't find your cloud project. Reconnect your cloud "
                        "to rebuild your agent.",
                    },
                )
            if liveness.is_forbidden:
                # The project lives but the grant was pulled. Do NOT clear the sticky proof
                # (a running pod, if any, must not be stranded) -- ask them to re-authorize.
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "CLOUD_GRANT_REVOKED",
                        "message": "Hushh's access to your project was removed. Re-run the "
                        "authorization step in your cloud, then try again.",
                    },
                )
            # live OR unknown falls through: uncertainty is not gone.
        verdict = await on_ai_connection_verified(
            user_id=firebase_uid,
            provider="hushh_managed_vertex",
            transport="managed_vertex",
        )
        return ManagedGeminiSelectionResponse(
            status="ready",
            model=_ONE_RUNTIME_MODEL,
            location=(cloud.region or "").strip() or "user-project",
            agentScheduled=bool(verdict.get("scheduled")),
            agentReason=str(verdict.get("reason") or ""),
        )

    readiness = await _managed_readiness()
    verdict = await on_ai_connection_verified(
        user_id=firebase_uid,
        provider="hushh_managed_vertex",
        transport="managed_vertex",
    )
    return ManagedGeminiSelectionResponse(
        status=readiness.status,
        model=readiness.model,
        location=readiness.location or "",
        agentScheduled=bool(verdict.get("scheduled")),
        agentReason=str(verdict.get("reason") or ""),
    )


@router.get("/managed/readiness", response_model=ManagedGeminiReadinessResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def managed_gemini_readiness(
    request: Request,
    _firebase_uid: str = Depends(require_firebase_auth),
) -> ManagedGeminiReadinessResponse:
    """Cached, output-suppressed proof that the attached identity can generate."""
    return await _managed_readiness()


async def _probe_managed_gemini(
    *, policy: dict | None, cache_binding: tuple[str, str]
) -> ManagedGeminiReadinessResponse:
    global _managed_readiness_cache, _managed_readiness_binding
    from hushh_mcp.runtime_providers.managed_text import probe_managed_text_model

    now = time.monotonic()
    try:
        if policy is not None:
            receipt = await asyncio.wait_for(
                probe_managed_text_model(scope="one_text_chat"),
                timeout=20,
            )
            response = ManagedGeminiReadinessResponse(
                status="ready",
                provider=receipt["provider"],
                model=receipt["model"],
                location=receipt["location"] or None,
                fallback_used=receipt["provider"] != policy["selected_provider"],
            )
            _managed_readiness_cache = (time.monotonic(), response)
            _managed_readiness_binding = cache_binding
            return response
        if cache_binding[0] == "sandbox_azure":
            from google.adk.models.llm_request import LlmRequest

            from hushh_mcp.runtime_providers.managed_azure_text import build_azure_text_model

            model = build_azure_text_model(_ONE_RUNTIME_MODEL, capability="one_text_root")
            if model is None:
                raise RuntimeError("Sandbox Azure configuration ended")
            request = LlmRequest(
                model=model.model,
                contents=[
                    genai_types.Content(role="user", parts=[genai_types.Part(text="Reply OK.")])
                ],
                config=genai_types.GenerateContentConfig(max_output_tokens=16),
            )

            async def probe():
                return [item async for item in model.generate_content_async(request)]

            results = await asyncio.wait_for(probe(), timeout=20)
            if not any(
                part.text and not part.thought
                for item in results
                if item.content and not item.error_code
                for part in item.content.parts or []
            ):
                raise RuntimeError("Sandbox Azure returned no usable response")
            response = ManagedGeminiReadinessResponse(
                status="ready",
                provider="azure_openai",
                model=model.model,
                location=None,
            )
            _managed_readiness_cache = (time.monotonic(), response)
            _managed_readiness_binding = cache_binding
            return response
        binding = ManagedGeminiRuntimeBinding.from_environment()
        client = binding.build_direct_client(model=_ONE_RUNTIME_MODEL)
        await asyncio.wait_for(
            client.aio.models.generate_content(
                model=_ONE_RUNTIME_MODEL,
                contents="Reply OK.",
                config=build_generate_content_config(
                    genai_types,
                    _ONE_RUNTIME_MODEL,
                    temperature=0,
                    max_output_tokens=4,
                    thinking_config=genai_types.ThinkingConfig(
                        include_thoughts=False,
                        thinking_level=genai_types.ThinkingLevel.MINIMAL,
                    ),
                    automatic_function_calling=genai_types.AutomaticFunctionCallingConfig(
                        disable=True
                    ),
                ),
            ),
            timeout=_PROBE_TIMEOUT_SECONDS,
        )
        response = ManagedGeminiReadinessResponse(
            status="ready",
            model=_ONE_RUNTIME_MODEL,
            location=binding.primary_location,
        )
        _managed_readiness_cache = (now, response)
        _managed_readiness_binding = cache_binding
        return response
    except Exception as exc:  # noqa: BLE001 - expose only typed readiness evidence
        raise HTTPException(
            status_code=503,
            detail={
                "code": "MANAGED_GEMINI_NOT_READY",
                "status": _safe_failure_code(exc),
            },
        ) from None


@router.post("/gemini/validate", response_model=GeminiCredentialValidationResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def validate_gemini_credential(
    request: Request,
    body: GeminiCredentialValidationRequest,
    _firebase_uid: str = Depends(require_firebase_auth),
) -> GeminiCredentialValidationResponse:
    """Bounded pre-save probe; the credential is never stored server-side."""
    credential = body.credential.get_secret_value()
    project = (body.vertex_project or "").strip()
    location = (body.vertex_location or "").strip()
    if body.transport == "vertex_api_key" and (
        not _VERTEX_PROJECT_RE.fullmatch(project) or not _VERTEX_LOCATION_RE.fullmatch(location)
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "GEMINI_CREDENTIAL_VALIDATION_FAILED",
                "status": "invalid_vertex_configuration",
            },
        )
    if body.transport == "developer_api" and (project or location):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "GEMINI_CREDENTIAL_VALIDATION_FAILED",
                "status": "invalid_vertex_configuration",
            },
        )
    try:
        client = build_runtime_client(
            "gemini",
            credential,
            gemini_byok_transport=body.transport,
            vertex_project=project or None,
            vertex_location=location or None,
        )
        # Model discovery alone does not prove that the credential has usable
        # generation quota. Run one bounded, deterministic request so the user
        # cannot confirm a key that is valid syntactically but exhausted,
        # billing-blocked, or unable to serve One. The response content is
        # deliberately ignored and the credential is never persisted here.
        await asyncio.wait_for(
            client.aio.models.generate_content(
                model=_ONE_RUNTIME_MODEL,
                contents="Reply OK.",
                config=build_generate_content_config(
                    genai_types,
                    _ONE_RUNTIME_MODEL,
                    temperature=0,
                    max_output_tokens=4,
                    thinking_config=genai_types.ThinkingConfig(
                        include_thoughts=False,
                        thinking_level=genai_types.ThinkingLevel.MINIMAL,
                    ),
                    automatic_function_calling=genai_types.AutomaticFunctionCallingConfig(
                        disable=True
                    ),
                ),
            ),
            timeout=_PROBE_TIMEOUT_SECONDS,
        )
    except Exception as exc:  # noqa: BLE001 - preserve a safe public taxonomy
        raise HTTPException(
            status_code=422,
            detail={
                "code": "GEMINI_CREDENTIAL_VALIDATION_FAILED",
                "status": _safe_failure_code(exc),
            },
        ) from None
    finally:
        credential = ""
        project = ""
        location = ""
    # The AI connection just proved itself with a real generation call. THIS is the
    # event that earns a person a pod -- not their login. Provisioning before a key
    # works stands up a billable agent that cannot think; see ai_connection_gate.
    #
    # Fire-and-forget and swallowed by the gate itself: a person testing their API
    # key must never be shown a provisioning error, and the two concerns are
    # unrelated. Idempotent, because this endpoint is a pre-save probe the UI is
    # free to call repeatedly.
    verdict = await on_ai_connection_verified(
        user_id=_firebase_uid, provider="gemini", transport=body.transport
    )
    logger.info("runtime.ai_connection_verified provision=%s", verdict.get("reason"))
    return GeminiCredentialValidationResponse(status="ready")


@router.post("/openai/validate", response_model=OpenAICredentialValidationResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def validate_openai_credential(
    request: Request,
    body: OpenAICredentialValidationRequest,
    _firebase_uid: str = Depends(require_firebase_auth),
) -> OpenAICredentialValidationResponse:
    """Bounded stateless OpenAI probe; the credential is never stored server-side."""
    try:
        model = owner_openai_model(body.model)
    except OwnerOpenAIModeMismatch:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "OPENAI_CREDENTIAL_VALIDATION_FAILED",
                "status": "unsupported_model",
            },
        ) from None
    credential = body.credential.get_secret_value()
    transport: Any = None
    try:
        transport = build_owner_openai_transport(
            runtime_provider="openai",
            runtime_mode=OWNER_OPENAI_MODE,
            credential=credential,
        )
        await asyncio.wait_for(
            transport.aio.models.generate_content(
                model=model,
                contents="Reply OK.",
                config=genai_types.GenerateContentConfig(max_output_tokens=16),
            ),
            timeout=_PROBE_TIMEOUT_SECONDS,
        )
    except Exception as exc:  # noqa: BLE001 - preserve a safe public taxonomy
        raise HTTPException(
            status_code=422,
            detail={
                "code": "OPENAI_CREDENTIAL_VALIDATION_FAILED",
                "status": _safe_failure_code(exc),
            },
        ) from None
    finally:
        credential = ""
        if transport is not None and hasattr(transport, "aclose"):
            try:
                await transport.aclose()
            except Exception:  # noqa: BLE001 - best-effort transport cleanup
                pass
    verdict = await on_ai_connection_verified(
        user_id=_firebase_uid, provider="openai", transport="developer_api"
    )
    logger.info("runtime.ai_connection_verified provision=%s", verdict.get("reason"))
    return OpenAICredentialValidationResponse(status="ready")


@router.post("/anthropic/validate", response_model=AnthropicCredentialValidationResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def validate_anthropic_credential(
    request: Request,
    body: AnthropicCredentialValidationRequest,
    _firebase_uid: str = Depends(require_firebase_auth),
) -> AnthropicCredentialValidationResponse:
    """Bounded stateless Anthropic probe; the credential is never stored server-side."""
    try:
        model = owner_anthropic_model(body.model)
    except OwnerAnthropicModeMismatch:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "ANTHROPIC_CREDENTIAL_VALIDATION_FAILED",
                "status": "unsupported_model",
            },
        ) from None
    credential = body.credential.get_secret_value()
    transport: Any = None
    try:
        transport = build_owner_anthropic_transport(
            runtime_provider="anthropic",
            runtime_mode=OWNER_ANTHROPIC_MODE,
            credential=credential,
        )
        await asyncio.wait_for(
            transport.aio.models.generate_content(
                model=model,
                contents="Reply OK.",
                config=genai_types.GenerateContentConfig(max_output_tokens=16),
            ),
            timeout=_PROBE_TIMEOUT_SECONDS,
        )
    except Exception as exc:  # noqa: BLE001 - preserve a safe public taxonomy
        raise HTTPException(
            status_code=422,
            detail={
                "code": "ANTHROPIC_CREDENTIAL_VALIDATION_FAILED",
                "status": _safe_failure_code(exc),
            },
        ) from None
    finally:
        credential = ""
        if transport is not None and hasattr(transport, "aclose"):
            try:
                await transport.aclose()
            except Exception:  # noqa: BLE001 - best-effort transport cleanup
                pass
    verdict = await on_ai_connection_verified(
        user_id=_firebase_uid, provider="anthropic", transport="developer_api"
    )
    logger.info("runtime.ai_connection_verified provision=%s", verdict.get("reason"))
    return AnthropicCredentialValidationResponse(status="ready")


# --- BYOC: naming and creating the project a person's pod will live in --------------
#
# The frontend asks one question -- "what should we call your cloud?" -- and these three
# routes are behind it. They are deliberately separate from the two connection routes
# above: choosing a runtime is a per-turn credential decision, whereas this creates
# infrastructure a person will own long after they stop using hushh.
#
# None of these provisions a pod. Naming a project is not a working AI connection, so
# `ai_connection_gate` is untouched by them -- the rule that a pod is earned by a
# connection and never by a form still holds.


class ByocProjectSuggestionResponse(BaseModel):
    projectId: str
    displayName: str
    editable: bool
    rationale: str
    creationModes: list[str]
    filesAvailable: bool = False


class ByocProjectCheckRequest(BaseModel):
    projectId: str = Field(min_length=1, max_length=64)


class ByocProjectCheckResponse(BaseModel):
    projectId: str
    valid: bool
    # Tri-state on purpose: None means "could not determine", which is NOT "taken".
    # Rendering it as unavailable would tell people a free name is used.
    available: bool | None
    reason: str


class ByocProjectPlanRequest(BaseModel):
    projectId: str = Field(min_length=1, max_length=64)
    displayName: str = Field(default="", max_length=64)
    parentType: Literal["organization", "folder"] | None = None
    parentId: str = Field(default="", max_length=64)


@router.get("/byoc/project/suggest", response_model=ByocProjectSuggestionResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def suggest_byoc_project(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocProjectSuggestionResponse:
    """The pre-filled, editable name we put in the field.

    Stable for a given person: reload, come back tomorrow, retry a failed creation --
    same name. A suggestion that changed under someone between seeing it and accepting
    it would be a poor thing to do to a person naming infrastructure they will own.
    """
    from hushh_mcp.services.byoc_oauth_authorizer import ByocAuthorizeError
    from hushh_mcp.services.pod_files.selection import require_setup_admission
    from hushh_mcp.services.user_gcp_project import (
        CREATION_DELEGATED,
        CREATION_GUIDED,
        suggest_project_id,
    )

    try:
        await require_setup_admission(firebase_uid)
        files_available = True
    except ByocAuthorizeError:
        files_available = False

    # THEIR saved cloud outranks the deterministic suggestion. The founder hit
    # the trap this closes: the per-person deterministic name collided with their
    # OWN soft-deleted project, so the field prefills an id Google refuses for 30
    # days while their real, authorized project sat one edit away. A person who
    # has already named a cloud gets THAT name back, always.
    saved = await resolve_user_cloud(firebase_uid)
    if saved is not None and (saved.project or "").strip():
        payload = suggest_project_id(firebase_uid).as_dict()
        payload["projectId"] = saved.project
        payload["rationale"] = "Your saved cloud. Change it only to switch projects."
        return ByocProjectSuggestionResponse(
            **payload,
            creationModes=[CREATION_GUIDED, CREATION_DELEGATED],
            filesAvailable=files_available,
        )

    suggestion = suggest_project_id(firebase_uid)
    return ByocProjectSuggestionResponse(
        **suggestion.as_dict(),
        creationModes=[CREATION_GUIDED, CREATION_DELEGATED],
        filesAvailable=files_available,
    )


@router.post("/byoc/project/check", response_model=ByocProjectCheckResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def check_byoc_project(
    request: Request,
    body: ByocProjectCheckRequest,
    _firebase_uid: str = Depends(require_firebase_auth),
) -> ByocProjectCheckResponse:
    """Validity now, availability best-effort.

    Validity is Google's own rule set and is decided locally, so a person hears about a
    bad name while typing rather than after committing to it. Availability needs a
    network call and cannot be answered definitively by anyone but Google at creation
    time -- see `check_project_id` for why 403 is reported as "unknown".
    """
    from hushh_mcp.services.user_gcp_project import check_project_id, validate_project_id

    verdict = validate_project_id(body.projectId)
    if verdict.valid:
        try:
            verdict = await asyncio.to_thread(check_project_id, body.projectId)
        except Exception:  # noqa: BLE001 - an unreachable probe is not a validation error
            logger.info("byoc_project.check_probe_unavailable")
    return ByocProjectCheckResponse(**verdict.as_dict())


@router.post("/byoc/project/plan")
@limiter.limit(RateLimits.AGENT_CHAT)
async def plan_byoc_project(
    request: Request,
    body: ByocProjectPlanRequest,
    _firebase_uid: str = Depends(require_firebase_auth),
) -> dict:
    """What creating this project will involve -- WITHOUT creating it.

    Returns the guided instructions always, and, when the person has named a parent,
    the disclosure for the delegated route beside them. Both are returned together on
    purpose: the larger permission should be read next to the alternative that avoids
    it, not discovered after choosing.

    This route creates nothing. Delegated creation is a separate, explicit action.
    """
    from hushh_mcp.services.user_gcp_project import (
        delegated_creation_disclosure,
        guided_creation_instructions,
        validate_project_id,
    )

    verdict = validate_project_id(body.projectId)
    if not verdict.valid:
        raise HTTPException(
            status_code=422, detail={"code": "INVALID_PROJECT_ID", "reason": verdict.reason}
        )

    plan: dict = {
        "guided": guided_creation_instructions(
            project_id=verdict.project_id, display_name=body.displayName
        )
    }
    if body.parentType and body.parentId:
        plan["delegated"] = delegated_creation_disclosure(
            parent_type=body.parentType, parent_id=body.parentId
        )
    else:
        plan["delegated"] = {
            "unavailable": (
                "Tell us which organization or folder to create it in, and we will show "
                "you exactly what that would let hushh do."
            )
        }
    return plan


class ByocProjectSaveRequest(BaseModel):
    projectId: str = Field(min_length=1, max_length=64)
    region: str = Field(default="us-central1", max_length=32)
    # Matches BOOTSTRAP_SA_ID in deploy/iam/authorize_byoc_project.sh, which is the
    # artifact a person actually runs. Overridable for anyone who changed it there.
    bootstrapServiceAccountId: str = Field(default="one-bootstrap", max_length=30)


class ByocProjectSaveResponse(BaseModel):
    projectId: str
    region: str
    bootstrapServiceAccount: str
    # Proven, not asserted: True only when hushh just minted a token against their
    # project. A form cannot set this.
    authorized: bool
    # The single value the authorization script cannot run without. Returned on BOTH
    # outcomes, because the unauthorized case is exactly when a person needs it.
    hushhCaller: str
    nextStep: str


def _hushh_caller_identity() -> str:
    """The one hushh identity a person grants serviceAccountTokenCreator to.

    Normalized through `_bare_service_account` rather than read raw, because the same
    principal is spelled two ways across this codebase -- `HUSSH_POD_INVOKER_MEMBER`
    carries an IAM-member `serviceAccount:` prefix and `HUSSH_CONSENT_PLANE_SA` does
    not. Handing a person the prefixed form would have them build
    `serviceAccount:serviceAccount:...`, which IAM rejects with a 400 on every
    setIamPolicy, in their own project, with nothing naming the cause.
    """
    from hushh_mcp.services.user_gcp_backend import _bare_service_account

    # str() because `hushh_mcp.services.*` is excluded from mypy's strict section, so the
    # helper's declared `-> str` arrives here as Any and would silently widen this
    # function's contract.
    return str(_bare_service_account(os.getenv("HUSSH_CONSENT_PLANE_SA", "")))


async def _reserve_pending_agent_record(user_id: str) -> bool:
    """Reserve the pending registry row this person should already have had.

    Reads the verified phone from the identity service exactly as
    ``ai_connection_gate._verified_phone`` and the owner-authorized provision route do:
    the ``phone_verified`` FLAG, never merely the presence of a number, because an
    unverified number would mint a HusshID against a phone nobody proved they hold.

    Returns False when the phone is unverified, which is the one case the caller's 409
    genuinely describes -- so that message becomes true rather than misleading.
    """
    from hushh_mcp.services.actor_identity_service import ActorIdentityService
    from hushh_mcp.services.compute_backend import resolve_compute_backend
    from hushh_mcp.services.personal_agent_provisioning_service import (
        PersonalAgentProvisioningService,
    )
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    try:
        identity = (await ActorIdentityService().get_many([user_id])).get(user_id) or {}
        if identity.get("phone_verified") is not True:
            return False
        phone = str(identity.get("phone_number") or "").strip()
        if not phone:
            return False
        # The SAME backend the owner-authorized route resolves. Constructing this
        # service without one silently yields NullBackend, and this path must not be
        # the one that quietly disagrees with every other about where a pod lives.
        service = PersonalAgentProvisioningService(
            registry=PersonalAgentRegistryRepo(), backend=resolve_compute_backend()
        )
        await service.register_pending(user_id=user_id, phone_e164=phone)
        return True
    except Exception:  # noqa: BLE001 - a failed reservation is a 409, never a 500
        logger.warning("byoc_project.reserve_pending_failed", exc_info=True)
        return False


class HostingSwitchRequest(BaseModel):
    target: Literal["own_cloud"]


class HostingSwitchResponse(BaseModel):
    hostingMode: str
    detachedPriorHost: bool = False


class HostedCloudSelectResponse(BaseModel):
    deploymentTarget: str
    # The claim the hosted tier is allowed to make, returned by the server so the
    # client renders what the server actually stands behind rather than its own copy.
    assurance: str
    migratable: bool
    nextStep: str


@router.post("/byoc/hosted/select", response_model=HostedCloudSelectResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def select_hosted_cloud(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> HostedCloudSelectResponse:
    """Record a qualified pilot owner's choice of isolated managed hosting.

    Selection records intent only. Provisioning separately reserves the owner's
    project and cost allocation, then verifies private custody before creating it.
    Hussh administers this infrastructure; this choice is not BYOC authority.
    """
    from hushh_mcp.services.hosted_tier_guard import (
        HostedPilotSelection,
        HostedTierNotPermittedError,
        require_hosted_pilot_selection,
    )
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    repo = PersonalAgentRegistryRepo()

    async def _admit(*, require_record: bool = False) -> HostedPilotSelection:
        try:
            return await require_hosted_pilot_selection(
                firebase_uid, repo, require_record=require_record
            )
        except HostedTierNotPermittedError as exc:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "HOSTED_PODS_UNAVAILABLE",
                    "message": "Hussh Pods are not available right now.",
                },
            ) from exc

    selection = await _admit()

    async def _attach_hosted() -> bool:
        admitted = await _admit(require_record=True)
        return bool(
            await repo.set_hosted_cloud(
                user_id=firebase_uid,
                # Named here, not in the registry: the common layer must not be able
                # to name a provider (test_deployment_boundary_holds). This route is
                # the layer that knows a person chose the hosted tier.
                deployment_target="gcp",
                expected_row=admitted.registry_row,
            )
        )

    wrote = await _attach_hosted() if selection.registry_present else False
    if not selection.registry_present:
        # Only an originally absent row may use the existing phone bootstrap.
        if await _reserve_pending_agent_record(firebase_uid):
            wrote = await _attach_hosted()
    if not wrote:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "HOSTING_SELECTION_CHANGED"
                if selection.registry_present
                else "NO_AGENT_RECORD",
                "message": (
                    "Hosting changed while this choice was being saved. Refresh and try again."
                    if selection.registry_present
                    else "Verify your phone number first. Your agent's record is created then, "
                    "and this is where its home gets attached to it."
                ),
            },
        )

    await _write_cloud_setup_marker(firebase_uid)

    return HostedCloudSelectResponse(
        deploymentTarget="gcp",
        assurance=(
            "Your private agent has isolated managed hosting. Hussh administers the infrastructure."
        ),
        migratable=True,
        nextStep="Choose how your agent reaches a model next.",
    )


@router.post("/hosting/switch", response_model=HostingSwitchResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def switch_hosting_mode_route(
    request: Request,
    body: HostingSwitchRequest,
    firebase_uid: str = Depends(require_firebase_auth),
) -> HostingSwitchResponse:
    """Switch an owner's hosting mode safely from Profile Hosting."""
    del request
    from api.routes.one.runtime_placement import switch_hosting_placement

    verdict = await switch_hosting_placement(firebase_uid, target=body.target)
    return HostingSwitchResponse(**verdict)


@router.post("/byoc/project/save", response_model=ByocProjectSaveResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def save_byoc_project(
    request: Request,
    body: ByocProjectSaveRequest,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocProjectSaveResponse:
    return await _save_byoc_project(request=request, body=body, firebase_uid=firebase_uid)


async def _save_byoc_project(
    *,
    request: Request,
    body: ByocProjectSaveRequest,
    firebase_uid: str,
    setup_job_id: str | None = None,
) -> ByocProjectSaveResponse:
    """Record the owner project; this does not provision cloud resources.

    An unavailable IAM probe leaves authorization pending. Preserve existing
    assignments and let the recorded setup job retry; never use Hussh custody."""
    require_byoc_setup_enabled()
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.user_gcp_bootstrap import BootstrapError, mint_bootstrap_token
    from hushh_mcp.services.user_gcp_project import validate_project_id

    verdict = validate_project_id(body.projectId)
    if not verdict.valid:
        raise HTTPException(
            status_code=422, detail={"code": "INVALID_PROJECT_ID", "reason": verdict.reason}
        )

    project = verdict.project_id
    bootstrap_sa = f"{body.bootstrapServiceAccountId}@{project}.iam.gserviceaccount.com"
    hushh_caller = _hushh_caller_identity()

    authorized = False
    try:
        await asyncio.to_thread(mint_bootstrap_token, bootstrap_sa=bootstrap_sa)
        authorized = True
    except BootstrapError:
        logger.info("byoc_project.not_yet_authorized project=%s", project)
    except Exception:  # noqa: BLE001 - an unreachable IAM API is not a failed grant
        logger.info("byoc_project.authorization_probe_unavailable project=%s", project)

    repo = PersonalAgentRegistryRepo()

    async def _attach_cloud() -> bool:
        from hushh_mcp.services.personal_agent_cloud_assignment import PodAssignmentPreserved

        try:
            return bool(
                await repo.set_user_cloud(
                    user_id=firebase_uid,
                    project=project,
                    region=body.region,
                    bootstrap_sa=bootstrap_sa,
                    authorized=authorized,
                    # Named here, not in the registry: the common layer must not be able to
                    # name a provider (test_deployment_boundary_holds). This route is the
                    # layer that knows a person chose their own cloud, so it is the layer
                    # allowed to say so.
                    deployment_target="user_gcp",
                    model_credential_mode="user_adc",
                )
            )
        except PodAssignmentPreserved:
            raise HTTPException(409, detail={"code": "POD_ASSIGNMENT_PRESERVED"}) from None

    if setup_job_id is not None:
        from hushh_mcp.services.byoc_setup_job_service import ByocSetupJobRepo

        if not authorized:
            raise HTTPException(503, detail={"code": "BYOC_GRANT_UNAVAILABLE"})
        # Reserve before the atomic publication when phone verification permits it.
        # The repository binds the write to this exact still-current job and refuses
        # an assigned/provisioning pod. A superseded job never uses the manual path.
        await _reserve_pending_agent_record(firebase_uid)
        parked = await ByocSetupJobRepo().record_proven_cloud(
            user_id=firebase_uid,
            job_id=setup_job_id,
            project=project,
            region=body.region,
            bootstrap_sa=bootstrap_sa,
            deployment_target="user_gcp",
            model_credential_mode="user_adc",
        )
    else:
        from hushh_mcp.services.hosted_ace_placement import has_hosted_ace_evidence
        from hushh_mcp.services.personal_agent_placement_detach import detach_placement
        from hushh_mcp.services.pooled_sandbox_cutover import sandbox_pool_cutover_enabled

        if sandbox_pool_cutover_enabled():
            existing_row = await repo.get(firebase_uid)
            if (
                existing_row
                and str(existing_row.get("deployment_target") or "").strip().lower() == "ace"
                and str(existing_row.get("backend") or "").strip().lower() in {"", "ace"}
                and has_hosted_ace_evidence(existing_row)
                and bool(existing_row.get("external_agent_id"))
            ):
                await detach_placement(
                    row=dict(existing_row),
                    reason="owner saved Bring your own cloud project",
                    allow_stalled_states=True,
                )
        wrote = await _attach_cloud()
        if not wrote:
            # `set_user_cloud` is an UPDATE, and the row it updates is written at phone
            # verification ONLY on the legacy trigger. With
            # PERSONAL_AGENT_PROVISION_ON_AI_CONNECTION at its default of True,
            # `schedule_provision_personal_agent` returns before `register_pending` -- its
            # one non-test caller -- so a person who did everything right arrives here with
            # no row. The cloud step then 409s permanently while telling them to re-verify a
            # phone that is already verified, which is a loop that cannot terminate.
            #
            # Reserving here is the smallest correct repair. `register_pending` mints the
            # HusshID and writes a `pending` row; it provisions NOTHING, so validate-then-
            # provision is untouched and a pod still has to be earned by a working AI
            # connection. Doing it on the failure path keeps the common case one query.
            if await _reserve_pending_agent_record(firebase_uid):
                wrote = await _attach_cloud()
        parked = False
        if not wrote:
            # No record can exist yet: the cloud step comes FIRST now, so a person
            # who has not verified a phone arrives here with a proven cloud and no row
            # to hang it on. Refusing them (the old 409) sent them to a step the wizard
            # had not shown yet. Park the cloud on their setup record instead;
            # ``register_pending`` attaches it the moment phone verification mints the
            # row. Parking is what fails loudly now, not the person.
            from hushh_mcp.services.byoc_setup_job_service import (  # noqa: PLC0415
                ByocSetupJobRepo,
            )

            try:
                await ByocSetupJobRepo().park_cloud(
                    user_id=firebase_uid,
                    project_id=project,
                    region=body.region,
                    bootstrap_sa=bootstrap_sa,
                    authorized=authorized,
                )
                parked = True
                logger.info("byoc_project.parked_awaiting_record project=%s", project)
            except Exception:  # noqa: BLE001 - only an unparkable cloud is a refusal
                logger.warning("byoc_project.park_failed project=%s", project, exc_info=True)
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "NO_AGENT_RECORD",
                        "message": (
                            "Your cloud could not be kept for your agent yet. Verify your "
                            "phone number, then try this step again."
                        ),
                    },
                ) from None
    if authorized:
        await _write_cloud_setup_marker(firebase_uid)

    return ByocProjectSaveResponse(
        projectId=project,
        region=body.region,
        bootstrapServiceAccount=bootstrap_sa,
        authorized=authorized,
        hushhCaller=hushh_caller,
        nextStep=(
            "Your cloud is connected and kept for your agent. Verify your phone next; "
            "it attaches to your agent's record then."
            if authorized and parked
            else "Your cloud is connected. Choose how your agent reaches a model next."
            if authorized
            else (
                "Run the authorization script in your project, then continue. "
                f"It needs PROJECT_ID={project} and HUSHH_CALLER={hushh_caller}."
            )
        ),
    )


# ---------------------------------------------------------------------------
# ONE-CLICK CLOUD (founder-directed default, 2026-08-20): sign in to Google
# once and the whole cloud step happens — create the project if it does not
# exist (personal account, parentless), link the person's own billing, run the
# script's authorization plan under THEIR transient token, then prove and
# record it through the same save path the manual route uses. The console link
# and the copy-paste script remain as the fallback, not the default.
# ---------------------------------------------------------------------------


class ByocAuthorizeBeginRequest(BaseModel):
    projectId: str = Field(min_length=1, max_length=64)
    filesEnabled: bool = False


class ByocAuthorizeBeginResponse(BaseModel):
    authUrl: str


class ByocAuthorizeCompleteRequest(BaseModel):
    code: str = Field(min_length=1)
    state: str = Field(min_length=1)
    region: str = Field(default="us-central1", max_length=32)
    bootstrapServiceAccountId: str = Field(default="one-bootstrap", max_length=30)


class ByocSetupAcceptedResponse(BaseModel):
    """The one-click completion is a JOB now; this is its claim ticket."""

    jobId: str
    projectId: str
    status: Literal["running"]


class ByocSetupStatusResponse(BaseModel):
    """The durable stage record, shaped for every surface that shows the truth."""

    status: str
    stage: str
    stages: list[dict]
    projectId: str
    jobId: str = ""  # lets a surface that started a job show only that job's record
    errorCode: str | None = None
    errorMessage: str | None = None
    stale: bool = False
    updatedAt: str | None = None
    attachBlocked: str | None = None  # typed reason the automatic attach stopped


@router.post("/byoc/authorize/begin", response_model=ByocAuthorizeBeginResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def begin_byoc_authorize(
    request: Request,
    body: ByocAuthorizeBeginRequest,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocAuthorizeBeginResponse:
    """The Google consent URL for the one-click cloud setup.

    The state is signed, expiring and bound to THIS caller; the grant requested
    is online-only (no refresh token exists to store)."""
    require_byoc_setup_enabled()
    from api.routes.one.runtime_placement import require_setup_intent
    from hushh_mcp.services import byoc_oauth_authorizer as oauth
    from hushh_mcp.services.user_gcp_project import validate_project_id

    verdict = validate_project_id(body.projectId)
    if not verdict.valid:
        raise HTTPException(
            status_code=422, detail={"code": "INVALID_PROJECT_ID", "reason": verdict.reason}
        )
    await _require_unassigned_byoc(firebase_uid)
    try:
        if body.filesEnabled:
            from hushh_mcp.services.pod_files.selection import require_setup_admission

            await require_setup_admission(firebase_uid)
        url = oauth.begin(
            firebase_uid,
            verdict.project_id,
            **({"files_enabled": True} if body.filesEnabled else {}),
        )
    except oauth.ByocAuthorizeError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": str(exc)}
        ) from exc
    # Pending from here, never Shared, while the person is on Google's consent screen.
    await require_setup_intent(firebase_uid, provider="gcp", project=verdict.project_id)
    return ByocAuthorizeBeginResponse(authUrl=url)


#: Strong references to in-flight setup jobs: asyncio keeps only weak refs to
#: tasks, and a garbage-collected job would die silently mid-chain.
_BYOC_SETUP_TASKS: set = set()

#: Backoff between proof probes while a freshly written IAM grant settles.
#: Deliberately short in total: the whole complete call must finish inside the
#: web client's 60s fetch timeout, chain steps included.
_GRANT_SETTLE_DELAYS_SECONDS: tuple[float, ...] = (2, 4, 8, 15)


async def _wait_for_bootstrap_grant(
    bootstrap_sa: str, *, deadline: float, delays: tuple[float, ...] | None = None
) -> bool:
    """True once the just-written tokenCreator grant answers to a proof mint.

    Google settles a new service-account IAM binding eventually, not instantly:
    the founder's one-click run applied authorization and then failed its proof
    ONE SECOND later (observed 2026-08-21, hussh-one-df5jxz). The one-click
    route knows the grant is brand new, so it alone earns a bounded wait before
    the save's single-attempt proof; the manual flow keeps its single attempt
    because the person returns minutes after running the script.
    """
    from hushh_mcp.services.user_gcp_bootstrap import BootstrapError, mint_bootstrap_token

    attempts = 0
    for delay in (0.0, *(delays if delays is not None else _GRANT_SETTLE_DELAYS_SECONDS)):
        if delay:
            if time.monotonic() + delay > deadline:
                break
            await asyncio.sleep(delay)
        attempts += 1
        try:
            await asyncio.to_thread(mint_bootstrap_token, bootstrap_sa=bootstrap_sa)
            logger.info("byoc_oauth.grant_settled sa=%s attempts=%s", bootstrap_sa, attempts)
            return True
        except BootstrapError:
            continue
        except Exception:  # noqa: BLE001 - an unreachable IAM API is not an unsettled grant
            # The save's own probe owns that classification; do not block on it.
            return True
    logger.warning("byoc_oauth.grant_not_settled sa=%s attempts=%s", bootstrap_sa, attempts)
    return False


@router.post("/byoc/authorize/complete", response_model=ByocSetupAcceptedResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def complete_byoc_authorize(
    request: Request,
    body: ByocAuthorizeCompleteRequest,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocSetupAcceptedResponse:
    """Exchange one single-use owner grant and start the recorded setup job.

    The status route owns progress; losing this response must not duplicate setup."""
    require_byoc_setup_enabled()
    from hushh_mcp.services import byoc_oauth_authorizer as oauth
    from hushh_mcp.services import byoc_setup_job_service as jobs
    from hushh_mcp.services.owner_cloud_attach import finish_recorded_setup
    from hushh_mcp.services.user_gcp_project import suggest_project_id

    try:
        project, files_enabled = oauth.verify_state_selection(body.state, firebase_uid)
        await _require_unassigned_byoc(firebase_uid)
        token = await asyncio.to_thread(oauth.exchange_code, body.code)
    except oauth.ByocAuthorizeError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": str(exc)}
        ) from exc

    suggestion = suggest_project_id(firebase_uid)
    job_id = jobs.new_job_id()
    job_repo = jobs.ByocSetupJobRepo()
    started = await job_repo.start(
        user_id=firebase_uid,
        job_id=job_id,
        project_id=project,
        **({"files_enabled": True} if files_enabled else {}),
    )
    if not started:
        current = await job_repo.get(firebase_uid)
        if current and current.get("status") == "running" and current.get("project_id") == project:
            return ByocSetupAcceptedResponse(
                jobId=current["job_id"], projectId=project, status="running"
            )
        raise HTTPException(
            status_code=409,
            detail={"code": "SETUP_IN_PROGRESS", "message": "A cloud setup is already running."},
        )

    async def _save():
        return await _save_byoc_project(
            request=request,
            body=ByocProjectSaveRequest(
                projectId=project,
                region=body.region,
                bootstrapServiceAccountId=body.bootstrapServiceAccountId,
            ),
            firebase_uid=firebase_uid,
            setup_job_id=job_id,
        )

    task = asyncio.create_task(
        jobs.run_setup_job(
            user_id=firebase_uid,
            job_id=job_id,
            project=project,
            token=token,
            display_name=suggestion.display_name,
            caller_sa=_hushh_caller_identity(),
            bootstrap_account_id=body.bootstrapServiceAccountId,
            ensure_project=oauth.ensure_project,
            ensure_billing=oauth.ensure_billing,
            apply_authorization=oauth.apply_authorization,
            files_enabled=files_enabled,
            wait_for_grant=_wait_for_bootstrap_grant,
            save=_save,
            on_recorded=lambda: finish_recorded_setup(firebase_uid, job_id=job_id),
        )
    )
    _BYOC_SETUP_TASKS.add(task)
    task.add_done_callback(_BYOC_SETUP_TASKS.discard)
    logger.info("byoc_setup_job.accepted user=%s job=%s project=%s", firebase_uid, job_id, project)
    return ByocSetupAcceptedResponse(jobId=job_id, projectId=project, status="running")


@router.get("/byoc/setup/status", response_model=ByocSetupStatusResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def byoc_setup_status(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocSetupStatusResponse:
    """The current truth of the person's cloud setup, for any surface to render.

    `stale`: a `running` record stopped advancing (the instance restarted mid-job); the chain is
    idempotent, so the UI offers a fresh attempt. A job for a detached placement reads `none`.
    `attachBlocked` names why the automatic attach after a recorded setup stopped.
    """
    from api.routes.one.runtime_placement import setup_status_fields
    from hushh_mcp.services import byoc_setup_job_service as jobs
    from hushh_mcp.services.personal_agent_hosting import setup_job_is_detached_history

    row = await read_optional_placement(
        jobs.ByocSetupJobRepo(), firebase_uid, table="byoc_setup_jobs"
    )
    if not row or await setup_job_is_detached_history(firebase_uid, row):
        return ByocSetupStatusResponse(status="none", stage="", stages=[], projectId="")
    return ByocSetupStatusResponse(**setup_status_fields(row))


class ByocAttachRetryResponse(BaseModel):
    started: bool


@router.post("/byoc/attach/retry", response_model=ByocAttachRetryResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def retry_byoc_attach(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocAttachRetryResponse:
    """Run the attach of this person's recorded setup again (``retry_recorded_attach``)."""
    require_byoc_setup_enabled()
    from hushh_mcp.services.owner_cloud_attach import retry_recorded_attach

    return ByocAttachRetryResponse(started=await retry_recorded_attach(firebase_uid))


class ByocAuthorizationInstructionsResponse(BaseModel):
    projectId: str
    bootstrapServiceAccount: str
    hushhCaller: str
    #: The complete list of what this grant lets hushh do, and what it never receives.
    disclosure: dict[str, Any]
    #: A self-contained script with this person's values already in it.
    script: str
    scriptFilename: str
    revokeCommand: str
    authorized: bool


@router.get("/byoc/authorize/instructions", response_model=ByocAuthorizationInstructionsResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def byoc_authorization_instructions(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> ByocAuthorizationInstructionsResponse:
    """What a person is being asked to grant, and the script that grants it.

    THE DEAD END THIS REPLACES

    When one-click OAuth is unavailable or refused, the setup page told the person to
    run `bash deploy/iam/authorize_byoc_project.sh` -- a path that exists only in this
    repository. There was no route, no download and no inline body anywhere, so the
    journey stopped on an instruction nobody outside the team could follow, at exactly
    the step that decides whether their agent gets built in their own cloud.

    Serving that file would not have fixed it either: `deploy/` sits at the repo root
    and the backend image's build context is `consent-protocol`, so the file is not in
    the image. It is rendered from BOOTSTRAP_ROLES and REQUIRED_SERVICES instead, which
    also means the script cannot name a role the applier does not bind.

    THE DISCLOSURE SHIPS WITH IT, NOT AFTER IT

    `authorization_request` was written for precisely this moment -- "here is every role,
    here is what hushh never receives, here is how to take it back" -- and had no caller,
    so a person was shown a shell command and no account of what it does. Returning both
    together is the same rule `/byoc/project/plan` already follows: the larger permission
    is read NEXT TO what it buys, never discovered afterwards.

    Read-only. This route grants nothing and creates nothing; the person runs the script
    themselves, in a project only they administer.
    """
    from hushh_mcp.services.user_gcp_bootstrap import (
        authorization_request,
        render_authorization_script,
    )

    cloud = await resolve_user_cloud(firebase_uid)
    project = ((cloud.project if cloud else None) or "").strip()
    if not project:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "NO_CLOUD_NAMED",
                "message": "Name your Google Cloud project first; this page is what you run in it.",
            },
        )

    bootstrap_sa = ((cloud.bootstrap_sa if cloud else None) or "").strip() or (
        f"one-bootstrap@{project}.iam.gserviceaccount.com"
    )
    hushh_caller = _hushh_caller_identity()
    if not hushh_caller:
        # Without it the script would carry an empty HUSHH_CALLER and bind a grant to
        # nobody, which reads as success and authorizes nothing. Refusing is the honest
        # answer; a person cannot fix this from their side.
        raise HTTPException(
            status_code=503,
            detail={
                "code": "CALLER_IDENTITY_UNSET",
                "message": "This deployment has no consent-plane identity configured yet.",
            },
        )

    return ByocAuthorizationInstructionsResponse(
        projectId=project,
        bootstrapServiceAccount=bootstrap_sa,
        hushhCaller=hushh_caller,
        disclosure=authorization_request(
            project=project, bootstrap_sa=bootstrap_sa, consent_plane_sa=hushh_caller
        ),
        script=render_authorization_script(
            project=project, bootstrap_sa=bootstrap_sa, hushh_caller=hushh_caller
        ),
        scriptFilename=f"authorize-hussh-{project}.sh",
        revokeCommand=(
            "gcloud iam service-accounts remove-iam-policy-binding "
            f'"{bootstrap_sa}" --project="{project}" '
            "--role=roles/iam.serviceAccountTokenCreator "
            f'--member="serviceAccount:{hushh_caller}"'
        ),
        # Proven, never asserted -- the same rule the save route follows.
        authorized=bool(cloud and cloud.authorized),
    )


class HostedAzureMigrationRequest(BaseModel):
    cellId: str | None = Field(default=None, max_length=80)
    allowFreshPodLog: bool = Field(default=False)


class HostedSourceRetirementConfirmRequest(BaseModel):
    placementId: str | None = Field(default=None, max_length=64)


def _require_dev_hosted_azure_lane() -> None:
    from hushh_mcp.services.dev_simulation_guard import deploy_lane

    if deploy_lane() != "dev":
        raise HTTPException(
            status_code=404,
            detail={
                "code": "HOSTED_AZURE_UNAVAILABLE",
                "message": "Hosted Azure cells are dev-only",
            },
        )


@router.post("/byoc/hosted/azure/migrate")
@limiter.limit(RateLimits.AGENT_CHAT)
async def migrate_owner_pod_to_hosted_azure(
    request: Request,
    body: HostedAzureMigrationRequest | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Migrate an owner's provisioned BYOC/GCP pod onto a pre-warmed HushOne Inc. Azure cell slot."""
    _require_dev_hosted_azure_lane()
    from hushh_mcp.services.hosted_azure_migration_provisioner import (
        execute_owner_migration_to_hosted_azure,
    )
    from hushh_mcp.services.pod_umbrella_cell_pool import (
        CellCapacityExceededError,
        NoWarmSkeletonAvailableError,
    )

    try:
        return dict(
            await execute_owner_migration_to_hosted_azure(
                firebase_uid,
                cell_id=(body.cellId if body else None),
                allow_fresh_pod_log=bool(body.allowFreshPodLog if body else False),
            )
        )
    except PermissionError as exc:
        raise HTTPException(status_code=404, detail={"code": "HOSTED_AZURE_UNAVAILABLE"}) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "HOSTED_AZURE_PRECONDITION_FAILED", "message": str(exc)},
        ) from exc
    except (CellCapacityExceededError, NoWarmSkeletonAvailableError) as exc:
        raise HTTPException(
            status_code=503, detail={"code": "UMBRELLA_CELL_EXHAUSTED", "message": str(exc)}
        ) from exc


@router.get("/byoc/hosted/azure/migrate/status")
@limiter.limit(RateLimits.AGENT_CHAT)
async def get_hosted_azure_migration_status_route(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Return Hosted Azure migration job status, Relay-First cutover state, and direct readiness."""
    _require_dev_hosted_azure_lane()
    from hushh_mcp.services.hosted_azure_migration_provisioner import (
        get_owner_hosted_azure_migration_status,
    )

    return dict(await get_owner_hosted_azure_migration_status(firebase_uid))


@router.get("/byoc/hosted/cells/status")
@limiter.limit(RateLimits.AGENT_CHAT)
async def get_hosted_umbrella_cells_status(
    request: Request,
    cell_id: str | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Inspect Umbrella Compute Cell capacity watermarks and warm skeleton availability."""
    _require_dev_hosted_azure_lane()
    del firebase_uid  # Authenticated caller only; returns non-PII cell pool inventory.
    from hushh_mcp.services.hosted_azure_migration_provisioner import (
        get_hosted_umbrella_cells_snapshot,
    )

    return dict(await get_hosted_umbrella_cells_snapshot(cell_id=cell_id))


@router.get("/byoc/hosted/source-retirement/status")
@limiter.limit(RateLimits.AGENT_CHAT)
async def get_hosted_source_retirement_status_route(
    request: Request,
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Read the owner's 3-day source-pod retirement window & confirmation state."""
    _require_dev_hosted_azure_lane()
    from hushh_mcp.services.source_pod_retirement import (
        get_owner_source_pod_retirement_status,
    )

    return dict(await get_owner_source_pod_retirement_status(firebase_uid))


@router.post("/byoc/hosted/source-retirement/confirm")
@limiter.limit(RateLimits.AGENT_CHAT)
async def confirm_hosted_source_retirement_route(
    request: Request,
    body: HostedSourceRetirementConfirmRequest | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Record explicit owner confirmation to retire the prior pod once the 3-day window expires."""
    _require_dev_hosted_azure_lane()
    from hushh_mcp.services.source_pod_retirement import (
        confirm_owner_source_pod_retirement,
    )

    try:
        return dict(
            await confirm_owner_source_pod_retirement(
                firebase_uid,
                placement_id=(body.placementId if body else None),
            )
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "SOURCE_RETIREMENT_PRECONDITION_FAILED", "message": str(exc)},
        ) from exc


class PooledSandboxAdoptRequest(BaseModel):
    allowCleanSlate: bool = Field(default=False)
    removePriorCloudResources: bool = Field(default=False)


class PooledSandboxAdoptResponse(BaseModel):
    status: str
    hostingMode: str
    deploymentTarget: str
    hushhId: str
    podUrl: str
    detachedPriorHost: bool
    migrationMode: str = "fresh_start"
    syncedRecordCount: int = 0
    backgroundCleanupQueued: bool = False


@router.post("/pooled-sandbox/adopt", response_model=PooledSandboxAdoptResponse)
@limiter.limit(RateLimits.AGENT_CHAT)
async def adopt_pooled_sandbox_route(
    request: Request,
    body: PooledSandboxAdoptRequest | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
) -> PooledSandboxAdoptResponse:
    """Switch an owner (including stalled/expired BYOC or fenced setup) onto Pooled Personal Sandbox."""
    del request
    from hushh_mcp.services.personal_agent_grant_service import (
        PersonalAgentConsentLookupUnavailable,
    )
    from hushh_mcp.services.pooled_sandbox_cutover import (
        PooledSandboxGrantRefused,
        adopt_pooled_sandbox_for_owner,
    )

    adopt_kwargs: dict[str, Any] = {
        "user_id": firebase_uid,
        "allow_clean_slate": bool(body.allowCleanSlate if body else False),
    }
    if bool(body and body.removePriorCloudResources):
        adopt_kwargs["remove_prior_cloud_resources"] = True

    try:
        verdict = await adopt_pooled_sandbox_for_owner(**adopt_kwargs)
    except PersonalAgentConsentLookupUnavailable as exc:
        raise HTTPException(503, detail={"code": "STANDING_READ_LOOKUP_UNAVAILABLE"}) from exc
    except PooledSandboxGrantRefused as exc:
        raise HTTPException(403, detail={"code": "STANDING_READ_NOT_AUTHORIZED"}) from exc
    except PermissionError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "POOLED_SANDBOX_UNAVAILABLE",
                "message": "Pooled Personal Sandboxes are not enabled in this environment.",
            },
        ) from exc
    except ValueError as exc:
        message = str(exc)
        if message == "CLEAN_SLATE_CONFIRMATION_REQUIRED":
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "CLEAN_SLATE_CONFIRMATION_REQUIRED",
                    "message": "Confirm switching to a fresh Hussh Personal Sandbox.",
                },
            ) from exc
        raise HTTPException(
            status_code=409,
            detail={"code": "POOLED_SANDBOX_SWITCH_BLOCKED", "message": message},
        ) from exc

    await _write_cloud_setup_marker(firebase_uid)
    return PooledSandboxAdoptResponse(**verdict)
