"""Regression tests for Wave 1 Lane 2 pod connectors (Mail, Calendar, Location).

Covers:
1. Mail multi-account local preference over stale default and hub-bridge fallback,
   cold-pod ensure_loaded self-heal, and bounded pod_gmail_local todo/doorbell reads.
2. Direct Gmail web links, preserved plain-text and HTML body links, readable
   attachment fallbacks, and Morphy A2UI mail brief metadata without source_ref leaks.
3. Calendar unified hub-bridge inventory, multi-account calendar_list_access_token,
   primary-calendar fallback on missing list scope, case-sensitive proposal ID
   confirmation, owner-local timezone display, real duration labels, copy alignment,
   named blocking conflicts, and next-day rollover explanation.
4. Sealed STATE_TURN_LOCATION unwrapping in manage_connector and canonical chat
   route / all-environment admission for inline Location proposal cards.
"""

from __future__ import annotations

# ruff: noqa: S106, S107 -- synthetic test credentials only.
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.agents.email import chat_tools as email_chat_tools
from hushh_mcp.one_adk import connector_chat_tools, location_chat_proposal, workspace_toolsets
from hushh_mcp.one_adk.morphy_a2ui import (
    build_calendar_proposal_surface,
    build_mail_brief_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces
from hushh_mcp.one_adk.turn_location import STATE_TURN_LOCATION, admit_turn_location
from hushh_mcp.services import (
    gmail_metadata_reader,
    pod_gmail_local,
    pod_google_connections,
)
from hushh_mcp.services import pod_connector_credentials as creds
from hushh_mcp.services.email_delegated_read import make_mail_read_offer
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from hushh_mcp.services.pod_connector_tokens import SCOPE_NOT_GRANTED, ConnectorTokenError


def _cred(
    connector_id: str,
    *,
    credential_id: str = "11111111-1111-4111-8111-111111111111",
    account_id: str = "",
    email: str = "owner@hussh.si",
    status: str = creds.STATUS_CONNECTED,
    scopes: tuple[str, ...] = ("https://www.googleapis.com/auth/gmail.readonly",),
    client_profile: str = "ios_native",
    refresh_token: str = "synthetic-refresh-token",
    account_subject: str = "sub-owner-1",
) -> creds.ConnectorCredential:
    return creds.ConnectorCredential(
        credential_id=credential_id,
        connector_id=connector_id,
        provider="google",
        account_subject=account_subject,
        granted_scopes=scopes,
        client_profile=client_profile,
        client_id="client-1",
        generation=1,
        status=status,
        connected_at_ms=1_700_000_000_000,
        issued_at_ms=1_700_000_000_000,
        refresh_token=refresh_token,
        account_id=account_id,
        account_email=email,
    )


@pytest.fixture(autouse=True)
def _reset_credentials_state():
    creds.set_active_connector_credentials({})
    creds.clear_hub_bridged_credential_cache()
    yield
    creds.set_active_connector_credentials({})
    creds.clear_hub_bridged_credential_cache()


# ---------------------------------------------------------------------------
# 1. Mail Multi-Account, Hub-Bridge Precedence, Self-Heal & Bounded Reads
# ---------------------------------------------------------------------------


def test_active_connector_credential_prefers_connected_local_multi_account_over_stale_and_hub(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    acct_hex = "a" * 32
    stale_default = _cred(
        "gmail",
        credential_id="11111111-1111-4111-8111-111111111111",
        email="stale@hussh.si",
        status=creds.STATUS_NEEDS_REAUTH,
        account_subject="sub-stale",
    )
    healthy_secondary = _cred(
        "gmail",
        credential_id="22222222-2222-4222-8222-222222222222",
        account_id=acct_hex,
        email="healthy@hussh.si",
        status=creds.STATUS_CONNECTED,
        account_subject="sub-healthy",
    )
    hub_called = False

    def _forbid_hub(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal hub_called
        hub_called = True
        return _cred(
            "gmail",
            email="hub@hussh.si",
            client_profile=creds.HUB_BRIDGED_PROFILE,
            refresh_token="",
        )

    monkeypatch.setattr(creds, "_hub_bridged_credential", _forbid_hub)
    creds.set_active_connector_credentials(
        {"gmail": stale_default, f"gmail:{acct_hex}": healthy_secondary}
    )

    selected = creds.active_connector_credential("gmail")
    assert selected is healthy_secondary
    assert hub_called is False

    # Even with no default slot at all, a connected local multi-account wins before hub bridge.
    creds.set_active_connector_credentials({f"gmail:{acct_hex}": healthy_secondary})
    assert creds.active_connector_credential("gmail") is healthy_secondary
    assert creds.active_connector_credential("gmail", account_id="default") is healthy_secondary
    assert hub_called is False


@pytest.mark.asyncio
async def test_ensure_loaded_self_heals_load_failed_without_clobbering_empty_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reloads = 0
    restored = _cred("gmail", email="restored@hussh.si")

    async def _fake_load(_log: Any = None) -> dict[str, creds.ConnectorCredential]:
        nonlocal reloads
        reloads += 1
        creds.set_active_connector_credentials({"gmail": restored})
        return {"gmail": restored}

    monkeypatch.setattr(creds, "load_connector_credentials", _fake_load)
    monkeypatch.setattr(creds, "_LOAD_FAILED", True)

    assert creds.connector_states() is None
    assert await creds.ensure_loaded() is True
    assert reloads == 1
    assert creds.active_connector_credential("gmail") is restored

    # Explicit empty state (_LOAD_FAILED=False) must NOT trigger a reload unless force=True.
    creds.set_active_connector_credentials({})
    assert await creds.ensure_loaded() is True
    assert reloads == 1
    assert creds.active_connector_credential("gmail") is None


@pytest.mark.asyncio
async def test_workspace_toolsets_self_heals_cold_load_failed_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cal_cred = _cred(
        "calendar",
        scopes=("https://www.googleapis.com/auth/calendar.readonly",),
        email="cal@hussh.si",
    )

    async def _fake_load(_log: Any = None) -> dict[str, creds.ConnectorCredential]:
        creds.set_active_connector_credentials({"calendar": cal_cred})
        return {"calendar": cal_cred}

    monkeypatch.setattr(creds, "load_connector_credentials", _fake_load)
    monkeypatch.setattr(creds, "_LOAD_FAILED", True)
    ctx = SimpleNamespace(state={"hussh:user_id": "owner-1"})
    assert await workspace_toolsets._pod_provider_connected("calendar", ctx) is True


@pytest.mark.asyncio
async def test_manage_connector_gmail_recovers_connected_secondary_instead_of_false_reconnect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    acct_hex = "b" * 32
    stale_default = _cred(
        "gmail",
        credential_id="11111111-1111-4111-8111-111111111111",
        email="old@hussh.si",
        status=creds.STATUS_NEEDS_REAUTH,
        account_subject="sub-old",
    )
    healthy_secondary = _cred(
        "gmail",
        credential_id="22222222-2222-4222-8222-222222222222",
        account_id=acct_hex,
        email="active@hussh.si",
        status=creds.STATUS_CONNECTED,
        account_subject="sub-active",
    )
    creds.set_active_connector_credentials(
        {"gmail": stale_default, f"gmail:{acct_hex}": healthy_secondary}
    )
    monkeypatch.setattr(
        connector_chat_tools,
        "_admit_connector_owner",
        AsyncMock(return_value="owner-1"),
    )
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: True)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.owner_cloud_agent",
        lambda: True,
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_owner_cloud.pod_owner_user_id",
        lambda: "owner-1",
    )
    ctx: Any = SimpleNamespace(
        state={"hussh:user_id": "owner-1", "temp:one_execution_surface": "typed_chat"}
    )
    res = await connector_chat_tools.manage_connector("gmail", ctx, operation="status")
    assert res["status"] == "manage_available", res
    assert res["connected"] is True
    assert [a["status"] for a in res["accounts"]] == [
        creds.STATUS_NEEDS_REAUTH,
        creds.STATUS_CONNECTED,
    ]
    assert any(a.get("email") == "active@hussh.si" for a in (res.get("accounts") or []))


@pytest.mark.asyncio
async def test_gmail_mailbox_insights_self_heals_and_picks_connected_secondary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    acct_hex = "c" * 32
    stale_default = _cred(
        "gmail",
        credential_id="11111111-1111-4111-8111-111111111111",
        email="stale@hussh.si",
        status=creds.STATUS_NEEDS_REAUTH,
        account_subject="sub-stale",
    )
    healthy_secondary = _cred(
        "gmail",
        credential_id="22222222-2222-4222-8222-222222222222",
        account_id=acct_hex,
        email="work@hussh.si",
        status=creds.STATUS_CONNECTED,
        account_subject="sub-work",
    )

    async def _fake_load(_log: Any = None) -> dict[str, creds.ConnectorCredential]:
        creds.set_active_connector_credentials(
            {"gmail": stale_default, f"gmail:{acct_hex}": healthy_secondary}
        )
        return {"gmail": stale_default, f"gmail:{acct_hex}": healthy_secondary}

    monkeypatch.setattr(creds, "load_connector_credentials", _fake_load)
    monkeypatch.setattr(creds, "_LOAD_FAILED", True)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_owner_cloud.personal_sandbox_workspace_runtime",
        lambda: True,
    )
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.pod_owner_user_id", lambda: "owner-1")
    monkeypatch.setattr(
        email_chat_tools,
        "_admitted_owner",
        AsyncMock(return_value=("owner-1", "conv-mail-1")),
    )

    ctx: Any = SimpleNamespace(
        state={
            "hussh:user_id": "owner-1",
            "hussh:conversation_id": "conv-mail-1",
            "hussh:timezone": "Asia/Kolkata",
            "temp:one_execution_surface": "typed_chat",
        }
    )

    status_res = await email_chat_tools.gmail_mailbox_insights(ctx, mode="status")
    assert status_res["status"] == "ok", status_res
    assert status_res["connected"] is True
    assert status_res["google_email"] == "work@hussh.si"


