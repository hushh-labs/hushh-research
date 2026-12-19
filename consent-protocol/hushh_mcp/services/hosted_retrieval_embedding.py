"""Hosted text embeddings for One's app action search. No local model.

Founder decision (2026-12-18): local models run only for Puppy One on the
device. Cloud agents embed with ``gemini-embedding-001`` at 768 dimensions in
the owner's own cloud, through the same managed Vertex binding (Vertex ADC)
that Location Brain uses. The in-process multilingual-e5 model this replaces
loaded Torch on the first action search and was never released (about 1 GB per
worker).

Contract:
- ``embed_query`` embeds one bounded query per turn. The catalog side is a
  checked-in artifact (``hushh_mcp/data/action-catalog-vectors.npz``), so a turn
  never embeds the catalog.
- Every failure raises ``HostedEmbeddingUnavailable`` with a fixed message; the
  caller ranks by keywords. Provider details and query text never reach the
  exception or the log.
- An Azure owner cloud is unavailable by design: its embedding model differs
  from the artifact's, so the vectors would not be comparable.

Import-safe: no secrets, no provider SDK and no Torch at import time.
"""

from __future__ import annotations

import math
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from typing import Any

HOSTED_EMBEDDING_MODEL = "gemini-embedding-001"
HOSTED_EMBEDDING_DIMENSIONS = 768
QUERY_TASK_TYPE = "RETRIEVAL_QUERY"
PASSAGE_TASK_TYPE = "RETRIEVAL_DOCUMENT"

_QUERY_TIMEOUT_MS = 1_500
_PASSAGE_TIMEOUT_MS = 30_000
_SENTINEL_EMBED_HTTP_TIMEOUT_S = 5.0
_DEFAULT_EMBED_LOCATION = "us-central1"
_CIRCUIT_FAILURES = 2
_CIRCUIT_SECONDS = 30.0


class HostedEmbeddingUnavailable(RuntimeError):
    """The hosted embedding could not be produced; rank by keywords instead."""


def _sentinel_client_cache_key() -> tuple[str, str, str] | None:
    """Track active Sentinel gateway identity so lease/token rotation rebuilds the client."""
    from hushh_mcp.runtime_providers.sentinel_gemini import sentinel_vertex_project
    from hushh_mcp.runtime_settings import (
        pod_model_gateway_token,
        pod_model_gateway_url,
        pod_sentinel_model_enabled,
    )

    if not pod_sentinel_model_enabled():
        return None
    return (pod_model_gateway_url(), pod_model_gateway_token(), sentinel_vertex_project())


def _resolve_regional_embedding_location() -> str:
    """Pick a regional Vertex location for ``gemini-embedding-001`` (never ``global``)."""
    from hushh_mcp.runtime_providers.factory import ManagedGeminiRuntimeBinding

    try:
        binding = ManagedGeminiRuntimeBinding.from_environment()
        for loc in binding.locations_for_model(HOSTED_EMBEDDING_MODEL):
            clean = str(loc or "").strip()
            if clean and clean != "global":
                return clean
    except Exception:  # noqa: BLE001 - fall back to default regional endpoint
        pass
    return _DEFAULT_EMBED_LOCATION


def _build_owner_cloud_client() -> Any:
    """Build the native GenAI client for the owner's Vertex project, or refuse.

    Inside a network-isolated Confidential Sandbox pod, direct GCE metadata
    (`169.254.169.254`) and direct Vertex egress are blocked by NetworkPolicy;
    calling direct ADC there stalls synchronously on the event loop for ~73s.
    Route through in-cluster Sentinel :8082 when enabled, and fail closed
    immediately in pod mode if Sentinel is unavailable.
    """
    from hushh_mcp.runtime_providers.factory import (
        VERTEX_ADC_AUTH_MODE,
        ManagedGeminiRuntimeBinding,
    )
    from hushh_mcp.runtime_providers.managed_azure import ManagedAzureBinding
    from hushh_mcp.runtime_settings import pod_mode, pod_sentinel_model_enabled

    if ManagedAzureBinding.from_environment() is not None:
        raise HostedEmbeddingUnavailable("hosted catalog vectors are Vertex embeddings")
    if pod_sentinel_model_enabled():
        from hushh_mcp.runtime_providers.sentinel_gemini import build_sentinel_genai_client

        return build_sentinel_genai_client(
            location=_resolve_regional_embedding_location(),
            timeout_s=_SENTINEL_EMBED_HTTP_TIMEOUT_S,
        )
    if pod_mode():
        raise HostedEmbeddingUnavailable("hosted embedding requires Sentinel model gateway")
    binding = ManagedGeminiRuntimeBinding.from_environment()
    if binding.auth_mode != VERTEX_ADC_AUTH_MODE:
        raise HostedEmbeddingUnavailable("hosted embedding requires managed Vertex ADC")
    return binding.build_direct_client(model=HOSTED_EMBEDDING_MODEL)


