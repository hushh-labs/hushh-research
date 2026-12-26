"""A connector that could not be read is never reported as an empty one.

Every case here is the same promise in a different connector: an expired login, a refused
grant, a rate limit or a timeout is named, with what the person can do about it, and an
empty result is only ever claimed for the accounts that actually answered.
"""

from __future__ import annotations

import functools
import importlib
import json
import sys
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.agents.email import chat_tools, mailbox_tools
from hushh_mcp.one_adk import contacts_tool, finance_market_tools, workspace_mcp_tools
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.gmail_labels_drafts_settings_service import (
    _GMAIL_MODIFY_SCOPE,
    GmailLabelsDraftsSettingsService,
)
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError
from hushh_mcp.services.pod_gmail_local import PodGmailConnection
from tests import pod_connector_harness as h

OWNER = "owner-connector-honesty"
MAIN, SECOND = "main@example.test", "second@example.test"

# --------------------------------------------------------------------------- Mail


@pytest.fixture
def mail(monkeypatch: pytest.MonkeyPatch):
    """Two connected mailboxes whose reads each answer, or fail, as the test says."""
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("GMAIL_CHAT_READS", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", OWNER)
    monkeypatch.setenv("APP_SIGNING_KEY", "test-connector-honesty-signing-key!!")
    monkeypatch.setattr(
        workspace_mcp_tools, "validate_first_party_owner_token", AsyncMock(return_value=True)
    )

    def _service(email: str) -> Any:
        row = {
            "status": "connected",
            "revoked": False,
            "google_sub": f"sub-{email}",
            "google_email": email,
            "scope_csv": "https://www.googleapis.com/auth/gmail.readonly",
        }
        return SimpleNamespace(
            row=row,
            _fetch_connection_row=lambda **_kw: row,
            _derive_connection_state=lambda _row: "connected",
        )

    main, second = _service(MAIN), _service(SECOND)
    outcomes: dict[str, Exception | None] = {MAIN: None, SECOND: None}
    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: main)
    monkeypatch.setattr(chat_tools, "_primary_gmail_account_info", lambda _uid: (MAIN, "connected"))
    monkeypatch.setattr(chat_tools, "_known_reauth_gmail_accounts", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        chat_tools,
        "_additional_gmail_accounts",
        AsyncMock(
            return_value=[
                {
                    "account_id": "acct-second",
                    "google_email": SECOND,
                    "connected": True,
                    "gmail_read_enabled": True,
                    "scope_csv": "https://www.googleapis.com/auth/gmail.readonly",
                }
            ]
        ),
    )
    monkeypatch.setattr(chat_tools, "_make_additional_gmail_service", lambda _uid, _acct: second)

    class _Reader:
        def __init__(self, *, gmail: Any, **_kwargs: Any) -> None:
            self._email = gmail.row["google_email"]
            self.account = gmail.row["google_sub"]

        def offered_message_ids(self) -> tuple[str, ...]:
            return ()

        def offered_thread_ids(self) -> tuple[str, ...]:
            return ()

        def _answer(self, payload: dict[str, Any]) -> dict[str, Any]:
            failure = outcomes[self._email]
            if failure is not None:
                raise failure
            return payload

        async def read(self, operation: str, arguments: dict[str, Any]) -> dict[str, Any]:
            del arguments
            return self._answer(
                {
                    "status": "ok",
                    "untrusted_external_content": [],
                    "coverage": {"operation": operation, "returned": 0},
                    "truncated": False,
                }
            )

        async def search_hybrid(self, **_kwargs: Any) -> dict[str, Any]:
            return await self.read("search_hybrid", {})

        async def scan_messages_multipage(self, **_kwargs: Any) -> dict[str, Any]:
            return self._answer(
                {
                    "messages": [],
                    "message_ids": [],
                    "thread_ids": [],
                    "pages_scanned": 1,
                    "has_more_pages": False,
                    "all_matches_scanned": True,
                    "failed_count": 0,
                }
            )

        async def require_current(self) -> None:
            return None

        async def mailbox_counts(self) -> dict[str, Any]:
            zero = ("inbox_unread_threads", "inbox_unread_messages", "total_unread_threads")
            zero += ("total_unread_messages", "today_unread_count")
            exact = {"today_unread_exact": True, "timezone": "UTC"}
            return self._answer({"status": "ok", **dict.fromkeys(zero, 0), **exact})

    monkeypatch.setattr(chat_tools, "GmailMetadataReader", _Reader)
    state = {
        "hussh:user_id": OWNER,
        "hussh:conversation_id": "conv-honesty",
        "hussh:timezone": "UTC",
        "hussh:consent_token": store_request_secret("valid-owner-token"),
        workspace_mcp_tools.WORKSPACE_CHAT_ADMISSION_STATE: True,
        STATE_EXECUTION_SURFACE: "typed_chat",
    }
    return SimpleNamespace(outcomes=outcomes, ctx=SimpleNamespace(state=state, user_id=OWNER))