@pytest.mark.asyncio
async def test_pod_gmail_local_todos_skips_reconcile_and_bounds_doorbell_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    acct_cred = _cred("gmail", email="fast@hussh.si")
    creds.set_active_connector_credentials({"gmail": acct_cred})
    # This operation must bypass the doorbell, even if its calls would return fast.
    bell = AsyncMock()
    read_login = AsyncMock()
    monkeypatch.setattr(pod_gmail_local.store, "read_login", read_login)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_gmail_doorbell.pod_gmail_doorbell",
        lambda: bell,
    )

    async def _fast_super_read(
        _self: Any,
        operation: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        assert operation == "list_needs_reply"
        assert arguments == {"max_results": 5}
        return {
            "status": "ok",
            "items": [
                {
                    "message_id": "m1",
                    "thread_id": "t1",
                    "subject": "Follow up",
                    "from": "boss@hussh.si",
                    "gmail_web_link": "https://mail.google.com/mail/?authuser=fast%40hussh.si#all/t1",
                }
            ],
            "count": 1,
        }

    monkeypatch.setattr(gmail_metadata_reader.GmailMetadataReader, "read", _fast_super_read)
    monkeypatch.setattr(
        gmail_metadata_reader.GmailMetadataReader,
        "require_current",
        AsyncMock(return_value=None),
    )

    async def _allow() -> None:
        return None

    reader = pod_gmail_local.PodLocalMetadataReader(
        gmail=pod_gmail_local.PodGmailConnection("owner-1"),
        user_id="owner-1",
        require_access=_allow,
        expose_message_links=True,
    )
    res = await reader.read("list_needs_reply", {"max_results": 5})
    assert res["status"] == "ok"
    assert res["count"] == 1
    read_login.assert_not_called()
    bell.queued_work.assert_not_called()
    bell.reconcile_missing.assert_not_called()
    bell.acknowledge_read.assert_not_called()


# ---------------------------------------------------------------------------
# 2. Mail Direct Links, Full Body Links, Attachments & Readable Mail Card
# ---------------------------------------------------------------------------


def test_gmail_metadata_reader_direct_links_and_preserved_plain_body_urls() -> None:
    async def _allow() -> None:
        return None

    fake_gmail = SimpleNamespace()
    reader_default = gmail_metadata_reader.GmailMetadataReader(
        gmail=fake_gmail,  # type: ignore[arg-type]
        user_id="owner-1",
        require_access=_allow,
        expose_message_links=True,
    )
    reader_default._account_email = ""
    assert (
        reader_default._gmail_web_link("18f123abc")
        == "https://mail.google.com/mail/u/0/#all/18f123abc"
    )

    reader_named = gmail_metadata_reader.GmailMetadataReader(
        gmail=fake_gmail,  # type: ignore[arg-type]
        user_id="owner-1",
        require_access=_allow,
        expose_message_links=True,
    )
    reader_named._account_email = "kushal@hussh.si"
    assert (
        reader_named._gmail_web_link("18f123abc")
        == "https://mail.google.com/mail/?authuser=kushal%40hussh.si#all/18f123abc"
    )

    merged = gmail_metadata_reader._merge_plain_body_links(
        "Join here: https://meet.google.com/abc-defg-hij and review https://docs.google.com/document/d/123.",
        [{"url": "https://meet.google.com/abc-defg-hij", "text": "Google Meet"}],
    )
    urls = [item["url"] for item in merged]
    assert urls == [
        "https://meet.google.com/abc-defg-hij",
        "https://docs.google.com/document/d/123",
    ]


@pytest.mark.asyncio
async def test_gmail_chat_tools_live_sources_and_attachment_fallbacks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cards = email_chat_tools._live_source_cards(
        [
            {
                "message_id": "m1",
                "thread_id": "t1",
                "subject": "Quarterly Planning Notes",
                "from": "Alex <alex@hussh.si>",
                "snippet": "Agenda and action items attached.",
                "received_at_local": "2026-12-13T10:00:00+05:30",
                "gmail_web_link": "https://mail.google.com/mail/u/0/#all/t1",
                "extracted_links": [
                    {"url": "https://meet.google.com/xyz-abcd-efg", "text": "Meet"}
                ],
            }
        ]
    )
    assert len(cards) == 1
    assert cards[0]["snippet"] == "Agenda and action items attached."
    assert cards[0]["received_at_local"] == "2026-12-13T10:00:00+05:30"
    assert cards[0]["gmail_web_link"] == "https://mail.google.com/mail/u/0/#all/t1"
    assert cards[0]["extracted_links"][0]["url"] == "https://meet.google.com/xyz-abcd-efg"

    # Verify plain-text attachment reading and clean binary fallback in gmail_read_attachment.
    fake_gmail = SimpleNamespace()
    monkeypatch.setattr(
        email_chat_tools,
        "_admitted_owner",
        AsyncMock(return_value=("owner-1", "conv-att-1")),
    )
    monkeypatch.setattr(
        email_chat_tools,
        "_resolve_offer_gmail_service",
        AsyncMock(return_value=(fake_gmail, "owner@hussh.si")),
    )

    txt_payload = b"Action item 1: ship calendar timezone fix."
    zip_payload = b"PK\x03\x04binary-archive-bytes"

    async def _fake_get_attachment_bytes(
        _self: Any, *, message_id: str, filename: str = "", **_kwargs: Any
    ) -> dict[str, Any]:
        assert message_id == "18f0000000000001"
        if filename == "notes.txt":
            return {
                "status": "ok",
                "filename": "notes.txt",
                "mime_type": "text/plain",
                "size": len(txt_payload),
                "content": txt_payload,
            }
        return {
            "status": "ok",
            "filename": "bundle.zip",
            "mime_type": "application/zip",
            "size": len(zip_payload),
            "content": zip_payload,
        }

    monkeypatch.setattr(
        gmail_metadata_reader.GmailMetadataReader,
        "get_attachment_bytes",
        _fake_get_attachment_bytes,
    )
    offer_payload = make_mail_read_offer(
        {
            "account": "owner@hussh.si",
            "mailbox": "inbox",
            "message_ids": ["18f0000000000001"],
            "thread_ids": ["18f0000000000002"],
        },
        owner_id="owner-1",
        conversation_id="conv-att-1",
    )
    assert offer_payload is not None
    ctx: Any = SimpleNamespace(
        state={
            "hussh:user_id": "owner-1",
            "hussh:conversation_id": "conv-att-1",
            email_chat_tools._STATE_MAIL_READ_OFFER: offer_payload,
        }
    )

    txt_res = await email_chat_tools.gmail_read_attachment(1, ctx, filename="notes.txt")
    assert txt_res["status"] == "ok", txt_res
    assert "ship calendar timezone fix" in txt_res["text"]

    zip_res = await email_chat_tools.gmail_read_attachment(1, ctx, filename="bundle.zip")
    assert zip_res["status"] == "unsupported", zip_res
    assert "bundle.zip" in zip_res["message"]
    assert "application/zip" in zip_res["message"]


def test_morphy_a2ui_mail_brief_surface_exposes_readable_context_and_open_mail_links() -> None:
    surface = build_mail_brief_surface(
        items=[
            {
                "subject": "Board Deck Review and Final Signoff",
                "from": "Manish <manish@hussh.si>",
                "received_at_local": "2026-12-13T14:30:00+05:30",
                "snippet": "Please check slide 4 before Monday morning.",
                "gmail_web_link": "https://mail.google.com/mail/u/0/#all/18f999",
                "source_ref": "mail:private-opaque-id",
            }
        ]
    )
    validated = validate_surface_message(surface)
    assert "mail:private-opaque-id" not in str(validated)
    table = validated["createSurface"]["components"][1]
    assert table["columns"] == ["Email", "Summary"]
    assert table["rows"][0][0] == "Board Deck Review and Final Signoff"
    assert "Manish <manish@hussh.si>" in table["rows"][0][1]
    assert "Please check slide 4" in table["rows"][0][1]
    data_model = validated["createSurface"]["dataModel"]
    assert data_model["surfaceKind"] == "mail_brief"
    assert (
        data_model["messages"][0]["openMailUrl"] == "https://mail.google.com/mail/u/0/#all/18f999"
    )
    assert data_model["messages"][0]["openMailLabel"] == "Open mail"


# ---------------------------------------------------------------------------
# 3. Calendar Unified Status, Multi-Account, List Scope & Jhumma iOS 207 Fixes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("connector", ["calendar", "gmail", "drive"])
async def test_pod_mail_accounts_inventory_keeps_hub_grants_read_only(
    monkeypatch: pytest.MonkeyPatch,
    connector: str,
) -> None:
    from api.routes.one import pod_mail_accounts
    from hushh_mcp.services.pod_mail_accounts import ACCOUNT_ID

    bridged = _cred(
        connector,
        credential_id=f"hub-{connector}:default:0123456789abcdef",
        email="bridged@example.test",
        scopes=(f"https://www.googleapis.com/auth/{connector}.readonly",),
        client_profile=creds.HUB_BRIDGED_PROFILE,
        refresh_token="",
    )
    admit = AsyncMock()
    monkeypatch.setattr(pod_mail_accounts, "admit_owner_local", admit)
    monkeypatch.setattr(pod_mail_accounts, "pod_key_is_durable", lambda: True)
    monkeypatch.setattr(
        creds,
        "_hub_bridged_credential",
        lambda cid, **_kw: bridged if cid == connector else None,
    )
    inv = await pod_mail_accounts.account_inventory(consent_token="tok", connector_id=connector)
    admit.assert_awaited_once_with(
        "tok", verifier=None, session=None, scope=pod_mail_accounts.SCOPE_POD_STATUS
    )
    (row,) = inv["accounts"]
    assert ACCOUNT_ID.fullmatch(row["accountId"])
    assert row["email"] == bridged.account_email
    assert row["status"] == creds.STATUS_CONNECTED
    assert row["credentialId"] is None and row["custody"] == "hub"
    assert bridged.credential_id not in str(inv)
    if connector == "gmail":
        assert row["capabilities"]["read"] is True
        assert row["receiptSyncAvailable"] is False

    # A default local login for the same subject retains its public account ID
    # and its own disconnect handle, even when the bridge is available.
    local = _cred(connector, scopes=bridged.granted_scopes)
    creds.set_active_connector_credentials({connector: local})
    local_inv = await pod_mail_accounts.account_inventory(
        consent_token="tok", connector_id=connector
    )
    assert local_inv["accounts"] == [
        {
            "accountId": row["accountId"],
            "credentialId": local.credential_id,
            "email": local.account_email,
            "provider": "google",
            "status": creds.STATUS_CONNECTED,
            "isDefault": True,
            **({"receiptSyncAvailable": True} if connector == "gmail" else {}),
            **creds.connector_permissions(local, connector_id=connector),
        }
    ]


@pytest.mark.asyncio
async def test_legacy_inventory_cannot_restore_a_disconnected_calendar_default(monkeypatch):
    from hushh_mcp.services import pod_hub_client

    extra = {"account_id": "d" * 32, "connected": True}
    primary = {"account_id": "default", "connected": True}
    hub = SimpleNamespace(
        broker_google_connector_token=lambda **_: {"accounts": [primary, extra], "accountLimit": 2}
    )
    monkeypatch.setattr(pod_hub_client, "get_pod_hub_client", lambda: hub)
    monkeypatch.setattr(creds, "ensure_loaded", AsyncMock())
    conns = pod_google_connections.PodGoogleConnections(owner_user_id="owner-1")
    monkeypatch.setattr(conns, "_hosted_ace_brokered", lambda: True)
    creds.set_active_connector_credentials({})
    original = await conns.calendar_accounts_status(user_id="owner-1")
    assert original["accounts"] == [primary, extra] and original["connected"]
    creds.set_active_connector_credentials({}, known_connector_ids={"calendar"})
    after = await conns.calendar_accounts_status(user_id="owner-1")
    assert after["accounts"] == [extra] and not after["connected"]


@pytest.mark.asyncio
async def test_orphaned_calendar_client_cannot_claim_access_or_bind_a_read() -> None:
    held = _cred("calendar", scopes=_CALENDAR_READ, client_profile="owner_client")
    creds.set_active_connector_credentials({"calendar": held})
    conns = pod_google_connections.PodGoogleConnections(owner_user_id="owner-1", local_only=True)
    assert creds.effective_credential_status(held) == creds.STATUS_NEEDS_REAUTH
    request = {"user_id": "owner-1", "service": "calendar"}
    status = await conns.status(**request)
    inventory = await conns.calendar_accounts_status(user_id="owner-1")
    for result in (status, inventory, *inventory["accounts"]):
        assert result["connected"] is False
        assert result["status"] == creds.STATUS_NEEDS_REAUTH
    assert await conns.read_grant_binding(**request) is None
    assert not await conns.has_service_scope(**request, scope=_CALENDAR_READ[0])
    with pytest.raises(GoogleConnectionError) as error:
        await conns.access_token(**request, access_level="read")
    assert error.value.reason_code == "google_reauthorization_required"


@pytest.mark.asyncio
async def test_pod_google_connections_list_token_passes_account_id_and_degrades_gracefully() -> (
    None
):
    acct_hex = "d" * 32
    cal_cred = _cred(
        "calendar",
        credential_id="44444444-4444-4444-8444-444444444444",
        account_id=acct_hex,
        email="second@hussh.si",
        scopes=(
            "https://www.googleapis.com/auth/calendar.events.readonly",
            "https://www.googleapis.com/auth/calendar.freebusy",
        ),
        account_subject="sub-cal-2",
    )
    creds.set_active_connector_credentials({f"calendar:{acct_hex}": cal_cred})

    calls: list[tuple[str, str, str]] = []

    class _TokenSource:
        async def access_token(self, service: str, level: str, *, account_id: str = "") -> str:
            calls.append((service, level, account_id))
            if level == "read_calendar_list":
                raise ConnectorTokenError(SCOPE_NOT_GRANTED)
            return "cal-read-token"

    conns = pod_google_connections.PodGoogleConnections(
        token_source=_TokenSource(), owner_user_id="owner-1", account_id=acct_hex
    )
    assert conns.account_id == acct_hex

    with pytest.raises(GoogleConnectionError) as exc_info:
        await conns.calendar_list_access_token(user_id="owner-1")
    assert exc_info.value.reason_code == "calendar_list_permission_required"
    assert calls == [("calendar", "read_calendar_list", acct_hex)]

    service = pod_google_connections.PodCalendarService(
        connections=conns,
        proposals=pod_google_connections.PodCalendarProposalStore(connections=conns),
    )
    degraded = await service.list_calendars(user_id="owner-1", fallback_to_primary=True)
    assert degraded["primary_only_fallback"] is True
    assert degraded["returned_count"] == 1
    assert degraded["calendars"][0]["id"] == "primary"
    assert degraded["calendars"][0]["primary"] is True
    assert "primary Google Calendar" in degraded["note"]


def test_calendar_proposal_surface_preserves_case_sensitive_id_local_ist_and_duration() -> None:
    mixed_id = "gcal_AbCdEf123456_XyZ-7890"
    surface = build_calendar_proposal_surface(
        action="create",
        title="Product Review",
        date_label="Sun, Dec 13",
        time_window="9:20 PM - 9:50 PM",
        duration_label="Event",
        attendees_summary="Jhumma Roy <jhumma@hussh.si>, alex@hussh.si",
        proposal_id=mixed_id,
        time_zone="Asia/Kolkata",
        start_at="2026-12-13T21:20:00Z",
        end_at="2026-12-13T21:50:00Z",
    )
    validated = validate_surface_message(surface)
    comps = {c["id"]: c for c in validated["createSurface"]["components"]}
    assert "subtitle" not in comps["root"]
    assert "time_block_metrics" not in comps
    rows = {row["label"]: row["value"] for row in comps["event_details"]["rows"]}
    assert rows["When"] == "Mon, Dec 14 · 2:50 AM - 3:20 AM IST (30 min)"
    assert rows["Guests"] == "Jhumma Roy, alex@hussh.si"

    actions = {a["label"]: a for a in comps["actions"]["actions"]}
    assert "Add to Calendar" in actions
    assert actions["Add to Calendar"]["intent"] == f"calendar.confirm_proposal:{mixed_id}"
    assert actions["Not now"]["intent"] == f"calendar.dismiss_proposal:{mixed_id}"
    assert validated["createSurface"]["dataModel"]["proposalId"] == mixed_id
    assert validated["createSurface"]["dataModel"]["title"] == "Product Review"
    assert (
        validated["createSurface"]["dataModel"]["when"]
        == "Mon, Dec 14 · 2:50 AM - 3:20 AM IST (30 min)"
    )


def test_calendar_conflict_card_uses_the_tools_label_not_add_to_calendar() -> None:
    """QA 2026-12-18 p6-7: on a conflict One said "Schedule anyway" while the
    card button read "Add to Calendar". The tool's label is the one source."""
    surface = build_calendar_proposal_surface(
        action="create",
        title="Client call",
        date_label="Tue, Aug 11",
        time_window="10:00 AM - 10:30 AM",
        conflict_summary="Overlaps Design review at 10:00 AM.",
        proposal_id="gcal_conflict",
        confirm_label="Schedule anyway",
    )
    comps = {c["id"]: c for c in validate_surface_message(surface)["createSurface"]["components"]}
    labels = [a["label"] for a in comps["actions"]["actions"]]
    assert labels == ["Not now", "Schedule anyway"]

    # A proposal result that renders as a card (no review directive) carries
    # the same label the reply names.
    [rendered] = _enriched_tool_a2ui_surfaces(
        "propose_calendar_event",
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_conflict",
            "confirm_label": "Schedule anyway",
            "plan": {
                "title": "Client call",
                "start_at": "2026-08-11T10:00:00+05:30",
                "end_at": "2026-08-11T10:30:00+05:30",
                "conflict_summary": "Overlaps Design review at 10:00 AM.",
            },
            "message": 'Tap "Schedule anyway" to confirm.',
        },
    )
    rendered_comps = {
        c["id"]: c for c in validate_surface_message(rendered)["createSurface"]["components"]
    }
    assert [a["label"] for a in rendered_comps["actions"]["actions"]] == [
        "Not now",
        "Schedule anyway",
    ]


