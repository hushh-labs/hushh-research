# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Compatibility with hussh-superintelligence-memory-core 5e693d3bed29 (plus legacy 47c209a982b2 guards).

Runs completely offline without a second runtime or network dependency:
- Legacy 47c209a982b2 downgrade protection: 3-page writers cannot erase style.md or advance deletions,
  and nested `aad` (`ownerId`) / `ciphertext_b64` relay frames are rejected even beside valid flat frames.
- Current 5e693d3bed29 positive parity: all 4 mandatory Core File pages (`memory`, `identity`, `soul`,
  `style`), flat v1 `pod-hermes` (`hushhId`) wire vectors including a 4-Core-File envelope payload,
  and shared `secret-patterns.v1.json` / strict mixed-content write boundaries.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from api.routes.one import pod_memory_document as api
from hushh_mcp.consent import puppy_envelope as relay
from hushh_mcp.consent.secret_patterns import find_secret_spans
from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.one_adk import core_files_tools
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.memory_page_tools import CORE_PAGES, MemoryDocumentPages
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services import pod_memory_document as documents
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import record_pod_config

_REPO_ROOT = Path(__file__).resolve().parents[2]
_REDACTION_CATALOG_SHA256 = "574312316dc4f2ec8a266ec2380e01c730511d31c826e48d462bd57efa69f407"

_OWNER = {"hushh_id": "test-pod", "owner_user_id": "test-owner"}
# Legacy 47c209a982b2 writers guaranteed only these three core pages (predating style.md).
_LEGACY_THREE = "<!-- PAGE: memory -->\n- Tea\n<!-- PAGE: identity -->\n<!-- PAGE: soul -->\n"
_STYLE = "<!-- PAGE: style | owner: true -->\n# style.md\n- Lead with dates.\n"
_TOPIC = "<!-- PAGE: style-guide -->\n- Short examples.\n"
# Current 5e693d3bed29 parity fixture covering all four mandatory Core File pages.
_FOUR_CORE = (
    "<!-- PAGE: memory -->\n# memory.md\n- Likes tea.\n"
    "<!-- PAGE: identity -->\n# identity.md\n- Role: Engineer\n"
    "<!-- PAGE: soul -->\n# soul.md\n- Be direct.\n"
    "<!-- PAGE: style -->\n# style.md\n- Lead with dates.\n"
)
_EARLY = "2026-01-01T01:00:00Z"
_LATE = "2026-01-01T02:00:00Z"


@pytest.fixture
def owner_log(tmp_path, monkeypatch):
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id=_OWNER["hushh_id"])
    monkeypatch.setattr(api, "_log", lambda: log)
    monkeypatch.setattr(api, "_hushh_id", lambda: _OWNER["hushh_id"])
    monkeypatch.setattr(api, "_admit_owner", AsyncMock(return_value=_OWNER["owner_user_id"]))
    documents.clear_deletion_fence_cache()
    yield log
    documents.clear_deletion_fence_cache()