async def _mail_read(tool: str, ctx: Any) -> dict[str, Any]:
    if tool == "search":
        return await chat_tools.gmail_search_mail(
            intent="latest flight", tool_context=ctx, queries=["flight"]
        )
    if tool == "receipts":
        return await chat_tools.gmail_scan_receipts(ctx)
    if tool == "needs_reply":
        return await chat_tools.gmail_list_needs_reply(ctx, limit=5)
    return await chat_tools.gmail_mailbox_insights(ctx, mode=tool)


@pytest.mark.parametrize("tool", ["search", "receipts", "needs_reply"])
@pytest.mark.parametrize("broken", [MAIN, SECOND])
@pytest.mark.parametrize("code", ["retryable", "quota_exceeded"])
async def test_an_empty_mail_answer_names_the_mailbox_that_was_not_read(
    mail: Any, tool: str, broken: str, code: str
) -> None:
    mail.outcomes[broken] = GmailMetadataError(code)

    result = await _mail_read(tool, mail.ctx)

    assert result["all_accounts_checked"] is False
    assert [(row["account_email"], row["reason"]) for row in result["accounts_not_checked"]] == [
        (broken, code)
    ]
    assert f"Could not check {broken}" in result["account_auth_note"]
    # It is not a lost login, so the person is never sent to reconnect a working account.
    assert "accounts_needing_reconnect" not in result
    if result["status"] == "no_match":
        assert "Never say there are no such emails" in result["recovery_hint"]


@pytest.mark.parametrize("mode", ["counts", "sender_stats", "unreplied_sent"])
async def test_mailbox_numbers_say_which_mailbox_they_leave_out(mail: Any, mode: str) -> None:
    mail.outcomes[MAIN] = GmailMetadataError("retryable")

    result = await _mail_read(mode, mail.ctx)

    assert result["status"] == "ok"
    assert result["accounts_checked"] == [SECOND]
    assert result["accounts_not_checked"][0]["account_email"] == MAIN

    mail.outcomes[MAIN] = GmailMetadataError("reconnect_required")
    result = await _mail_read(mode, mail.ctx)
    assert result["accounts_needing_reconnect"][0]["account_email"] == MAIN
    assert "reconnected" in result["account_auth_note"]


async def test_numbers_from_one_mailbox_name_the_ones_never_asked(mail: Any) -> None:
    result = await _mail_read("counts", mail.ctx)
    assert f"This covers {MAIN} only. Not checked: {SECOND}." in result["other_mailboxes_note"]

    mail.outcomes[MAIN] = GmailMetadataError("retryable")
    assert "other_mailboxes_note" not in await _mail_read("counts", mail.ctx)


