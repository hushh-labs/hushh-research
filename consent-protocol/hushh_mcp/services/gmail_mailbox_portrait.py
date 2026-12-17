"""The Shared Gmail mailbox owner's portrait, scoped to the current connection."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from typing import Any

import httpx
from typing_extensions import TypedDict

from hushh_mcp.services.gmail_receipts_service import (
    _GMAIL_READONLY_SCOPE,
    _GOOGLE_USERINFO_URL,
    GmailApiError,
    GmailReceiptsService,
)
from hushh_mcp.services.google_calendar_profile_photo import _google_picture_url


class MailboxPortrait(TypedDict):
    account: str
    address: str
    name: str | None
    photo_url: str | None


def _address(value: object) -> str:
    return value.strip().lower() if isinstance(value, str) else ""


def _has_existing_profile_grant(row: dict[str, Any], account: str) -> bool:
    scopes = GmailReceiptsService._granted_scopes(row)
    return bool(
        row.get("status") == "connected"
        and row.get("revoked") is False
        and row.get("google_sub") == account
        and _address(row.get("google_email"))
        and row.get("followup_read_generation")
        and _GMAIL_READONLY_SCOPE in scopes
        and scopes.intersection({"profile", "https://www.googleapis.com/auth/userinfo.profile"})
    )


def _portrait(profile: dict[str, Any]) -> dict[str, str | None]:
    name = profile.get("name")
    return {
        "name": name.strip()[:256] or None if isinstance(name, str) else None,
        "photo_url": _google_picture_url(profile.get("picture")),
    }


def _result(row: dict[str, Any]) -> MailboxPortrait:
    profile = row.get("mailbox_portrait")
    if not isinstance(profile, dict):
        profile = {}
    return {
        "account": row["google_sub"],
        "address": _address(row["google_email"]),
        "name": profile.get("name"),
        "photo_url": _google_picture_url(profile.get("photo_url")),
    }


async def get_mailbox_portrait(
    gmail: GmailReceiptsService, *, user_id: str, expected_account: str
) -> MailboxPortrait | None:
    """Refresh lazily through a separate UI request, never through the Mail board read."""
    await gmail._require_hub_content(user_id, "gmail_mailbox_portrait")
    row = await asyncio.to_thread(gmail._fetch_connection_row, user_id=user_id)
    if (
        not row
        or "mailbox_portrait_refresh_after" not in row
        or not _has_existing_profile_grant(row, expected_account)
    ):
        return None
    refresh_after = row.get("mailbox_portrait_refresh_after")
    if isinstance(refresh_after, datetime) and refresh_after > datetime.now(UTC):
        return _result(row)

    generation = row["followup_read_generation"]
    address = _address(row["google_email"])
    profile_verified = False
    payload = "null"
    try:
        token, token_row = await gmail._ensure_access_token(user_id=user_id)
        if (
            not _has_existing_profile_grant(token_row, expected_account)
            or token_row["followup_read_generation"] != generation
            or _address(token_row["google_email"]) != address
        ):
            return None
        async with asyncio.timeout(5):
            profile = await gmail._http_get_json(_GOOGLE_USERINFO_URL, token=token)
        profile_verified = (
            profile.get("sub") == expected_account
            and profile.get("email_verified") is True
            and _address(profile.get("email")) == address
        )
        if profile_verified:
            payload = json.dumps(_portrait(profile))
    except (GmailApiError, httpx.RequestError, TimeoutError):
        # Missing authority or an unavailable provider renders initials until retry.
        pass

    await gmail._require_hub_content(user_id, "gmail_mailbox_portrait")
    updated = await gmail._execute_raw_async(
        """
        UPDATE kai_gmail_connections
        SET mailbox_portrait = CAST(:portrait AS jsonb),
            mailbox_portrait_refresh_after = NOW() + CASE
                WHEN :profile_verified THEN INTERVAL '1 day'
                ELSE INTERVAL '5 minutes'
            END
        WHERE user_id = :user_id AND status = 'connected' AND revoked = FALSE
          AND google_sub = :account AND LOWER(TRIM(google_email)) = :address
          AND followup_read_generation = CAST(:generation AS uuid)
          AND mailbox_portrait_refresh_after IS NOT DISTINCT FROM CAST(:previous AS timestamptz)
        RETURNING google_sub, google_email, mailbox_portrait
        """,
        {
            "user_id": user_id,
            "account": expected_account,
            "address": address,
            "generation": generation,
            "previous": refresh_after,
            "portrait": payload,
            "profile_verified": profile_verified,
        },
    )
    if updated.data:
        return _result(updated.data[0])
    # A concurrent request may have populated the cache. A reconnect may have
    # won instead, in which case the original request must not return its photo.
    current = await asyncio.to_thread(gmail._fetch_connection_row, user_id=user_id)
    if (
        current
        and _has_existing_profile_grant(current, expected_account)
        and current["followup_read_generation"] == generation
        and _address(current["google_email"]) == address
    ):
        return _result(current)
    return None