@pytest.mark.asyncio
async def test_propose_calendar_event_outputs_owner_ist_real_duration_and_aligned_copy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeCalendar:
        async def propose(self, **_kwargs: Any) -> dict[str, Any]:
            return {
                "proposal_id": "gcal_MixedCaseToken_9876543210",
                "expires_at": "2026-12-13T22:00:00Z",
                "plan": {
                    "account_id": "default",
                    "calendar_id": "primary",
                    "title": "Design Sync",
                    "start_at": "2026-12-13T21:20:00Z",
                    "end_at": "2026-12-13T21:50:00Z",
                    "time_zone": "Asia/Kolkata",
                    "attendees": ["jhumma@hussh.si"],
                    "send_updates": True,
                    "conflicts": [],
                },
            }

    monkeypatch.setattr(
        "hushh_mcp.agents.calendar.request_scope.scope_receipt",
        lambda _: {"actions": ["create", "reschedule", "cancel", "respond"], "continuation": False},
    )
    monkeypatch.setattr(
        "hushh_mcp.agents.calendar.request_scope.request_scope",
        AsyncMock(return_value=("create", "reschedule", "cancel", "respond")),
    )
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: _FakeCalendar())
    monkeypatch.setattr(
        "hushh_mcp.services.pod_google_connections.calendar_runs_locally", lambda: False
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: False
    )
    ctx: Any = SimpleNamespace(
        state={
            "hussh:user_id": "owner-1",
            "hussh:conversation_id": "conv-cal-1",
            "hussh:timezone": "Asia/Kolkata",
        }
    )

    result = await calendar_tools.propose_calendar_event(
        ctx,
        title="Design Sync",
        start_at="2026-12-13T21:20:00Z",
        end_at="2026-12-13T21:50:00Z",
        attendees=["jhumma@hussh.si"],
    )
    assert result["status"] == "confirmation_required", result
    assert result["plan"]["date"] == "Mon, Dec 14"
    assert result["plan"]["time_window"] == "2:50 AM - 3:20 AM IST"
    assert result["plan"]["duration"] == "30 min"
    assert result["plan"]["duration_minutes"] == 30
    assert result["directive"]["payload"]["confirmLabel"] == "Add to Calendar"
    assert "Add to Calendar" in result["message"]
    assert "Schedule meeting" not in result["message"]

    # The directive is the one review card; no second A2UI card repeats it (R207-09).
    assert result["directive"]["payload"]["proposalId"] == "gcal_MixedCaseToken_9876543210"
    assert result["directive"]["payload"]["timeWindow"] == "2:50 AM - 3:20 AM IST"
    assert _enriched_tool_a2ui_surfaces("propose_calendar_event", result) == []