async def test_a_mailbox_without_a_known_address_is_never_blank_or_an_id(
    mail: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(chat_tools, "_primary_gmail_account_info", lambda _uid: (None, "connected"))
    for code, key in (
        ("retryable", "accounts_not_checked"),
        ("reconnect_required", "accounts_needing_reconnect"),
    ):
        mail.outcomes[MAIN] = GmailMetadataError(code)
        result = await _mail_read("counts", mail.ctx)
        assert [row["account_email"] for row in result[key]] == ["your main mailbox"]
        assert "your main mailbox" in result["account_auth_note"]
        assert "default" not in result["account_auth_note"]


@pytest.mark.parametrize("tool", ["search", "receipts", "needs_reply", "counts"])
async def test_a_complete_mail_read_carries_no_warning(mail: Any, tool: str) -> None:
    result = await _mail_read(tool, mail.ctx)
    for key in ("accounts_not_checked", "accounts_needing_reconnect", "account_auth_note"):
        assert key not in result
    assert "all_accounts_checked" not in result


@pytest.mark.parametrize(
    ("status", "reason", "expected"),
    [
        (502, "google_upstream_unavailable", "retryable"),
        (429, "google_rate_limited", "retryable"),
        (401, "google_reauthorization_required", "reconnect_required"),
        (403, "google_permission_required", "reconnect_required"),
        (409, "google_connection_changed", "connection_changed"),
        (403, "google_not_connected", "connect_required"),
    ],
)
async def test_a_second_mailbox_reports_why_its_login_gave_no_token(
    monkeypatch: pytest.MonkeyPatch, status: int, reason: str, expected: str
) -> None:
    from hushh_mcp.services import google_connection_service

    failing = SimpleNamespace(
        access_token=AsyncMock(
            side_effect=GoogleConnectionError("refused", status_code=status, reason_code=reason)
        )
    )
    monkeypatch.setattr(google_connection_service, "get_google_connection_service", lambda: failing)
    service = chat_tools._AdditionalHubGmailAccount(
        account_id="acct-second", account_email=SECOND, scope_csv=""
    )
    with pytest.raises(GmailMetadataError) as caught:
        await service._ensure_access_token(user_id=OWNER)
    assert caught.value.code == expected


# --------------------------------------------------------------- Mail changes and drafts


class _RefusingTokens:
    def __init__(self, code: str) -> None:
        self._code = code

    async def access_token(self, *_args: Any, **_kwargs: Any) -> str:
        raise ConnectorTokenError(self._code)

    def forget(self, *_args: Any, **_kwargs: Any) -> None:
        return None


@pytest.fixture
def agent_gmail(monkeypatch: pytest.MonkeyPatch, tmp_path):
    scopes = (
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.modify",
    )
    h.install(monkeypatch, tmp_path, connectors={"gmail": h.credential("gmail", scopes)})
    yield
    h.uninstall()


@pytest.mark.parametrize(
    ("token_code", "expected", "status"),
    [
        ("PROVIDER_UNREACHABLE", "GMAIL_PROVIDER_UNAVAILABLE", 503),
        ("NEEDS_REAUTH", None, 409),
    ],
)
async def test_a_slow_google_is_not_reported_as_a_missing_permission(
    agent_gmail: None, token_code: str, expected: str | None, status: int
) -> None:
    connection = PodGmailConnection(h.OWNER_UID, token_source=_RefusingTokens(token_code))
    row = connection._fetch_connection_row(user_id=h.OWNER_UID)
    calls = {
        "GMAIL_SEND_PERMISSION_REQUIRED": connection.get_send_access_token(user_id=h.OWNER_UID),
        "GMAIL_COMPOSE_PERMISSION_REQUIRED": connection.get_compose_access_token(
            user_id=h.OWNER_UID
        ),
        "GMAIL_MODIFY_PERMISSION_REQUIRED": connection.get_modify_access_token(
            user_id=h.OWNER_UID, expected_google_sub=row["google_sub"]
        ),
    }
    for permission_code, call in calls.items():
        with pytest.raises(GmailApiError) as caught:
            await call
        assert caught.value.code == (expected or permission_code)
        assert caught.value.status_code == status
        if token_code == "NEEDS_REAUTH":  # noqa: S105 - a status code, not a credential
            assert "Reconnect Gmail" in caught.value.message
        else:
            assert "Nothing was changed" in caught.value.message


@pytest.mark.parametrize(
    ("method", "status", "code", "says"),
    [
        ("GET", 503, "GMAIL_PROVIDER_UNAVAILABLE", "try again"),
        ("POST", 429, "GMAIL_PROVIDER_UNAVAILABLE", "try again"),
        # A server error on a write proves nothing, so a blind retry is never suggested.
        ("POST", 503, "GMAIL_PROVIDER_UNAVAILABLE", "Check it in Gmail before trying again"),
        ("POST", 400, "GMAIL_API_ERROR", "couldn't complete"),
    ],
)
async def test_gmail_label_and_draft_errors_never_show_a_raw_http_status(
    monkeypatch: pytest.MonkeyPatch, method: str, status: int, code: str, says: str
) -> None:
    service = GmailLabelsDraftsSettingsService(
        gmail=SimpleNamespace(),  # type: ignore[arg-type]
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(status, text="backend trace")
        ),
    )
    monkeypatch.setattr(service, "_token_for_scope", AsyncMock(return_value="token"))
    with pytest.raises(GmailApiError) as caught:
        await service._request(
            user_id=OWNER, required_scope=_GMAIL_MODIFY_SCOPE, method=method, path="/labels"
        )
    assert caught.value.code == code
    assert says in caught.value.message
    for leaked in ("HTTP", str(status), "backend trace"):
        assert leaked not in caught.value.message


