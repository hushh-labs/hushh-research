"""Provider-keyed runtime client factory.

Replaces the Gemini-only branches with a registry-keyed factory. Gemini still
returns the real ``genai.Client``; every other provider returns a native
transport adapter that honors the same genai-client contract. Provider choice
is orthogonal to credential mode: BYOK uses the user's turn-bounded key, while
managed Gemini uses Vertex workload ADC and never falls back to a hosted key.
"""

from __future__ import annotations

import functools
import os
import re
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from functools import cached_property
from typing import Any, Iterator, Literal

import httpx
from google.auth.credentials import Credentials
from google.genai.types import HttpOptions, HttpOptionsDict, HttpRetryOptions

from .gemini_config import resolve_fleet_model_name
from .local_credentials import (
    LOCAL_VERTEX_IMPERSONATE_SA_ENV,
    local_cli_credentials,
    local_dev_impersonated_credentials,
)
from .registry import ProviderId, normalize_provider
from .vertex_failover import VertexRegionalClient

GENAI_AUTH_MODE_ENV = "HUSHH_GENAI_AUTH_MODE"
VERTEX_ADC_AUTH_MODE = "vertex_adc"
DEVELOPER_API_KEY_AUTH_MODE = "developer_api_key"
VERTEX_LOCATIONS_ENV = "HUSHH_VERTEX_LOCATIONS"
VERTEX_LOCATION_COOLDOWN_SECONDS_ENV = "HUSHH_VERTEX_LOCATION_COOLDOWN_SECONDS"
MODEL_CONNECT_TIMEOUT_ENV = "HUSHH_MODEL_CONNECT_TIMEOUT_SECONDS"
MODEL_STREAM_IDLE_TIMEOUT_ENV = "HUSHH_MODEL_STREAM_IDLE_TIMEOUT_SECONDS"
DEFAULT_CONNECT_TIMEOUT_SECONDS = 15.0
DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS = 60.0
_HOSTED_ENVIRONMENTS = {"dev", "uat", "staging", "production", "prod"}

GeminiByokTransport = Literal["developer_api", "vertex_api_key"]
_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_LOCATION_RE = re.compile(r"^(?:global|us|eu|[a-z]+-[a-z]+[0-9]+)$")
_PROJECT_RE = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
_MANAGED_VERTEX_PROJECT: ContextVar[str | None] = ContextVar("managed_vertex_project", default=None)


@contextmanager
def bind_managed_vertex_project(vertex_project: str | None) -> Iterator[None]:
    """Scope an ADC billing project to one trusted in-process operation.

    The caller must obtain this value from server configuration, never model or
    client input. Explicit model project arguments still take precedence.
    """
    project = str(vertex_project).strip() if vertex_project is not None else None
    if project is not None and not _PROJECT_RE.fullmatch(project):
        raise ValueError("Managed Vertex project override is invalid")
    token = _MANAGED_VERTEX_PROJECT.set(project)
    try:
        yield
    finally:
        _MANAGED_VERTEX_PROJECT.reset(token)


class GeminiByokTransportUnsupportedError(ValueError):
    """Raised when a caller names a Gemini transport outside the typed contract."""


