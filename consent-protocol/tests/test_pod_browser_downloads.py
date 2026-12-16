"""Bounded Browser work ownership; synthetic fixtures are not cloud acceptance."""

import asyncio

import pytest

from hushh_mcp.services.pod_browser.contracts import BrowserRefused
from tests.helpers.pod_browser import approved_task, task_runtime_fixture


@pytest.mark.parametrize("outcome", ["save", "stop", "stop_during_save"])
async def test_completed_download_parks_without_replay_and_save_is_joined(
    monkeypatch, tmp_path, outcome
):
    from contextlib import asynccontextmanager
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_browser.contracts import BrowserResponse
    from hushh_mcp.services.pod_browser.downloads import BrowserDownloads
    from hushh_mcp.services.pod_browser.task_downloads import save_download
    from hushh_mcp.services.pod_files import runtime as files_runtime
    from hushh_mcp.services.pod_files.library import FilesLibrary
    from hushh_mcp.services.pod_files.storage import FilesLocalStore

    fixture = task_runtime_fixture(monkeypatch)
    downloads = BrowserDownloads()
    fixture.driver.downloads = downloads
    original_close = fixture.driver.close

    async def close():
        downloads.clear()
        await original_close()

    monkeypatch.setattr(fixture.driver, "close", close)
    run = AsyncMock(wraps=fixture.model.run)
    monkeypatch.setattr(fixture.model, "run", run)
    library = FilesLibrary(
        owner="owner",
        key=b"k" * 32,
        store=FilesLocalStore(str(tmp_path)),
        check=fixture.owner.check,
    )

    @asynccontextmanager
    async def operation(**_):
        await files_runtime.require_files_access()
        yield library

    monkeypatch.setattr(files_runtime, "operation", operation)
    if outcome == "save":
        from hushh_mcp.services.pod_files import jobs
        from hushh_mcp.services.pod_files.library import FilesRefused

        await library.configure(
            revision=(await library.settings())["revision"],
            analysis=True,
            automatic=True,
            excluded=[],
        )
        monkeypatch.setattr(jobs, "require_background_delivery", lambda: None)
        monkeypatch.setattr(
            jobs,
            "_deliver_google",
            AsyncMock(side_effect=FilesRefused("FILES_JOB_DELIVERY_UNCONFIRMED", 503)),
        )
    started = await approved_task(fixture)
    task = fixture.runtime._tasks[started.binding.task_id]
    data = b"synthetic byte-exact attachment\x00\xff"
    downloads.capture(
        BrowserResponse(
            status=200,
            headers=(("Content-Disposition", 'attachment; filename="synthetic.bin"'),),
            body=data,
        )
    )
    fixture.model.release.set()
    await task.worker
    parked = await fixture.runtime.read(fixture.owner, task.binding.task_id)
    assert parked.phase == "needs_owner" and parked.goal_completed and len(parked.downloads) == 1
    assert not task.closed and fixture.admission._states["epoch"].active == 1
    assert all(not event["payload"]["snapshot"].get("downloads") for event in fixture.log.records)
    await fixture.runtime.control(
        fixture.owner, task.binding.task_id, "takeover", parked.control_epoch
    )
    with pytest.raises(BrowserRefused, match="DOWNLOAD_PENDING"):
        await fixture.runtime.control(
            fixture.owner, task.binding.task_id, "resume", task.control.control_epoch
        )
    assert run.await_count == 1
    offer = parked.downloads[0]

    async def save():
        return await save_download(
            fixture.runtime,
            fixture.owner,
            task.binding.task_id,
            offer.download_id,
            name=offer.name,
            parent="root",
            check=fixture.owner.check,
        )

    if outcome == "stop":
        await fixture.runtime.control(
            fixture.owner, task.binding.task_id, "cancel", task.control.control_epoch
        )
        with pytest.raises(BrowserRefused, match="RECOVERY|UNAVAILABLE|CLOSED"):
            await save()
        assert not (await library.list_folder())["entries"]
    else:
        if outcome == "stop_during_save":
            committed, release = asyncio.Event(), asyncio.Event()
            original_complete = library.complete

            async def complete(file_id):
                result = await original_complete(file_id)
                committed.set()
                await release.wait()
                return result

            monkeypatch.setattr(library, "complete", complete)
            saving = asyncio.create_task(save())
            await committed.wait()
            stopping = asyncio.create_task(
                fixture.runtime.control(
                    fixture.owner, task.binding.task_id, "cancel", task.control.control_epoch
                )
            )
            await asyncio.sleep(0.01)
            assert not stopping.done()
            release.set()
            receipt = await saving
            await stopping
        else:
            receipt = await save()
        assert await library.read_chunk(receipt["file_id"], 0) == data and receipt["verified"]
        if outcome == "save":
            assert receipt["organization"] == {
                "state": "pending_delivery",
                "code": "FILES_JOB_DELIVERY_UNCONFIRMED",
            }
            job, _ = await library._read(f"jobs/{receipt['file_id']}.bin")
            assert job["state"] == "pending_delivery"
            assert job["consentRevision"] == (await library.settings())["revision"]
        assert await save() == receipt  # lost response reconciles, never refetches website
        assert len((await library.list_folder())["entries"]) == 1
    assert task.closed and fixture.admission._states["epoch"].active == 0
    assert not downloads.offers