@pytest.mark.parametrize(
    ("state", "code"),
    [("needs_reauth", "GMAIL_REAUTH_REQUIRED"), ("not_connected", "GMAIL_NOT_CONNECTED")],
)
async def test_an_expired_gmail_login_asks_to_reconnect_not_to_connect(
    state: str, code: str
) -> None:
    gmail = SimpleNamespace(
        _fetch_connection_row=lambda **_kw: {"status": state},
        _derive_connection_state=lambda _row: state,
    )
    service = GmailLabelsDraftsSettingsService(gmail=gmail)  # type: ignore[arg-type]
    with pytest.raises(GmailApiError) as caught:
        await service._token_for_scope(user_id=OWNER, required_scope=_GMAIL_MODIFY_SCOPE)
    assert caught.value.code == code


def test_mailbox_changes_name_the_expired_login() -> None:
    expired = mailbox_tools._todo_read_error(
        GmailApiError("Reconnect Gmail", status_code=409, code="GMAIL_REAUTH_REQUIRED")
    )
    assert expired["status"] == "reconnect_required"


# ----------------------------------------------------------------------- Contacts


@pytest.fixture
def people(monkeypatch: pytest.MonkeyPatch):
    """The in-agent contacts reader over two accounts, with a scripted Google."""
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_KMS_KEY", "projects/p/locations/l/keyRings/r/cryptoKeys/k")
    monkeypatch.delenv("HUSSH_POD_KEY_VAULT_KEY", raising=False)
    package = importlib.import_module("hushh_mcp.pod_connectors")
    name = "hushh_mcp.pod_connectors.google_people"
    before = package.__dict__.get("google_people")
    sys.modules.pop(name, None)
    reader = importlib.import_module(name)
    status: dict[str, int] = {MAIN: 200, SECOND: 200}
    found: dict[str, list[dict[str, Any]]] = {MAIN: [], SECOND: []}

    def _held(email: str, account_id: str, state: str = credentials.STATUS_CONNECTED) -> Any:
        from dataclasses import replace

        return replace(
            h.credential(
                "contacts",
                ("https://www.googleapis.com/auth/contacts.readonly",),
                account_id=account_id,
                subject=f"sub-{email}",
                status=state,
            ),
            account_email=email,
        )

    held = [_held(MAIN, "a" * 32), _held(SECOND, "b" * 32)]
    monkeypatch.setattr(credentials, "connector_account_credentials", lambda _connector: held)

    class _Tokens:
        async def access_token(self, _connector: str, _level: str, *, account_id: str = "") -> str:
            return MAIN if account_id == "a" * 32 else SECOND

    def _google(request: httpx.Request) -> httpx.Response:
        email = request.headers["authorization"].removeprefix("Bearer ")
        body = {"results": [{"person": person} for person in found[email]]}
        return httpx.Response(status[email], stream=httpx.ByteStream(json.dumps(body).encode()))

    monkeypatch.setattr(
        reader,
        "search_contacts",
        functools.partial(
            reader.search_contacts,
            token_source=_Tokens(),
            transport=httpx.MockTransport(_google),
        ),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.pod_tool_owner", AsyncMock(return_value=OWNER)
    )
    yield SimpleNamespace(reader=reader, status=status, found=found, held=held, make=_held)
    sys.modules.pop(name, None)
    if before is None:
        package.__dict__.pop("google_people", None)
    else:
        package.google_people = before


