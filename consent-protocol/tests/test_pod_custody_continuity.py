# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Reviewed writes survive sleeping devices but never escape the owner's Pod."""

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from api.routes.one import pod_memory_document as route
from hushh_mcp.one_adk.core_files_tools import contains_secret_span
from hushh_mcp.one_adk.memory_review import _apply_sink
from hushh_mcp.one_adk.memory_review_tools import MemoryReviewSink
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced
from hushh_mcp.services.pod_config import record_pod_config
from hushh_mcp.services.pod_memory_service import PodMemoryError, build_pod_memory_service

OWNER = {"hushh_id": "pod", "owner_user_id": "owner"}
DOC = "<!-- PAGE: memory -->\n- Likes music\n<!-- PAGE: identity -->\n<!-- PAGE: soul -->\n"
FACT = "Mortgage payment was $1580 in March"
EARLY = "2026-01-02T02:00:00Z"
LATE = "2026-01-02T03:00:00Z"


@pytest.fixture
def log(tmp_path, monkeypatch):
    store.clear_deletion_fence_cache()
    journal = PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id="pod")
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner"))
    monkeypatch.setattr(route, "_hushh_id", lambda: "pod")
    monkeypatch.setattr(route, "_log", lambda: journal)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.pod_owner_user_id", lambda: "owner")
    yield journal
    store.clear_deletion_fence_cache()


async def push(text=DOC, when=EARLY, option="1"):
    return await route.put_memory_document(
        route.MemoryDocumentRequest(markdown=text, updatedAt=when), None, "Bearer session", option
    )


async def append(log, fact=FACT):
    return await store.append_reviewed_memory_fact(log, **OWNER, fact=fact)


@pytest.mark.asyncio
async def test_review_to_owner_sync_and_deletion(log, tmp_path):
    await push()
    service = build_pod_memory_service(hushh_id="pod", pod_key=b"k" * 32, log=log)
    sink = MemoryReviewSink(frozenset())
    assert sink.remember(FACT)["status"] == "queued"
    await _apply_sink(service, sink, review_seq_hint=1, source_seqs=[1], may_retire=False)
    assert (await push())["pendingFacts"] == [FACT]
    assert await append(log)
    assert not service.store.live()
    doc = await store.read_memory_document(log, **OWNER, background=True)
    assert doc.markdown.count(FACT) == 1
    assert "<!-- PAGE: pod-updates | folder: notes -->" in doc.markdown
    assert all(FACT.encode() not in p.read_bytes() for p in tmp_path.rglob("*") if p.is_file())
    assert "pendingFacts" not in await push(option=None)
    assert (await push(when="2025-01-01T00:00:00Z"))["stored"] is False
    assert (await push())["pendingFacts"] == [FACT]
    assert "pendingFacts" not in await push(DOC + "- " + FACT, LATE)
    assert (await push())["stored"] is False
    await push(DOC, "2026-01-03T01:00:00Z")
    with pytest.raises(store.MemoryDocumentRefused, match="FENCED"):
        await append(log)


@pytest.mark.asyncio
async def test_authority_and_lockdown(log, monkeypatch):
    await push(option=None)
    with pytest.raises(store.MemoryDocumentRefused):
        await append(log)
    await push()
    await append(log)
    with pytest.raises(store.MemoryDocumentRefused):
        await store.append_reviewed_memory_fact(
            log, hushh_id="pod", owner_user_id="other", fact=FACT
        )
    await push(option="0")
    backup = log._unseal(await log.object_store.get(store.MEMORY_DELETIONS_KEY))
    assert "pending_facts" not in backup and "accept_pending" not in backup
    with pytest.raises(store.MemoryDocumentRefused):
        await append(log)
    assert "pendingFacts" not in await push(option=None)
    await record_pod_config(log, hushh_id="pod", changes={"session_only_lockdown": True})
    assert "pendingFacts" not in await push()
    locked = await store.read_memory_document(log, **OWNER)
    assert not locked.pending_facts and locked.markdown == DOC
    with pytest.raises(store.MemoryDocumentRefused, match="DISABLED"):
        await append(log)
    admit = AsyncMock(side_effect=["owner", "other"])
    monkeypatch.setattr(route, "_admit_owner", admit)
    with pytest.raises(HTTPException):
        await push()
    assert [call.kwargs["scope"] for call in admit.await_args_list] == [
        route.SCOPE_POD_CONFIG,
        route.SCOPE_PKM_READ,
    ]


@pytest.mark.asyncio
async def test_device_refresh_races_review_and_clear(log):
    await push()
    updated = DOC + "- A new device fact"
    await asyncio.gather(append(log), push(updated, LATE))
    doc = await store.read_memory_document(log, **OWNER)
    assert FACT in doc.markdown and updated in doc.markdown
    await push(None, "2026-01-03T00:00:00Z")
    with pytest.raises(store.MemoryDocumentRefused):
        await append(log)
    assert not (await store.read_memory_document(log, **OWNER)).pending_facts
    await push(DOC, "2026-01-04T00:00:00Z")
    with pytest.raises(store.MemoryDocumentRefused, match="FENCED"):
        await append(log)
    await log.fence_for_erasure(owner_id="pod", attempt_id="erase")
    with pytest.raises(PodLogFenced):
        await append(log)


