"""Calendar Insights notes in a private agent fold only new records.

Every Calendar activity request reads these notes. Reading them must not decrypt
the owner's whole history each time, and must still return exactly what a full
replay would: the owner's and this Google identity's notes, latest write wins.
"""

from __future__ import annotations

from typing import Optional

import pytest

from hushh_mcp.services.calendar_insights_memory import CalendarInsightsMemory
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced

OWNER = "ha1_insights"


class _CountingStore(LocalObjectStore):
    def __init__(self, root: str) -> None:
        super().__init__(root)
        self.record_reads = 0

    async def get(self, key: str) -> Optional[bytes]:
        if key.startswith("records/"):
            self.record_reads += 1
        return await super().get(key)


@pytest.fixture
def pod(monkeypatch, tmp_path):
    store = _CountingStore(str(tmp_path / "s"))
    log = PodCommitLog(store, b"\x31" * 32, owner_id=OWNER)
    monkeypatch.setattr(CalendarInsightsMemory, "_pod_log", staticmethod(lambda: log))
    return store, log


def _memory(owner: str = OWNER, subject: str = "subject-a") -> CalendarInsightsMemory:
    return CalendarInsightsMemory(owner=owner, account="acct-1", subject=subject, private=True)


async def _note(memory: CalendarInsightsMemory, event_id: str, text: str) -> None:
    await memory.put("note", calendar_id="primary", event_id=event_id, fields={"text": text})


async def test_reads_match_full_replay_and_warm_reads_touch_no_history(pod):
    store, log = pod
    mine, other_subject, other_owner = _memory(), _memory(subject="b"), _memory(owner="x")
    for index in range(30):
        await log.append("unrelated_noise_v1", {"index": index})
    await _note(mine, "e1", "first")
    await _note(other_subject, "e1", "not this identity")
    await _note(other_owner, "e1", "not this owner")
    await _note(mine, "e2", "second")
    await _note(mine, "e1", "first, edited")

    rows = await mine.read()
    assert sorted((row["event_id"], row["text"]) for row in rows) == [
        ("e1", "first, edited"),
        ("e2", "second"),
    ]

    store.record_reads = 0
    for _ in range(5):
        assert await mine.read() == rows
    assert store.record_reads == 0

    await log.append("unrelated_noise_v1", {"index": 99})
    store.record_reads = 0
    await mine.read()
    assert store.record_reads == 1


async def test_handed_out_rows_never_change_later_reads(pod):
    memory = _memory()
    await _note(memory, "e1", "kept")
    rows = await memory.read()
    rows[0]["text"] = "tampered"
    rows.clear()
    assert [row["text"] for row in await memory.read()] == ["kept"]


async def test_no_cached_note_is_returned_after_the_erasure_fence(pod):
    _store, log = pod
    memory = _memory()
    await _note(memory, "e1", "kept")
    assert await memory.read()
    await log.fence_for_erasure(owner_id=OWNER, attempt_id="synthetic-attempt")
    with pytest.raises(PodLogFenced):
        await memory.read()


