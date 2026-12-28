"""Reading Drive in chat is counted, timed and bounded, and shows no email address."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from api.middlewares.rate_limit import RateLimits, limiter
from hushh_mcp.one_adk import drive_offer, drive_tools
from hushh_mcp.one_adk.private_chat_state import write_private
from hushh_mcp.services.external_mcp_client import ExternalMcpToolResult
from hushh_mcp.services.google_drive_adapter import DriveReadError
from tests.helpers.shared_counts import SharedCounts

ID = "1NotesLaunchSyncAbCdEfGhIjKlMnOpQr"
OWNER_WORDS = "Ask neelam.rao@example.com for the bank names."


@pytest.fixture(autouse=True)
def counted(monkeypatch):
    """The suite runs with limiting off; these cases turn it on with empty buckets."""
    monkeypatch.setattr(limiter, "enabled", True)
    monkeypatch.setattr(drive_tools, "_reading_now", asyncio.Semaphore(3))
    return SharedCounts(monkeypatch)


class _Drive:
    def __init__(self, answer=None, wait: float = 0):
        self.answer, self.wait, self.calls, self.now, self.most = answer, wait, 0, 0, 0

    async def read_tool(self, **_):
        self.calls += 1
        self.now += 1
        self.most = max(self.most, self.now)
        try:
            await asyncio.sleep(self.wait)
            if isinstance(self.answer, Exception):
                raise self.answer
            return ExternalMcpToolResult(False, self.answer or {"files": []}, False)
        finally:
            self.now -= 1


def _use(monkeypatch, drive: _Drive) -> _Drive:
    async def owner(context):
        return context.user_id

    monkeypatch.setattr(drive_tools, "_owner", owner)
    monkeypatch.setattr(drive_tools, "_reader_for", lambda _user: drive)
    return drive


def _context(chat: str = "c1", owner: str = "owner", *, from_mail: bool = False):
    state = {"hussh:user_id": owner, "hussh:conversation_id": chat}
    if from_mail:
        write_private(state, "drive_offer", {"binding": [owner, chat], "linked": [ID]})
    return SimpleNamespace(user_id=owner, state=state, invocation_id="i")


async def _read(context, tool: str = "read_file_content"):
    return await drive_tools.read_google_drive(tool, {"fileId": ID}, context)


async def test_one_chat_and_one_person_each_have_a_ceiling(monkeypatch, counted):
    drive = _use(monkeypatch, _Drive())
    chat_limit = int(RateLimits.DRIVE_CHAT_READ_ONE_CHAT.split("/")[0])
    person_limit = int(RateLimits.DRIVE_CHAT_READ.split("/")[0])
    # Looking a file up and reading it count together.
    for turn in range(chat_limit):
        tool = "get_file_metadata" if turn % 2 else "read_file_content"
        assert (await _read(_context(), tool))["status"] == "ok"
    refused = await _read(_context())
    assert (refused["status"], refused["reason"]) == ("unavailable", "rate_limited")
    assert "not read" in refused["message"] and drive.calls == chat_limit

    counted.used.clear()
    drive.calls = 0
    for turn in range(person_limit):
        assert (await _read(_context(f"chat-{turn}")))["status"] == "ok"
    assert (await _read(_context("one-more")))["reason"] == "rate_limited"
    assert drive.calls == person_limit
    assert (await _read(_context("one-more", "someone-else")))["status"] == "ok"
    # Without the count nothing is read, and nobody is told they asked too often.
    counted.down, drive.calls = True, 0
    uncounted = await _read(_context("c9", "someone-else"))
    assert uncounted["status"] == "unavailable" and "reason" not in uncounted
    assert "not read" in uncounted["message"] and drive.calls == 0


async def test_a_slow_drive_is_given_up_on_and_nothing_is_claimed(monkeypatch):
    assert drive_tools.READ_SECONDS == 8
    monkeypatch.setattr(drive_tools, "READ_SECONDS", 0.05)
    _use(monkeypatch, _Drive({"fileContent": "secret"}, wait=5))
    result = await asyncio.wait_for(_read(_context()), 1)
    assert (result["status"], result["reason"]) == ("unavailable", "timeout")
    assert "not read" in result["message"] and "result" not in result


async def test_only_a_few_reads_run_at_once_and_waiting_counts(monkeypatch):
    drive = _use(monkeypatch, _Drive(wait=0.02))
    await asyncio.gather(*(_read(_context()) for _ in range(8)))
    assert (drive.calls, drive.most) == (8, 3)
    monkeypatch.setattr(drive_tools, "READ_SECONDS", 0.05)
    drive.wait = 0.04
    late = await asyncio.gather(*(_read(_context("c2")) for _ in range(6)))
    assert [one["status"] for one in late].count("unavailable") == 3


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (DriveReadError("source_unavailable", status_code=404), "not_accessible"),
        (DriveReadError("source_unavailable", status_code=403), "not_accessible"),
        (DriveReadError("provider_unavailable", status_code=429), "unavailable"),
        (RuntimeError("private provider detail"), "unavailable"),
    ],
    ids=["gone", "no access", "too many", "unexpected"],
)
async def test_a_refused_read_is_told_honestly(monkeypatch, error, status):
    _use(monkeypatch, _Drive(error))
    result = await _read(_context())
    assert result["status"] == status
    assert "result" not in result and "private provider detail" not in str(result)
    assert "not read" in result["message"] or "could not be read" in result["message"]


async def test_a_huge_transcript_is_cut_and_says_so(monkeypatch):
    text = "word " * 100_000
    _use(monkeypatch, _Drive({"fileContent": text}))
    result = await _read(_context(from_mail=True))
    assert result["truncated"] is True
    assert result["result"]["fileContent"] == text[: drive_tools.MAX_TEXT_CHARS]
    assert "only the first part" in result["how_to_answer"]


async def test_no_file_facts_show_an_email_address(monkeypatch):
    listed = {
        "files": [
            {
                "id": ID,
                "title": "Notes for ana.lee@example.com",
                "owners": [{"displayName": "Ana", "emailAddress": "ana.lee@example.com"}],
                "accountEmail": "sana@example.com",
            }
        ]
    }
    _use(monkeypatch, _Drive(listed))
    result = await _read(_context(), "search_files")
    assert "@" not in json.dumps(result)
    assert result["result"]["files"][0]["owners"][0]["displayName"] == "Ana"
    assert result["result"]["files"][0]["title"] == "Notes for a… (example.com)"


async def test_a_file_from_an_email_is_summarized_short_and_without_addresses(monkeypatch):
    _use(monkeypatch, _Drive({"fileContent": OWNER_WORDS}))
    linked = await _read(_context(from_mail=True))
    assert linked["result"]["fileContent"] == "Ask n… (example.com) for the bank names."
    assert "3 to 5" in linked["how_to_answer"]
    # The next steps come last: put before the other rules, Hydrogen left them out.
    assert linked["how_to_answer"].endswith("split by |]]")
    # A file the owner found themself keeps its words, and One answers what was asked.
    own = await _read(_context())
    assert own["result"]["fileContent"] == OWNER_WORDS
    assert "how_to_answer" not in own
    # Another chat's email says nothing about this one.
    other = _context(from_mail=True)
    other.state["hussh:conversation_id"] = "c2"
    assert drive_offer.linked_in_mail(other, ID) is False


async def test_a_recording_is_never_described_as_read(monkeypatch):
    video = {"textFormattingNotSupported": True, "metadataOnly": True, "file": {"title": "Sync"}}
    _use(monkeypatch, _Drive(video))
    result = await _read(_context(from_mail=True))
    assert "no text to read" in result["how_to_answer"]
    assert result["result"]["file"] == {"title": "Sync"}