@pytest.mark.asyncio
async def test_pod_calendar_service_execute_aligns_multi_account_and_cold_self_heal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    acct_hex = "e" * 32
    cal_cred = _cred(
        "calendar",
        credential_id="55555555-5555-4555-8555-555555555555",
        account_id=acct_hex,
        email="multi@hussh.si",
        scopes=(
            "https://www.googleapis.com/auth/calendar.events",
            "https://www.googleapis.com/auth/calendar.freebusy",
        ),
        account_subject="sub-multi-cal",
    )

    async def _fake_load(_log: Any = None) -> dict[str, creds.ConnectorCredential]:
        creds.set_active_connector_credentials({f"calendar:{acct_hex}": cal_cred})
        return {f"calendar:{acct_hex}": cal_cred}

    monkeypatch.setattr(creds, "load_connector_credentials", _fake_load)
    monkeypatch.setattr(creds, "_LOAD_FAILED", True)

    mixed_proposal_id = "gcal_MultiAcct_CaseSensitive_AbC123"
    stored_plan = {
        "account_id": acct_hex,
        "calendar_id": "primary",
        "title": "Team Sync",
        "start_at": "2026-12-13T21:20:00Z",
        "end_at": "2026-12-13T21:50:00Z",
    }

    class _FakeProposalBackend:
        async def peek(
            self, *, proposal_id: str, owner_id: str, kind: str
        ) -> dict[str, Any] | None:
            assert proposal_id == mixed_proposal_id
            assert owner_id == "owner-1"
            assert kind == "calendar"
            return {
                "action": "create",
                "plan": stored_plan,
                "credential_id": cal_cred.credential_id,
            }

    executed_calls: list[dict[str, Any]] = []

    async def _fake_super_execute(
        self: Any,
        *,
        user_id: str,
        proposal_id: str,
        account_id: str = "default",
        client_review_contract: int | None = None,
        before_create: Any = None,
    ) -> dict[str, Any]:
        executed_calls.append(
            {
                "user_id": user_id,
                "proposal_id": proposal_id,
                "account_id": account_id,
                "conn_account_id": self.connections.account_id,
            }
        )
        return {"status": "executed", "event": {"id": "evt_1"}}

    monkeypatch.setattr(
        pod_google_connections.GoogleCalendarService, "execute", _fake_super_execute
    )

    conns = pod_google_connections.PodGoogleConnections(owner_user_id="owner-1")
    proposals = pod_google_connections.PodCalendarProposalStore(
        store=_FakeProposalBackend(),  # type: ignore[arg-type]
        connections=conns,
    )
    service = pod_google_connections.PodCalendarService(connections=conns, proposals=proposals)

    out = await service.execute(user_id="owner-1", proposal_id=mixed_proposal_id)
    assert out["status"] == "executed"
    assert executed_calls == [
        {
            "user_id": "owner-1",
            "proposal_id": mixed_proposal_id,
            "account_id": acct_hex,
            "conn_account_id": acct_hex,
        }
    ]