async def test_read_activity_retries_transient_memory_failure_and_succeeds(monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.services import calendar_insights_activity as mod

    attempts = {"count": 0}

    class _FlakyMemory:
        private = True

        async def read(self):
            attempts["count"] += 1
            if attempts["count"] == 1:
                raise RuntimeError("transient pool hiccup")
            return []

    async def fake_insights_memory(_calendar, _owner, _account, _binding):
        return _FlakyMemory()

    monkeypatch.setattr(mod, "insights_memory", fake_insights_memory)
    monkeypatch.setattr(mod, "_MEMORY_RETRY_DELAY_S", 0.0)

    async def read_binding(_owner):
        return ("binding-1",)

    async def check_binding(_owner, _binding):
        return None

    async def fake_events(**_kwargs):
        return [], True

    service = SimpleNamespace(
        account_id="acct-1",
        schedule=SimpleNamespace(_read_binding=read_binding),
        calendar=SimpleNamespace(_check_read_binding=check_binding),
        events=fake_events,
    )
    result = await mod.read_activity(
        service,
        owner=OWNER,
        day="2026-12-20",
        zone="Asia/Kolkata",
        mode="activity",
        offset=0,
        present=lambda event: event,
    )
    assert attempts["count"] == 2
    assert result["memory_complete"] is True
    assert result["complete"] is True


async def test_archive_reports_receipt_outage_separately_from_calendar_coverage(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import calendar_insights_activity as activity
    from hushh_mcp.services import calendar_meeting_history as history

    async def archive(*args, pending_receipts, **kwargs):
        receipts, complete = await pending_receipts
        return {"meetings": receipts, "complete": complete, "next_offset": None}

    memory = SimpleNamespace(read=AsyncMock(return_value=[]))
    monkeypatch.setattr(activity, "insights_memory", AsyncMock(return_value=memory))
    monkeypatch.setattr(activity, "_cancellation_receipts", AsyncMock(side_effect=TimeoutError))
    monkeypatch.setattr(history, "calendar_history", archive)
    service = SimpleNamespace(
        account_id="second",
        schedule=SimpleNamespace(_read_binding=AsyncMock(return_value=("binding",))),
        calendar=SimpleNamespace(_check_read_binding=AsyncMock()),
    )
    result = await activity.read_activity(
        service, owner=OWNER, day="2026-12-20", zone="UTC", mode="archive", offset=0, present=dict
    )
    assert result["complete"] is True
    assert result["memory_complete"] is False
    service.calendar._check_read_binding.assert_awaited_once_with(OWNER, ("binding",))


def test_activity_event_preserves_calendar_native_attachments_and_redacts_private_file_id():
    from hushh_mcp.services.calendar_insights_activity import activity_event

    raw = {
        "title": "Chris — daily customer call",
        "start": {"dateTime": "2026-12-11T08:30:00Z"},
        "end": {"dateTime": "2026-12-11T09:00:00Z"},
        "status": "confirmed",
        "description": "Walk through live demo agenda",
        "conference_url": "https://meet.google.com/abc-defg-hij",
        "artifact_refs": [
            {
                "file_id": "1DocNotesFileId",
                "title": "Notes by Gemini - Chris daily call",
                "mime_type": "application/vnd.google-apps.document",
                "file_url": "https://docs.google.com/document/d/1DocNotesFileId/edit",
            },
            {
                "file_id": "1VideoRecFileId",
                "title": "Chris — daily customer call - Recording",
                "mime_type": "video/mp4",
                "file_url": "https://drive.google.com/file/d/1VideoRecFileId/view",
            },
        ],
    }
    hub = activity_event(raw, event_id="ev-1", calendar_id="primary", private=False, owner=OWNER)
    assert [a["kind"] for a in hub["attachments"]] == ["notes", "recording"]
    assert hub["attachments"][0]["file_id"] == "1DocNotesFileId"
    assert hub["description"] == "Walk through live demo agenda"
    assert hub["conference_url"] == "https://meet.google.com/abc-defg-hij"

    private_row = activity_event(
        raw, event_id="hashed-1", calendar_id="cal-1", private=True, owner=OWNER
    )
    assert [a["kind"] for a in private_row["attachments"]] == ["notes", "recording"]
    assert "file_id" not in private_row["attachments"][0]
    # The organiser travels with both, so the owner knows whom to ask for missing notes.
    assert "organizer" not in private_row
    named = activity_event(
        {**raw, "organizer": {"email": "chris@example.com", "displayName": "Chris", "id": "p-1"}},
        event_id="hashed-1",
        calendar_id="cal-1",
        private=True,
        owner=OWNER,
    )
    assert named["organizer"] == {
        "email": "chris@example.com",
        "displayName": "Chris",
        "self": None,
    }


async def test_meeting_artifacts_reuses_connected_drive_connector_for_shared_workspace_files(
    monkeypatch,
):
    from types import SimpleNamespace

    from hushh_mcp.services import calendar_meeting_artifacts as mod

    async def fake_inspect(token, subject):
        assert subject == "sub-owner"
        if token == "drive-token":
            return {"https://www.googleapis.com/auth/drive.readonly"}
        return {"https://www.googleapis.com/auth/calendar.readonly"}

    monkeypatch.setattr(mod, "inspect_token", fake_inspect)

    class _Connections:
        async def access_token(self, *, user_id, service, access_level, **_kwargs):
            return "drive-token" if service == "drive" else "cal-token"

    class _Drive:
        async def list_files(self, *, access_token, query, **_kwargs):
            assert access_token == "drive-token"
            assert "CEO Office Hours" in query
            assert "createdTime >= '2026-11-19T18:30:00+00:00'" in query
            assert "createdTime < '2026-11-20T18:30:00+00:00'" in query
            return {
                "files": [
                    {
                        "id": "PreviousWeek",
                        "name": "CEO Office Hours - Recording.mp4",
                        "mimeType": "video/mp4",
                        "createdTime": "2026-11-12T19:00:00Z",
                        "modifiedTime": "2026-11-20T00:00:00Z",
                    },
                    {
                        "id": "1SharedRecId",
                        "createdTime": "2026-11-19T19:00:00Z",
                        "name": "CEO Office Hours - Recording.mp4",
                        "mimeType": "video/mp4",
                        "webViewLink": "https://drive.google.com/file/d/1SharedRecId/view",
                        "sharedWithMeTime": "2026-11-20T12:00:00Z",
                    },
                ]
            }

    insights = SimpleNamespace(calendar=SimpleNamespace(connections=_Connections()))
    service = mod.CalendarMeetingArtifacts(
        insights=insights, drive=_Drive(), oauth=SimpleNamespace()
    )
    grant = SimpleNamespace(provider_subject="sub-owner", binding=("owner", "calendar"))
    files = await service.discover_drive_shared_meeting_files(
        user_id="owner",
        grant=grant,
        title="CEO Office Hours",
        start_iso="2026-11-19T18:45:00Z",
        end_iso="2026-11-19T19:15:00Z",
        time_zone="Asia/Kolkata",
    )
    assert len(files) == 1
    assert files[0]["file_id"] == "1SharedRecId"
    assert files[0]["kind"] == "recording"
    assert files[0]["shared_with_me"] is True
    assert files[0]["provenance"] == "drive_connector"