@pytest.mark.asyncio
async def test_private_records_admitted_but_credentials_never_committed(log):
    await push()
    service = build_pod_memory_service(hushh_id="pod", pod_key=b"k" * 32, log=log)
    for secret in (
        "4242 4242 4242 4242",
        "cvv 123",
        "password: fake-value-22",
        "-----BEGIN PRIVATE KEY-----",
    ):
        assert contains_secret_span(secret)
        sink = MemoryReviewSink(frozenset({"old"}))
        assert sink.remember(secret)["reason"] == "credential_refused"
        assert sink.supersede("old", secret)["reason"] == "credential_refused"
        assert sink.propose_pkm_fact("finance", secret)["reason"] == "credential_refused"
        assert not sink.op_count
        with pytest.raises(PodMemoryError, match="credential"):
            await service.remember(secret, review_seq=1)
        assert service.store.add(text=secret) is None
        with pytest.raises(store.MemoryDocumentRefused):
            await append(log, secret)
    assert await append(log, "account number: 12345678901")
    assert (await push())["pendingFacts"] == ["account number: 12345678901"]


@pytest.mark.asyncio
async def test_invalid_rows_and_document_structure_never_overwrite(log):
    await push()
    for line in ("", "- nested", "# heading", "line\n- second", "<!-- PAGE: soul -->", "x" * 1025):
        with pytest.raises(store.MemoryDocumentRefused, match="INVALID"):
            await append(log, line)
    for bad in (DOC.replace("memory", "memory-fake"), DOC + "<!-- PAGE: soul -->"):
        assert (await push(bad, LATE)).status_code == 422
    assert (await push(DOC, "yesterday")).status_code == 422
    assert (await store.read_memory_document(log, **OWNER)).markdown == DOC


@pytest.mark.asyncio
async def test_scheduled_lookup_rechecks_policy_on_each_read(log, monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.one_adk.memory_page_tools import search_wiki
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    monkeypatch.setenv("HUSSH_ID", "pod")
    monkeypatch.setattr("hushh_mcp.services.pod_memory_service._resolve_log", lambda: log)
    await push()
    await append(log)
    context = SimpleNamespace(
        state={STATE_USER_ID: "owner", "temp:one_execution_surface": "scheduled_task"}
    )
    assert (await search_wiki("mortgage", context))["status"] == "ok"
    await record_pod_config(log, hushh_id="pod", changes={"background_prep_enabled": False})
    assert (await search_wiki("mortgage", context))["status"] == "absent"
    with pytest.raises(store.MemoryDocumentRefused, match="DISABLED"):
        await append(log)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fields", ["owner | folder: notes", "folder: finance", "owner: user | folder: notes"]
)
async def test_conflicting_page_keeps_owner_control(log, fields):
    await push()
    await append(log)
    edited = DOC + f"<!-- PAGE: pod-updates | {fields} -->\n# Mine\n- Owner content"
    assert "pendingFacts" not in await push(edited, LATE)
    with pytest.raises(store.MemoryDocumentRefused):
        await append(log)
    assert (await store.read_memory_document(log, **OWNER)).markdown == edited
    assert "pendingFacts" not in await push(DOC, "2026-02-01T00:00:00Z", "0")
    with pytest.raises(store.MemoryDocumentRefused):
        await append(log)


@pytest.mark.asyncio
async def test_missing_trusted_owner_never_falls_through_to_classic_memory(log, monkeypatch):
    await push()
    service = build_pod_memory_service(hushh_id="pod", pod_key=b"k" * 32, log=log)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.pod_owner_user_id", lambda: "")
    with pytest.raises(PodMemoryError):
        await service.remember(FACT, review_seq=1)
    assert not service.store.live()
    assert "pendingFacts" not in await push()


@pytest.mark.asyncio
async def test_turn_sees_new_pending_bullet_alongside_local_edits(log, monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.one_adk import memory_page_tools as pages
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    monkeypatch.setenv("HUSSH_ID", "pod")
    monkeypatch.setattr("hushh_mcp.services.pod_memory_service._resolve_log", lambda: log)
    monkeypatch.setattr(pages, "resolve_request_secret", lambda value: value)
    await push()
    await append(log)
    supplied = (
        DOC
        + "<!-- PAGE: pod-updates | folder: notes -->\n# Recent\n- Older item\n<!-- PAGE: books -->\n- Novels"
    )
    turn = SimpleNamespace(state={STATE_USER_ID: "owner", "hussh:pkm_context": supplied})
    result = await pages.read_wiki_page(pages.memory_page_id("pod-updates"), turn)
    assert result["folder"] == "notes"
    assert FACT in result["body"] and "Older item" in result["body"]
    assert "Novels" not in result["body"]


@pytest.mark.asyncio
async def test_owner_exchange_on_wire(log):
    import httpx
    from fastapi import FastAPI

    app = FastAPI()
    app.include_router(route.router)
    path = "/api/one/pod/memory/document"
    body = {"markdown": DOC, "updatedAt": EARLY}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (await client.put(path + "?pending_facts=bad", json=body)).status_code == 422
        assert (await client.put(path + "?pending_facts=1", json=body)).json()["stored"]
        assert await append(log)
        assert "pendingFacts" not in (await client.put(path, json=body)).json()
        result = await client.put(path + "?pending_facts=1", json=body)
        assert result.json()["pendingFacts"] == [FACT]
        assert "no-store" in result.headers["cache-control"]


@pytest.mark.asyncio
async def test_stale_device_can_only_restrict_capture_and_cannot_replace_newer_copy(log):
    latest = DOC + "- Recent work"
    await push(latest, LATE)
    await append(log)
    assert not (await push(option="0"))["stored"]
    assert not (await push(option="1"))["stored"]
    held = await store.read_memory_document(log, **OWNER)
    assert held.markdown == latest and not held.pending_facts
    with pytest.raises(store.MemoryDocumentRefused):
        await append(log)
    assert (await push(latest, LATE))["pendingFacts"] == [FACT]
