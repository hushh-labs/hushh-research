"""The primary account's Mail grant is recorded from a Calendar consent, and nothing more."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from hushh_mcp.services.calendar_mail_adoption import (
    adopt_primary_mail_grant,
    mail_scopes_missing,
)
from hushh_mcp.services.google_calendar_authorization import (
    CALENDAR_MAIL_READ_SCOPE,
    CALENDAR_MAIL_SEND_SCOPE,
    mail_grant,
)

CALENDAR = "https://www.googleapis.com/auth/calendar.events"
REQUESTED = (CALENDAR, CALENDAR_MAIL_READ_SCOPE, CALENDAR_MAIL_SEND_SCOPE)


def _gmail(existing=None, *, configured=True, written=True):
    gmail = Mock()
    gmail.is_configured.return_value = configured
    gmail._fetch_connection_row.return_value = existing
    gmail._derive_connection_state.side_effect = lambda row: (
        "connected" if row and row.get("status") == "connected" and not row.get("revoked") else "x"
    )
    gmail._granted_scopes.side_effect = lambda row: set((row or {}).get("scope_csv", "").split())
    gmail._encrypt_token.return_value = {"ciphertext": "c", "iv": "i", "tag": "t"}
    gmail._publish_connection = AsyncMock(
        return_value=SimpleNamespace(data=[{"user_id": "o"}] if written else [])
    )
    return gmail


async def _adopt(
    gmail, *, scope=" ".join(REQUESTED), refresh="r", same_client=True, subject="sub-a"
):
    token = {"access_token": "a", "refresh_token": refresh, "scope": scope, "expires_in": 3600}
    return await adopt_primary_mail_grant(
        gmail,
        user_id="o",
        subject=subject,
        email="A@Example.com",
        token=token,
        mail=mail_grant(REQUESTED, scope),
        same_client=same_client,
        oauth_started_at=datetime(2026, 11, 3, tzinfo=UTC),
    )


@pytest.mark.asyncio
async def test_records_a_connected_mail_grant_without_any_background_work():
    gmail = _gmail()
    assert await _adopt(gmail) == "granted"
    sql, params = gmail._publish_connection.await_args.args
    # Consent records a grant; receipt sync, watch and bootstrap stay off.
    assert "FALSE, :send_enabled, FALSE, 'not_configured', 'idle'" in sql
    assert params["send_enabled"] is True and params["google_email"] == "a@example.com"
    gmail.queue_sync.assert_not_called()


@pytest.mark.asyncio
async def test_declined_mail_writes_nothing():
    gmail = _gmail()
    assert await _adopt(gmail, scope=CALENDAR) == "declined"
    gmail._publish_connection.assert_not_awaited()


@pytest.mark.asyncio
async def test_another_accounts_mailbox_is_never_replaced():
    existing = {
        "status": "connected",
        "google_sub": "sub-other",
        "scope_csv": CALENDAR_MAIL_READ_SCOPE,
    }
    gmail = _gmail(existing)
    assert await _adopt(gmail) == "unavailable"
    gmail._publish_connection.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_valid_existing_grant_is_reused_without_a_write():
    existing = {
        "status": "connected",
        "google_sub": "sub-a",
        "scope_csv": f"{CALENDAR_MAIL_READ_SCOPE} {CALENDAR_MAIL_SEND_SCOPE}",
    }
    gmail = _gmail(existing)
    assert await _adopt(gmail) == "granted"
    gmail._publish_connection.assert_not_awaited()


@pytest.mark.asyncio
async def test_existing_mail_permissions_are_never_narrowed():
    kept = "https://www.googleapis.com/auth/gmail.compose"
    existing = {
        "status": "connected",
        "google_sub": "sub-a",
        "scope_csv": f"{CALENDAR_MAIL_READ_SCOPE} {kept}",
    }
    gmail = _gmail(existing)
    assert await _adopt(gmail) == "unavailable"
    gmail._publish_connection.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["client", "unconfigured", "no_refresh", "refused", "error"])
async def test_every_other_refusal_leaves_calendar_connected_and_mail_unavailable(case):
    gmail = _gmail(configured=case != "unconfigured", written=case != "refused")
    if case == "error":
        gmail._publish_connection.side_effect = RuntimeError("db detail with secrets")
    outcome = await _adopt(
        gmail, same_client=case != "client", refresh="" if case == "no_refresh" else "r"
    )
    assert outcome == "unavailable"


_EVERYTHING = (CALENDAR_MAIL_READ_SCOPE, CALENDAR_MAIL_SEND_SCOPE)
_FULL = f"{CALENDAR_MAIL_READ_SCOPE} {CALENDAR_MAIL_SEND_SCOPE}"


def _missing(existing, **overrides):
    options = {"user_id": "o", "subject": "sub-a", "email": "a@example.com", "same_client": True}
    return mail_scopes_missing(_gmail(existing), **{**options, **overrides})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "existing,overrides,missing",
    [
        ({"status": "connected", "google_sub": "sub-a", "scope_csv": _FULL}, {}, ()),
        # Read-only Mail: only the send permission is requested.
        (
            {"status": "connected", "google_sub": "sub-a", "scope_csv": CALENDAR_MAIL_READ_SCOPE},
            {},
            (CALENDAR_MAIL_SEND_SCOPE,),
        ),
        (
            {"status": "connected", "google_sub": "sub-a", "scope_csv": CALENDAR_MAIL_SEND_SCOPE},
            {},
            (CALENDAR_MAIL_READ_SCOPE,),
        ),
        # The address stands in only when no verified subject is known on either side.
        (
            {"status": "connected", "google_email": "A@Example.com", "scope_csv": _FULL},
            {"subject": ""},
            (),
        ),
        # Another account, an expired grant, no Mail, another OAuth client or an unknown
        # identity hold nothing reusable, so every Mail scope is still requested.
        ({"status": "connected", "google_sub": "sub-b", "scope_csv": _FULL}, {}, _EVERYTHING),
        (
            {"status": "connected", "google_email": "b@example.com", "scope_csv": _FULL},
            {"subject": ""},
            _EVERYTHING,
        ),
        (
            {"status": "connected", "revoked": True, "google_sub": "sub-a", "scope_csv": _FULL},
            {},
            _EVERYTHING,
        ),
        (None, {}, _EVERYTHING),
        (
            {"status": "connected", "google_sub": "sub-a", "scope_csv": _FULL},
            {"same_client": False},
            _EVERYTHING,
        ),
        (
            {"status": "connected", "google_sub": "sub-a", "scope_csv": _FULL},
            {"subject": "", "email": ""},
            _EVERYTHING,
        ),
    ],
    ids=[
        "holds-both",
        "needs-send",
        "needs-read",
        "same-email",
        "other-sub",
        "other-email",
        "revoked",
        "none",
        "other-client",
        "unknown-identity",
    ],
)
async def test_calendar_asks_only_for_the_mail_scopes_this_identity_lacks(
    existing, overrides, missing
):
    assert await _missing(existing, **overrides) == missing


def _consent_service(monkeypatch, *, primary, mail_row, client="client"):
    from hushh_mcp.services import gmail_receipts_service
    from hushh_mcp.services.google_connection_service import GoogleConnectionService

    gmail = _gmail(mail_row)
    gmail._oauth_client_id.return_value = client
    monkeypatch.setattr(gmail_receipts_service, "get_gmail_receipts_service", lambda: gmail)
    service = GoogleConnectionService(db=object())
    monkeypatch.setattr(service, "_client_id", lambda: "client")
    service._connection = AsyncMock(return_value=primary)
    return service


async def _mail_scopes(service, **overrides):
    options = {
        "user_id": "o",
        "service": "calendar",
        "calendar_additional": False,
        "login_hint": None,
        "include_mail_access": True,
    }
    return await service._calendar_mail_scopes(**{**options, **overrides})


@pytest.mark.asyncio
async def test_calendar_consent_requests_only_what_mail_does_not_already_hold(monkeypatch):
    primary = {
        "status": "connected",
        "provider_subject": "sub-a",
        "provider_email": "a@example.com",
    }
    held = {"status": "connected", "google_sub": "sub-a", "scope_csv": _FULL}
    read_only = {**held, "scope_csv": CALENDAR_MAIL_READ_SCOPE}
    assert await _mail_scopes(_consent_service(monkeypatch, primary=primary, mail_row=held)) == ()
    assert await _mail_scopes(
        _consent_service(monkeypatch, primary=primary, mail_row=read_only)
    ) == (CALENDAR_MAIL_SEND_SCOPE,)
    # Another account on Calendar, a revoked grant, another OAuth client, or an account added
    # beside the primary one ask for everything; a consent that never asked for Mail adds none.
    other = {**primary, "provider_subject": "sub-b"}
    assert (
        await _mail_scopes(_consent_service(monkeypatch, primary=other, mail_row=held))
        == _EVERYTHING
    )
    revoked = {**held, "revoked": True}
    assert (
        await _mail_scopes(_consent_service(monkeypatch, primary=primary, mail_row=revoked))
        == _EVERYTHING
    )
    foreign = _consent_service(monkeypatch, primary=primary, mail_row=held, client="other-client")
    assert await _mail_scopes(foreign) == _EVERYTHING
    added = _consent_service(monkeypatch, primary=primary, mail_row=held)
    assert await _mail_scopes(added, calendar_additional=True) == _EVERYTHING
    assert await _mail_scopes(added, include_mail_access=False) == ()


@pytest.mark.asyncio
async def test_a_failed_reuse_probe_never_blocks_the_calendar_consent(monkeypatch):
    service = _consent_service(monkeypatch, primary=None, mail_row=None)
    service._connection = AsyncMock(side_effect=RuntimeError("database unavailable"))
    assert await _mail_scopes(service) == _EVERYTHING


def test_a_send_only_request_is_adopted_onto_the_read_grant_google_returns():
    from hushh_mcp.services.google_calendar_authorization import optional_scopes

    narrowed = optional_scopes(
        include_meeting_files=False,
        include_mail_access=True,
        mail_scopes=(CALENDAR_MAIL_SEND_SCOPE,),
    )
    assert narrowed == (CALENDAR_MAIL_SEND_SCOPE,)
    # include_granted_scopes returns the earlier read grant alongside the new send grant.
    grant = mail_grant(narrowed, _FULL)
    assert grant.requested and grant.read and grant.send
    assert mail_grant(narrowed, CALENDAR_MAIL_SEND_SCOPE).read is False
