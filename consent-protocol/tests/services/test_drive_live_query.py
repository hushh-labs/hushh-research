"""B asks about A's Drive; A allows or denies. Real isolated PostgreSQL.

The guarantees under test: a question never reads Drive before Allow, Deny
never reads Drive, one Allow runs the owner's own live turn exactly once, and
the requester sees answer text and titles only.
"""

# ruff: noqa: F811 -- shared pytest fixture imports

import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from sqlalchemy import text

from hushh_mcp.services import drive_chat_service
from hushh_mcp.services.drive_chat_service import DriveChatService
from hushh_mcp.services.drive_live_query_service import (
    NO_CLEAR_MATCH,
    DriveLiveQueryService,
    requester_answer,
)
from hushh_mcp.services.drive_live_query_store import DriveLiveQueryStore
from hushh_mcp.services.drive_sharing_center_contributor import DriveSharingCenterContributor
from hushh_mcp.services.drive_sharing_contract import DriveSharingError
from hushh_mcp.services.drive_sharing_retention import erase_drive_account_in_transaction
from hushh_mcp.services.google_drive_adapter import DriveReadError
from tests.services.test_drive_document_selection import (  # noqa: F401
    connector_postgres_url,
    documents,
    drive,
    drive_connect,
    lifecycle,
)
from tests.services.test_drive_sharing_store import MIGRATIONS, sharing  # noqa: F401

QUESTION = "potential bank statement"
FILE_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345"
OWNER_PROOF = "synthetic-owner-proof"


@pytest.fixture
async def store(sharing, monkeypatch):
    monkeypatch.setenv("GOOGLE_DRIVE_CHAT_READS", "true")
    # A stranger is inside the feature cohort, so only the relationship and
    # ownership checks can refuse them.
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "owner,recipient,stranger")
    with sharing.db.engine.connect() as connection:
        with connection.connection.driver_connection.cursor() as cursor:
            cursor.execute((MIGRATIONS / "242_drive_live_query_requests.sql").read_text())
            # Replay mode runs every migration on every deploy.
            for _ in range(2):
                cursor.execute((MIGRATIONS / "244_drive_query_notifications.sql").read_text())
        connection.execute(
            text("CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY,display_name TEXT)")
        )
        connection.execute(
            text("INSERT INTO actor_identity_cache VALUES ('owner','Ada'),('recipient','Bo')")
        )
        connection.commit()
    return DriveLiveQueryStore(db=sharing.db)


@pytest.fixture
def no_drive(monkeypatch):
    """Spies on every Drive entrypoint of the live turn.

    The live turn deliberately converts unexpected errors into an honest
    "unavailable" answer, so a raising stub alone could be swallowed; tests
    assert on these spies instead.
    """
    spies = {
        name: Mock(side_effect=AssertionError(f"{name} reached"))
        for name in (
            "DriveLiveReader",
            "DriveDocumentReader",
            "get_external_connector_oauth_service",
        )
    }
    for name, spy in spies.items():
        monkeypatch.setattr(drive_chat_service, name, spy)
    planner = AsyncMock(side_effect=AssertionError("planner reached"))
    interpreter = AsyncMock(side_effect=AssertionError("interpreter reached"))
    selector = AsyncMock(side_effect=AssertionError("selector reached"))
    chat = DriveChatService(
        search_planner=planner, interpreter=interpreter, candidate_selector=selector
    )
    chat.run_live_query = AsyncMock(wraps=chat.run_live_query)
    chat.untouched = lambda: (
        not any(spy.called for spy in spies.values())
        and not planner.called
        and not interpreter.called
        and not selector.called
        and not chat.run_live_query.called
    )
    return chat


def live_chat(monkeypatch, *, reader, plan, interpreter=None, selector=None):
    monkeypatch.setattr(drive_chat_service, "DriveLiveReader", lambda **kwargs: reader)
    monkeypatch.setattr(
        drive_chat_service, "DriveDocumentReader", Mock(side_effect=AssertionError("selected lane"))
    )
    return DriveChatService(
        oauth=SimpleNamespace(current_credential=AsyncMock(return_value=({}, {"profile": "live"}))),
        search_planner=AsyncMock(return_value=plan),
        interpreter=interpreter or AsyncMock(side_effect=AssertionError("interpreter reached")),
        candidate_selector=selector or AsyncMock(return_value={"selected": ["c1"]}),
    )


def match(name="March bank statement.pdf", file_id=FILE_ID):
    return {
        "file_id": file_id,
        "name": name,
        "mime_type": "application/pdf",
        "modified_time": "2026-03-31T10:00:00Z",
        "open_url": f"https://drive.google.com/file/d/{file_id}/view",
        "source_ref": "document:" + "a" * 32,
    }


def fake_reader(**changes):
    reader = SimpleNamespace(
        find=AsyncMock(return_value={"matches": [match()], "truncated": False}),
        read_matches=AsyncMock(side_effect=AssertionError("content read")),
        require_current=AsyncMock(),
    )
    for key, value in changes.items():
        setattr(reader, key, value)
    return reader


async def ask(store, query=QUESTION, client=None, requester="recipient"):
    return await store.create(
        requester_user_id=requester,
        owner_user_id="owner",
        client_request_id=client or str(uuid4()),
        query=query,
    )


def service(store, chat, owner=None):
    return DriveLiveQueryService(store=store, chat=chat, require_owner=owner or AsyncMock())


def row(store, request_id):
    with store.db.engine.connect() as connection:
        return dict(
            connection.execute(
                text("SELECT * FROM drive_live_query_requests WHERE request_id=:id"),
                {"id": request_id},
            )
            .mappings()
            .one()
        )


async def test_a_question_is_pending_sealed_and_idempotent(store):
    client = str(uuid4())
    created = await ask(store, client=client)
    assert created["status"] == "pending" and created["direction"] == "outgoing"
    assert created["query"] == QUESTION and created["counterpartName"] == "Ada"
    assert created["answer"] is None and created["canDecide"] is False
    stored = row(store, created["requestId"])
    assert QUESTION not in json.dumps(stored["query_envelope"])
    assert (await ask(store, client=client))["requestId"] == created["requestId"]
    with pytest.raises(DriveSharingError, match="request_changed"):
        await ask(store, query="something else", client=client)


async def test_a_question_needs_an_active_connection_and_a_bounded_text(store):
    with pytest.raises(DriveSharingError, match="connection_required"):
        await ask(store, requester="stranger")
    for query in ("   ", "x" * 2001, "€" * 700):
        with pytest.raises(DriveSharingError, match="invalid_argument"):
            await ask(store, query=query)


