"""The action catalog's passage vectors are a checked-in hosted-embedding artifact.

Cloud agents never load a local embedding model (founder decision 2026-12-18).
The catalog is embedded once with ``gemini-embedding-001`` at 768 dimensions by
``scripts/ops/bake_action_catalog_vectors.py`` and checked in. At request time
only the person's query is embedded, by the hosted client in the owner's own
cloud. Anything short of a file that covers every searched passage, for this
model, ranks by keywords: the catalog is never embedded on a chat turn.
"""

from __future__ import annotations

import hashlib
import math
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from hushh_mcp.one_adk import action_retrieval as ar
from hushh_mcp.services import action_catalog_vectors as acv
from hushh_mcp.services import hosted_retrieval_embedding as hosted
from hushh_mcp.services.action_gateway import (
    list_action_gateway_actions,
    load_action_gateway,
)
from scripts.ops import bake_action_catalog_vectors as bake_script

BACKEND_ROOT = Path(__file__).resolve().parents[2]
DIM = hosted.HOSTED_EMBEDDING_DIMENSIONS


def _fake_vector(text: str) -> list[float]:
    raw = [byte - 128 for byte in hashlib.sha256(text.encode("utf-8")).digest()] * (DIM // 32)
    norm = math.sqrt(sum(value * value for value in raw)) or 1.0
    return [value / norm for value in raw]


def _entry(action_id: str, label: str, screen: str = "home") -> dict:
    return {
        "action_id": action_id,
        "label": label,
        "meaning": f"{label} for the person",
        "execution_target": {"status": "wired"},
        "reachability": {"screens": [screen]},
    }


GATEWAY = {
    "actions": [
        _entry("settings.open", "Open settings", "home"),
        _entry("location.share", "Share location", "map"),
        _entry("email.compose", "Compose email", "home"),
        {**_entry("draft.thing", "Not wired"), "execution_target": {"status": "planned"}},
    ]
}
WIRED = [entry for entry in GATEWAY["actions"] if acv.is_wired(entry)]
PASSAGES = [acv.build_passage(entry) for entry in WIRED]
BAKED = [_fake_vector("baked:" + passage) for passage in PASSAGES]


@pytest.fixture(autouse=True)
def isolated_state(monkeypatch, tmp_path):
    monkeypatch.setattr(acv, "BAKED_VECTORS_PATH", tmp_path / "action-catalog-vectors.npz")
    monkeypatch.setattr(ar, "_PASSAGE_CACHE", {"digest": None, "vectors": None})
    monkeypatch.setattr(ar, "_last_passage_source", None)
    monkeypatch.setattr(ar, "_retrieval_available", True)
    monkeypatch.setattr(ar, "_retrieval_error", None)
    acv.clear_loaded_cache()
    yield
    acv.clear_loaded_cache()


@pytest.fixture
def client(monkeypatch):
    fake = Mock()
    fake.embed_passages.side_effect = lambda passages: [_fake_vector(p) for p in passages]
    fake.embed_query.side_effect = _fake_vector
    fake.similarity.side_effect = hosted.HostedEmbeddingClient.similarity
    monkeypatch.setattr(ar, "get_embedding_client", lambda: fake)
    return fake


def _bake(
    gateway: dict = GATEWAY,
    vectors: list[list[float]] = BAKED,
    *,
    model_id: str = hosted.HOSTED_EMBEDDING_MODEL,
) -> None:
    acv.write_baked_vectors(
        acv.BAKED_VECTORS_PATH,
        digest=acv.catalog_digest(gateway),
        passages=[acv.build_passage(e) for e in gateway["actions"] if acv.is_wired(e)],
        vectors=vectors,
        model_id=model_id,
    )


def _round(vectors: list[list[float]] | None) -> list[list[float]] | None:
    # The artifact stores float16; ranking needs order, not the seventh digit.
    if vectors is None:
        return None
    return [[round(value, 2) for value in vector] for vector in vectors]


# -- Runtime reads the artifact; the catalog is never embedded on a turn --------


def test_matching_vectors_are_read_and_only_the_query_is_embedded(client):
    _bake()

    vectors = ar._ensure_passage_vectors(WIRED, GATEWAY)

    assert _round(vectors) == _round(BAKED)
    client.embed_passages.assert_not_called()
    assert ar._last_passage_source == "baked"
    assert ar._PASSAGE_CACHE["digest"] == acv.catalog_digest(GATEWAY)


def test_a_search_with_the_artifact_ranks_semantically(client):
    _bake(vectors=[_fake_vector(p) for p in PASSAGES])

    results = ar.search_actions("open settings", GATEWAY, limit=3)

    client.embed_query.assert_called_once_with("open settings")
    client.embed_passages.assert_not_called()
    assert results and results[0].action_id == "settings.open"
    assert ar.retrieval_error() is None
    assert ar.is_retrieval_available() is True


def test_negative_control_a_missing_file_ranks_by_keywords_without_any_embedding(client):
    assert not acv.BAKED_VECTORS_PATH.exists()

    results = ar.search_actions("open settings", GATEWAY, limit=3)

    assert results and results[0].action_id == "settings.open"
    client.embed_query.assert_not_called()
    client.embed_passages.assert_not_called()
    assert ar.is_retrieval_available() is False
    assert ar.retrieval_error() == "catalog_vectors_unavailable"


def test_a_changed_catalog_entry_ranks_by_keywords_until_the_artifact_is_rebaked(client):
    """One edited label means one passage the artifact never embedded."""
    _bake()
    changed = {"actions": [dict(e) for e in GATEWAY["actions"]]}
    changed["actions"][0]["label"] = "Open preferences"
    wired = [e for e in changed["actions"] if acv.is_wired(e)]

    assert ar._ensure_passage_vectors(wired, changed) is None
    ar.search_actions("open preferences", changed, limit=3)

    client.embed_query.assert_not_called()
    client.embed_passages.assert_not_called()
    assert ar.retrieval_error() == "catalog_vectors_unavailable"


def test_vectors_from_another_model_are_never_mixed_with_hosted_queries(client):
    _bake(model_id="intfloat/multilingual-e5-small")

    assert ar._ensure_passage_vectors(WIRED, GATEWAY) is None
    ar.search_actions("open settings", GATEWAY, limit=3)
    client.embed_query.assert_not_called()


def test_a_corrupt_file_ranks_by_keywords_without_error(client):
    acv.BAKED_VECTORS_PATH.write_bytes(b"not an npz archive")

    results = ar.search_actions("open settings", GATEWAY, limit=3)

    assert results
    client.embed_query.assert_not_called()


def test_a_screen_filtered_search_is_served_from_the_artifact(client):
    """The palette narrows the catalog by screen; that subset reads the same file."""
    _bake()

    results = ar.search_actions("settings", GATEWAY, limit=5, app_runtime_state={"screen": "home"})

    client.embed_passages.assert_not_called()
    client.embed_query.assert_called_once_with("settings")
    assert {r.action_id for r in results} <= {"settings.open", "email.compose"}
    assert ar.retrieval_error() is None


def test_a_failed_query_embedding_keeps_keyword_results(client):
    _bake()
    client.embed_query.side_effect = hosted.HostedEmbeddingUnavailable("down")

    results = ar.search_actions("open settings", GATEWAY, limit=3)

    assert results and results[0].action_id == "settings.open"
    assert ar.retrieval_error() == "embedding_unavailable"
    assert ar.is_retrieval_available() is False


# -- Bake ----------------------------------------------------------------------


def test_the_bake_writes_exactly_what_the_runtime_reads_for_the_real_catalog(
    client, monkeypatch, tmp_path
):
    """Parity: bake covers the full static catalog and every flag-filtered subset."""
    output = tmp_path / "baked.npz"
    monkeypatch.setattr(acv, "BAKED_VECTORS_PATH", output)

    digest, count = bake_script.bake(output, client=client)
    client.embed_passages.reset_mock()

    full_gateway = {"actions": list(load_action_gateway().get("actions") or [])}
    full_results = ar.search_actions("open settings", full_gateway, limit=3)

    assert count > 0 and digest == acv.catalog_digest(full_gateway)
    client.embed_passages.assert_not_called()
    client.embed_query.assert_called_once()
    assert ar._last_passage_source == "baked"
    assert full_results

    filtered_gateway = {"actions": list_action_gateway_actions()}
    filtered_results = ar.search_actions("open settings", filtered_gateway, limit=3)
    client.embed_passages.assert_not_called()
    assert ar._last_passage_source == "baked"
    assert filtered_results
    assert bake_script.check(output) == 0


def test_negative_control_the_check_fails_for_an_artifact_the_catalog_outgrew(
    client, monkeypatch, tmp_path
):
    output = tmp_path / "baked.npz"
    bake_script.bake(output, client=client)
    actions = [dict(e) for e in (load_action_gateway().get("actions") or [])]
    first_wired = next(i for i, e in enumerate(actions) if acv.is_wired(e))
    actions[first_wired]["label"] = "an edit the artifact never baked"
    monkeypatch.setattr(bake_script, "load_action_gateway", lambda: {"actions": actions})

    assert bake_script.check(output) == 1
    assert bake_script.check(tmp_path / "absent.npz") == 1


def test_the_bake_and_its_check_import_without_secrets_or_a_local_model():
    """The check runs in CI with no secrets; neither path may load Torch."""
    env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", "")}
    probe = (
        "import sys, scripts.ops.bake_action_catalog_vectors; "
        "assert 'hushh_mcp.config' not in sys.modules, 'config imported'; "
        "assert 'hushh_mcp.one_adk' not in sys.modules, 'one_adk imported'; "
        "assert 'torch' not in sys.modules, 'torch imported'; "
        "assert 'sentence_transformers' not in sys.modules, 'sbert imported'"
    )
    completed = subprocess.run(  # noqa: S603 - fixed interpreter and repository-owned source
        [sys.executable, "-c", probe],
        cwd=BACKEND_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert completed.returncode == 0, completed.stderr[-2000:]


def test_the_artifact_ships_with_the_source_tree():
    """It lives under hushh_mcp/data, which the image copies and never ignores."""
    assert acv.DEFAULT_VECTORS_PATH.parent == BACKEND_ROOT / "hushh_mcp" / "data"
    ignored = (BACKEND_ROOT / ".dockerignore").read_text().splitlines()
    assert not any(line.strip().startswith("hushh_mcp/data") for line in ignored)


def test_checked_in_action_catalog_vectors_cover_every_wired_passage():
    """Fail CI if kai-action-gateway.vnext.json outgrows the checked-in vector artifact."""
    assert acv.DEFAULT_VECTORS_PATH.is_file(), (
        "Missing baked action catalog vectors. Re-bake via "
        "`python -m scripts.ops.bake_action_catalog_vectors`."
    )
    assert bake_script.check(acv.DEFAULT_VECTORS_PATH) == 0, (
        "Checked-in action-catalog-vectors.npz does not cover all wired passages in "
        "contracts/kai/kai-action-gateway.vnext.json. Re-bake via "
        "`python -m scripts.ops.bake_action_catalog_vectors`."
    )


# -- Hosted client ---------------------------------------------------------------


def _embedder(values: list[list[float]] | Exception) -> hosted.HostedEmbeddingClient:
    models = Mock()
    if isinstance(values, Exception):
        models.embed_content.side_effect = values
    else:
        models.embed_content.return_value = SimpleNamespace(
            embeddings=[SimpleNamespace(values=v) for v in values]
        )
    genai_client = SimpleNamespace(models=models)
    return hosted.HostedEmbeddingClient(client_factory=lambda: genai_client)


def test_the_hosted_query_is_a_normalized_768_dimension_retrieval_query():
    client = _embedder([[2.0] + [0.0] * (DIM - 1)])

    vector = client.embed_query("open settings")

    assert len(vector) == DIM and vector[0] == pytest.approx(1.0)
    call = client._client().models.embed_content.call_args.kwargs
    assert call["model"] == "gemini-embedding-001"
    assert call["contents"] == ["open settings"]
    assert call["config"].task_type == "RETRIEVAL_QUERY"
    assert call["config"].output_dimensionality == DIM


@pytest.mark.parametrize(
    "values",
    [[[1.0] * 8], [[0.0] * DIM], [[float("nan")] + [1.0] * (DIM - 1)], []],
    ids=["wrong-dimensions", "zero-vector", "non-finite", "missing"],
)
def test_a_malformed_hosted_answer_is_unavailable_not_a_ranking(values):
    with pytest.raises(hosted.HostedEmbeddingUnavailable):
        _embedder(values).embed_query("open settings")


def test_repeated_provider_failures_open_the_circuit_without_more_calls():
    client = _embedder(RuntimeError("private-provider-detail"))
    for _ in range(2):
        with pytest.raises(hosted.HostedEmbeddingUnavailable) as raised:
            client.embed_query("q")
        assert "private-provider-detail" not in str(raised.value)
    models = client._client().models
    calls = models.embed_content.call_count

    with pytest.raises(hosted.HostedEmbeddingUnavailable):
        client.embed_query("q")
    assert models.embed_content.call_count == calls


def test_an_azure_owner_cloud_ranks_by_keywords(monkeypatch):
    """The artifact is Vertex vectors; an Azure query vector would not be comparable."""
    from hushh_mcp.runtime_providers import managed_azure

    monkeypatch.setattr(
        managed_azure.ManagedAzureBinding, "from_environment", classmethod(lambda cls: object())
    )
    with pytest.raises(hosted.HostedEmbeddingUnavailable):
        hosted.HostedEmbeddingClient().embed_query("open settings")


def test_a_non_adc_runtime_never_builds_a_hosted_client(monkeypatch):
    from hushh_mcp.runtime_providers import factory, managed_azure

    binding = SimpleNamespace(auth_mode="developer_api_key", build_direct_client=Mock())
    monkeypatch.setattr(
        factory.ManagedGeminiRuntimeBinding, "from_environment", classmethod(lambda cls: binding)
    )
    monkeypatch.setattr(
        managed_azure.ManagedAzureBinding, "from_environment", classmethod(lambda cls: None)
    )
    with pytest.raises(hosted.HostedEmbeddingUnavailable):
        hosted.HostedEmbeddingClient().embed_query("open settings")
    binding.build_direct_client.assert_not_called()


def test_pod_mode_without_sentinel_fails_closed_immediately_without_metadata(monkeypatch):
    """Pod mode without Sentinel :8082 must refuse in 0ms instead of hanging on blocked metadata."""
    from hushh_mcp.runtime_providers import factory, managed_azure

    binding = SimpleNamespace(auth_mode=factory.VERTEX_ADC_AUTH_MODE, build_direct_client=Mock())
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.delenv("HUSSH_MODEL_GATEWAY_URL", raising=False)
    monkeypatch.delenv("HUSSH_POD_SENTINEL_MODEL_URL", raising=False)
    monkeypatch.delenv("HUSSH_MODEL_GATEWAY_TOKEN", raising=False)
    monkeypatch.setattr(
        factory.ManagedGeminiRuntimeBinding, "from_environment", classmethod(lambda cls: binding)
    )
    monkeypatch.setattr(
        managed_azure.ManagedAzureBinding, "from_environment", classmethod(lambda cls: None)
    )

    with pytest.raises(hosted.HostedEmbeddingUnavailable):
        hosted.HostedEmbeddingClient().embed_query("open my calendar")
    binding.build_direct_client.assert_not_called()


def test_pod_sentinel_mode_routes_embeddings_via_sentinel_and_tracks_token_rotation(monkeypatch):
    """Inside a Confidential Sandbox pod, embeddings route through Sentinel :8082 on a regional location."""
    from hushh_mcp.runtime_providers import factory, managed_azure, sentinel_gemini

    direct_binding = SimpleNamespace(
        auth_mode=factory.VERTEX_ADC_AUTH_MODE,
        locations_for_model=lambda _m: ("us-central1",),
        build_direct_client=Mock(
            side_effect=AssertionError("must not bypass Sentinel in pod mode")
        ),
    )
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_URL", "http://127.0.0.1:8082")
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", "stub-surrogate-one")
    monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-dev")
    monkeypatch.setattr(
        factory.ManagedGeminiRuntimeBinding,
        "from_environment",
        classmethod(lambda cls: direct_binding),
    )
    monkeypatch.setattr(
        managed_azure.ManagedAzureBinding, "from_environment", classmethod(lambda cls: None)
    )

    built: list[tuple[str | None, float]] = []

    def _fake_sentinel_client(*, location: str | None = None, timeout_s: float = 120.0):
        built.append((location, timeout_s))
        models = Mock()
        models.embed_content.return_value = SimpleNamespace(
            embeddings=[SimpleNamespace(values=[1.0] + [0.0] * (DIM - 1))]
        )
        return SimpleNamespace(models=models)

    monkeypatch.setattr(sentinel_gemini, "build_sentinel_genai_client", _fake_sentinel_client)

    client = hosted.HostedEmbeddingClient()
    vec1 = client.embed_query("open my calendar")
    assert len(vec1) == DIM and vec1[0] == pytest.approx(1.0)
    assert built == [("us-central1", hosted._SENTINEL_EMBED_HTTP_TIMEOUT_S)]

    # Same token reuses client.
    client.embed_query("show calendar")
    assert len(built) == 1

    # Surrogate rotation rebuilds client cleanly instead of reusing a stale lease token.
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", "stub-surrogate-two")
    client.embed_query("open my calendar")
    assert len(built) == 2
    direct_binding.build_direct_client.assert_not_called()


# -- Image -----------------------------------------------------------------------


@pytest.mark.parametrize("recipe", ["Dockerfile", "Dockerfile.pod"])
def test_the_image_no_longer_bakes_catalog_vectors_with_a_local_model(recipe):
    """The bake needs hosted credentials the image build never has."""
    source = (BACKEND_ROOT / recipe).read_text()
    assert "bake_action_catalog_vectors" not in source
    # Drive's separate per-job process still uses its own pinned local model.
    assert "RUN python -m scripts.ops.bake_drive_embedding_model" in source


@pytest.mark.parametrize("recipe", ["Dockerfile", "Dockerfile.pod"])
def test_email_router_artifact_is_baked_before_copy_and_served_offline(recipe):
    from hushh_mcp.services.email_oss.routing import BAKED_MODEL_CACHE, BAKED_MODEL_CACHE_ENV

    source = (BACKEND_ROOT / recipe).read_text()
    bake = source.index("RUN python -m scripts.ops.bake_email_router_model")
    assert source.index("COPY scripts/ops/bake_email_router_model.py") < bake
    assert source.index("COPY hushh_mcp/services/email_oss/routing.py") < bake
    assert bake < source.index("COPY --from=builder /opt/hushh/models /opt/hushh/models")
    assert BAKED_MODEL_CACHE_ENV + "=" + BAKED_MODEL_CACHE in source
    assert "HF_HUB_OFFLINE=1" in source[source.index("# Stage 2:") :]


def test_email_router_cache_revision_and_checksums_fail_closed_before_encoder(
    tmp_path, monkeypatch
):
    from hushh_mcp.services.email_oss import routing

    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    monkeypatch.setenv(routing.BAKED_MODEL_CACHE_ENV, str(tmp_path))
    called = Mock(side_effect=AssertionError("must not initialize/download an unverified model"))
    monkeypatch.setattr("semantic_router.encoders.FastEmbedEncoder", called)
    repository = tmp_path / routing.MODEL_CACHE_REPOSITORY
    (repository / "refs").mkdir(parents=True)
    (repository / "refs" / "main").write_text("changed-revision")
    with pytest.raises(RuntimeError, match="revision mismatch"):
        routing.create_email_router()
    (repository / "refs" / "main").write_text(routing.MODEL_REVISION)
    snapshot = repository / "snapshots" / routing.MODEL_REVISION
    snapshot.mkdir(parents=True)
    (snapshot / "config.json").write_bytes(b"tampered")
    with pytest.raises(RuntimeError, match="checksum mismatch"):
        routing.create_email_router()
    monkeypatch.delenv("HF_HUB_OFFLINE")
    with pytest.raises(RuntimeError, match="requires offline"):
        routing.create_email_router()
    assert not called.called