def _person(name: str, email: str) -> dict[str, Any]:
    return {"names": [{"displayName": name}], "emailAddresses": [{"value": email}]}


@pytest.mark.parametrize(
    ("http_status", "says"), [(503, "could not be read just now"), (401, "reconnected")]
)
async def test_a_contact_miss_names_the_account_that_was_not_searched(
    people: Any, http_status: int, says: str
) -> None:
    people.status[MAIN] = http_status

    result = await contacts_tool.search_my_contacts(SimpleNamespace(state={}), query="Priya")

    assert result["people"] == []
    assert result["all_accounts_checked"] is False
    assert [row["account_email"] for row in result["accounts_not_checked"]] == [MAIN]
    assert says in result["message"]
    assert "Do not say this person is not in their contacts" in result["message"]


async def test_found_contacts_still_say_which_account_is_missing(people: Any) -> None:
    people.status[MAIN] = 503
    people.found[SECOND] = [_person("Priya Shah", "priya@example.test")]

    result = await contacts_tool.search_my_contacts(SimpleNamespace(state={}), query="Priya")

    assert len(result["people"]) == 1
    assert result["accounts_not_checked"][0]["account_email"] == MAIN
    assert "Do not say" not in result["message"]


async def test_a_lapsed_contacts_login_beside_a_working_one_is_named(people: Any) -> None:
    people.held[0] = people.make(MAIN, "a" * 32, credentials.STATUS_NEEDS_REAUTH)

    result = await contacts_tool.search_my_contacts(SimpleNamespace(state={}), query="Priya")

    assert result["accounts_not_checked"] == [{"account_email": MAIN, "code": "NEEDS_REAUTH"}]


async def test_a_complete_contacts_search_carries_no_warning(people: Any) -> None:
    result = await contacts_tool.search_my_contacts(SimpleNamespace(state={}), query="Priya")
    assert result == {"status": "ok", "source": "google_contacts", "people": []}


async def test_contacts_that_all_need_a_new_login_ask_to_reconnect(people: Any) -> None:
    people.held[:] = [
        people.make(email, account * 32, credentials.STATUS_NEEDS_REAUTH)
        for email, account in ((MAIN, "a"), (SECOND, "b"))
    ]
    result = await contacts_tool.search_my_contacts(SimpleNamespace(state={}), query="Priya")
    assert result["status"] == "connection_required"
    assert result["message"].startswith("Reconnect Google Contacts")


# ----------------------------------------------------------------------- Calendar