async def test_zero_drive_reads_before_allow_and_on_deny(store, no_drive):
    queries = service(store, no_drive)
    created = await queries.create(
        requester_user_id="recipient",
        owner_user_id="owner",
        client_request_id=str(uuid4()),
        query=QUESTION,
    )
    incoming = await queries.list_requests(
        user_id="owner", direction="incoming", limit=20, offset=0
    )
    assert [item["requestId"] for item in incoming["items"]] == [created["requestId"]]
    owner_view = await queries.status(user_id="owner", request_id=created["requestId"])
    assert owner_view["canDecide"] is True and owner_view["counterpartName"] == "Bo"
    denied = await queries.deny(
        user_id="owner", request_id=created["requestId"], revision=owner_view["revision"]
    )
    assert denied["status"] == "denied" and denied["answer"] is None
    requester_view = await queries.status(user_id="recipient", request_id=created["requestId"])
    assert requester_view["status"] == "denied"
    assert no_drive.untouched()


async def test_allow_runs_the_live_turn_once_and_the_requester_sees_titles_only(store, monkeypatch):
    reader = fake_reader()
    chat = live_chat(
        monkeypatch, reader=reader, plan={"terms": ["bank", "statement"], "mode": "find"}
    )
    queries = service(store, chat)
    created = await ask(store)
    answered = await queries.allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
        timezone="Asia/Kolkata",
    )
    assert answered["status"] == "answered"
    reader.find.assert_awaited_once()
    seen = await queries.status(user_id="recipient", request_id=created["requestId"])
    assert seen["status"] == "answered" and seen["canDecide"] is False
    assert seen["answer"]["titles"] == ["March bank statement.pdf"]
    shown = json.dumps(seen)
    assert FILE_ID not in shown and "drive.google.com" not in shown and "2026-03-31" not in shown
    with pytest.raises(DriveSharingError, match="request_already_decided"):
        await queries.allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=answered["revision"],
            consent_token=OWNER_PROOF,
        )
    reader.find.assert_awaited_once()


async def test_allow_answers_with_the_cited_file_titles(store, monkeypatch):
    content = [
        {
            "source_ref": "document:" + "b" * 32,
            "document_ref": str(uuid4()),
            "name": "March bank statement.pdf",
            "page": None,
            "text": "Closing balance 1,204.55",
            "source_version": "7",
        }
    ]
    reader = fake_reader(
        read_matches=AsyncMock(
            return_value={"untrusted_external_content": content, "truncated": False}
        )
    )
    interpreter = AsyncMock(
        return_value={
            "answer": "The closing balance is 1,204.55.",
            "source_refs": ["document:" + "b" * 32],
        }
    )
    chat = live_chat(
        monkeypatch,
        reader=reader,
        plan={"terms": ["bank", "statement"], "mode": "read"},
        interpreter=interpreter,
    )
    created = await ask(store, query="what is my closing balance")
    answered = await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
    )
    # The owner's view adds the shareable files (none here: the fake reader
    # records no rows) and whether they were shared yet.
    assert answered["answer"] == {
        "text": "The closing balance is 1,204.55.",
        "titles": ["March bank statement.pdf"],
        "truncated": False,
        "shareRequestId": None,
        "files": [],
        "selectedFileRefs": None,
    }
    # The interpreter answers the exact stored question under the owner's token.
    prompt = json.loads(interpreter.await_args.kwargs["prompt"])
    assert prompt["user_request"] == "what is my closing balance"
    assert interpreter.await_args.kwargs["consent_token"] == OWNER_PROOF


async def test_a_failed_run_returns_to_pending_with_an_owner_only_reason(store, monkeypatch):
    reader = fake_reader(find=AsyncMock(side_effect=DriveReadError("reconnect_required")))
    chat = live_chat(monkeypatch, reader=reader, plan={"terms": ["bank"], "mode": "find"})
    queries = service(store, chat)
    created = await ask(store)
    with pytest.raises(DriveSharingError, match="reconnect_required"):
        await queries.allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=created["revision"],
            consent_token=OWNER_PROOF,
        )
    owner_view = await queries.status(user_id="owner", request_id=created["requestId"])
    assert owner_view["status"] == "pending" and owner_view["lastError"] == "reconnect_required"
    assert owner_view["canDecide"] is True
    requester_view = await queries.status(user_id="recipient", request_id=created["requestId"])
    assert requester_view["status"] == "pending" and requester_view["lastError"] is None
    # Allowed again after reconnecting: the same question runs once more.
    reader.find = AsyncMock(return_value={"matches": [match()], "truncated": False})
    answered = await queries.allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=owner_view["revision"],
        consent_token=OWNER_PROOF,
    )
    assert answered["status"] == "answered" and answered["lastError"] is None


async def test_owner_revocation_mid_run_releases_the_claim(store, monkeypatch):
    reader = fake_reader()
    chat = live_chat(monkeypatch, reader=reader, plan={"terms": ["bank"], "mode": "find"})
    owner = AsyncMock(side_effect=[None, PermissionError("revoked")])
    created = await ask(store)
    with pytest.raises(PermissionError):
        await service(store, chat, owner).allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=created["revision"],
            consent_token=OWNER_PROOF,
        )
    reader.find.assert_not_awaited()
    assert row(store, created["requestId"])["status"] == "pending"


async def test_allow_after_expiry_is_rejected_without_reads(store, no_drive):
    created = await ask(store)
    with store.db.engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE drive_live_query_requests SET created_at=:old, expires_at=:expired WHERE request_id=:id"
            ),
            {
                "old": datetime.now(UTC) - timedelta(days=8),
                "expired": datetime.now(UTC) - timedelta(days=1),
                "id": created["requestId"],
            },
        )
    assert (await store.status(user_id="recipient", request_id=created["requestId"]))[
        "status"
    ] == "expired"
    with pytest.raises(DriveSharingError, match="request_expired"):
        await service(store, no_drive).allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=created["revision"],
            consent_token=OWNER_PROOF,
        )
    assert no_drive.untouched()


async def test_only_the_owner_decides_and_only_participants_can_read(store, no_drive):
    created = await ask(store)
    queries = service(store, no_drive)
    for user in ("recipient", "stranger"):
        with pytest.raises(DriveSharingError, match="request_unavailable"):
            await queries.allow(
                user_id=user,
                request_id=created["requestId"],
                revision=created["revision"],
                consent_token=OWNER_PROOF,
            )
        with pytest.raises(DriveSharingError, match="request_unavailable"):
            await queries.deny(
                user_id=user, request_id=created["requestId"], revision=created["revision"]
            )
    with pytest.raises(DriveSharingError, match="request_unavailable"):
        await queries.status(user_id="stranger", request_id=created["requestId"])
    assert no_drive.untouched()


