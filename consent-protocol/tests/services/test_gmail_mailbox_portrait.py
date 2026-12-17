from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from hushh_mcp.services.gmail_mailbox_portrait import get_mailbox_portrait
from hushh_mcp.services.gmail_receipts_service import GmailApiError

OWNER = "fixture-owner"
CREDENTIAL = "fixture-token"  # noqa: S105 - synthetic test token
ACCOUNT = "fixture-google-sub"
ADDRESS = "receiver@example.test"
PHOTO = "https://lh3.googleusercontent.com/a-/fixture"


@pytest.fixture
def gmail():
    row = {
        "status": "connected",
        "revoked": False,
        "google_sub": ACCOUNT,
        "google_email": ADDRESS,
        "scope_csv": "openid email profile https://www.googleapis.com/auth/gmail.readonly",
        "followup_read_generation": "fixture-generation",
        "mailbox_portrait": None,
        "mailbox_portrait_refresh_after": None,
    }
    return SimpleNamespace(
        row=row,
        _require_hub_content=AsyncMock(),
        _fetch_connection_row=Mock(return_value=row),
        _ensure_access_token=AsyncMock(return_value=(CREDENTIAL, row)),
        _http_get_json=AsyncMock(
            return_value={
                "sub": ACCOUNT,
                "email": ADDRESS.upper(),
                "email_verified": True,
                "name": "Receiver Example",
                "picture": PHOTO,
            }
        ),
        _execute_raw_async=AsyncMock(
            return_value=SimpleNamespace(
                data=[{**row, "mailbox_portrait": {"name": "Receiver Example", "photo_url": PHOTO}}]
            )
        ),
    )


@pytest.mark.asyncio
async def test_cold_cache_resolves_with_the_existing_grant_and_writes_to_the_exact_mailbox(gmail):
    result = await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT)

    assert result == {
        "account": ACCOUNT,
        "address": ADDRESS,
        "name": "Receiver Example",
        "photo_url": PHOTO,
    }
    gmail._ensure_access_token.assert_awaited_once_with(user_id=OWNER)
    gmail._http_get_json.assert_awaited_once_with(
        "https://openidconnect.googleapis.com/v1/userinfo", token=CREDENTIAL
    )
    sql, params = gmail._execute_raw_async.await_args.args
    assert params["user_id"] == OWNER
    assert params["account"] == ACCOUNT
    assert params["generation"] == gmail.row["followup_read_generation"]
    assert "followup_read_generation = CAST(:generation AS uuid)" in sql
    assert PHOTO in params["portrait"]


@pytest.mark.asyncio
@pytest.mark.parametrize("cached", [None, PHOTO])
async def test_cache_hit_including_no_photo_never_refreshes_credentials_or_calls_google(
    gmail, cached
):
    gmail.row.update(
        mailbox_portrait={"name": "Receiver Example", "photo_url": cached},
        mailbox_portrait_refresh_after=datetime.now(UTC) + timedelta(days=1),
    )

    result = await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT)

    assert result["photo_url"] == cached
    gmail._ensure_access_token.assert_not_awaited()
    gmail._http_get_json.assert_not_awaited()
    gmail._execute_raw_async.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        {"status": "disconnected"},
        {"revoked": True},
        {"google_sub": "different-google-account"},
        {"scope_csv": "openid email https://www.googleapis.com/auth/gmail.readonly"},
    ],
)
async def test_missing_or_wrong_grant_stays_on_initials_without_contacting_google(gmail, change):
    gmail.row.update(change)
    assert await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT) is None
    gmail._ensure_access_token.assert_not_awaited()
    gmail._http_get_json.assert_not_awaited()


@pytest.mark.asyncio
async def test_reconnect_during_provider_lookup_discards_the_stale_photo(gmail):
    gmail._execute_raw_async.return_value = SimpleNamespace(data=[])
    gmail._fetch_connection_row.side_effect = [
        gmail.row,
        {**gmail.row, "followup_read_generation": "replacement"},
    ]

    assert await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT) is None


@pytest.mark.asyncio
async def test_unavailable_google_clears_the_old_photo_and_enables_an_earlier_retry(gmail):
    gmail._http_get_json.side_effect = GmailApiError("provider unavailable", status_code=503)
    gmail._execute_raw_async.return_value = SimpleNamespace(data=[gmail.row])

    result = await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT)

    assert result["photo_url"] is None
    params = gmail._execute_raw_async.await_args.args[1]
    assert params["portrait"] == "null"
    assert params["profile_verified"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changes",
    [
        {"sub": "different-google-account"},
        {"email": "different@example.test"},
        {"email_verified": False},
    ],
)
async def test_mismatched_userinfo_is_negative_cached_without_storing_a_photo(gmail, changes):
    gmail._http_get_json.return_value.update(changes)
    gmail._execute_raw_async.return_value = SimpleNamespace(data=[gmail.row])

    assert (await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT))[
        "photo_url"
    ] is None
    assert gmail._execute_raw_async.await_args.args[1]["portrait"] == "null"


@pytest.mark.asyncio
async def test_untrusted_image_source_never_reaches_the_mailbox_cache(gmail):
    gmail._http_get_json.return_value["picture"] = "https://example.test/a/untrusted"

    await get_mailbox_portrait(gmail, user_id=OWNER, expected_account=ACCOUNT)

    assert '"photo_url": null' in gmail._execute_raw_async.await_args.args[1]["portrait"]