async def test_multi_file_50mb_chunked_encrypted_staging_and_o1_promotion(tmp_path):
    from contextlib import asynccontextmanager

    from hushh_mcp.services.pod_browser.contracts import BrowserRefused, BrowserResponse
    from hushh_mcp.services.pod_browser.downloads import (
        MAX_BROWSER_DOWNLOAD_BYTES,
        MAX_BROWSER_DOWNLOADS,
        BrowserDownloads,
    )
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from hushh_mcp.services.pod_files import runtime as files_runtime
    from hushh_mcp.services.pod_files.library import FilesLibrary
    from hushh_mcp.services.pod_files.storage import FilesLocalStore

    assert MAX_BROWSER_DOWNLOADS == 10
    assert MAX_BROWSER_DOWNLOAD_BYTES == 50 * 1024 * 1024

    async def noop_check() -> None:
        return None

    library = FilesLibrary(
        owner="owner_multi",
        key=b"m" * 32,
        store=FilesLocalStore(str(tmp_path)),
        check=noop_check,
    )

    class _FakeStreamResponse:
        def __init__(self, headers, chunks, status: int = 200):
            self.headers = headers
            self._chunks = chunks
            self.status = status

        async def aiter_stream(self):
            for chunk in self._chunks:
                yield chunk

    # 1. A > 4 MiB PDF attachment (6 MiB, spanning two 4 MiB encrypted chunks) streams cleanly
    # through BrowserNetworkBroker._read_response up to the 50 MiB download ceiling.
    large_pdf = b"%PDF-1.7\n" + (b"0123456789abcdef" * ((6 * 1024 * 1024) // 16))
    net_resp = await BrowserNetworkBroker._read_response(
        _FakeStreamResponse(
            [
                (b"Content-Type", b"application/pdf"),
                (b"Content-Disposition", b'attachment; filename="schwab-annual-2026.pdf"'),
            ],
            [large_pdf[: 3 * 1024 * 1024], large_pdf[3 * 1024 * 1024 :]],
        )
    )
    assert len(net_resp.body) == len(large_pdf)

    downloads = BrowserDownloads()
    ack_pdf = downloads.capture(net_resp)
    assert ack_pdf.status == 204 and ack_pdf.download_id is not None

    # 2. Capture additional files across CSV, XLSX, PNG, and ZIP in the same browser session.
    extra_specs = [
        ("statement-q1.csv", "text/csv", b"date,amount\n2026-01-01,1250.00\n"),
        (
            "holdings.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            b"PK\x03\x04fake-xlsx-payload",
        ),
        ("receipt.png", "image/png", b"\x89PNG\r\n\x1a\nfake-png"),
        ("tax-pack.zip", "application/zip", b"PK\x03\x04fake-zip-archive"),
    ]
    for fname, ctype, payload in extra_specs:
        ack = downloads.capture(
            BrowserResponse(
                status=200,
                headers=(
                    ("Content-Type", ctype),
                    ("Content-Disposition", f'attachment; filename="{fname}"'),
                ),
                body=payload,
            )
        )
        assert ack.status == 204

    assert len(downloads.offers) == 5

    # 3. Auto-stage into encrypted pod chat_staging: evicts raw bytes from volatile RAM
    # while keeping root One Files empty until owner explicitly saves/promotes.
    staged_offers = await downloads.stage_pending(library=library, thread_id="thread_cu_50mb")
    assert len(staged_offers) == 5
    assert all(offer.staged_file_id is not None for offer in staged_offers)
    assert downloads._data == {}
    assert (await library.list_folder())["entries"] == []

    # 4. Owner saves the 6 MiB multi-chunk PDF -> O(1) promotion into root Files with full
    # multi-chunk SHA-256 integrity verification.
    @asynccontextmanager
    async def patched_op(**_):
        await files_runtime.require_files_access()
        yield library

    orig_op = files_runtime.operation
    files_runtime.operation = patched_op
    try:
        pdf_offer = staged_offers[0]
        saved = await downloads.save(
            pdf_offer.download_id,
            name=pdf_offer.name,
            parent="root",
            check=noop_check,
        )
        assert saved["verified"] is True
        assert saved["file_id"] == pdf_offer.staged_file_id
        assert saved["bytes"] == len(large_pdf)
        assert len(downloads.offers) == 4
        root_entries = (await library.list_folder())["entries"]
        assert [e["name"] for e in root_entries] == ["schwab-annual-2026.pdf"]
    finally:
        files_runtime.operation = orig_op

    # 5. Enforces the 10-file session cap cleanly on the 11th file.
    for idx in range(5, 10):
        downloads.capture(
            BrowserResponse(
                status=200,
                headers=(("Content-Disposition", f'attachment; filename="extra-{idx}.csv"'),),
                body=b"a,b\n1,2\n",
            )
        )
    with pytest.raises(BrowserRefused, match="BROWSER_DOWNLOAD_LIMIT"):
        downloads.capture(
            BrowserResponse(
                status=200,
                headers=(("Content-Disposition", 'attachment; filename="overflow-11.csv"'),),
                body=b"a,b\n1,2\n",
            )
        )