async def test_a_claim_is_exclusive_fenced_and_reclaimable_when_abandoned(store):
    created = await ask(store)
    claim = await store.claim(
        user_id="owner", request_id=created["requestId"], revision=created["revision"]
    )
    assert claim["query"] == QUESTION
    await store.require_claim(
        user_id="owner", request_id=created["requestId"], revision=claim["revision"]
    )
    with pytest.raises(DriveSharingError, match="request_already_decided"):
        await store.claim(
            user_id="owner", request_id=created["requestId"], revision=claim["revision"]
        )
    with pytest.raises(DriveSharingError, match="request_already_decided"):
        await store.deny(
            user_id="owner", request_id=created["requestId"], revision=claim["revision"]
        )
    with pytest.raises(PermissionError):
        await store.require_claim(
            user_id="owner", request_id=created["requestId"], revision=claim["revision"] + 1
        )
    with store.db.engine.begin() as connection:
        connection.execute(
            text("UPDATE drive_live_query_requests SET decided_at=:old WHERE request_id=:id"),
            {"old": datetime.now(UTC) - timedelta(minutes=10), "id": created["requestId"]},
        )
    abandoned = await store.status(user_id="owner", request_id=created["requestId"])
    assert abandoned["status"] == "pending" and abandoned["canDecide"] is True
    again = await store.claim(
        user_id="owner", request_id=created["requestId"], revision=abandoned["revision"]
    )
    assert again["revision"] == abandoned["revision"] + 1
    with pytest.raises(PermissionError):
        # The first, abandoned run is fenced out by the new claim.
        await store.require_claim(
            user_id="owner", request_id=created["requestId"], revision=claim["revision"]
        )


async def test_consent_center_lists_questions_for_both_participants(store):
    created = await ask(store)
    center = DriveSharingCenterContributor(db=store.db)
    incoming = await center.page("owner", bucket="incoming_requests", limit=10)
    [entry] = [item for item in incoming["items"] if item["request_id"] == created["requestId"]]
    assert entry["id"] == f"drive_query_request:{created['requestId']}"
    assert entry["action"] == "DRIVE_QUERY_REVIEW" and entry["status"] == "pending"
    assert entry["metadata"]["request_source"] == "drive_live_query_request"
    assert QUESTION not in json.dumps(entry)
    outgoing = await center.counts("recipient")
    assert outgoing["outgoing_requests"] == 1
    await store.deny(user_id="owner", request_id=created["requestId"], revision=created["revision"])
    history = await center.page("owner", bucket="history", limit=10)
    assert [item["status"] for item in history["items"]] == ["denied"]
    assert (await center.counts("owner"))["incoming_requests"] == 0


async def test_either_participants_erasure_removes_the_question(store):
    for user in ("recipient", "owner"):
        created = await ask(store)
        with store.db.engine.begin() as connection:
            erase_drive_account_in_transaction(connection, user_id=user, permanent=True)
            remaining = connection.execute(
                text("SELECT count(*) FROM drive_live_query_requests WHERE request_id=:id"),
                {"id": created["requestId"]},
            ).scalar_one()
        assert remaining == 0


def test_requester_answer_withholds_links_dates_and_owner_instructions():
    files = {
        "status": "ok",
        "answer": None,
        "files": [match()],
        "unreadable": True,
        "found_truncated": False,
        "titles": ["March bank statement.pdf"],
        "truncated": True,
    }
    projected = requester_answer(files)
    assert projected["titles"] == ["March bank statement.pdf"]
    assert "couldn't be read" in projected["text"]
    assert FILE_ID not in json.dumps(projected) and "2026" not in json.dumps(projected)
    for status in ("input_required", "connect_required"):
        assert requester_answer({"status": status})["text"] == NO_CLEAR_MATCH
    judged = requester_answer({**files, "unreadable": False, "selection": {"stage": "completed"}})[
        "text"
    ]
    assert judged == (
        "These files in their Drive look like a match, going by file names, types and dates. "
        "Their private agent didn't open them."
    )
    over_limit = {**files, "unreadable": False, "selection": {"stage": "completed_over_limit"}}
    assert requester_answer(over_limit)["text"].startswith(judged)
    # Older outcomes and unjudged listings (exact title, metadata-only) say only
    # that the files were found.
    for unjudged in (
        {**files, "unreadable": False},
        {**files, "unreadable": False, "selection": {"stage": "exact_title"}},
    ):
        assert requester_answer(unjudged)["text"] == (
            "These files were found in their Drive for this question."
        )
    for outcome in (files, {**files, "selection": {"stage": "completed"}}):
        assert "match your question" not in requester_answer(outcome)["text"]
    more = requester_answer({**files, "unreadable": False, "found_truncated": True})["text"]
    assert more.endswith(" More matches may exist.")


def test_requester_sees_no_more_titles_than_the_owner_can_share():
    """B saw up to 10 titles while A could share only 8 (f1..f8), with no note."""
    ten = {
        "status": "ok",
        "answer": None,
        "files": [match() for _ in range(10)],
        "unreadable": False,
        "found_truncated": False,
        "titles": [f"File {index}.pdf" for index in range(10)],
        "truncated": True,
    }
    projected = requester_answer(ten)
    assert projected["titles"] == [f"File {index}.pdf" for index in range(8)]
    assert projected["text"].endswith(" More matches may exist.")
    assert projected["truncated"] is True
    eight = {**ten, "files": ten["files"][:8], "titles": ten["titles"][:8], "truncated": False}
    assert requester_answer(eight) == {
        "text": "These files were found in their Drive for this question.",
        "titles": eight["titles"],
        "truncated": False,
    }


def test_the_owner_only_shares_files_the_asker_was_shown():
    """Review 2026-09-25: with a folder first, B saw 7 files and the folder
    while A was offered an 8th file B never saw."""
    from hushh_mcp.services.drive_chat_service import _files_outcome
    from hushh_mcp.services.drive_live_query_store import _owner_files

    folder = {
        **match("Receipts"),
        "file_id": "1FolderFolderFolderFolderFolder00",
        "mime_type": "application/vnd.google-apps.folder",
    }
    files = [
        {**match(f"file{index}.pdf"), "file_id": f"1FileFileFileFileFileFileFile{index:04d}"}
        for index in range(9)
    ]
    outcome = _files_outcome(
        [folder, *files], {"truncated": False}, unreadable=False, time_window=""
    )
    shown = requester_answer(outcome)["titles"]
    offered = [item["name"] for item in _owner_files(outcome["share_files"])]
    assert shown == ["Receipts", *[f"file{index}.pdf" for index in range(7)]]
    assert offered == [f"file{index}.pdf" for index in range(7)]
    assert set(offered) <= set(shown)


INCIDENT_TITLES = [
    "Notes by Gemini - Sync 2026/09/01",
    "Notes by Gemini - Sync 2026/09/08",
    "Notes by Gemini - Bank review",
    "Notes by Gemini - Statement walkthrough",
    "Notes by Gemini - Planning",
    "LP Master LPA",
    "Employee Existence Verification",
    "Bank details.txt",
    "Bank details.txt",
    "Meeting doc: bank statement process",
    "HDFC_Statement_Apr2026.pdf",
    "e-Stmt_XX1234_0526.pdf",
]


def incident_matches():
    return [
        {
            **match(title, file_id=f"1AbCdEfGhIjKlMnOpQrStUvWxYz0{index:05d}"),
            "source_ref": "document:" + f"{index:032d}",
        }
        for index, title in enumerate(INCIDENT_TITLES, 1)
    ]


