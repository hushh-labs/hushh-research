"""Edit an uploaded text file: revision checked, new content version, Undo restores."""

from contextlib import asynccontextmanager

import pytest
from fastapi import HTTPException

from api.routes.one import pod_files
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_files.storage import FilesLocalStore


async def allowed():
    return None


@pytest.fixture
def library(tmp_path, monkeypatch):
    lib = FilesLibrary(
        owner="owner-e", key=b"E" * 32, store=FilesLocalStore(str(tmp_path)), check=allowed
    )

    @asynccontextmanager
    async def fake_operation(**_kwargs):
        yield lib

    monkeypatch.setattr(pod_files, "operation", fake_operation)
    return lib


async def _upload(lib, name, data):
    entry = await lib.create(name=name, parent="root", size=len(data), request_id="req-" + name)
    await lib.put_chunk(entry["id"], 0, data)
    return await lib.complete(entry["id"])


async def _save(entry, text, revision=None):
    return await pod_files.replace_text_file(
        pod_files.ReplaceTextRequest(
            file_id=entry["id"], revision=revision or entry["revision"], text=text
        ),
        owner={},
    )


async def test_saving_text_writes_a_new_version_and_undo_brings_back_the_old_one(library):
    entry = await _upload(library, "notes.txt", b"first draft")

    saved = await _save(entry, "second draft ✓")

    assert saved["revision"] == entry["revision"] + 1
    assert (await library.read_chunk(entry["id"], 0)).decode() == "second draft ✓"
    restored = await library.mutate(entry["id"], revision=saved["revision"], operation="undo")
    assert restored["size"] == len(b"first draft")
    assert await library.read_chunk(entry["id"], 0) == b"first draft"


async def test_a_stale_editor_gets_a_conflict_and_never_overwrites_newer_text(library):
    entry = await _upload(library, "plan.md", b"v1")
    await _save(entry, "v2 from another device")
    with pytest.raises(HTTPException) as clash:
        await _save(entry, "v2 from this editor", revision=entry["revision"])
    assert clash.value.status_code == 409
    assert clash.value.detail == {"code": "FILES_REVISION_CONFLICT"}
    assert await library.read_chunk(entry["id"], 0) == b"v2 from another device"


async def test_only_txt_and_md_files_are_editable_here(library):
    entry = await _upload(library, "photo.png", b"\x89PNG")
    with pytest.raises(HTTPException) as refused:
        await _save(entry, "text")
    assert refused.value.detail == {"code": "FILES_NOT_EDITABLE"}
    assert await library.read_chunk(entry["id"], 0) == b"\x89PNG"