@pytest.mark.asyncio
async def test_calendar_free_slots_local_ist_named_conflicts_and_next_day_rollover(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeSlotsService:
        connections = SimpleNamespace(
            read_grant_binding=AsyncMock(
                return_value=("owner-1", "calendar", "cred-1", "sub", "1", "calendar.readonly")
            ),
            has_service_scope=AsyncMock(return_value=True),
        )

        async def find_openings(self, **_kwargs: Any) -> dict[str, Any]:
            return {
                "time_min": "2030-12-13T17:00:00Z",  # Fri Dec 13, 10:30 PM IST
                "time_max": "2030-12-14T06:00:00Z",
                "calendar_ids": ["primary", "team@hussh.si"],
                "coverage_complete": True,
                "coverage_policy": "board_default",
                "openings": [
                    {
                        "start_at": "2030-12-13T21:20:00Z",  # Sat Dec 14, 2:50 AM IST
                        "end_at": "2030-12-13T21:50:00Z",
                        "available_until": "2030-12-14T06:00:00Z",
                    }
                ],
                "suggestion_limit": 3,
                "suggestions_limited": False,
            }

        async def list_events(
            self, *, calendar_id: str = "primary", **_kwargs: Any
        ) -> dict[str, Any]:
            if calendar_id == "primary":
                return {
                    "events": [
                        {
                            "title": "Late Night Sync",
                            "status": "confirmed",
                            "start": {"dateTime": "2030-12-13T17:00:00Z"},
                            "end": {"dateTime": "2030-12-13T21:20:00Z"},
                        }
                    ]
                }
            return {"events": []}

    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: _FakeSlotsService())
    monkeypatch.setattr(
        "hushh_mcp.services.pod_google_connections.calendar_runs_locally", lambda: False
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: False
    )
    ctx: Any = SimpleNamespace(
        state={
            "hussh:user_id": "owner-1",
            "hussh:conversation_id": "conv-slots-1",
            "hussh:timezone": "Asia/Kolkata",
        }
    )

    res = await calendar_tools.calendar_free_slots(
        ctx,
        start_at="2030-12-13T22:30:00+05:30",
        end_at="2030-12-14T11:30:00+05:30",
        duration_minutes=30,
    )
    assert res["status"] == "ok", res
    assert res["openings"][0]["local_date"] == "Sat, Dec 14"
    assert res["openings"][0]["local_window"] == "2:50 AM - 3:20 AM IST"
    assert res["rolls_to_next_day"] is True
    assert "Fri, Dec 13" in res["next_day_note"]
    assert "Sat, Dec 14" in res["next_day_note"]
    assert "IST" in res["next_day_note"]
    assert res["blocking_events"][0]["title"] == "Late Night Sync"
    assert "Late Night Sync" in res["conflicts_summary"]