async def test_allow_lists_only_the_files_the_selector_chose(store, monkeypatch):
    matches = incident_matches()
    reader = fake_reader(find=AsyncMock(return_value={"matches": matches, "truncated": False}))
    selector = AsyncMock(return_value={"selected": ["c11", "c12"]})
    chat = live_chat(
        monkeypatch,
        reader=reader,
        plan={"terms": ["bank", "statement"], "mode": "find"},
        selector=selector,
    )
    created = await ask(store, query="Lat 6 months Bank statement")
    answered = await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
    )
    assert answered["status"] == "answered"
    selector.assert_awaited_once()
    seen = await store.status(user_id="recipient", request_id=created["requestId"])
    assert seen["answer"]["titles"] == ["HDFC_Statement_Apr2026.pdf", "e-Stmt_XX1234_0526.pdf"]
    shown = json.dumps(seen)
    for leaked in (
        "LP Master LPA",
        "Employee Existence Verification",
        "Notes by Gemini",
        "Bank details",
        "match your question",
        "drive.google.com",
    ):
        assert leaked not in shown
    assert "didn't open them" in seen["answer"]["text"]
    reader.read_matches.assert_not_called()


async def test_empty_selection_answers_no_clear_match_without_titles(store, monkeypatch):
    read_matches = AsyncMock(side_effect=AssertionError("content read"))
    reader = fake_reader(
        find=AsyncMock(return_value={"matches": incident_matches()[:10], "truncated": False}),
        read_matches=read_matches,
    )
    chat = live_chat(
        monkeypatch,
        reader=reader,
        plan={"terms": ["statement"], "mode": "read"},
        selector=AsyncMock(return_value={"selected": []}),
    )
    created = await ask(store)
    answered = await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
    )
    assert answered["status"] == "answered"
    assert answered["answer"]["text"] == NO_CLEAR_MATCH
    assert answered["answer"]["titles"] == []
    assert read_matches.called is False
    assert "Notes by Gemini" not in json.dumps(answered)


@pytest.mark.parametrize(
    "selector",
    [
        AsyncMock(side_effect=RuntimeError("model unavailable")),
        AsyncMock(return_value={"selected": ["c99"]}),
    ],
    ids=["raises", "invents"],
)
async def test_selector_failure_discloses_nothing_and_releases_the_claim(
    store, monkeypatch, selector
):
    selector.reset_mock()
    read_matches = AsyncMock(side_effect=AssertionError("content read"))
    reader = fake_reader(
        find=AsyncMock(return_value={"matches": incident_matches(), "truncated": False}),
        read_matches=read_matches,
    )
    chat = live_chat(
        monkeypatch, reader=reader, plan={"terms": ["statement"], "mode": "find"}, selector=selector
    )
    created = await ask(store)
    with pytest.raises(DriveSharingError, match="drive_query_unavailable"):
        await service(store, chat).allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=created["revision"],
            consent_token=OWNER_PROOF,
        )
    stored = row(store, created["requestId"])
    assert stored["status"] == "pending" and stored["answer_envelope"] is None
    selector.assert_awaited_once()
    assert read_matches.called is False


async def test_none_relevant_is_an_honest_answered_state(store, monkeypatch):
    content = [
        {
            "source_ref": "document:" + "b" * 32,
            "document_ref": str(uuid4()),
            "name": "Bank details.txt",
            "page": None,
            "text": "IFSC and account holder name",
            "source_version": "7",
        }
    ]
    reader = fake_reader(
        read_matches=AsyncMock(
            return_value={"untrusted_external_content": content, "truncated": False}
        )
    )
    interpreter = AsyncMock(
        return_value={
            "answer": "None of these are bank statements.",
            "source_refs": [],
            "none_relevant": True,
        }
    )
    chat = live_chat(
        monkeypatch,
        reader=reader,
        plan={"terms": ["bank", "statement"], "mode": "read"},
        interpreter=interpreter,
    )
    created = await ask(store, query="what is my closing balance")
    answered = await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
    )
    assert answered["status"] == "answered"
    assert answered["answer"] == {
        "text": "None of these are bank statements.",
        "titles": [],
        "truncated": False,
        "shareRequestId": None,
        # Owner-only: nothing relevant, so nothing to share.
        "files": [],
        "selectedFileRefs": None,
    }


def abandon(store, request_id, *, expired=False):
    """Simulate an Allow whose process died mid-run (no release ran)."""
    now = datetime.now(UTC)
    with store.db.engine.begin() as connection:
        connection.execute(
            text("""
            UPDATE drive_live_query_requests
            SET status='running', revision=revision+1, decided_at=:old,
              created_at=:created, expires_at=:expires
            WHERE request_id=:id
        """),
            {
                "old": now - timedelta(minutes=10),
                "created": now - timedelta(days=8 if expired else 1),
                "expires": now - timedelta(days=1) if expired else now + timedelta(days=6),
                "id": request_id,
            },
        )


async def test_the_owner_can_still_deny_after_an_abandoned_allow(store, no_drive):
    created = await ask(store)
    abandon(store, created["requestId"])
    view = await store.status(user_id="owner", request_id=created["requestId"])
    assert view["status"] == "pending" and view["canDecide"] is True
    denied = await service(store, no_drive).deny(
        user_id="owner", request_id=created["requestId"], revision=view["revision"]
    )
    assert denied["status"] == "denied"
    assert no_drive.untouched()


async def test_consent_center_agrees_with_the_view_for_abandoned_claims(store):
    center = DriveSharingCenterContributor(db=store.db)
    live = await ask(store)
    abandon(store, live["requestId"])
    stale_expired = await ask(store)
    abandon(store, stale_expired["requestId"], expired=True)
    assert (await store.status(user_id="owner", request_id=stale_expired["requestId"]))[
        "status"
    ] == "expired"
    incoming = await center.page("owner", bucket="incoming_requests", limit=10)
    assert [item["request_id"] for item in incoming["items"]] == [live["requestId"]]
    history = await center.page("owner", bucket="history", limit=10)
    assert [(item["request_id"], item["status"]) for item in history["items"]] == [
        (stale_expired["requestId"], "expired")
    ]


async def test_consent_center_search_uses_the_question_card_wording(store):
    created = await ask(store)
    center = DriveSharingCenterContributor(db=store.db)
    for query in ("drive question", "DRIVE_QUERY_REVIEW", "google drive question"):
        found = await center.page("owner", bucket="incoming_requests", limit=10, query=query)
        assert [item["request_id"] for item in found["items"]] == [created["requestId"]]
    for query in ("document request", "DOCUMENT_SHARE_REVIEW", "google drive files"):
        found = await center.page("owner", bucket="incoming_requests", limit=10, query=query)
        assert found["items"] == []


def test_the_projection_and_the_store_share_one_stale_claim_bound():
    from hushh_mcp.services import drive_sharing_center_contributor as center
    from hushh_mcp.services.drive_live_query_store import STALE_CLAIM_SECONDS

    assert f"interval '{STALE_CLAIM_SECONDS} seconds'" in center._QUERIES


def disconnect(store):
    with store.db.engine.begin() as connection:
        connection.execute(text("UPDATE connections SET status='removed'"))


