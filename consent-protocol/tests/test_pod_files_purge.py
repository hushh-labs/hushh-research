"""Delete forever: only from Trash, resumable, never readable again, no names in receipts."""

import pytest
from fastapi import HTTPException

from hushh_mcp.services.pod_files.library import FilesLibrary, FilesRefused
from hushh_mcp.services.pod_files.storage import FilesLocalStore


async def allowed():
    return None


@pytest.fixture
def library(tmp_path):
    return FilesLibrary(
        owner="owner-p", key=b"P" * 32, store=FilesLocalStore(str(tmp_path)), check=allowed
    )


async def _upload(library, name, data, parent="root", request_id="req-upload-1"):
    entry = await library.create(name=name, parent=parent, size=len(data), request_id=request_id)
    await library.put_chunk(entry["id"], 0, data)
    return await library.complete(entry["id"])


async def _trash(library, entry):
    return await library.mutate(
        entry["id"], revision=entry["revision"], operation="trash", confirmed=True
    )


def _objects(tmp_path, needle):
    return [p for p in tmp_path.rglob("*.bin") if needle in str(p)]


async def test_purge_removes_chunks_entry_and_index_and_is_safe_to_repeat(library, tmp_path):
    entry = await _upload(library, "polyclinic-notes.txt", b"City Polyclinic")
    entry = await library.replace_content(entry["id"], revision=entry["revision"], data=b"v2")
    trashed = await _trash(library, entry)

    receipt = await library.purge(entry["id"], revision=trashed["revision"])

    assert receipt["files"] == 1 and receipt["objectsRemoved"] >= 4
    assert "polyclinic" not in str(receipt).lower()
    assert _objects(tmp_path, entry["id"]) == []
    with pytest.raises(FilesRefused, match="FILES_NOT_FOUND"):
        await library.stat(entry["id"])
    assert (await library.list_folder(trash=True))["entries"] == []
    again = await library.purge(entry["id"], revision=trashed["revision"])
    assert again["alreadyComplete"] is True and again["receiptId"] == receipt["receiptId"]
    for path in tmp_path.rglob("*.bin"):
        assert b"polyclinic" not in path.read_bytes().lower()


async def test_purge_only_works_on_trashed_entries_at_the_current_revision(library, tmp_path):
    entry = await _upload(library, "keep.txt", b"keep me")
    with pytest.raises(FilesRefused, match="FILES_NOT_TRASHED"):
        await library.purge(entry["id"], revision=entry["revision"])
    trashed = await _trash(library, entry)
    with pytest.raises(FilesRefused, match="FILES_REVISION_CONFLICT"):
        await library.purge(entry["id"], revision=entry["revision"])
    assert (await library.stat(entry["id"]))["state"] == "trashed"
    assert len(_objects(tmp_path, f"chunks/{entry['id']}")) == 1  # trashed stays intact
    assert (await library.list_folder(trash=True))["entries"][0]["id"] == trashed["id"]


async def test_interrupted_purge_never_makes_the_file_readable_and_the_retry_finishes(
    library, tmp_path, monkeypatch
):
    entry = await _upload(library, "half.txt", b"secret words")
    trashed = await _trash(library, entry)
    real_delete = library.store.delete
    calls = {"n": 0}

    async def flaky(key):
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError("storage dropped")
        return await real_delete(key)

    monkeypatch.setattr(library.store, "delete", flaky)
    with pytest.raises(OSError):
        await library.purge(entry["id"], revision=trashed["revision"])

    with pytest.raises(FilesRefused, match="FILES_NOT_FOUND"):
        await library.stat(entry["id"])
    with pytest.raises(FilesRefused):
        await library.read_chunk(entry["id"], 0)
    with pytest.raises(FilesRefused):
        await library.mutate(entry["id"], revision=trashed["revision"] + 1, operation="restore")
    tomb, _ = await library._read(library._path(entry["id"]))
    assert "contentKey" not in tomb and tomb["name"] == ""
    assert (await library.list_folder(trash=True))["entries"] == []
    assert (await library.list_folder())["entries"] == []

    # A stale revision on retry still finishes: the tombstone is already committed.
    receipt = await library.purge(entry["id"], revision=trashed["revision"])
    assert receipt["files"] == 1
    assert _objects(tmp_path, entry["id"]) == []


async def test_purging_a_trashed_folder_removes_everything_inside_it(library, tmp_path):
    folder = await library.create(
        name="Old", parent="root", size=0, request_id="req-folder-1", folder=True
    )
    inner = await library.create(
        name="Inner", parent=folder["id"], size=0, request_id="req-folder-2", folder=True
    )
    child = await _upload(library, "a.txt", b"aaa", parent=inner["id"], request_id="req-up-a")
    trashed = await _trash(library, folder)

    receipt = await library.purge(folder["id"], revision=trashed["revision"])

    assert receipt["files"] == 1 and receipt["folders"] == 2
    for item in (folder, inner, child):
        assert _objects(tmp_path, item["id"]) == []


async def test_purge_refuses_without_write_authority_and_touches_nothing(tmp_path):
    held = {"ok": True}

    async def check():
        if not held["ok"]:
            raise FilesRefused("POD_SESSION_NOT_HELD", 409)

    library = FilesLibrary(
        owner="owner-p", key=b"P" * 32, store=FilesLocalStore(str(tmp_path)), check=check
    )
    entry = await _upload(library, "kept.txt", b"kept")
    trashed = await _trash(library, entry)
    held["ok"] = False
    with pytest.raises(FilesRefused, match="POD_SESSION_NOT_HELD"):
        await library.purge(entry["id"], revision=trashed["revision"])
    held["ok"] = True
    assert (await library.stat(entry["id"]))["state"] == "trashed"


async def test_purge_route_requires_the_owners_tap():
    from api.routes.one import pod_files

    with pytest.raises(HTTPException) as refused:
        await pod_files.purge_file(
            pod_files.PurgeRequest(file_id="a" * 32, revision=2, confirmed=False), owner={}
        )
    assert refused.value.status_code == 403
    assert refused.value.detail == {"code": "FILES_CONFIRMATION_REQUIRED"}


async def test_purge_continues_past_an_empty_page_that_still_has_a_cursor(
    library, tmp_path, monkeypatch
):
    entry = await _upload(library, "sparse.txt", b"one")
    trashed = await _trash(library, entry)
    real = library.store.list_page

    async def sparse(prefix, cursor="", limit=100):
        if not cursor:
            return [], "more"
        return await real(prefix, "", limit)

    monkeypatch.setattr(library.store, "list_page", sparse)
    await library.purge(entry["id"], revision=trashed["revision"])
    assert _objects(tmp_path, entry["id"]) == []


async def test_purge_stops_when_storage_does_not_remove_and_a_retry_finishes(
    library, tmp_path, monkeypatch
):
    entry = await _upload(library, "stuck.txt", b"one")
    trashed = await _trash(library, entry)

    async def stuck(key):
        return False

    with monkeypatch.context() as patched:
        patched.setattr(library.store, "delete", stuck)
        with pytest.raises(FilesRefused, match="FILES_STORAGE_UNAVAILABLE"):
            await library.purge(entry["id"], revision=trashed["revision"])
    with pytest.raises(FilesRefused, match="FILES_NOT_FOUND"):
        await library.stat(entry["id"])
    await library.purge(entry["id"], revision=trashed["revision"])
    assert _objects(tmp_path, entry["id"]) == []