# ---------------------------------------------------------------------------
# 4. Location Sealed Handle Unwrapping & Canonical Chat Proposal Admission
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_manage_connector_location_unwraps_sealed_turn_location_handle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        connector_chat_tools,
        "_admit_connector_owner",
        AsyncMock(return_value="owner-1"),
    )
    sealed_ref = admit_turn_location(
        {
            "turnLocation": {
                "status": "available",
                "latitude": 12.9716,
                "longitude": 77.5946,
            }
        }
    )
    assert sealed_ref.startswith("one_secret_ref:")
    ctx: Any = SimpleNamespace(
        state={
            "hussh:user_id": "owner-1",
            STATE_TURN_LOCATION: sealed_ref,
        }
    )
    res = await connector_chat_tools.manage_connector("location", ctx, operation="status")
    assert res["status"] == "manage_available", res
    assert res["connected"] is True
    assert res["provider"] == "location"


def test_location_chat_proposal_enabled_across_all_environments_and_canonical_routes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ONE_MAIN_CHAT_LOCATION_ENABLED", raising=False)
    for env in ("dev", "uat", "staging", "prod", "production", ""):
        assert location_chat_proposal.pod_location_chat_enabled(env) is True

    monkeypatch.setenv("ONE_MAIN_CHAT_LOCATION_ENABLED", "false")
    assert location_chat_proposal.pod_location_chat_enabled("prod") is False
    monkeypatch.delenv("ONE_MAIN_CHAT_LOCATION_ENABLED", raising=False)

    for route in ("/", "/one", "/chat", "/one/chat", "/one/chat/thread-42", "/agent", "/one/agent"):
        assert (
            location_chat_proposal.admit_location_chat_review(
                {
                    "locationChatReview": True,
                    "mainChat": True,
                    "screenContext": {"route": {"pathname": route}},
                },
                owner_admitted=True,
                pod_environment="prod",
            )
            is True
        ), f"Expected route {route!r} to be admitted"

    # Dedicated non-chat routes, protocol-relative paths, and non-owner turns remain blocked.
    for blocked in ("/one/location", "/settings", "//evil.example/chat"):
        assert (
            location_chat_proposal.admit_location_chat_review(
                {
                    "locationChatReview": True,
                    "mainChat": True,
                    "screenContext": {"route": {"pathname": blocked}},
                },
                owner_admitted=True,
                pod_environment="prod",
            )
            is False
        ), f"Expected route {blocked!r} to be rejected"

    assert (
        location_chat_proposal.admit_location_chat_review(
            {
                "locationChatReview": True,
                "mainChat": True,
                "screenContext": {"route": {"pathname": "/one/chat"}},
            },
            owner_admitted=False,
            pod_environment="prod",
        )
        is False
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("case", "expected"),
    [
        ("unavailable", "unavailable"),
        ("missing", "connect_required"),
        ("insufficient", "permission_required"),
        ("read", "manage_available"),
        ("expired", "reconnect_required"),
    ],
)
async def test_manage_connector_checks_one_grant_snapshot(monkeypatch, case, expected):
    from unittest.mock import Mock

    monkeypatch.setattr(
        connector_chat_tools, "_admit_connector_owner", AsyncMock(return_value="owner-1")
    )
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: True)
    monkeypatch.setattr("hushh_mcp.one_adk.pod_connector_tools.owner_cloud_agent", lambda: True)
    monkeypatch.setattr(creds, "ensure_loaded", AsyncMock())
    previous = Mock(return_value=_cred("gmail"))
    monkeypatch.setattr(creds, "active_connector_credential", previous)
    grants = Mock(return_value=(_cred("gmail"),))
    if case == "unavailable":
        grants.side_effect = creds.ConnectorCredentialsUnavailable("offline")
    elif case == "missing":
        grants.return_value = ()
    elif case == "insufficient":
        grants.return_value = (_cred("gmail", scopes=()),)
    elif case == "expired":
        grants.return_value = (_cred("gmail", status=creds.STATUS_NEEDS_REAUTH),)
    monkeypatch.setattr(creds, "connector_account_credentials", grants)
    ctx = SimpleNamespace(
        state={"hussh:user_id": "owner-1", "temp:one_execution_surface": "typed_chat"}
    )
    result = await connector_chat_tools.manage_connector("gmail", ctx, operation="status")
    assert result["status"] == expected
    assert "synthetic-refresh-token" not in str(result)
    if case == "read":
        # A readable account is not a read-only one.
        assert "changes is checked when you ask" in result["message"]
    previous.assert_not_called()
    grants.assert_called_once_with("gmail", include_hub_bridge=True)