@pytest.mark.parametrize(
    ("plan", "error", "message"),
    [
        # The claim fence before the selector stops the run first.
        ({"terms": ["bank"], "mode": "find"}, PermissionError, "authority"),
        # With nothing for the selector to judge, completion refuses the answer.
        (
            {
                "terms": [],
                "mode": "find",
                "file_kind": "pdf",
                "subject_scope": "metadata_listing",
                "subject_complete": True,
            },
            DriveSharingError,
            "connection_required",
        ),
    ],
)
async def test_a_disconnect_during_the_run_releases_no_answer(
    store, monkeypatch, plan, error, message
):
    async def find(**kwargs):
        disconnect(store)
        return {"matches": [match()], "truncated": False}

    reader = fake_reader(find=AsyncMock(side_effect=find))
    selector = AsyncMock(return_value={"selected": ["c1"]})
    chat = live_chat(monkeypatch, reader=reader, plan=plan, selector=selector)
    created = await ask(store)
    with pytest.raises(error, match=message):
        await service(store, chat).allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=created["revision"],
            consent_token=OWNER_PROOF,
        )
    stored = row(store, created["requestId"])
    assert stored["status"] == "pending" and stored["answer_envelope"] is None
    assert selector.called is False


async def test_the_answer_is_stored_only_while_the_connection_is_active(store):
    created = await ask(store)
    claim = await store.claim(
        user_id="owner", request_id=created["requestId"], revision=created["revision"]
    )
    disconnect(store)
    with pytest.raises(DriveSharingError, match="connection_required"):
        await store.complete(
            user_id="owner",
            request_id=created["requestId"],
            revision=claim["revision"],
            answer={"text": "private", "titles": ["x"]},
        )
    assert row(store, created["requestId"])["answer_envelope"] is None


async def test_a_selected_files_connection_asks_the_owner_to_reconnect(store, monkeypatch):
    monkeypatch.setattr(
        drive_chat_service,
        "DriveDocumentReader",
        Mock(side_effect=AssertionError("selected-file lane reached")),
    )
    chat = DriveChatService(
        oauth=SimpleNamespace(
            current_credential=AsyncMock(return_value=({}, {"profile": "selected"}))
        ),
        search_planner=AsyncMock(side_effect=AssertionError("planner reached")),
    )
    created = await ask(store)
    with pytest.raises(DriveSharingError, match="reconnect_required"):
        await service(store, chat).allow(
            user_id="owner",
            request_id=created["requestId"],
            revision=created["revision"],
            consent_token=OWNER_PROOF,
        )
    view = await store.status(user_id="owner", request_id=created["requestId"])
    assert view["status"] == "pending" and view["lastError"] == "reconnect_required"


def test_requester_answer_counts_unread_files_without_names():
    secret = {"name": "Secret.pdf", "reason": "encrypted_document", "source_ref": "document:x"}
    base = {
        "status": "ok",
        "answer": "X",
        "files": None,
        "titles": ["A.pdf"],
        "truncated": True,
    }
    two = requester_answer({**base, "not_read": [secret, secret]})
    assert two["text"] == "X 2 matching files couldn't be read."
    one = requester_answer({**base, "not_read": [secret]})
    assert one["text"] == "X 1 matching file couldn't be read."
    assert requester_answer(base)["text"] == "X"
    shown = json.dumps([one, two])
    assert "Secret" not in shown and "encrypted" not in shown and "document:" not in shown


async def test_allow_with_an_unreadable_file_tells_b_only_the_count(store, monkeypatch):
    content = [
        {
            "source_ref": "document:" + "b" * 32,
            "document_ref": str(uuid4()),
            "name": "March bank statement.pdf",
            "page": None,
            "text": "Closing balance 1,204.55",
            "source_version": "7",
        }
    ]
    locked = {
        "name": "PRIVATE_Locked statement.pdf",
        "reason": "encrypted_document",
        "source_ref": "document:" + "c" * 32,
    }
    reader = fake_reader(
        find=AsyncMock(
            return_value={
                "matches": [match(), match("PRIVATE_Locked statement.pdf", file_id="LockedFile1")],
                "truncated": False,
            }
        ),
        read_matches=AsyncMock(
            return_value={
                "untrusted_external_content": content,
                "unreadable": [locked],
                "truncated": True,
            }
        ),
    )
    interpreter = AsyncMock(
        return_value={
            "answer": "The closing balance is 1,204.55.",
            "source_refs": ["document:" + "b" * 32],
        }
    )
    selector = AsyncMock(return_value={"selected": ["c1", "c2"]})
    chat = live_chat(
        monkeypatch,
        reader=reader,
        plan={"terms": ["bank", "statement"], "mode": "read"},
        interpreter=interpreter,
        selector=selector,
    )
    created = await ask(store, query="what is my closing balance")
    answered = await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
        timezone="Asia/Kolkata",
    )
    assert "1 matching file couldn't be read." in answered["answer"]["text"]
    assert answered["answer"]["titles"] == ["March bank statement.pdf"]
    shown = json.dumps(answered)
    assert "PRIVATE" not in shown and "encrypted" not in shown
    # The interpreter's text reaches B: it gets a local day and one unread
    # total, never A's timezone or why a file could not be read.
    raw = interpreter.await_args.kwargs["prompt"]
    assert "PRIVATE" not in raw
    for withheld in ("Asia/", "Kolkata", "encrypted", "user_timezone"):
        assert withheld not in raw
    prompt = json.loads(raw)
    assert prompt["retrieved_documents"]["not_read"] == 1
    assert len(prompt["today_local"]) == 10
    # A connection's question carries no earlier owner conversation.
    selector_prompt = json.loads(selector.await_args.kwargs["prompt"])
    assert selector_prompt["document_request"]["previous_answer"] == ""


SHARE_ID = "55555555-5555-4555-8555-555555555555"
SHARED_DOCUMENT = "66666666-6666-4666-8666-666666666666"


async def answered_question(store, monkeypatch):
    chat = live_chat(monkeypatch, reader=fake_reader(), plan={"terms": ["bank"], "mode": "find"})
    created = await ask(store)
    await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
    )
    return created["requestId"]


def sharing_doubles(*, can_approve=True, prepared="review_ready"):
    sharing = SimpleNamespace(
        store=SimpleNamespace(
            create_request=AsyncMock(return_value={"requestId": SHARE_ID}),
            request_status=AsyncMock(return_value={"status": "pending", "revision": 1}),
            lookup_client_request=AsyncMock(return_value={"status": "draft"}),
            retry_preparation=AsyncMock(),
            decline_or_cancel=AsyncMock(),
        ),
        review=AsyncMock(
            return_value={
                "status": "review_ready" if can_approve else "approved",
                "canApprove": can_approve,
                "revision": 2,
                "reviewDigest": "d" * 64,
                "files": [{"documentId": SHARED_DOCUMENT}],
            }
        ),
        approve=AsyncMock(return_value={"status": "approved"}),
    )
    suggestions = SimpleNamespace(run_one=AsyncMock(return_value=prepared))
    recipient = SimpleNamespace(user_id="recipient")
    return sharing, suggestions, AsyncMock(return_value=recipient)


