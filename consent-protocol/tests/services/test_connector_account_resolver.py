"""Unit tests for unified multi-account connector resolution across Calendar and Gmail."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from hushh_mcp.agents.email import chat_tools
from hushh_mcp.services.connector_account_resolver import (
    resolve_connector_account,
    resolve_default_account,
)

ACCOUNTS = [
    {"account_id": "default", "google_email": "kushal@hushh.ai", "status": "connected"},
    {
        "account_id": "acct-personal",
        "google_email": "kushal.personal@gmail.com",
        "status": "connected",
    },
]


def test_resolver_matches_exact_id_default_email_domain_and_roles() -> None:
    assert resolve_default_account(ACCOUNTS)["account_id"] == "default"
    assert resolve_connector_account(ACCOUNTS, "default").account["account_id"] == "default"
    assert resolve_connector_account(ACCOUNTS, "primary").account["account_id"] == "default"
    assert (
        resolve_connector_account(ACCOUNTS, "acct-personal").account["account_id"]
        == "acct-personal"
    )
    assert (
        resolve_connector_account(ACCOUNTS, "KUSHAL.PERSONAL@GMAIL.COM").account["account_id"]
        == "acct-personal"
    )
    assert resolve_connector_account(ACCOUNTS, "hushh").account["account_id"] == "default"
    assert resolve_connector_account(ACCOUNTS, "hushh.ai").account["account_id"] == "default"
    assert resolve_connector_account(ACCOUNTS, "gmail").account["account_id"] == "acct-personal"
    assert resolve_connector_account(ACCOUNTS, "work").account["account_id"] == "default"
    assert resolve_connector_account(ACCOUNTS, "personal").account["account_id"] == "acct-personal"


def test_resolver_flags_genuine_ambiguity_and_unknown_hints() -> None:
    two_work = [
        {"account_id": "default", "google_email": "kushal@hushh.ai", "status": "connected"},
        {"account_id": "acct-fund", "google_email": "kushal@hussh.si", "status": "connected"},
    ]
    amb = resolve_connector_account(two_work, "work")
    assert amb.status == "ambiguous"
    assert len(amb.candidates) == 2

    missing = resolve_connector_account(ACCOUNTS, "nonexistent.org")
    assert missing.status == "not_found"


def test_gmail_search_account_filter_and_secondary_ordinal_read(monkeypatch) -> None:
    monkeypatch.setattr(chat_tools, "_admitted_owner", AsyncMock(return_value=("user-1", "conv-1")))
    monkeypatch.setattr(chat_tools, "resolve_owner_gmail_address", lambda _uid: "kushal@hushh.ai")
    monkeypatch.setattr(
        chat_tools,
        "_additional_gmail_accounts",
        AsyncMock(
            return_value=[
                {
                    "account_id": "acct-personal",
                    "google_email": "kushal.personal@gmail.com",
                    "connected": True,
                    "gmail_read_enabled": True,
                    "scope_csv": "https://www.googleapis.com/auth/gmail.readonly",
                }
            ]
        ),
    )

    calls: list[tuple[str, str]] = []

    class FakeReader:
        def __init__(
            self,
            *,
            gmail,
            user_id,
            require_access,
            timezone_name="UTC",
            expect_account=None,
            expose_message_links=False,
        ):
            del user_id, require_access, timezone_name, expect_account, expose_message_links
            self._acct_id = getattr(gmail, "_account_id", "default")
            self.account = (
                f"additional:{self._acct_id}" if self._acct_id != "default" else "google:default"
            )
            self._mids: tuple[str, ...] = ()
            self._tids: tuple[str, ...] = ()

        def offered_message_ids(self):
            return self._mids

        def offered_thread_ids(self):
            return self._tids

        async def search_hybrid(self, **kwargs):
            del kwargs
            calls.append(("search", self._acct_id))
            if self._acct_id == "acct-personal":
                self._mids = ("msg_personal_1",)
                self._tids = ("thr_personal_1",)
                return {
                    "untrusted_external_content": [
                        {
                            "source_ref": "mail:1",
                            "subject": "Personal flight",
                            "sender": "airline@example.test",
                            "received_at": "2026-12-03T10:00:00Z",
                        }
                    ],
                    "coverage": {},
                }
            self._mids = ("msg_work_1",)
            self._tids = ("thr_work_1",)
            return {
                "untrusted_external_content": [
                    {
                        "source_ref": "mail:1",
                        "subject": "Work update",
                        "sender": "founder@hushh.ai",
                        "received_at": "2026-12-02T10:00:00Z",
                    }
                ],
                "coverage": {},
            }

        async def read_threads(self, **kwargs):
            calls.append(("read", self._acct_id))
            assert kwargs["thread_ids"] == ("thr_personal_1",)
            return {
                "untrusted_external_content": [
                    {
                        "source_ref": "mail:1",
                        "subject": "Personal flight",
                        "sender": "airline@example.test",
                        "received_at": "2026-12-03T10:00:00Z",
                        "body": "Boarding at gate 4.",
                    }
                ],
                "coverage": {},
            }

    monkeypatch.setattr(chat_tools, "GmailMetadataReader", FakeReader)
    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: SimpleNamespace())

    ctx = SimpleNamespace(state={"hussh:timezone": "UTC"})
    # 1. Targeted personal search queries ONLY the secondary mailbox.
    targeted = asyncio.run(
        chat_tools.gmail_search_mail(intent="find my flight", tool_context=ctx, account="personal")
    )
    assert targeted["status"] == "ok"
    assert calls == [("search", "acct-personal")]
    assert targeted["untrusted_external_content"][0]["account_email"] == "kushal.personal@gmail.com"

    # 2. Follow-up gmail_read_thread(ordinals=[1]) routes to acct-personal (not primary!).
    opened = asyncio.run(chat_tools.gmail_read_thread(tool_context=ctx, ordinals=[1]))
    assert opened["status"] == "ok"
    assert calls == [("search", "acct-personal"), ("read", "acct-personal")]
    assert opened["untrusted_external_content"][0]["account_email"] == "kushal.personal@gmail.com"


def test_calendar_read_account_resolves_role_and_domain_hints(monkeypatch) -> None:
    from hushh_mcp.agents.calendar import tools as cal_tools

    monkeypatch.setattr(cal_tools, "_require_shared_calendar_accounts", lambda: None)
    monkeypatch.setattr(
        cal_tools,
        "_read_accounts",
        AsyncMock(
            return_value=[
                {
                    "account_id": "default",
                    "account_email": "kushal@hushh.ai",
                    "status": "connected",
                },
                {
                    "account_id": "acct-personal",
                    "account_email": "kushal.personal@gmail.com",
                    "status": "connected",
                },
            ]
        ),
    )
    monkeypatch.setattr(cal_tools, "_calendar_service", lambda _id: SimpleNamespace())

    acct_work, email_work = asyncio.run(cal_tools._resolve_read_account("user-1", "work"))
    assert acct_work == "default"
    assert email_work == "kushal@hushh.ai"

    acct_personal, email_personal = asyncio.run(
        cal_tools._resolve_read_account("user-1", "personal")
    )
    assert acct_personal == "acct-personal"
    assert email_personal == "kushal.personal@gmail.com"

    acct_hushh, email_hushh = asyncio.run(cal_tools._resolve_read_account("user-1", "hushh"))
    assert acct_hushh == "default"
    assert email_hushh == "kushal@hushh.ai"

    acct_opaque, email_opaque = asyncio.run(
        cal_tools._resolve_read_account("user-1", "removed-handle")
    )
    assert acct_opaque == "removed-handle"
    assert email_opaque is None