def _bounded_timeout_env(name: str, default: float, *, minimum: float, maximum: float) -> float:
    raw = str(os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    if value < minimum:
        return minimum
    if value > maximum:
        return maximum
    return value


def resolved_connect_timeout_seconds(override: float | None = None) -> float:
    """Bounded socket connect timeout so unreachable endpoints fail fast (~15s)."""
    if override is not None and override > 0:
        return float(override)
    return _bounded_timeout_env(
        MODEL_CONNECT_TIMEOUT_ENV,
        DEFAULT_CONNECT_TIMEOUT_SECONDS,
        minimum=2.0,
        maximum=60.0,
    )


def resolved_stream_idle_timeout_seconds(override: float | None = None) -> float:
    """Bounded per-chunk stream-idle watchdog (~60s) with zero whole-turn hard cap."""
    if override is not None and override > 0:
        return float(override)
    return _bounded_timeout_env(
        MODEL_STREAM_IDLE_TIMEOUT_ENV,
        DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS,
        minimum=5.0,
        maximum=300.0,
    )


def build_streaming_http_options(
    *,
    retry_attempts: int | None = None,
    base_url: str | None = None,
    connect_timeout_seconds: float | None = None,
    stream_idle_timeout_seconds: float | None = None,
) -> HttpOptions:
    """Build resilient socket/stream HTTP options without capping healthy long turns.

    Uses ``httpx.Timeout(timeout=None, connect=..., read=..., write=30.0, pool=...)``
    so dead sockets fail fast on connect or silent chunk stalls while long-running
    multi-step turns that keep streaming chunks or heartbeats continue uninterrupted.
    """
    connect_s = resolved_connect_timeout_seconds(connect_timeout_seconds)
    idle_s = resolved_stream_idle_timeout_seconds(stream_idle_timeout_seconds)
    timeout = httpx.Timeout(
        timeout=None,
        connect=connect_s,
        read=idle_s,
        write=30.0,
        pool=connect_s,
    )
    kwargs: dict[str, Any] = {
        "client_args": {"timeout": timeout},
        "async_client_args": {"timeout": timeout},
    }
    if base_url is not None:
        kwargs["base_url"] = base_url
    if retry_attempts is not None:
        kwargs["retry_options"] = HttpRetryOptions(attempts=retry_attempts)
    return HttpOptions(**kwargs)


def model_family_operational_hint(model_name: str | None) -> str:
    """Return an opt-in 1-line family operational micro-hint while keeping the core agnostic.

    Returns an empty string when ``model_name`` is unset or does not match a tuned
    family so default prompt assembly remains 100% model-agnostic and byte-stable.
    """
    normalized = str(model_name or "").strip().lower()
    if not normalized:
        return ""
    if "gemini-4" in normalized or "hydrogen" in normalized or "helium" in normalized:
        return (
            "Batch independent read tool calls together in one turn, avoid repeating "
            "identical failing calls, and deliver complete synthesis for every requested part."
        )
    if any(token in normalized for token in ("gpt", "openai", "o1-", "o3-", "o4-")):
        return (
            "Prefer parallel read tool calls for multi-part requests, ground every figure "
            "and date in tool outputs rather than memory, and finish every part before closing."
        )
    if "claude" in normalized or "anthropic" in normalized:
        return (
            "Batch independent read tool calls in parallel and deliver concise answer-first "
            "synthesis without narrating intermediate tool steps."
        )
    if any(token in normalized for token in ("puppy", "gemma", "qwen", "llama")):
        return (
            "Use exact schema argument names on every tool call, keep responses concise, "
            "and report unavailable tools plainly without guessing."
        )
    return ""


def _vertex_api_key_http_options(location: str) -> HttpOptionsDict:
    """Bind a Vertex API-key request to its selected regional endpoint.

    google-genai treats ``project``/``location`` and ``api_key`` as mutually
    exclusive constructor inputs. Vertex API keys are already bound to their
    Cloud project, so retain the project as validated user configuration while
    selecting the regional endpoint through the supported HTTP option.
    """
    base_url = (
        "https://aiplatform.googleapis.com/"
        if location == "global"
        else f"https://{location}-aiplatform.googleapis.com/"
    )
    return HttpOptionsDict(base_url=base_url)


@dataclass(frozen=True)
class ManagedGeminiRuntimeBinding:
    """Canonical managed Gemini/Vertex runtime resolved from one environment contract.

    The binding contains endpoint metadata only. Credentials remain owned by ADC
    and are acquired/refreshed by Google libraries from the attached Cloud Run
    service identity. It is safe to construct once per process and must never be
    serialized into a user session or browser payload.
    """

    project: str
    locations: tuple[str, ...]
    auth_mode: str

    @classmethod
    def from_environment(
        cls, *, vertex_project: str | None = None
    ) -> "ManagedGeminiRuntimeBinding":
        mode = _managed_genai_auth_mode()
        from hushh_mcp.runtime_settings import managed_ai_settings

        configured = managed_ai_settings()
        scoped_project = _MANAGED_VERTEX_PROJECT.get()
        effective_project = vertex_project if vertex_project is not None else scoped_project
        if effective_project is not None:
            project = str(effective_project).strip()
            if not _PROJECT_RE.fullmatch(project):
                raise ValueError("Managed Vertex project override is invalid")
            if _deployment_environment() in _HOSTED_ENVIRONMENTS and project != configured.project:
                raise ValueError("Managed surface project must match the central configuration")
            if mode != VERTEX_ADC_AUTH_MODE:
                raise RuntimeError("Managed Vertex project override requires Vertex ADC")
        else:
            project = _vertex_project() if mode == VERTEX_ADC_AUTH_MODE else ""
        if mode == DEVELOPER_API_KEY_AUTH_MODE:
            # Local-only compatibility mode. It remains explicit and cannot be
            # selected in a hosted environment.
            return cls(project="", locations=(), auth_mode=mode)
        return cls(
            project=project,
            locations=_vertex_locations(),
            auth_mode=mode,
        )

    @property
    def primary_location(self) -> str:
        if not self.locations:
            raise RuntimeError("Managed Vertex binding has no configured location")
        return self.locations[0]

    def validate_model(self, model: str, *, location: str | None = None) -> str:
        clean_model = str(model or "").strip()
        if not clean_model or not _MODEL_ID_RE.fullmatch(clean_model):
            raise ValueError("Managed Gemini model identifier is invalid")
        if location is not None and not _LOCATION_RE.fullmatch(str(location).strip()):
            raise ValueError("Managed Vertex location is invalid")
        return clean_model

    def locations_for_model(self, model: str) -> tuple[str, ...]:
        """Return configured endpoints compatible with the model contract."""
        from .registry import resolve_model_entry

        clean_model = self.validate_model(model)
        supported = resolve_model_entry("gemini", clean_model).supported_vertex_locations
        if not supported:
            return self.locations
        locations = tuple(location for location in self.locations if location in supported)
        if not locations:
            raise RuntimeError(
                f"Managed Gemini model {clean_model!r} has no configured supported Vertex location"
            )
        return locations

    def _resolve_local_credentials(
        self, credentials: Credentials | None = None
    ) -> Credentials | None:
        return (
            credentials
            or local_cli_credentials()
            or local_dev_impersonated_credentials(self.project)
        )

    def build_direct_client(
        self,
        *,
        model: str | None = None,
        location: str | None = None,
        http_options: Any | None = None,
        credentials: Credentials | None = None,
    ) -> Any:
        """Build the google-genai client; the one construction seam for the fleet.

        ``location`` pins a single Vertex location (measurement scripts probe one
        location at a time) and ``http_options`` bounds the request, so a stalled
        call surfaces as an error instead of hanging a whole run.
        """
        from google import genai

        credentials = self._resolve_local_credentials(credentials)
        client_factory = (
            functools.partial(genai.Client, credentials=credentials)
            if credentials
            else genai.Client
        )

        if location is not None:
            clean_location = str(location).strip()
            if not _LOCATION_RE.fullmatch(clean_location):
                raise ValueError("Managed Vertex location is invalid")
            if not self.project:
                raise RuntimeError("Managed Vertex binding has no configured project")
            locations: tuple[str, ...] = (clean_location,)
        elif self.auth_mode == DEVELOPER_API_KEY_AUTH_MODE:
            key = (
                _clean_env("GEMINI_API_KEY")
                or _clean_env("GOOGLE_API_KEY")
                or _clean_env("GOOGLE_GENAI_API_KEY")
            )
            if not key:
                raise RuntimeError("Developer Gemini API key is not configured")
            return genai.Client(vertexai=False, api_key=key)
        else:
            locations = self.locations_for_model(model) if model else self.locations
        if len(locations) == 1:
            client_kwargs: dict[str, Any] = {
                "vertexai": True,
                "project": self.project,
                "location": locations[0],
            }
            if http_options is not None:
                client_kwargs["http_options"] = http_options
            return client_factory(**client_kwargs)
        regional_factory = (
            functools.partial(client_factory, http_options=http_options)
            if http_options is not None
            else client_factory
        )
        return VertexRegionalClient(
            project=self.project,
            locations=locations,
            client_factory=regional_factory,
            cooldown_seconds=_vertex_location_cooldown_seconds(),
        )

    def build_live_client(self, *, model: str, location: str) -> Any:
        """Build the one ``genai.Client`` that may open a Gemini Live session.

        Vertex ADC only: the developer-key mode is refused outright, because
        Live must never run on a hosted API-key pool again. The model id must
        be a registered native-realtime entry (no aliases, no pass-through)
        and the location must be one of that entry's regional endpoints. There
        is deliberately no ``VertexRegionalClient`` failover here: Live runs in
        exactly one pinned region or not at all.
        """
        from google import genai

        from .registry import resolve_live_model_entry

        if self.auth_mode != VERTEX_ADC_AUTH_MODE:
            raise RuntimeError("Gemini Live requires Vertex ADC")
        clean_location = str(location or "").strip().lower()
        clean_model = self.validate_model(model, location=clean_location or None)
        if not clean_location or clean_location in {"global", "us", "eu"}:
            raise RuntimeError("Gemini Live requires one regional Vertex location")
        entry = resolve_live_model_entry(clean_model)
        if clean_location not in entry.supported_vertex_locations:
            raise RuntimeError(
                f"Vertex location {clean_location!r} is not supported for Live model "
                f"{clean_model!r}"
            )
        credentials = self._resolve_local_credentials()
        client_kwargs: dict[str, Any] = {
            "vertexai": True,
            "project": self.project,
            "location": clean_location,
        }
        if credentials is not None:
            client_kwargs["credentials"] = credentials
        return genai.Client(**client_kwargs)

    def build_adk_model(
        self,
        model: str,
        *,
        location: str | None = None,
        http_options: HttpOptions | HttpOptionsDict | None = None,
        credentials: Credentials | None = None,
    ) -> Any:
        from google.adk.models import Gemini

        clean_location = str(location or "").strip() or (
            self.primary_location if self.auth_mode == VERTEX_ADC_AUTH_MODE else ""
        )
        # Manifests name the fleet alias; Vertex has no model called
        # ``gemini-default`` and answers it with a 4xx on every call.
        clean_model = resolve_fleet_model_name(
            self.validate_model(
                model,
                location=clean_location or None,
            )
        )
        transport_options = (
            {"http_options": HttpOptions.model_validate(http_options)}
            if http_options is not None
            else {}
        )
        if self.auth_mode == DEVELOPER_API_KEY_AUTH_MODE:
            key = (
                _clean_env("GEMINI_API_KEY")
                or _clean_env("GOOGLE_API_KEY")
                or _clean_env("GOOGLE_GENAI_API_KEY")
            )
            if not key:
                raise RuntimeError("Developer Gemini API key is not configured")
            return Gemini(
                model=clean_model,
                client_kwargs={"vertexai": False, "api_key": key, **transport_options},
            )
        credentials = self._resolve_local_credentials(credentials)
        return Gemini(
            model=clean_model,
            client_kwargs={
                "vertexai": True,
                "project": self.project,
                "location": clean_location,
                **transport_options,
                **({"credentials": credentials} if credentials is not None else {}),
            },
        )

    def build_regional_adk_model(self, model: str) -> Any:
        """An ADK model whose requests fail over across configured Vertex locations.

        Failover happens only while a request is being opened (see
        ``VertexRegionalClient``): a transient provider failure (429/500/503)
        there has produced no output and chosen no tool, so replaying that one
        request in the next location has no side effect, including for
        tool-using text turns. A stream that has started never moves. The
        process-local client is shared per project and location list, so a
        cooling-down endpoint is skipped by every later request instead of
        failing each one first. Live sessions keep their pinned region from
        ``build_adk_model``.
        """
        clean_model = resolve_fleet_model_name(self.validate_model(model))
        if self.auth_mode != VERTEX_ADC_AUTH_MODE:
            return self.build_adk_model(clean_model)
        locations = self.locations_for_model(clean_model)
        if len(locations) < 2:
            return self.build_adk_model(clean_model)
        credentials = self._resolve_local_credentials()
        key = (
            self.project,
            locations,
            _clean_env("HUSHH_LOCAL_GCLOUD_ACCOUNT"),
            _clean_env(LOCAL_VERTEX_IMPERSONATE_SA_ENV),
        )
        with _REGIONAL_ADK_CLIENTS_LOCK:
            client = _REGIONAL_ADK_CLIENTS.get(key)
            if client is None:
                from google import genai

                # Single-attempt per region so a transient stall or 504 immediately
                # fails over across regions inside VertexRegionalClient instead of
                # burning inner SDK retries against the same unhealthy region.
                client_kwargs: dict[str, Any] = {
                    "http_options": build_streaming_http_options(retry_attempts=1),
                }
                if credentials:
                    client_kwargs["credentials"] = credentials
                client = VertexRegionalClient(
                    project=self.project,
                    locations=locations,
                    client_factory=functools.partial(genai.Client, **client_kwargs),
                    cooldown_seconds=_vertex_location_cooldown_seconds(),
                )
                _REGIONAL_ADK_CLIENTS[key] = client
        return _regional_gemini_type()(model=clean_model, regional_client=client)


_REGIONAL_ADK_CLIENTS: dict[tuple[str, tuple[str, ...], str, str], VertexRegionalClient] = {}
_REGIONAL_ADK_CLIENTS_LOCK = threading.Lock()


@functools.cache
def _regional_gemini_type() -> type:
    from google.adk.models import Gemini
    from pydantic import Field

    class RegionalGemini(Gemini):
        """ADK Gemini that sends every request through a shared regional client.

        ADK's ``client`` field only accepts a real ``genai.Client``; overriding
        ``api_client`` is the documented seam its requests go through.
        """

        regional_client: Any = Field(default=None, exclude=True)

        @cached_property
        def api_client(self) -> Any:
            return self.regional_client

    return RegionalGemini


def _clean_env(name: str) -> str:
    return str(os.getenv(name) or "").strip()


def _deployment_environment() -> str:
    return (_clean_env("HUSHH_DEPLOY_ENV") or _clean_env("ENVIRONMENT")).lower()


def _managed_genai_auth_mode() -> str:
    from hushh_mcp.runtime_settings import managed_ai_settings

    return managed_ai_settings().auth_mode


def _vertex_project() -> str:
    from hushh_mcp.runtime_settings import managed_ai_settings

    return managed_ai_settings().project


def _vertex_location() -> str:
    return _vertex_locations()[0]


def _vertex_locations() -> tuple[str, ...]:
    from hushh_mcp.runtime_settings import managed_ai_settings

    return managed_ai_settings().text_locations


def _vertex_location_cooldown_seconds() -> float:
    raw = _clean_env(VERTEX_LOCATION_COOLDOWN_SECONDS_ENV)
    if not raw:
        return 300.0
    try:
        value = float(raw)
    except ValueError as exc:
        raise RuntimeError(f"{VERTEX_LOCATION_COOLDOWN_SECONDS_ENV} must be numeric") from exc
    if value < 0:
        raise RuntimeError(f"{VERTEX_LOCATION_COOLDOWN_SECONDS_ENV} must be non-negative")
    return value


def _gemini_client(
    api_key: str,
    *,
    managed: bool,
    byok_transport: GeminiByokTransport = "developer_api",
    vertex_project: str | None = None,
    vertex_location: str | None = None,
) -> Any:
    from google import genai

    if not managed:
        # BYOK is deliberately isolated from backend ADC and environment keys.
        if byok_transport == "vertex_api_key":
            project = str(vertex_project or "").strip()
            location = str(vertex_location or "").strip()
            if not _PROJECT_RE.fullmatch(project) or not location:
                raise ValueError(
                    "Vertex API-key BYOK requires a valid Google Cloud project and location"
                )
            if not _LOCATION_RE.fullmatch(location):
                raise ValueError("Vertex API-key BYOK location is invalid")
            # The API key itself is bound to the selected owner project. The
            # SDK rejects project/location alongside an API key, so project is
            # validated at the contract edge and location binds this endpoint.
            del project
            return genai.Client(
                vertexai=True,
                api_key=api_key,
                http_options=_vertex_api_key_http_options(location),
            )
        return genai.Client(vertexai=False, api_key=api_key)

    # Hosted managed Gemini always uses the Cloud Run service identity through
    # ADC. Never pass or fall back to a long-lived API key in this mode.
    return ManagedGeminiRuntimeBinding.from_environment().build_direct_client()


def _build(
    provider: ProviderId,
    api_key: str,
    *,
    managed: bool,
    gemini_byok_transport: GeminiByokTransport = "developer_api",
    vertex_project: str | None = None,
    vertex_location: str | None = None,
    puppy_device_id: str | None = None,
    puppy_catalog_version: str | None = None,
) -> Any:
    if provider == "gemini":
        return _gemini_client(
            api_key,
            managed=managed,
            byok_transport=gemini_byok_transport,
            vertex_project=vertex_project,
            vertex_location=vertex_location,
        )
    if provider == "anthropic":
        from .anthropic_transport import AnthropicTransport

        return AnthropicTransport(api_key=api_key)
    if provider == "openai":
        from .openai_transport import OpenAITransport

        return OpenAITransport(api_key=api_key, provider="openai")
    if provider == "grok":
        from .openai_transport import GROK_BASE_URL, OpenAITransport

        return OpenAITransport(api_key=api_key, base_url=GROK_BASE_URL, provider="grok")
    if provider == "puppy":
        from .puppy_local_transport import select_puppy_transport
        from .puppy_transport import PuppyRelayUnavailable

        # Private inference requires this pod's linked device. Never fall back to a hub relay.
        local = select_puppy_transport(
            device_id=puppy_device_id, catalog_version=puppy_catalog_version
        )
        if local is None:
            raise PuppyRelayUnavailable(
                "Puppy requires an active device relay on the owner's private pod"
            )
        return local
    # normalize_provider already rejects unknown providers, so this is defensive.
    raise ValueError(f"Unsupported runtime provider: {provider!r}")


def build_runtime_client(
    runtime_provider: str,
    user_key: str,
    *,
    gemini_byok_transport: GeminiByokTransport = "developer_api",
    vertex_project: str | None = None,
    vertex_location: str | None = None,
    puppy_device_id: str | None = None,
    puppy_catalog_version: str | None = None,
) -> Any:
    """BYOK client: the user supplies the key for the chosen provider."""

    provider = normalize_provider(runtime_provider)
    key = (user_key or "").strip()
    if not key:
        raise ValueError("User BYOK runtime key is required")
    if gemini_byok_transport not in {"developer_api", "vertex_api_key"}:
        raise ValueError("Unsupported Gemini BYOK transport")
    return _build(
        provider,
        key,
        managed=False,
        gemini_byok_transport=gemini_byok_transport,
        vertex_project=vertex_project,
        vertex_location=vertex_location,
        puppy_device_id=puppy_device_id,
        puppy_catalog_version=puppy_catalog_version,
    )


def build_managed_runtime_client(runtime_provider: str, managed_credential: str = "") -> Any:
    """Hushh-managed client.

    Gemini uses workload ADC in hosted environments. Other providers retain
    their explicit platform-credential contract until they gain an equivalent
    workload-identity mechanism.
    """

    provider = normalize_provider(runtime_provider)
    if provider == "gemini":
        from hushh_mcp.runtime_providers.managed_azure import ManagedAzureBinding

        if ManagedAzureBinding.from_environment() is not None:
            from hushh_mcp.runtime_providers.managed_azure_text import ManagedAzureTextClient

            return ManagedAzureTextClient()
    key = (managed_credential or "").strip()
    if provider != "gemini" and not key:
        raise RuntimeError("Managed runtime API key is not configured")
    return _build(provider, key, managed=True)


def build_managed_live_client(
    *, model: str, location: str, vertex_project: str | None = None
) -> Any:
    """Managed Gemini Live client from the canonical ADC contract.

    The relay, the readiness probe, and the model-discovery script all come
    through here so ``genai.Client(`` stays centralized in this module.
    """

    return ManagedGeminiRuntimeBinding.from_environment(
        vertex_project=vertex_project
    ).build_live_client(
        model=model,
        location=location,
    )


def build_managed_gemini_adk_model(
    model: str,
    *,
    vertex_location: str | None = None,
    http_options: HttpOptions | HttpOptionsDict | None = None,
) -> Any:
    """Build an ADK Gemini model from the canonical managed auth contract.

    ADK accepts a bare model name, but doing so makes it rediscover credentials
    and endpoint settings from ambient process state. Keep Agent Chat, One, and
    its ADK specialists on the same explicit auth/project/location resolver as
    every direct google-genai caller.

    ADK owns its internal client, so regional retry remains a direct-client
    capability. This function deliberately pins the configured primary region;
    it does not pretend to provide ``VertexRegionalClient`` failover.

    Optional SDK HTTP options bound individual model requests without replaying
    a turn or its tools. ``timeout`` uses milliseconds; retry ``attempts`` counts
    the initial request too. Omission preserves ADK's existing transport defaults.
    """

    from hushh_mcp.runtime_providers.managed_azure_text import build_azure_text_model
    from hushh_mcp.runtime_settings import pod_sentinel_model_enabled

    if http_options is None and pod_sentinel_model_enabled():
        from hushh_mcp.runtime_providers.sentinel_gemini import build_sentinel_gemini_adk_model

        return build_sentinel_gemini_adk_model(model, vertex_location=vertex_location)

    azure = build_azure_text_model(model, http_options=http_options)
    if azure is not None:
        return azure
    return ManagedGeminiRuntimeBinding.from_environment().build_adk_model(
        model,
        location=vertex_location,
        http_options=http_options,
    )


def build_managed_regional_gemini_adk_model(
    model: str,
    *,
    vertex_project: str | None = None,
    timeout_seconds: float | None = None,
    processing_scope: str | None = None,
) -> Any:
    """Build a tool-less single-turn ADK model with bounded regional failover.

    ``timeout_seconds`` widens the managed Azure client's per-call read timeout
    (default 60 s, capped at 120 s) for callers whose non-streamed output is large.
    """

    from hushh_mcp.runtime_settings import pod_sentinel_model_enabled

    if vertex_project is None and pod_sentinel_model_enabled():
        from hushh_mcp.runtime_providers.sentinel_gemini import build_sentinel_gemini_adk_model

        target_model = model
        if processing_scope is not None:
            from hushh_mcp.managed_ai_config import load_scoped_text_policy

            scoped = load_scoped_text_policy(processing_scope)
            if scoped is not None:
                target_model = scoped["model"]
        return build_sentinel_gemini_adk_model(target_model)

    if processing_scope is not None:
        from hushh_mcp.managed_ai_config import load_scoped_text_policy

        policy = load_scoped_text_policy(processing_scope)
        if policy is not None:
            return ManagedGeminiRuntimeBinding.from_environment(
                vertex_project=vertex_project
            ).build_regional_adk_model(policy["model"])

    from hushh_mcp.runtime_providers.managed_azure_text import build_azure_text_model

    azure = build_azure_text_model(
        model,
        http_options={"timeout": int(timeout_seconds * 1000)} if timeout_seconds else None,
    )
    if azure is not None:
        return azure
    return ManagedGeminiRuntimeBinding.from_environment(
        vertex_project=vertex_project
    ).build_regional_adk_model(model)


def _developer_api_gemini_class():
    """Lazily cache a single Gemini subclass for Developer API BYOK schema compatibility."""
    global _DEVELOPER_API_GEMINI_CLASS
    if _DEVELOPER_API_GEMINI_CLASS is None:
        from google.adk.models import Gemini
        from pydantic import BaseModel

        class _DeveloperApiGemini(Gemini):
            async def generate_content_async(self, llm_request: Any, stream: bool = False):
                config = getattr(llm_request, "config", None)
                copier = getattr(config, "model_copy", None)
                req_copier = getattr(llm_request, "model_copy", None)
                if callable(copier) and callable(req_copier):
                    update: dict[str, Any] = {"labels": None}
                    schema = getattr(config, "response_schema", None)
                    if isinstance(schema, type) and issubclass(schema, BaseModel):
                        update |= {
                            "response_schema": None,
                            "response_json_schema": schema.model_json_schema(),
                        }
                    llm_request = req_copier(update={"config": copier(update=update)})
                async for response in super().generate_content_async(llm_request, stream=stream):
                    yield response

        _DEVELOPER_API_GEMINI_CLASS = _DeveloperApiGemini
    return _DEVELOPER_API_GEMINI_CLASS


_DEVELOPER_API_GEMINI_CLASS: type[Any] | None = None


def build_gemini_byok_adk_model(
    model: str,
    api_key: str,
    *,
    transport: GeminiByokTransport = "developer_api",
    vertex_project: str | None = None,
    vertex_location: str | None = None,
) -> Any:
    """Build a turn-local ADK BYOK model with an explicit endpoint.

    Developer API BYOK always pins ``vertexai=False`` so an ambient managed
    Vertex environment cannot capture the user's key. Vertex API-key BYOK
    explicitly names the owner's project and location.
    """
    from google.adk.models import Gemini

    clean_model = str(model or "").strip()
    clean_key = str(api_key or "").strip()
    if not clean_model or not _MODEL_ID_RE.fullmatch(clean_model):
        raise ValueError("Gemini BYOK ADK model identifier is invalid")
    if not clean_key:
        raise ValueError("Gemini BYOK credential is required")
    if transport == "vertex_api_key":
        project = str(vertex_project or "").strip()
        location = str(vertex_location or "").strip()
        if not _PROJECT_RE.fullmatch(project) or not _LOCATION_RE.fullmatch(location):
            raise ValueError(
                "Vertex API-key BYOK requires a valid Google Cloud project and location"
            )
        return Gemini(
            model=clean_model,
            client_kwargs={
                "vertexai": True,
                "api_key": clean_key,
                "http_options": _vertex_api_key_http_options(location),
            },
        )
    developer_gemini = _developer_api_gemini_class()
    return developer_gemini(
        model=clean_model,
        client_kwargs={"vertexai": False, "api_key": clean_key},
    )


def build_sentinel_direct_genai_client(
    *,
    project: str,
    location: str,
    credentials: Any,
    http_options: Any,
) -> Any:
    """Build the Sentinel :8082 Vertex ``genai.Client`` through the centralized factory."""
    from google import genai  # noqa: PLC0415

    return genai.Client(
        vertexai=True,
        project=project,
        location=location,
        credentials=credentials,
        http_options=http_options,
    )