async def _put(markdown, when):
    app = FastAPI()
    app.include_router(api.router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        return await c.put(
            "/api/one/pod/memory/document", json={"markdown": markdown, "updatedAt": when}
        )


# --- Legacy 47c209a982b2 3-page downgrade rejection & compatibility guards ---


@pytest.mark.asyncio
async def test_legacy_three_page_replacement_cannot_erase_style_or_advance_deletions(owner_log):
    original = _LEGACY_THREE + _STYLE + _TOPIC
    assert (await _put(original, _EARLY)).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    keys = (documents.MEMORY_DOCUMENT_KEY, documents.MEMORY_DELETIONS_KEY)
    before = [await owner_log.object_store.get_with_generation(key) for key in keys]
    proposal = (
        _LEGACY_THREE.replace("Tea", "Coffee") + _TOPIC + "An example: <!-- PAGE: style -->\n"
    )
    refused = await _put(proposal, _LATE)
    assert refused.status_code == 422
    assert refused.json() == {"code": "MEMORY_DOCUMENT_STYLE_REQUIRED"}
    assert [await owner_log.object_store.get_with_generation(key) for key in keys] == before
    documents.clear_deletion_fence_cache()
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown == original


@pytest.mark.asyncio
async def test_legacy_three_page_create_upgrade_explicit_edit_and_clear(owner_log):
    assert (await _put(_LEGACY_THREE, _EARLY)).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    assert (await _put(_LEGACY_THREE + _STYLE, _LATE)).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    assert (await _put(_LEGACY_THREE, _EARLY)).json() == {
        "stored": False,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    edited = _LEGACY_THREE + "<!-- PAGE: style -->\n# style.md\n"
    assert (await _put(edited, "2026-01-01T03:00:00Z")).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown == edited
    assert (await _put(None, "2026-01-01T04:00:00Z")).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown is None


@pytest.mark.asyncio
async def test_legacy_stale_writer_rechecks_style_after_another_device_upgrades(
    owner_log, monkeypatch
):
    assert (await _put(_LEGACY_THREE, _EARLY)).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    objects = owner_log.object_store
    put = objects.put_if_generation

    async def upgrade_first(key, value, generation):
        monkeypatch.setattr(objects, "put_if_generation", put)
        assert (await _put(_LEGACY_THREE + _STYLE, _LATE)).json() == {
            "stored": True,
            "provenanceVersion": 1,
            "sensitivityVersion": 1,
        }
        return await put(key, value, generation)

    monkeypatch.setattr(objects, "put_if_generation", upgrade_first)
    result = await _put(_LEGACY_THREE, "2026-01-01T03:00:00Z")
    assert result.status_code == 422
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown == (
        _LEGACY_THREE + _STYLE
    )


# --- Current 5e693d3bed29 4-Core-File parity ---


@pytest.mark.asyncio
async def test_four_core_file_pages_parity_with_memory_core_5e693d3bed29(owner_log):
    manifest = ManifestLoader.load(
        str(_REPO_ROOT / "consent-protocol/hushh_mcp/agents/chat_memory_manager/agent.yaml")
    )
    assert CORE_PAGES == ("memory", "identity", "soul", "style")
    for slug in CORE_PAGES:
        assert f"<!-- PAGE: {slug} -->" in manifest.system_instruction

    assert (await _put(_FOUR_CORE, _EARLY)).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    stored = await documents.read_memory_document(owner_log, **_OWNER)
    assert stored is not None and stored.markdown == _FOUR_CORE

    parsed = MemoryDocumentPages(stored.markdown)
    assert [page["slug"] for page in parsed.pages] == ["memory", "identity", "soul", "style"]
    for slug, expected_line in (
        ("memory", "- Likes tea."),
        ("identity", "- Role: Engineer"),
        ("soul", "- Be direct."),
        ("style", "- Lead with dates."),
    ):
        assert expected_line in core_files_tools.single_memory_page(stored.markdown, f"{slug}.md")

    updated = _FOUR_CORE.replace("Likes tea.", "Likes oolong tea.").replace(
        "Lead with dates.", "Lead with dates and action items."
    )
    assert (await _put(updated, _LATE)).json() == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    reloaded = await documents.read_memory_document(owner_log, **_OWNER)
    assert reloaded is not None and reloaded.markdown == updated


# --- Relay envelope compatibility: legacy nested rejection + current flat v1 pod-hermes parity ---


def test_legacy_nested_owner_id_relay_profile_is_rejected_even_beside_valid_flat_frame():
    # Legacy 47c209a982b2 nested local-relay envelopes carried `aad` (`ownerId`) + `ciphertext_b64`.
    # Flat v1 `pod-hermes` (`hushhId`) must refuse any legacy nested or mixed frame.
    envelope = relay.PuppyEnvelope(
        bytes(range(32)), hushh_id="test-pod", device_id="device", session_id="session", epoch=1
    )
    message = {"type": "inference.request", "requestId": "r1"}
    direction = relay.DIR_POD_TO_DEVICE
    sealed = envelope.seal(message, direction=direction, seq=1)
    expected = {"expected_direction": direction, "expected_seq": 1}
    assert envelope.open(sealed, **expected) == message
    legacy_nested = {
        "type": "sealed",
        "aad": {
            "v": 1,
            "ownerId": "other-owner",
            "deviceId": "device",
            "sessionId": "session",
            "epoch": 1,
            "seq": 1,
            "dir": direction,
            "innerType": message["type"],
        },
        "ciphertext_b64": sealed["ciphertext"],
    }
    for frame in (
        legacy_nested,
        {**sealed, **legacy_nested},
        {**sealed, "aad": legacy_nested["aad"]},
        {**sealed, "ciphertext_b64": legacy_nested["ciphertext_b64"]},
    ):
        with pytest.raises(relay.PuppyEnvelopeError):
            envelope.open(frame, **expected)


# Pinned shared positive flat v1 `pod-hermes` wire vectors from
# hussh-superintelligence-memory-core 5e693d3bed29 (tests/test_pod_hermes_flat_envelope_parity.py)
# plus a 4-Core-File (`memory`, `identity`, `soul`, `style`) request/result parity pair.
@pytest.mark.parametrize(
    ("direction", "seq", "message", "ciphertext"),
    [
        (
            relay.DIR_POD_TO_DEVICE,
            1,
            {"type": "inference.request", "requestId": "r", "deviceId": "mac"},
            "bvTLhTSREiQsRz9fidRfmXb6MiYBwyHhAHQh9QRCFi9P8xSFYUimBnut4S1OgGJF"
            "R3U225nMJ2XTdH5HJYBzSNb17BQalPHdGp3FmA8=",
        ),
        (
            relay.DIR_DEVICE_TO_POD,
            1,
            {"type": "inference.delta", "requestId": "r", "text": "你好"},
            "fPcaTXoflqt5rdtQr60DL8OynQd0jlSDIHBUywo/VrbK3c19VtNKKjILjoFbj2+r"
            "Rw87f6nahu5BghEkZaH4sjm0jxGB1qylyT4=",
        ),
        (
            relay.DIR_POD_TO_DEVICE,
            2,
            {
                "type": "inference.request",
                "requestId": "core-4",
                "deviceId": "mac",
                "corePages": ["memory", "identity", "soul", "style"],
                "markdown": _FOUR_CORE,
            },
            "slNaBMQu+OubZFJ3EjOO4uVyG6KL2HrK/QlwFlOpPvWRRoq7bwUK3juojUL3Tq6A"
            "ViV1fNbp0UC4uKEaMg4WialqdrKca5NwGkjzCXRHjORRiSd8zlZwdcdTSdcoZsjV"
            "viyxPY8xb8OyKyV99GrcMDg2TIKa7PegHv37BZrmnfXy4UDnCPcl6GooQJ9ZFFEp"
            "a3AEr63nQ71BPO3VClRYdpG5kPaaPXR7bPW1MQUpTDH7GMsjrrLXO/OjiMlsVcnj"
            "GMkrp2DrokRnmzfIRErqbAWvZ06isltMJRS7YGK6umE/MHKAl6yUJ6jWjJVHXGvx"
            "pkoG81tVoKofHBxugXobojU1rG+fvr50sLAZmg5o3yUCNlj6u8U/OVKpSLncFUCJ"
            "VcYk9QApR77+OWkxu0lvIOyDn31BuWRgMlS329PHb6OHRKRiFSvlzQi5yTUrZSg7"
            "4nuL9Xq+VQMzInJDxzs2vwo=",
        ),
        (
            relay.DIR_DEVICE_TO_POD,
            2,
            {
                "type": "inference.result",
                "requestId": "core-4",
                "markdown": _FOUR_CORE.replace("Likes tea.", "Likes oolong tea."),
            },
            "OhdPh7AZ5TzfzWCLnbZwk6llimbU9yV0IVRvMgJ5uIwMj8kydXbImA/pah0TTv+z"
            "RL6JqRHkdJzYbMYXkvcxDURVpDQVMKr7Li7arW5mcr83TI6O0X7uYirpvYK5rbFD"
            "3F0eMmfNOVqQhuUn6eabIXoQRcRqe7jYKRmzWxi9hQvLl7bghUJdfWl6+7LF+mmT"
            "fZWSUjRQHV/wts9bu/sW244oQkhvGEVK/6Na8+M2Ixed2x2Seg9RAOOoaAE5bimb"
            "CzaY4WZSUedpbeY8kFAjOye40tOsResZSKwKvbF0NMttS/hXjwGpUkFmzUh+sTR/"
            "R/b7fkGJZdDHxCWnU+JUaVWBGBKcxf/mx/ytYSEsqESXbRw6WUVr5MF7JA3h4gLU"
            "wMvuKDI=",
        ),
    ],
)
@pytest.mark.asyncio
async def test_pod_hermes_flat_v1_positive_parity_vectors_and_four_core_pages(
    owner_log, direction, seq, message, ciphertext
):
    bindings = {
        "hushh_id": "owner-α",
        "device_id": "mac",
        "session_id": "s1",
        "epoch": 7,
    }
    envelope = relay.PuppyEnvelope(bytes(range(32)), **bindings)
    aad = envelope.aad(direction=direction, seq=seq, inner_type=message["type"])
    assert aad["hushhId"] == "owner-α"
    assert "ownerId" not in aad

    expected_wire = {
        "type": "sealed",
        "v": 1,
        "dir": direction,
        "seq": seq,
        "innerType": message["type"],
        "ciphertext": ciphertext,
    }
    assert envelope.seal(message, direction=direction, seq=seq) == expected_wire
    opened = envelope.open(expected_wire, expected_direction=direction, expected_seq=seq)
    assert opened == message

    # Negative controls: owner isolation, epoch fencing, direction binding, and sequence locking.
    other_owner = relay.PuppyEnvelope(bytes(range(32)), **{**bindings, "hushh_id": "other"})
    with pytest.raises(relay.PuppyEnvelopeError):
        other_owner.open(expected_wire, expected_direction=direction, expected_seq=seq)
    other_epoch = relay.PuppyEnvelope(bytes(range(32)), **{**bindings, "epoch": 8})
    with pytest.raises(relay.PuppyEnvelopeError):
        other_epoch.open(expected_wire, expected_direction=direction, expected_seq=seq)
    wrong_dir = (
        relay.DIR_DEVICE_TO_POD if direction == relay.DIR_POD_TO_DEVICE else relay.DIR_POD_TO_DEVICE
    )
    with pytest.raises(relay.PuppyEnvelopeError):
        envelope.open(expected_wire, expected_direction=wrong_dir, expected_seq=seq)
    with pytest.raises(relay.PuppyEnvelopeError):
        envelope.open(expected_wire, expected_direction=direction, expected_seq=seq + 1)

    if "markdown" in opened:
        pages = MemoryDocumentPages(opened["markdown"]).pages
        assert [page["slug"] for page in pages] == ["memory", "identity", "soul", "style"]
        assert (await _put(opened["markdown"], _EARLY)).json() == {
            "stored": True,
            "provenanceVersion": 1,
            "sensitivityVersion": 1,
        }
        stored = await documents.read_memory_document(owner_log, **_OWNER)
        assert stored is not None and stored.markdown == opened["markdown"]


# --- Shared secret-patterns.v1.json parity & strict mixed-content write boundaries ---


@pytest.mark.asyncio
async def test_secret_patterns_sha_parity_and_mixed_innocent_sensitive_write_boundary(owner_log):
    contract_paths = (
        _REPO_ROOT / "contracts/pkm/secret-patterns.v1.json",
        _REPO_ROOT / "consent-protocol/contracts/pkm/secret-patterns.v1.json",
        _REPO_ROOT / "hushh-webapp/contracts/pkm/secret-patterns.v1.json",
    )
    for path in contract_paths:
        assert hashlib.sha256(path.read_bytes()).hexdigest() == _REDACTION_CATALOG_SHA256, path

    await record_pod_config(
        owner_log, hushh_id=_OWNER["hushh_id"], changes={"background_prep_enabled": True}
    )
    assert await documents.write_memory_document(
        owner_log, **_OWNER, markdown=_FOUR_CORE, updated_at=_EARLY, accept_pending=True
    )

    synthetic_token = "".join(["gh", "p_", "fakefake0000fakefake0000fakefake4f2a"])
    mixed_token = f"Prefers jasmine tea. Token: {synthetic_token}"
    mixed_card = "Prefers jasmine tea. Card: 4111 1111 1111 1111"
    innocent_fact = "Prefers jasmine tea in the morning."

    for mixed in (mixed_token, mixed_card):
        assert find_secret_spans(mixed)
        with pytest.raises(documents.MemoryDocumentRefused, match="MEMORY_FACT_INVALID"):
            await documents.append_reviewed_memory_fact(owner_log, **_OWNER, fact=mixed)

        core_store = core_files_tools.PodCommitLogCoreFilesStore(owner_log)
        assert (await core_store.put_override(_OWNER["owner_user_id"], "style.md", mixed))[
            "code"
        ] == "CORE_FILE_SECRET_REFUSED"

        tool_ctx = SimpleNamespace(
            user_id=_OWNER["owner_user_id"],
            state={
                STATE_USER_ID: _OWNER["owner_user_id"],
                STATE_EXECUTION_SURFACE: "typed_chat",
            },
        )
        proposed = await core_files_tools.propose_core_file_edit(
            "style.md", mixed, "Update style", tool_ctx
        )
        assert proposed["status"] == "blocked"
        assert proposed["code"] == "CORE_FILE_SECRET_REFUSED"

    # Positive control: pure innocent fact is accepted while mixed-sensitive text never landed.
    claim_id = await documents.append_reviewed_memory_fact(owner_log, **_OWNER, fact=innocent_fact)
    assert claim_id is not None
    reloaded = await documents.read_memory_document(owner_log, **_OWNER)
    assert reloaded is not None and reloaded.pending_facts == (innocent_fact,)
    assert synthetic_token not in (reloaded.markdown or "")
    assert "4111 1111 1111 1111" not in (reloaded.markdown or "")