def sharing_service(store, sharing, suggestions, identity, owner=None):
    return DriveLiveQueryService(
        store=store,
        chat=SimpleNamespace(),
        require_owner=owner or AsyncMock(),
        sharing=lambda _owner: sharing,
        suggestions=lambda _owner: suggestions,
        recipient_identity=identity,
    )


async def test_the_owner_sees_the_found_files_and_the_asker_never_does(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    mine = await store.status(user_id="owner", request_id=request_id)
    assert mine["answer"]["files"] == [
        {"ref": "f1", "name": "March bank statement.pdf", "modifiedTime": "2026-03-31T10:00:00Z"}
    ]
    # Even the owner's view carries a reference, never the Drive file id.
    assert FILE_ID not in json.dumps(mine)
    theirs = await store.status(user_id="recipient", request_id=request_id)
    assert "files" not in theirs["answer"]
    shown = json.dumps(theirs)
    assert FILE_ID not in shown and "ownerFiles" not in shown and "2026-03-31" not in shown


async def test_the_owner_shares_chosen_files_with_the_asker_as_viewer(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    sharing, suggestions, identity = sharing_doubles()
    queries = sharing_service(store, sharing, suggestions, identity)
    shared = await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    identity.assert_awaited_once_with("recipient")
    created = sharing.store.create_request.await_args.kwargs
    assert created["owner_user_id"] == "owner"
    assert created["purpose"].purpose == QUESTION
    # The encrypted answer reserves a private idempotency key before effects begin.
    binding = store._sealed_answer(row(store, request_id))["selection"]
    assert created["client_request_id"] == binding["clientRequestId"]
    assert created["client_request_id"] != request_id
    assert created["owner_initiated"] is True
    suggestions.run_one.assert_awaited_once_with(
        user_id="owner",
        request_id=SHARE_ID,
        owner_selected=[
            {
                "file_id": FILE_ID,
                "name": "March bank statement.pdf",
                "mime_type": "application/pdf",
                "modified_time": "2026-03-31T10:00:00Z",
            }
        ],
    )
    sharing.approve.assert_awaited_once_with(
        user_id="owner",
        request_id=SHARE_ID,
        revision=2,
        review_digest="d" * 64,
        document_ids=[SHARED_DOCUMENT],
        confirmed=True,
    )
    assert shared["answer"]["shareRequestId"] == SHARE_ID
    theirs = await store.status(user_id="recipient", request_id=request_id)
    assert theirs["answer"]["shareRequestId"] == SHARE_ID
    again = await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    assert again == shared
    sharing.store.create_request.assert_awaited_once()
    sharing.approve.assert_awaited_once()


async def test_a_trust_rule_approval_is_not_approved_twice(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    sharing, suggestions, identity = sharing_doubles(can_approve=False)
    shared = await sharing_service(store, sharing, suggestions, identity).share(
        user_id="owner", request_id=request_id, file_refs=["f1"]
    )
    sharing.approve.assert_not_awaited()
    assert shared["answer"]["shareRequestId"] == SHARE_ID


@pytest.mark.parametrize("refs", [["f2"], ["f1", "f1"], []])
async def test_only_files_from_the_answer_can_be_shared(store, monkeypatch, refs):
    request_id = await answered_question(store, monkeypatch)
    sharing, suggestions, identity = sharing_doubles()
    with pytest.raises(DriveSharingError):
        await sharing_service(store, sharing, suggestions, identity).share(
            user_id="owner", request_id=request_id, file_refs=refs
        )
    sharing.store.create_request.assert_not_awaited()
    identity.assert_not_awaited()


async def test_nothing_is_shared_from_a_pending_question_or_by_the_asker(store):
    created = await ask(store)
    sharing, suggestions, identity = sharing_doubles()
    queries = sharing_service(store, sharing, suggestions, identity)
    with pytest.raises(DriveSharingError, match="request_changed"):
        await queries.share(user_id="owner", request_id=created["requestId"], file_refs=["f1"])
    with pytest.raises(DriveSharingError, match="request_unavailable"):
        await queries.share(user_id="recipient", request_id=created["requestId"], file_refs=["f1"])
    sharing.store.create_request.assert_not_awaited()
    suggestions.run_one.assert_not_awaited()


async def test_sharing_needs_current_owner_authority(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    sharing, suggestions, identity = sharing_doubles()
    denied = AsyncMock(side_effect=PermissionError("locked"))
    with pytest.raises(PermissionError):
        await sharing_service(store, sharing, suggestions, identity, owner=denied).share(
            user_id="owner", request_id=request_id, file_refs=["f1"]
        )
    identity.assert_not_awaited()
    sharing.store.create_request.assert_not_awaited()


async def test_a_failed_share_retries_the_same_reserved_request(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    sharing, suggestions, identity = sharing_doubles()
    suggestions.run_one.side_effect = ["no_ready_files", "review_ready"]
    ready_review = dict(sharing.review.return_value)
    sharing.review.return_value = {"status": "pending", "canApprove": False}
    queries = sharing_service(store, sharing, suggestions, identity)
    with pytest.raises(DriveSharingError, match="drive_share_unavailable"):
        await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    sharing.store.decline_or_cancel.assert_not_awaited()
    sharing.approve.assert_not_awaited()
    sharing.review.return_value = ready_review
    shared = await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    assert shared["answer"]["shareRequestId"] == SHARE_ID
    first, second = (
        call.kwargs["client_request_id"] for call in sharing.store.create_request.await_args_list
    )
    assert first == second and first != request_id


async def answered_with_two_files(store):
    created = await ask(store)
    claim = await store.claim(
        user_id="owner", request_id=created["requestId"], revision=created["revision"]
    )
    await store.complete(
        user_id="owner",
        request_id=created["requestId"],
        revision=claim["revision"],
        answer={"text": "Found statements.", "titles": ["March", "April"], "truncated": False},
        owner_files=[match("March"), match("April", file_id="second-file")],
    )
    return created["requestId"]


async def test_answer_selection_is_canonical_encrypted_and_owner_only(store):
    request_id = await answered_with_two_files(store)
    first, again = await asyncio.gather(
        store.owner_selection(user_id="owner", request_id=request_id, refs=["f2", "f1"]),
        store.owner_selection(user_id="owner", request_id=request_id, refs=["f1", "f2"]),
    )
    assert first == again
    assert first["clientRequestId"] != request_id and first["expired"] is False
    assert first["recipientUserId"] == "recipient"
    assert [item["file_id"] for item in first["files"]] == [FILE_ID, "second-file"]
    stored = row(store, request_id)
    assert store._sealed_answer(stored)["selection"] == {
        "fileRefs": ["f1", "f2"],
        "clientRequestId": first["clientRequestId"],
    }
    assert "selection" not in json.dumps(stored["answer_envelope"])
    mine = await store.status(user_id="owner", request_id=request_id)
    theirs = await store.status(user_id="recipient", request_id=request_id)
    assert mine["answer"]["selectedFileRefs"] == ["f1", "f2"]
    assert "selectedFileRefs" not in theirs["answer"]
    assert first["clientRequestId"] not in json.dumps(theirs)
    assert FILE_ID not in json.dumps(mine) and FILE_ID not in json.dumps(theirs)


async def test_concurrent_answer_selections_cannot_change_the_reserved_files(store):
    request_id = await answered_with_two_files(store)
    results = await asyncio.gather(
        *(
            store.owner_selection(user_id="owner", request_id=request_id, refs=[ref])
            for ref in ("f1", "f2")
        ),
        return_exceptions=True,
    )
    assert sum(isinstance(result, dict) for result in results) == 1
    failures = [result for result in results if isinstance(result, Exception)]
    assert len(failures) == 1 and str(failures[0]) == "request_changed"


@pytest.mark.parametrize("recover_via", ["owner_get", "share_retry"])
async def test_query_receipt_loss_recovers_without_another_approval(
    store, monkeypatch, recover_via
):
    request_id = await answered_question(store, monkeypatch)
    sharing, suggestions, identity = sharing_doubles()
    queries = sharing_service(store, sharing, suggestions, identity)
    record = store.record_share
    monkeypatch.setattr(
        store, "record_share", AsyncMock(side_effect=ConnectionError("synthetic receipt loss"))
    )
    with pytest.raises(ConnectionError):
        await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    sharing.approve.assert_awaited_once()
    binding = store._sealed_answer(row(store, request_id))["selection"]
    assert (
        binding["clientRequestId"]
        == sharing.store.create_request.await_args.kwargs["client_request_id"]
    )
    assert binding["clientRequestId"] != request_id
    sharing.store.lookup_client_request.return_value = {"requestId": SHARE_ID, "status": "approved"}
    # The requester cannot repair owner state or see the owner's frozen selection.
    theirs = await queries.status(user_id="recipient", request_id=request_id)
    assert "selectedFileRefs" not in theirs["answer"]
    assert theirs["answer"]["shareRequestId"] is None
    sharing.store.lookup_client_request.assert_not_awaited()
    monkeypatch.setattr(store, "record_share", record)
    sharing.store.request_status.return_value = {"status": "approved", "revision": 2}
    recovered = (
        await queries.status(user_id="owner", request_id=request_id)
        if recover_via == "owner_get"
        else await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    )
    assert recovered["answer"]["shareRequestId"] == SHARE_ID
    assert recovered["answer"]["selectedFileRefs"] == ["f1"]
    replay = await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    assert replay == recovered
    assert sharing.store.create_request.await_count == (1 if recover_via == "owner_get" else 2)
    assert {
        call.kwargs["client_request_id"] for call in sharing.store.create_request.await_args_list
    } == {binding["clientRequestId"]}
    sharing.approve.assert_awaited_once()
    sharing.store.decline_or_cancel.assert_not_awaited()


QUERY_SHARE_CLIENT_ID = "77777777-7777-4777-8777-777777777777"


def query_selection():
    return {
        "recipientUserId": "recipient",
        "requesterUserId": "recipient",
        "clientRequestId": QUERY_SHARE_CLIENT_ID,
        "expired": False,
        "query": QUESTION,
        "files": [match()],
        "shareRequestId": None,
    }


async def test_query_share_reserves_before_effects_and_recovers_lost_approval_response():
    sharing, suggestions, identity = sharing_doubles()
    store = SimpleNamespace(
        owner_selection=AsyncMock(return_value=query_selection()),
        record_share=AsyncMock(return_value={"answer": {"shareRequestId": SHARE_ID}}),
    )

    async def create(**kwargs):
        store.owner_selection.assert_awaited_once_with(
            user_id="owner", request_id=SHARE_ID, refs=["f1"]
        )
        assert kwargs["client_request_id"] == QUERY_SHARE_CLIENT_ID
        return {"requestId": SHARE_ID}

    sharing.store.create_request.side_effect = create
    sharing.store.request_status.side_effect = [
        {"status": "pending", "revision": 1},
        {"status": "approved", "revision": 2},
    ]
    sharing.approve.side_effect = ConnectionError("synthetic lost approval response")
    queries = sharing_service(store, sharing, suggestions, identity)
    result = await queries.share(user_id="owner", request_id=SHARE_ID, file_refs=["f1"])
    assert result["answer"]["shareRequestId"] == SHARE_ID
    sharing.approve.assert_awaited_once()
    sharing.store.decline_or_cancel.assert_not_awaited()


async def test_query_share_preserves_another_inflight_preparation():
    sharing, suggestions, identity = sharing_doubles(prepared="not_claimed")
    sharing.store.request_status.return_value = {"status": "preparing", "revision": 1}
    sharing.review.return_value = {"status": "preparing", "canApprove": False}
    store = SimpleNamespace(
        owner_selection=AsyncMock(return_value=query_selection()), record_share=AsyncMock()
    )
    queries = sharing_service(store, sharing, suggestions, identity)
    with pytest.raises(DriveSharingError, match="drive_share_in_progress") as raised:
        await queries.share(user_id="owner", request_id=SHARE_ID, file_refs=["f1"])
    assert raised.value.retryable
    sharing.store.decline_or_cancel.assert_not_awaited()
    sharing.store.retry_preparation.assert_not_awaited()
    sharing.approve.assert_not_awaited()
    store.record_share.assert_not_awaited()


@pytest.mark.parametrize("direction", ["incoming", "outgoing"])
async def test_query_get_recovery_is_owner_only_and_creates_no_new_effect(direction):
    sharing, suggestions, identity = sharing_doubles()
    answer = {"shareRequestId": None}
    if direction == "incoming":
        answer["selectedFileRefs"] = ["f1"]
    view = {"direction": direction, "status": "answered", "requestId": SHARE_ID, "answer": answer}
    receipt = {**view, "answer": {**answer, "shareRequestId": SHARE_ID}}
    store = SimpleNamespace(
        status=AsyncMock(return_value=view),
        owner_selection=AsyncMock(return_value=query_selection()),
        record_share=AsyncMock(return_value=receipt),
    )
    sharing.store.lookup_client_request.return_value = {"status": "approved", "requestId": SHARE_ID}
    queries = sharing_service(store, sharing, suggestions, identity)
    result = await queries.status(
        user_id="owner" if direction == "incoming" else "recipient", request_id=SHARE_ID
    )
    if direction == "incoming":
        assert result == receipt
        sharing.store.lookup_client_request.assert_awaited_once_with(
            user_id="recipient", client_request_id=QUERY_SHARE_CLIENT_ID
        )
        store.record_share.assert_awaited_once()
    else:
        assert result == view and "selectedFileRefs" not in result["answer"]
        sharing.store.lookup_client_request.assert_not_awaited()
        store.owner_selection.assert_not_awaited()
        store.record_share.assert_not_awaited()
    sharing.store.create_request.assert_not_awaited()
    sharing.approve.assert_not_awaited()
    suggestions.run_one.assert_not_awaited()


@pytest.mark.parametrize("disconnect_at", ["selection", "record"])
async def test_disconnected_owner_get_preserves_historical_answer(disconnect_at):
    sharing, suggestions, identity = sharing_doubles()
    view = {
        "direction": "incoming",
        "status": "answered",
        "requestId": SHARE_ID,
        "answer": {"shareRequestId": None, "selectedFileRefs": ["f1"], "text": "Stored answer"},
    }
    store = SimpleNamespace(
        status=AsyncMock(return_value=view),
        owner_selection=AsyncMock(return_value=query_selection()),
        record_share=AsyncMock(),
    )
    if disconnect_at == "selection":
        store.owner_selection.side_effect = DriveSharingError("connection_required")
    else:
        sharing.store.lookup_client_request.return_value = {
            "status": "approved",
            "requestId": SHARE_ID,
        }
        store.record_share.side_effect = DriveSharingError("connection_required")
    queries = sharing_service(store, sharing, suggestions, identity)
    assert await queries.status(user_id="owner", request_id=SHARE_ID) == view
    sharing.store.create_request.assert_not_awaited()
    sharing.approve.assert_not_awaited()
    suggestions.run_one.assert_not_awaited()
    identity.assert_not_awaited()


@pytest.mark.parametrize("status", ["declined", "cancelled", "expired"])
async def test_terminal_query_child_is_never_replaced_or_approved(status):
    sharing, suggestions, identity = sharing_doubles()
    sharing.store.request_status.return_value = {"status": status, "revision": 2}
    store = SimpleNamespace(
        owner_selection=AsyncMock(return_value=query_selection()), record_share=AsyncMock()
    )
    queries = sharing_service(store, sharing, suggestions, identity)
    for _ in range(2):
        with pytest.raises(DriveSharingError, match="request_changed"):
            await queries.share(user_id="owner", request_id=SHARE_ID, file_refs=["f1"])
    # A retry uses the reserved key; it cannot rotate to a new child to evade a terminal decision.
    assert {
        call.kwargs["client_request_id"] for call in sharing.store.create_request.await_args_list
    } == {QUERY_SHARE_CLIENT_ID}
    suggestions.run_one.assert_not_awaited()
    sharing.approve.assert_not_awaited()
    sharing.store.retry_preparation.assert_not_awaited()
    sharing.store.decline_or_cancel.assert_not_awaited()
    store.record_share.assert_not_awaited()


async def test_answered_question_remains_shareable_after_its_allow_deadline(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    with store.db.engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE drive_live_query_requests SET created_at=:created, expires_at=:expired WHERE request_id=:id"
            ),
            {
                "created": datetime.now(UTC) - timedelta(days=8),
                "expired": datetime.now(UTC) - timedelta(days=1),
                "id": request_id,
            },
        )
    selection = await store.owner_selection(user_id="owner", request_id=request_id, refs=["f1"])
    assert selection["expired"] is False
    sharing, suggestions, identity = sharing_doubles()
    queries = sharing_service(store, sharing, suggestions, identity)
    result = await queries.share(user_id="owner", request_id=request_id, file_refs=["f1"])
    assert result["answer"]["shareRequestId"] == SHARE_ID
    sharing.approve.assert_awaited_once()


async def test_folders_are_never_offered_for_sharing(store, monkeypatch):
    folder = {
        **match("Statements folder"),
        "file_id": "1FolderFolderFolderFolderFolder00",
        "mime_type": "application/vnd.google-apps.folder",
    }
    reader = fake_reader(
        find=AsyncMock(return_value={"matches": [match(), folder], "truncated": False})
    )
    chat = live_chat(monkeypatch, reader=reader, plan={"terms": ["bank"], "mode": "find"})
    created = await ask(store)
    await service(store, chat).allow(
        user_id="owner",
        request_id=created["requestId"],
        revision=created["revision"],
        consent_token=OWNER_PROOF,
    )
    mine = await store.status(user_id="owner", request_id=created["requestId"])
    assert [item["name"] for item in mine["answer"]["files"]] == ["March bank statement.pdf"]


def query_events(store, request_id):
    with store.db.engine.connect() as connection:
        return [
            (item["user_id"], item["event_type"])
            for item in connection.execute(
                text(
                    "SELECT user_id,event_type FROM drive_query_events "
                    "WHERE request_id=:id ORDER BY revision"
                ),
                {"id": request_id},
            ).mappings()
        ]


async def test_a_new_question_notifies_the_owner_once(store):
    client = str(uuid4())
    created = await ask(store, client=client)
    # A retried send returns the same question and queues nothing more.
    again = await ask(store, client=client)
    assert again["requestId"] == created["requestId"]
    assert query_events(store, created["requestId"]) == [("owner", "document_share_question")]


async def test_an_answer_and_a_decline_notify_the_asker(store, monkeypatch):
    request_id = await answered_question(store, monkeypatch)
    assert query_events(store, request_id) == [
        ("owner", "document_share_question"),
        ("recipient", "document_share_answered"),
    ]
    declined = await ask(store)
    await store.deny(
        user_id="owner", request_id=declined["requestId"], revision=declined["revision"]
    )
    assert query_events(store, declined["requestId"]) == [
        ("owner", "document_share_question"),
        ("recipient", "document_share_declined"),
    ]


async def test_a_question_event_is_delivered_as_an_opaque_alert(store):
    from unittest.mock import MagicMock

    from hushh_mcp.services.drive_share_notification_store import DriveQueryNotificationStore
    from hushh_mcp.services.drive_share_notification_worker import DriveShareNotificationWorker

    created = await ask(store)
    send = MagicMock(return_value=1)
    worker = DriveShareNotificationWorker(
        stores=(DriveQueryNotificationStore(db=store.db),), send_push=send
    )
    assert (await worker.run())["outcomes"] == {"settled": 1}
    args, kwargs = send.call_args
    assert args == ("owner",)
    assert kwargs["data"]["type"] == "document_share_question"
    assert kwargs["data"]["request_id"] == created["requestId"]
    assert (kwargs["title"], kwargs["body"]) == (
        "Question about your files",
        "Someone asked about a file you own. Tap to review.",
    )
    # The alert carries no question text, name or file detail.
    serialized = json.dumps(kwargs)
    assert QUESTION not in serialized and "Ada" not in serialized and "Bo" not in serialized
    # Settled once: a later drain does not repeat it.
    assert (await worker.run())["outcomes"] == {}
    send.assert_called_once()


async def test_the_default_worker_drains_questions_and_shares():
    from hushh_mcp.services.drive_share_notification_store import (
        DriveQueryNotificationStore,
        DriveShareNotificationStore,
    )
    from hushh_mcp.services.drive_share_notification_worker import DriveShareNotificationWorker

    worker = DriveShareNotificationWorker(send_push=lambda *a, **k: 1)
    assert [type(item) for item in worker.stores] == [
        DriveShareNotificationStore,
        DriveQueryNotificationStore,
    ]
    assert [item.TABLE for item in worker.stores] == ["drive_share_events", "drive_query_events"]