_CALENDAR = "https://www.googleapis.com/auth/calendar."
_CALENDAR_EDIT = (_CALENDAR + "events", _CALENDAR + "freebusy")
_CALENDAR_READ = (_CALENDAR + "events.readonly", _CALENDAR + "freebusy")


async def _calendar_status(monkeypatch: pytest.MonkeyPatch, *grants: Any) -> dict[str, Any]:
    monkeypatch.setattr(
        connector_chat_tools, "_admit_connector_owner", AsyncMock(return_value="owner-1")
    )
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: True)
    monkeypatch.setattr("hushh_mcp.one_adk.pod_connector_tools.owner_cloud_agent", lambda: True)
    monkeypatch.setattr(creds, "ensure_loaded", AsyncMock())
    monkeypatch.setattr(creds, "connector_account_credentials", lambda *_a, **_k: grants)
    ctx: Any = SimpleNamespace(
        state={"hussh:user_id": "owner-1", "temp:one_execution_surface": "typed_chat"}
    )
    return await connector_chat_tools.manage_connector("calendar", ctx, operation="status")


@pytest.mark.asyncio
async def test_calendar_status_tells_one_when_changes_are_allowed(monkeypatch) -> None:
    """UAT-15: the card said "Reading & changes" while One said read-only."""
    grant = _cred("calendar", scopes=_CALENDAR_EDIT)
    result = await _calendar_status(monkeypatch, grant)

    # The app's card reads the same permission, so the two must agree.
    assert creds.connector_permissions(grant, connector_id="calendar")["accessLevel"] == "manage"
    assert [item["access"] for item in result["accounts"]] == ["read_and_change"]
    assert "create, move or cancel" in result["message"]
    assert "after you confirm" in result["message"]
    assert "read permission" not in result["message"]


