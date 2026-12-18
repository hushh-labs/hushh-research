"""Files screen search: names and the words inside text files, with the line."""

from contextlib import asynccontextmanager

import pytest

from api.routes.one import pod_files
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_files.storage import FilesLocalStore


async def allowed():
    return None


@pytest.fixture
def library(tmp_path, monkeypatch):
    lib = FilesLibrary(
        owner="owner-s", key=b"S" * 32, store=FilesLocalStore(str(tmp_path)), check=allowed
    )

    @asynccontextmanager
    async def fake_operation(**_kwargs):
        yield lib

    monkeypatch.setattr(pod_files, "operation", fake_operation)
    return lib


async def _upload(lib, name, data, parent="root"):
    entry = await lib.create(name=name, parent=parent, size=len(data), request_id="req-" + name)
    await lib.put_chunk(entry["id"], 0, data)
    return await lib.complete(entry["id"])


async def test_search_finds_words_inside_text_files_with_the_matching_line(library):
    await _upload(library, "groceries.txt", b"milk\nbook the dentist on friday\neggs")
    await _upload(library, "dentist-bill.pdf", b"%PDF")
    await _upload(library, "other.md", b"nothing here")

    found = (await pod_files.search_files(owner={}, q="dentist"))["entries"]

    by_name = {item["name"]: item for item in found}
    assert by_name["dentist-bill.pdf"]["match"] == "name"
    assert by_name["groceries.txt"]["match"] == "content"
    assert by_name["groceries.txt"]["matchedLine"] == "book the dentist on friday"
    assert "other.md" not in by_name
    assert found[0]["name"] == "dentist-bill.pdf"


async def test_search_skips_trashed_files_and_empty_queries(library):
    entry = await _upload(library, "secret-plan.txt", b"launch plan")
    await library.mutate(entry["id"], revision=entry["revision"], operation="trash", confirmed=True)
    assert (await pod_files.search_files(owner={}, q="launch"))["entries"] == []
    assert (await pod_files.search_files(owner={}, q="  "))["entries"] == []


async def test_recent_lists_ready_files_from_every_folder_newest_first(library, monkeypatch):
    clock = iter(range(1_000, 10_000, 10))
    monkeypatch.setattr("time.time", lambda: next(clock))
    folder = await library.create(
        name="Receipts", parent="root", size=0, request_id="req-folder", folder=True
    )
    await _upload(library, "old.txt", b"a")
    await _upload(library, "nested.txt", b"b", parent=folder["id"])
    trashed = await _upload(library, "gone.txt", b"c")
    await library.mutate(
        trashed["id"], revision=trashed["revision"], operation="trash", confirmed=True
    )

    names = [item["name"] for item in (await pod_files.recent_files(owner={}))["entries"]]

    assert names == ["nested.txt", "old.txt"]
