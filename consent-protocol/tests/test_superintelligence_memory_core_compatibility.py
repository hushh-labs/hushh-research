# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Compatibility with Memory Core 47c209a982b2, without a second runtime or network."""

from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from api.routes.one import pod_memory_document as api
from hushh_mcp.consent import puppy_envelope as relay
from hushh_mcp.services import pod_memory_document as documents
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

_OWNER = {"hushh_id": "test-pod", "owner_user_id": "test-owner"}
# agents/manifests/chat_memory_manager.yaml guarantees just these three core pages.
_THREE = "<!-- PAGE: memory -->\n- Tea\n<!-- PAGE: identity -->\n<!-- PAGE: soul -->\n"
_STYLE = "<!-- PAGE: style | owner: true -->\n# style.md\n- Lead with dates.\n"
_TOPIC = "<!-- PAGE: style-guide -->\n- Short examples.\n"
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


@pytest.mark.asyncio
async def test_legacy_replacement_cannot_erase_style_or_advance_deletions(owner_log):
    original = _THREE + _STYLE + _TOPIC
    assert (await _put(original, _EARLY)).json() == {"stored": True, "provenanceVersion": 1}
    keys = (documents.MEMORY_DOCUMENT_KEY, documents.MEMORY_DELETIONS_KEY)
    before = [await owner_log.object_store.get_with_generation(key) for key in keys]
    proposal = _THREE.replace("Tea", "Coffee") + _TOPIC + "An example: <!-- PAGE: style -->\n"
    refused = await _put(proposal, _LATE)
    assert refused.status_code == 422
    assert refused.json() == {"code": "MEMORY_DOCUMENT_STYLE_REQUIRED"}
    assert [await owner_log.object_store.get_with_generation(key) for key in keys] == before
    documents.clear_deletion_fence_cache()
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown == original


@pytest.mark.asyncio
async def test_legacy_create_upgrade_explicit_edit_and_clear(owner_log):
    assert (await _put(_THREE, _EARLY)).json() == {"stored": True, "provenanceVersion": 1}
    assert (await _put(_THREE + _STYLE, _LATE)).json() == {"stored": True, "provenanceVersion": 1}
    assert (await _put(_THREE, _EARLY)).json() == {"stored": False, "provenanceVersion": 1}
    edited = _THREE + "<!-- PAGE: style -->\n# style.md\n"
    assert (await _put(edited, "2026-01-01T03:00:00Z")).json() == {
        "stored": True,
        "provenanceVersion": 1,
    }
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown == edited
    assert (await _put(None, "2026-01-01T04:00:00Z")).json() == {
        "stored": True,
        "provenanceVersion": 1,
    }
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown is None


@pytest.mark.asyncio
async def test_stale_writer_rechecks_style_after_another_device_upgrades(owner_log, monkeypatch):
    assert (await _put(_THREE, _EARLY)).json() == {"stored": True, "provenanceVersion": 1}
    objects = owner_log.object_store
    put = objects.put_if_generation

    async def upgrade_first(key, value, generation):
        monkeypatch.setattr(objects, "put_if_generation", put)
        assert (await _put(_THREE + _STYLE, _LATE)).json() == {
            "stored": True,
            "provenanceVersion": 1,
        }
        return await put(key, value, generation)

    monkeypatch.setattr(objects, "put_if_generation", upgrade_first)
    result = await _put(_THREE, "2026-01-01T03:00:00Z")
    assert result.status_code == 422
    assert (await documents.read_memory_document(owner_log, **_OWNER)).markdown == _THREE + _STYLE


def test_relay_profiles_do_not_mix_even_with_a_valid_research_frame():
    # pchp/puppy_relay.py uses a nested header and a different identity field.
    envelope = relay.PuppyEnvelope(
        bytes(range(32)), hushh_id="test-pod", device_id="device", session_id="session", epoch=1
    )
    message = {"type": "inference.request", "requestId": "r1"}
    direction = relay.DIR_POD_TO_DEVICE
    sealed = envelope.seal(message, direction=direction, seq=1)
    expected = {"expected_direction": direction, "expected_seq": 1}
    assert envelope.open(sealed, **expected) == message
    foreign = {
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
        foreign,
        {**sealed, **foreign},
        {**sealed, "aad": foreign["aad"]},
        {**sealed, "ciphertext_b64": foreign["ciphertext_b64"]},
    ):
        with pytest.raises(relay.PuppyEnvelopeError):
            envelope.open(frame, **expected)
