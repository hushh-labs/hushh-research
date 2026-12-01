from __future__ import annotations

import base64
from email import message_from_bytes
from email.policy import default as email_default_policy
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import account
from hushh_mcp.services import signup_welcome_email_service as welcome_service
from hushh_mcp.services.signup_welcome_email_service import (
    SOCIAL_LINKS,
    SignupWelcomeEmailService,
    build_welcome_unsubscribe_token,
    resolve_verified_welcome_recipient,
    verify_welcome_unsubscribe_token,
)


def _build_test_app() -> FastAPI:
    app = FastAPI()
    app.include_router(account.router)
    return app


def test_welcome_email_message_renders_ui_html_social_links_and_one_domain_footer() -> None:
    service = SignupWelcomeEmailService(
        token_provider=SimpleNamespace(_get=lambda: "fake-oauth-token")
    )
    msg = service.build_message(
        to_email="teammate@hushh.ai",
        user_id="uid-teammate-1",
        display_name="Neelesh Damria",
        lane="production",
    )

    assert msg["From"] == "Hussh One <one@hushh.ai>"
    assert msg["Reply-To"] == "one@hushh.ai"
    assert msg["To"] == "teammate@hushh.ai"
    assert msg["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    assert msg["List-Unsubscribe"].startswith("<https://one.hussh.ai/email/unsubscribe/welcome.")
    assert "metrics.hussh" not in msg["List-Unsubscribe"]

    parsed = message_from_bytes(msg.as_bytes(), policy=email_default_policy)
    parts = {
        part.get_content_type(): part.get_content()
        for part in parsed.walk()
        if not part.is_multipart()
    }
    assert "text/plain" in parts
    assert "text/html" in parts

    plain_body = parts["text/plain"]
    html_body = parts["text/html"]

    assert "Welcome to Hussh One, Neelesh!" in plain_body
    assert "Welcome to Hussh One, Neelesh." in html_body
    assert "https://one.hussh.ai/one/profile/account#email-updates" in html_body
    assert "https://one.hussh.ai/email/unsubscribe/welcome." in html_body

    for _name, _cta, url in SOCIAL_LINKS:
        assert url in plain_body
        assert url in html_body


def test_welcome_email_uat_origin_uses_uat_one_domain_and_verifies_token(monkeypatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "uat")
    service = SignupWelcomeEmailService(
        token_provider=SimpleNamespace(_get=lambda: "fake-oauth-token")
    )
    msg = service.build_message(
        to_email="qa.tester@gmail.com",
        user_id="uid-uat-tester-42",
        display_name="QA Tester",
        lane="uat",
    )
    assert msg["List-Unsubscribe"].startswith(
        "<https://uat.one.hussh.ai/email/unsubscribe/welcome."
    )
    token = build_welcome_unsubscribe_token("uid-uat-tester-42", lane="uat")
    owner_hash = verify_welcome_unsubscribe_token(token, lane="uat")
    assert len(owner_hash) == 64
    with pytest.raises(ValueError):
        verify_welcome_unsubscribe_token(token, lane="production")


def test_resolve_verified_welcome_recipient_supports_ios_apple_relay_and_hushh_team() -> None:
    # iOS Sign in with Apple Hide My Email often leaves top-level email empty
    ios_apple_user = SimpleNamespace(
        email="",
        email_verified=False,
        display_name="iOS Member",
        provider_data=[
            SimpleNamespace(
                provider_id="apple.com",
                email="relay123@privaterelay.appleid.com",
            )
        ],
    )
    email, name = resolve_verified_welcome_recipient(ios_apple_user)
    assert email == "relay123@privaterelay.appleid.com"
    assert name == "iOS Member"

    # Teammate / internal @hushh.ai email is never excluded
    team_user = SimpleNamespace(
        email="member@hushh.ai",
        email_verified=True,
        display_name="Hussh Teammate",
        provider_data=[],
    )
    team_email, team_name = resolve_verified_welcome_recipient(team_user)
    assert team_email == "member@hushh.ai"
    assert team_name == "Hussh Teammate"

    # Unverified password-only email is still rejected
    unverified_user = SimpleNamespace(
        email="unverified@example.com",
        email_verified=False,
        display_name="Unverified",
        provider_data=[SimpleNamespace(provider_id="password", email="unverified@example.com")],
    )
    assert resolve_verified_welcome_recipient(unverified_user) == (None, None)


def test_account_welcome_route_sends_rich_one_email_via_gmail_and_marks_claim(monkeypatch) -> None:
    from firebase_admin import auth as firebase_auth

    async def admitted_mutation(owner_id, *, operation, **_):
        return account.account_firebase_mutations.FirebaseMutationResult(
            operation(owner_id), settled=True
        )

    monkeypatch.setattr(account.account_firebase_mutations, "run", admitted_mutation)
    claims: dict[str, int] = {}
    user = SimpleNamespace(
        user_metadata=SimpleNamespace(
            creation_timestamp=1_000_000,
            last_sign_in_timestamp=1_000_000 + 300_000,  # 5 minutes after creation
        ),
        custom_claims=claims,
        email_verified=False,
        email="",
        display_name="Android User",
        provider_data=[SimpleNamespace(provider_id="google.com", email="teammate@hushh.ai")],
    )
    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: object())
    monkeypatch.setattr(firebase_auth, "get_user", lambda *_args, **_kwargs: user)
    monkeypatch.setattr(
        account.account_firebase_mutations,
        "set_welcome_claims",
        lambda _app, _uid, value: claims.update(value),
    )

    dispatched: list[tuple[str, dict, dict]] = []

    def fake_post(url: str, *, json: dict, headers: dict, timeout: int):
        dispatched.append((url, json, headers))
        return SimpleNamespace(status_code=200, json=lambda: {"id": "gmail-msg-123"})

    monkeypatch.setattr(welcome_service.requests, "post", fake_post)
    monkeypatch.setattr(
        welcome_service,
        "get_signup_welcome_email_service",
        lambda: SignupWelcomeEmailService(
            token_provider=SimpleNamespace(_get=lambda: "one-delegated-token")
        ),
    )

    app = _build_test_app()
    app.dependency_overrides[account.require_firebase_auth] = lambda: "uid-android-1"
    client = TestClient(app)

    first = client.post("/api/account/welcome")
    second = client.post("/api/account/welcome")

    assert first.status_code == 200 and first.json() == {
        "status": "sent",
        "kind": "welcome",
    }
    assert second.status_code == 200 and second.json()["status"] == "skipped"
    assert len(dispatched) == 1
    assert dispatched[0][2]["Authorization"] == "Bearer one-delegated-token"

    raw_bytes = base64.urlsafe_b64decode(dispatched[0][1]["raw"] + "===")
    sent_mime = message_from_bytes(raw_bytes)
    assert sent_mime["From"] == "Hussh One <one@hushh.ai>"
    assert sent_mime["To"] == "teammate@hushh.ai"

    # Also verify /api/account/welcome/unsubscribe endpoint
    token = build_welcome_unsubscribe_token("uid-android-1")
    unsub_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="List-Unsubscribe=One-Click",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert unsub_res.status_code == 200
    assert unsub_res.json() == {"unsubscribed": True}

    bad_res = client.post("/api/account/welcome/unsubscribe?token=invalid")
    assert bad_res.status_code == 400
