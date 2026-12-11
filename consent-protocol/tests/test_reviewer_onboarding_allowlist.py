"""Security-boundary tests for backend-driven reviewer/audit onboarding allowlist."""

from __future__ import annotations

import json
import time
from types import SimpleNamespace

import pytest

from hushh_mcp.services.actor_identity_service import ActorIdentityService
from hushh_mcp.services.reviewer_onboarding_allowlist import (
    CONFIG_ENV,
    ENABLED_ENV,
    resolve_allowlisted_reviewer_phone,
)


def _google_user(
    *,
    email: str = "hussh.oauth.fresh@gmail.com",
    email_verified: bool = True,
    disabled: bool = False,
    provider_id: str = "google.com",
    phone_number: str | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        display_name="Reviewer A",
        email=email,
        email_verified=email_verified,
        disabled=disabled,
        phone_number=phone_number,
        photo_url=None,
        provider_data=[SimpleNamespace(provider_id=provider_id, email=email)],
    )


def _valid_payload(*, now: int | None = None, **overrides) -> str:
    ts = int(time.time()) if now is None else now
    body = {
        "enabled": True,
        "expires_at": ts + 30 * 86400,
        "entries": {
            "hussh.oauth.fresh@gmail.com": "+12025550181",
            "hussh.oauth.second@gmail.com": "+12025550182",
        },
    }
    body.update(overrides)
    return json.dumps(body)


def test_allowlisted_verified_google_reviewer_resolves_synthetic_phone(monkeypatch):
    now = 1_800_000_000
    monkeypatch.setenv(CONFIG_ENV, _valid_payload(now=now))
    monkeypatch.delenv(ENABLED_ENV, raising=False)

    assert (
        resolve_allowlisted_reviewer_phone(
            _google_user(email="HUSSH.OAUTH.FRESH@GMAIL.COM"), now=now
        )
        == "+12025550181"
    )
    # Normal non-allowlisted user must never match.
    assert (
        resolve_allowlisted_reviewer_phone(_google_user(email="normal@gmail.com"), now=now) is None
    )


@pytest.mark.parametrize(
    "case,user_kwargs,payload_overrides,env_enabled",
    [
        ("unverified_email", {"email_verified": False}, {}, None),
        ("disabled_user", {"disabled": True}, {}, None),
        ("non_google_provider", {"provider_id": "password"}, {}, None),
        ("kill_switch_off", {}, {}, "false"),
        ("payload_disabled", {}, {"enabled": False}, None),
        ("expired_ttl", {}, {"expires_at": 1_799_999_999}, None),
        ("ttl_exceeds_90_days", {}, {"expires_at": 1_800_000_000 + 91 * 86400}, None),
        (
            "non_synthetic_phone_rejected",
            {},
            {"entries": {"hussh.oauth.fresh@gmail.com": "+14155551234"}},
            None,
        ),
        (
            "wildcard_email_rejected",
            {},
            {"entries": {"*@gmail.com": "+12025550181"}},
            None,
        ),
        (
            "duplicate_synthetic_phone_rejected",
            {},
            {
                "entries": {
                    "hussh.oauth.fresh@gmail.com": "+12025550181",
                    "hussh.oauth.second@gmail.com": "+12025550181",
                }
            },
            None,
        ),
    ],
)
def test_reviewer_allowlist_fails_closed_on_invalid_or_untrusted_inputs(
    monkeypatch, case, user_kwargs, payload_overrides, env_enabled
):
    now = 1_800_000_000
    monkeypatch.setenv(CONFIG_ENV, _valid_payload(now=now, **payload_overrides))
    if env_enabled is None:
        monkeypatch.delenv(ENABLED_ENV, raising=False)
    else:
        monkeypatch.setenv(ENABLED_ENV, env_enabled)

    assert resolve_allowlisted_reviewer_phone(_google_user(**user_kwargs), now=now) is None, (
        f"Expected fail-closed refusal for {case}"
    )


async def test_actor_identity_sync_claims_synthetic_phone_for_allowlisted_reviewer(
    monkeypatch,
):
    now = int(time.time())
    monkeypatch.setenv(CONFIG_ENV, _valid_payload(now=now))
    monkeypatch.delenv(ENABLED_ENV, raising=False)

    service = ActorIdentityService()
    claimed_calls: list[dict] = []

    async def fake_upsert(**kwargs):
        return {
            "user_id": kwargs["user_id"],
            "email": kwargs["email"],
            "phone_number": None,
            "phone_verified": False,
        }

    async def fake_claim(*, user_id: str, phone_number: str, source: str, transfer=None):
        claimed_calls.append({"user_id": user_id, "phone_number": phone_number, "source": source})
        return {
            "user_id": user_id,
            "phone_number": phone_number,
            "phone_verified": True,
        }

    monkeypatch.setattr(service, "upsert_identity", fake_upsert)
    monkeypatch.setattr(service, "claim_verified_phone", fake_claim)

    reviewer_row = await service._upsert_firebase_user_record(
        "uid-reviewer-a", _google_user(), require_success=True
    )
    assert reviewer_row is not None
    assert reviewer_row["phone_verified"] is True
    assert reviewer_row["phone_number"] == "+12025550181"
    assert claimed_calls == [
        {
            "user_id": "uid-reviewer-a",
            "phone_number": "+12025550181",
            "source": "reviewer_allowlist_claim",
        }
    ]

    # Negative control: normal user must NOT trigger allowlist claim.
    claimed_calls.clear()
    normal_row = await service._upsert_firebase_user_record(
        "uid-normal", _google_user(email="regular.user@gmail.com"), require_success=True
    )
    assert normal_row is not None
    assert normal_row["phone_verified"] is False
    assert claimed_calls == []