async def _all_events(
    monkeypatch: pytest.MonkeyPatch, failures: list[Exception | None], states: list[str]
) -> dict[str, Any]:
    def _calendar(failure: Exception | None) -> Any:
        return SimpleNamespace(
            list_events=AsyncMock(
                side_effect=failure, return_value={"truncated": False, "events": []}
            )
        )

    services = [_calendar(failure) for failure in failures]
    accounts = [
        {"account_id": "default", "account_email": MAIN, "status": states[0]},
        {"account_id": "second", "account_email": SECOND, "status": states[1]},
    ]
    monkeypatch.setattr(calendar_tools, "_read_accounts", AsyncMock(return_value=accounts))
    monkeypatch.setattr(calendar_tools, "_read_binding", AsyncMock(return_value="binding"))
    monkeypatch.setattr(calendar_tools, "_check_stable_binding", AsyncMock(return_value=None))
    monkeypatch.setattr(calendar_tools, "_calendar_service", lambda *_a, **_kw: services[1])
    return await calendar_tools._events_across_accounts(
        SimpleNamespace(state={}),  # type: ignore[arg-type]
        OWNER,
        services[0],
        start_at="2026-12-20T00:00:00Z",
        end_at="2026-12-21T00:00:00Z",
        query=None,
        limit=25,
    )


_EXPIRED = GoogleConnectionError("Reconnect", status_code=401, reason_code="needs_reauth")


@pytest.mark.parametrize(
    ("failures", "states", "reason"),
    [
        ([RuntimeError("socket"), TimeoutError()], ["connected"] * 2, "calendar_unavailable"),
        ([_EXPIRED, RuntimeError("socket")], ["connected"] * 2, "calendar_unavailable"),
        ([_EXPIRED, _EXPIRED], ["connected"] * 2, "calendar_reauthorization_required"),
        ([None, None], ["needs_reauth"] * 2, "calendar_reauthorization_required"),
    ],
)
async def test_a_calendar_nobody_could_read_is_never_an_empty_day(
    monkeypatch: pytest.MonkeyPatch,
    failures: list[Exception | None],
    states: list[str],
    reason: str,
) -> None:
    with pytest.raises(GoogleConnectionError) as caught:
        await _all_events(monkeypatch, failures, states)
    assert caught.value.reason_code == reason


async def test_a_partly_read_calendar_names_the_missing_account(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result = await _all_events(monkeypatch, [None, RuntimeError("socket")], ["connected"] * 2)
    assert result["complete"] is False
    assert f"{SECOND} could not be read just now" in result["coverage_note"]

    result = await _all_events(monkeypatch, [None, None], ["connected", "needs_reauth"])
    assert f"{SECOND} was not checked because it needs to be reconnected" in result["coverage_note"]


async def test_a_fully_read_empty_calendar_carries_no_warning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result = await _all_events(monkeypatch, [None, None], ["connected"] * 2)
    assert (result["status"], result["events"], result["complete"]) == ("ok", [], True)
    assert "coverage_note" not in result


# ------------------------------------------------------------------------ Finance


@pytest.mark.parametrize("feed_works", [True, False])
async def test_benchmark_names_are_never_presented_as_the_market_movers(
    monkeypatch: pytest.MonkeyPatch, feed_works: bool
) -> None:
    from hushh_mcp.services import market_movers

    row = {"symbol": "ABCD", "ticker": "ABCD", "price": 12.0, "change_percent": 31.0}
    monkeypatch.setattr(finance_market_tools, "pod_mode", lambda: True)
    monkeypatch.setattr(
        market_movers,
        "fetch_mover_recovery",
        AsyncMock(
            return_value={"gainers": [row], "losers": [], "active": []},
            side_effect=None if feed_works else RuntimeError("screener cooldown"),
        ),
    )
    monkeypatch.setattr(
        finance_market_tools,
        "get_market_quotes",
        AsyncMock(
            return_value={
                "status": "ok",
                "quotes": [{"ticker": "AAPL", "price": 200.0, "change_percent": 0.4}],
            }
        ),
    )

    result = await finance_market_tools._load_market_movers_inner("movers")

    if feed_works:
        assert "movers_available" not in result
        assert "could not be loaded" not in result["grounding_rule"]
    else:
        assert result["movers_available"] is False
        assert "never call them today's top gainers or losers" in result["grounding_rule"]