@pytest.mark.asyncio
async def test_calendar_status_stays_read_only_without_edit_access(monkeypatch) -> None:
    result = await _calendar_status(monkeypatch, _cred("calendar", scopes=_CALENDAR_READ))

    assert result["status"] == "manage_available"
    assert [item["access"] for item in result["accounts"]] == ["read_only"]
    assert "until you allow Calendar scheduling" in result["message"]
    assert "after you confirm" not in result["message"]


@pytest.mark.asyncio
async def test_calendar_status_names_only_the_accounts_that_allow_changes(monkeypatch) -> None:
    result = await _calendar_status(
        monkeypatch,
        _cred("calendar", email="edit@hussh.si", scopes=_CALENDAR_EDIT),
        _cred("calendar", account_id="a" * 32, email="read@hussh.si", scopes=_CALENDAR_READ),
        _cred(
            "calendar",
            account_id="b" * 32,
            email="expired@hussh.si",
            scopes=_CALENDAR_EDIT,
            status=creds.STATUS_NEEDS_REAUTH,
        ),
    )

    assert [item["access"] for item in result["accounts"]] == [
        "read_and_change",
        "read_only",
        "none",
    ]
    assert "edit@hussh.si" in result["message"]
    assert "read@hussh.si" not in result["message"]
    assert "expired@hussh.si" not in result["message"]