def _normalized_vectors(response: Any, *, expected_count: int) -> list[list[float]]:
    embeddings = getattr(response, "embeddings", None)
    if embeddings is None and isinstance(response, Mapping):
        embeddings = response.get("embeddings")
    if not isinstance(embeddings, list) or len(embeddings) != expected_count:
        raise HostedEmbeddingUnavailable("hosted embedding response is incomplete")
    vectors: list[list[float]] = []
    for embedding in embeddings:
        values = (
            embedding.get("values")
            if isinstance(embedding, Mapping)
            else getattr(embedding, "values", None)
        )
        if not isinstance(values, list) or len(values) != HOSTED_EMBEDDING_DIMENSIONS:
            raise HostedEmbeddingUnavailable("hosted embedding dimensions are invalid")
        try:
            vector = [float(value) for value in values]
        except (TypeError, ValueError) as exc:
            raise HostedEmbeddingUnavailable("hosted embedding values are invalid") from exc
        magnitude = math.sqrt(sum(value * value for value in vector))
        if not math.isfinite(magnitude) or magnitude <= 0:
            raise HostedEmbeddingUnavailable("hosted embedding values are invalid")
        vectors.append([value / magnitude for value in vector])
    return vectors


class HostedEmbeddingClient:
    """One process-wide hosted embedder with a small failure circuit."""

    # Nothing is ever loaded into this process; kept for callers that ask.
    is_loaded = True
    model_id = HOSTED_EMBEDDING_MODEL

    def __init__(self, *, client_factory: Callable[[], Any] | None = None) -> None:
        self._custom_factory = client_factory is not None
        self._client_factory = client_factory or _build_owner_cloud_client
        self._genai_client: Any = None
        self._client_key: tuple[str, str, str] | None = None
        self._lock = threading.Lock()
        self._failures = 0
        self._open_until = 0.0

    def _client(self) -> Any:
        key = None if self._custom_factory else _sentinel_client_cache_key()
        with self._lock:
            if self._genai_client is None or key != self._client_key:
                self._genai_client = self._client_factory()
                self._client_key = key
            return self._genai_client

    def _allow(self) -> bool:
        with self._lock:
            return self._open_until <= time.monotonic()

    def _record(self, *, ok: bool) -> None:
        with self._lock:
            if ok:
                self._failures, self._open_until = 0, 0.0
                return
            self._failures += 1
            if self._failures >= _CIRCUIT_FAILURES:
                self._open_until = time.monotonic() + _CIRCUIT_SECONDS

    def _embed(self, texts: list[str], *, task_type: str, timeout_ms: int) -> list[list[float]]:
        if not texts:
            return []
        if not self._allow():
            raise HostedEmbeddingUnavailable("hosted embedding is cooling down")
        try:
            from google.genai import types as genai_types

            response = self._client().models.embed_content(
                model=HOSTED_EMBEDDING_MODEL,
                contents=texts,
                config=genai_types.EmbedContentConfig(
                    task_type=task_type,
                    output_dimensionality=HOSTED_EMBEDDING_DIMENSIONS,
                    auto_truncate=True,
                    http_options=genai_types.HttpOptions(timeout=timeout_ms),
                ),
            )
            vectors = _normalized_vectors(response, expected_count=len(texts))
        except Exception as exc:  # noqa: BLE001 - provider details never reach a turn
            self._record(ok=False)
            raise HostedEmbeddingUnavailable("hosted embedding is unavailable") from exc
        self._record(ok=True)
        return vectors

    def embed_query(self, text: str) -> list[float]:
        return self._embed([text], task_type=QUERY_TASK_TYPE, timeout_ms=_QUERY_TIMEOUT_MS)[0]

    def embed_passages(self, passages: list[str], *, batch_size: int = 1) -> list[list[float]]:
        """Embed catalog passages. Used only by the offline bake, never on a turn."""
        size = max(1, int(batch_size))
        vectors: list[list[float]] = []
        for start in range(0, len(passages), size):
            vectors.extend(
                self._embed(
                    passages[start : start + size],
                    task_type=PASSAGE_TASK_TYPE,
                    timeout_ms=_PASSAGE_TIMEOUT_MS,
                )
            )
        return vectors

    @staticmethod
    def similarity(
        query_vec: Sequence[float], passage_vecs: Sequence[Sequence[float]]
    ) -> list[float]:
        """Cosine similarity; both sides are unit length, so a dot product."""
        if not passage_vecs:
            return []
        from numpy import asarray, float32

        matrix = asarray(passage_vecs, dtype=float32)
        return [float(value) for value in matrix @ asarray(query_vec, dtype=float32)]
