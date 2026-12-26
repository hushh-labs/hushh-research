from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timezone
from email import message_from_bytes
from email.policy import default as email_default_policy
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import account
from hushh_mcp.services import attempt_email
from hushh_mcp.services import signup_welcome_email_service as welcome_service
from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
from hushh_mcp.services.signup_welcome_email_service import (
    SOCIAL_LINKS,
    WELCOME_SECRET_ENV,
    SignupWelcomeEmailService,
    build_welcome_unsubscribe_token,
    deliver_first_account_welcome,
    resolve_verified_welcome_recipient,
    verify_welcome_unsubscribe_token,
)

ROOT = Path(__file__).resolve().parents[2]
VALID_WELCOME_SECRET = "w" * 48
OTHER_SECRET = "z" * 48


def _configure_lane_authority(
    monkeypatch: pytest.MonkeyPatch,
    *,
    lane: str = "uat",
    secret: str = VALID_WELCOME_SECRET,
) -> None:
    project = "hushh-pda" if lane == "production" else f"hushh-pda-{lane}"
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: lane)
    monkeypatch.setenv("ENVIRONMENT", lane)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", project)
    monkeypatch.setenv(WELCOME_SECRET_ENV, secret)
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "live")
    monkeypatch.delenv("SUPPORT_EMAIL_TEST_TO", raising=False)


def _build_test_app() -> FastAPI:
    app = FastAPI()
    app.include_router(account.router)
    return app


def test_welcome_secret_authority_fails_closed_and_enforces_key_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Missing secret fails closed (never falls back to static constant or SA private key)
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "uat")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.delenv(WELCOME_SECRET_ENV, raising=False)
    monkeypatch.setenv(
        "GOOGLE_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----"
    )
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)

    # 2. Short secret (<32 chars) fails closed
    monkeypatch.setenv(WELCOME_SECRET_ENV, "short-secret")
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)

    # 3. Project mismatch fails closed
    monkeypatch.setenv(WELCOME_SECRET_ENV, VALID_WELCOME_SECRET)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda")
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)

    # 4. Reusing ONE_PLG_ATTEMPT_EMAIL_SECRET or ONE_PLG_SUBSCRIPTION_SECRET fails closed
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv("ONE_PLG_ATTEMPT_EMAIL_SECRET", VALID_WELCOME_SECRET)
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)
    with pytest.raises(PermissionError):
        attempt_email.worker_authority()

    monkeypatch.setenv("ONE_PLG_ATTEMPT_EMAIL_SECRET", OTHER_SECRET)
    lane, resolved = attempt_email.worker_authority()
    assert lane == "uat" and resolved == OTHER_SECRET


def test_welcome_email_message_renders_one_brand_mark_social_links_and_one_domain_footer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane_authority(monkeypatch, lane="production")
    service = SignupWelcomeEmailService(
        token_provider=SimpleNamespace(_get=lambda: "fake-oauth-token")
    )
    msg_a = service.build_message(
        to_email="teammate@hushh.ai",
        user_id="acct_0123456789abcdef0123456789abcdef",
        display_name="Neelesh Damria",
        issued_at=1_700_000_000,
        variant="welcome_option_a",
    )

    assert msg_a["From"] == "hussh One <one@hushh.ai>"
    assert msg_a["Reply-To"] == "one@hushh.ai"
    assert msg_a["To"] == "teammate@hushh.ai"
    assert msg_a["Subject"] == "Welcome to One. We're glad you're here."
    assert msg_a["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    assert msg_a["List-Unsubscribe"].startswith("<https://one.hussh.ai/email/unsubscribe/welcome.")
    assert "metrics.hussh" not in msg_a["List-Unsubscribe"]

    parsed_a = message_from_bytes(msg_a.as_bytes(), policy=email_default_policy)
    parts_a = {
        part.get_content_type(): part.get_content()
        for part in parsed_a.walk()
        if not part.is_multipart()
    }
    plain_a = parts_a["text/plain"]
    html_a = parts_a["text/html"]

    assert "Welcome to One" in plain_a
    assert "A little help for everyday life." in plain_a
    assert "Your private Agent, here for you." in plain_a
    assert "One helps with your mail, money, and more." in plain_a
    assert "Start with a question:" in plain_a
    assert "“Help me reply to an email.”" in plain_a

    assert "Welcome to" in html_a
    assert "A little help for<br />everyday life." in html_a
    assert "Your private Agent, here for you." in html_a
    assert "One helps with your mail, money, and more." in html_a
    assert "Open One" in html_a
    assert "Start with a question." in html_a
    assert "&ldquo;Help me reply to an email.&rdquo;" in html_a
    assert "Join Discord" in html_a
    assert "Sent because you opted in to One updates." in html_a
    assert "Every person owns their information." in html_a
    assert "Hussh" not in html_a
    assert "Hussh" not in plain_a
    for cid_name in (
        "one-hushh-mark@hussh.ai",
        "one-pose-01-orbit-welcome@hussh.ai",
        "one-icon-discord@hussh.ai",
        "one-icon-x-slate@hussh.ai",
        "one-icon-x-light@hussh.ai",
        "one-icon-linkedin@hussh.ai",
        "one-icon-instagram@hussh.ai",
    ):
        assert f"cid:{cid_name}" in html_a
    attached_cids = {
        str(part["Content-ID"] or "").strip("<>")
        for part in parsed_a.walk()
        if part.get_content_type() == "image/png"
    }
    assert "one-hushh-mark@hussh.ai" in attached_cids
    assert "one-pose-01-orbit-welcome@hussh.ai" in attached_cids
    assert "https://one.hussh.ai/privacy" in html_a
    assert "metrics.hussh" not in html_a
    assert "metrics.hussh" not in plain_a
    assert "https://one.hussh.ai/one/profile/account#email-updates" in html_a
    assert "https://one.hussh.ai/email/unsubscribe/welcome." in html_a

    msg_b = service.build_message(
        to_email="teammate2@hushh.ai",
        user_id="acct_fedcba9876543210fedcba9876543210",
        display_name="Second Member",
        issued_at=1_700_000_000,
        variant="welcome_option_b",
    )
    assert msg_b["Subject"] == "Good to have you here."
    parsed_b = message_from_bytes(msg_b.as_bytes(), policy=email_default_policy)
    parts_b = {
        part.get_content_type(): part.get_content()
        for part in parsed_b.walk()
        if not part.is_multipart()
    }
    plain_b = parts_b["text/plain"]
    html_b = parts_b["text/html"]
    assert "Good to have you here." in html_b
    assert "Meet One, your private Agent for everyday life." in html_b
    assert "Ask for help with an email or a money question." in html_b
    assert "Happy to have you with us," in html_b
    assert "The One team" in html_b
    assert "cid:one-pose-02-sincere@hussh.ai" in html_b

    for _name, _cta, url in SOCIAL_LINKS:
        assert url in plain_a and url in html_a
        assert url in plain_b and url in html_b


def test_welcome_token_cross_lane_isolation_and_uat_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane_authority(monkeypatch, lane="uat")
    owner_id = "acct_fedcba9876543210fedcba9876543210"
    token = build_welcome_unsubscribe_token(owner_id, issued_at=1_700_000_123)
    owner_hash, issued_at = verify_welcome_unsubscribe_token(token)
    assert f"sha256:{owner_hash}" == account_deletion_user_hash(owner_id)
    assert issued_at == datetime.fromtimestamp(1_700_000_123, tz=timezone.utc)

    # Cross-lane verification with identical secret still rejects signature
    _configure_lane_authority(monkeypatch, lane="production")
    with pytest.raises(ValueError):
        verify_welcome_unsubscribe_token(token)


def test_resolve_verified_welcome_recipient_supports_ios_apple_relay_hushh_team_and_blocks_disabled() -> (
    None
):
    ios_apple_user = SimpleNamespace(
        disabled=False,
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
    assert resolve_verified_welcome_recipient(ios_apple_user) == (
        "relay123@privaterelay.appleid.com",
        "iOS Member",
    )

    disabled_user = SimpleNamespace(
        disabled=True,
        email="member@hushh.ai",
        email_verified=True,
        display_name="Disabled User",
        provider_data=[],
    )
    assert resolve_verified_welcome_recipient(disabled_user) == (None, None)

    team_user = SimpleNamespace(
        disabled=False,
        email="member@hushh.ai",
        email_verified=True,
        display_name="Hussh Teammate",
        provider_data=[],
    )
    assert resolve_verified_welcome_recipient(team_user) == ("member@hushh.ai", "Hussh Teammate")


def test_unsubscribe_route_propagates_db_failure_as_503_and_enforces_bounds_and_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane_authority(monkeypatch, lane="uat")
    token = build_welcome_unsubscribe_token(
        "acct_11111111111111111111111111111111", issued_at=1_700_000_000
    )

    async def broken_pool():
        raise RuntimeError("database pool unavailable")

    monkeypatch.setattr("db.connection.get_pool", broken_pool)
    app = _build_test_app()
    client = TestClient(app)

    # DB outage must surface 503 (never swallowed into false-positive 200)
    db_fail_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="List-Unsubscribe=One-Click",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert db_fail_res.status_code == 503
    assert "no-store" in db_fail_res.headers.get("cache-control", "")
    assert db_fail_res.headers.get("referrer-policy") == "no-referrer"

    # Empty body -> 400
    empty_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="",
        headers={"Content-Type": "application/json"},
    )
    assert empty_res.status_code == 400

    # Empty JSON object `{}` or wrong action -> 400
    wrong_json = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content='{"action":"subscribe"}',
        headers={"Content-Type": "application/json"},
    )
    assert wrong_json.status_code == 400

    # Oversized body (>512 bytes) -> 413
    oversized_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="x" * 600,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert oversized_res.status_code == 413

    # Unsupported media type -> 415
    unsupported_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="plain-text-body",
        headers={"Content-Type": "text/plain"},
    )
    assert unsupported_res.status_code == 415

    # Unconfigured secret fails closed -> 503
    monkeypatch.delenv(WELCOME_SECRET_ENV, raising=False)
    unconfigured_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="List-Unsubscribe=One-Click",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert unconfigured_res.status_code == 503


def test_welcome_delivery_guards_disabled_historical_test_mode_and_concurrent_dedupe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from firebase_admin import auth as firebase_auth

    _configure_lane_authority(monkeypatch, lane="uat")
    now_ms = 1_700_000_500_000
    owner_id = "acct_22222222222222222222222222222222"
    firebase_uid = "firebase-uid-2222"
    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda uid: firebase_uid if uid == owner_id else uid,
    )

    claims: dict[str, int] = {}
    state: dict[str, object] = {
        "disabled": True,
        "created": now_ms - 10_000,
        "signed_in": None,
    }

    def fake_get_user(uid: str, **_kwargs):
        assert uid == firebase_uid
        return SimpleNamespace(
            uid=firebase_uid,
            disabled=state["disabled"],
            user_metadata=SimpleNamespace(
                creation_timestamp=state["created"],
                last_sign_in_timestamp=state["signed_in"],
            ),
            custom_claims=claims,
            email_verified=True,
            email="newmember@hushh.ai",
            display_name="New Member",
            provider_data=[],
        )

    monkeypatch.setattr(firebase_auth, "get_user", fake_get_user)

    async def fake_mutation_runner(target_owner: str, *, operation, **_kwargs):
        assert target_owner == owner_id
        return account.account_firebase_mutations.FirebaseMutationResult(
            operation(firebase_uid), settled=True
        )

    sent_envelopes: list[bytes] = []

    class FakeSession:
        def __init__(self) -> None:
            self.trust_env = True

        def __enter__(self) -> "FakeSession":
            return self

        def __exit__(self, *_args) -> None:
            return None

        def mount(self, *_args, **_kwargs) -> None:
            return None

        def post(self, _url: str, *, json: dict, timeout, allow_redirects: bool, **_kwargs):
            assert self.trust_env is False
            assert allow_redirects is False
            assert timeout == (5, 15)
            sent_envelopes.append(base64.urlsafe_b64decode(json["raw"] + "==="))
            return SimpleNamespace(status_code=200, json=lambda: {"id": "gmail-msg-1"})

    monkeypatch.setattr(welcome_service.requests, "Session", FakeSession)
    monkeypatch.setattr(
        welcome_service,
        "get_signup_welcome_email_service",
        lambda: SignupWelcomeEmailService(
            token_provider=SimpleNamespace(_get=lambda: "delegated-one-token")
        ),
    )

    fake_app = SimpleNamespace(project_id="hushh-pda-uat")

    # 1. Disabled user is rejected
    res_disabled = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_disabled == {"status": "skipped", "reason": "account_disabled"}
    assert len(sent_envelopes) == 0

    # 2. Historical account with `last_sign_in_timestamp=None` is rejected via `now_ms - created`
    state["disabled"] = False
    state["created"] = now_ms - (7 * 24 * 60 * 60 * 1000)
    state["signed_in"] = None
    res_historical = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_historical == {"status": "skipped", "reason": "not_first_sign_in"}
    assert len(sent_envelopes) == 0

    # 3. `dev` lane in `live` mode refuses external welcome delivery
    state["created"] = now_ms - 5_000
    _configure_lane_authority(monkeypatch, lane="dev")
    res_dev_live = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_dev_live == {"status": "skipped", "reason": "lane_disabled"}
    assert len(sent_envelopes) == 0

    # 4. `SUPPORT_EMAIL_MODE=test` routes to `SUPPORT_EMAIL_TEST_TO` and concurrent gather sends once
    _configure_lane_authority(monkeypatch, lane="uat")
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "test")
    monkeypatch.delenv("SUPPORT_EMAIL_TEST_TO", raising=False)
    res_missing_sink = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_missing_sink == {"status": "failed"}
    assert "hushhWelcomeMailAt" not in claims

    monkeypatch.setenv("SUPPORT_EMAIL_TEST_TO", "qa-sink@hushh.ai")

    async def run_concurrent_burst():
        return await asyncio.gather(
            *[
                deliver_first_account_welcome(
                    owner_id,
                    app=fake_app,
                    mutation_runner=fake_mutation_runner,
                    set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
                    now_ms_fn=lambda: now_ms,
                )
                for _ in range(5)
            ]
        )

    outcomes = asyncio.run(run_concurrent_burst())
    sent_count = sum(1 for item in outcomes if item.get("status") == "sent")
    skipped_count = sum(1 for item in outcomes if item.get("status") == "skipped")
    assert sent_count == 1
    assert skipped_count == 4
    assert len(sent_envelopes) == 1

    mime = message_from_bytes(sent_envelopes[0], policy=email_default_policy)
    assert mime["To"] == "qa-sink@hushh.ai"
    assert mime["Subject"] in {
        "Welcome to One. We're glad you're here.",
        "Good to have you here.",
    }
    assert "[TEST]" not in mime["Subject"]

    # 5. Second new user alternates to the opposite Welcome option (Option A <-> Option B)
    second_owner = "acct_33333333333333333333333333333333"
    second_fb_uid = "firebase-uid-3333"
    second_claims: dict[str, object] = {}
    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda uid: second_fb_uid if uid == second_owner else firebase_uid,
    )
    monkeypatch.setattr(
        firebase_auth,
        "get_user",
        lambda uid, **_kw: SimpleNamespace(
            uid=uid,
            disabled=False,
            user_metadata=SimpleNamespace(
                creation_timestamp=now_ms - 3_000,
                last_sign_in_timestamp=None,
            ),
            custom_claims=second_claims if uid == second_fb_uid else claims,
            email_verified=True,
            email="secondmember@hushh.ai",
            display_name="Second Member",
            provider_data=[],
        ),
    )

    async def second_mutation_runner(target_owner: str, *, operation, **_kwargs):
        assert target_owner == second_owner
        return account.account_firebase_mutations.FirebaseMutationResult(
            operation(second_fb_uid), settled=True
        )

    second_res = asyncio.run(
        deliver_first_account_welcome(
            second_owner,
            app=fake_app,
            mutation_runner=second_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: second_claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert second_res["status"] == "sent"
    first_sent = next(item for item in outcomes if item.get("status") == "sent")
    assert {first_sent["variant"], second_res["variant"]} == {
        "welcome_option_a",
        "welcome_option_b",
    }
    mime2 = message_from_bytes(sent_envelopes[1], policy=email_default_policy)
    assert {mime["Subject"], mime2["Subject"]} == {
        "Welcome to One. We're glad you're here.",
        "Good to have you here.",
    }


def test_welcome_unsubscribe_multipart_form_data_and_plg_isolation_controls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from fastapi import HTTPException

    from api.routes.account import _validate_welcome_unsubscribe_body
    from api.routes.account import router as account_router
    from api.routes.one.plg import _nonproduction_export_scope, _owner_export_scope

    _configure_lane_authority(monkeypatch, lane="uat")
    valid_token = build_welcome_unsubscribe_token("acct_0123456789abcdef0123456789abcdef")

    app = FastAPI()
    app.include_router(account_router)
    client = TestClient(app)

    monkeypatch.setattr(
        "api.routes.account.unsubscribe_welcome_followups",
        lambda _tok: asyncio.sleep(0, result={"version": 1, "unsubscribed": True, "revoked": True}),
    )

    boundary = "----HusshRfc8058Boundary"
    valid_multipart = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="List-Unsubscribe"\r\n\r\n'
        "One-Click\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    ok_res = client.post(
        f"/api/account/welcome/unsubscribe?token={valid_token}",
        content=valid_multipart,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert ok_res.status_code == 200
    assert ok_res.json()["version"] == 1 and ok_res.json()["unsubscribed"] is True

    nested_multipart = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="List-Unsubscribe"\r\n'
        'Content-Type: multipart/mixed; boundary="inner"\r\n\r\n'
        "--inner\r\nContent-Type: text/plain\r\n\r\nOne-Click\r\n--inner--\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    nested_res = client.post(
        f"/api/account/welcome/unsubscribe?token={valid_token}",
        content=nested_multipart,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert nested_res.status_code == 400

    rfc822_multipart = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="List-Unsubscribe"\r\n'
        "Content-Type: message/rfc822\r\n\r\n"
        "Subject: test\r\n\r\nOne-Click\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    rfc822_res = client.post(
        f"/api/account/welcome/unsubscribe?token={valid_token}",
        content=rfc822_multipart,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert rfc822_res.status_code == 400

    bad_charset_multipart = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="List-Unsubscribe"\r\n'
        "Content-Type: text/plain; charset=unknown-bogus-charset-999\r\n\r\n"
        "One-Click\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    bad_charset_res = client.post(
        f"/api/account/welcome/unsubscribe?token={valid_token}",
        content=bad_charset_multipart,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert bad_charset_res.status_code == 400

    # Direct validator check for CRLF header injection in content_type (never 500)
    assert _validate_welcome_unsubscribe_body(
        f"multipart/form-data; boundary={boundary}\r\nX-Injected: 1",
        valid_multipart,
    ) == (False, 400)

    # Verify PLG export scopes also reject reuse of ONE_PLG_WELCOME_EMAIL_SECRET
    shared = "shared-welcome-secret-value-at-least-32-chars!"
    monkeypatch.setenv(WELCOME_SECRET_ENV, shared)
    monkeypatch.setenv("ONE_PLG_UAT_EXPORT_SECRET", shared)
    monkeypatch.setenv("ONE_PLG_UAT_EXPORT_ENABLED", "true")
    monkeypatch.setenv("ONE_PLG_ACTIVITY_ENABLED", "true")
    monkeypatch.setenv("ONE_PLG_ACTIVITY_UAT_ENABLED", "true")
    with pytest.raises(HTTPException) as uat_exc:
        _nonproduction_export_scope("uat")
    assert uat_exc.value.status_code == 404

    _configure_lane_authority(monkeypatch, lane="production", secret=shared)
    monkeypatch.setenv("ONE_PLG_OWNER_EXPORT_SECRET", shared)
    monkeypatch.setenv("ONE_PLG_OWNER_ACCOUNT_IDS", "owner-1")
    monkeypatch.setenv("ONE_PLG_OWNER_EXPORT_ENABLED", "true")
    monkeypatch.setenv("ONE_PLG_ACTIVITY_ENABLED", "true")
    with pytest.raises(HTTPException) as prod_exc:
        _owner_export_scope("production")
    assert prod_exc.value.status_code == 404


@pytest.mark.parametrize(
    "initial_attempt_opt_out", [False, True], ids=["new-enrollment", "attempt-opt-out"]
)
def test_welcome_enrollment_unsubscribe_revokes_subsecond_signup_and_protects_later_reoptin(
    monkeypatch: pytest.MonkeyPatch,
    initial_attempt_opt_out: bool,
) -> None:
    """Regression for Finding 2: welcome token revokes post-claim DB enrollment and spares re-opt-in."""
    import re
    from datetime import timedelta
    from uuid import uuid4

    from firebase_admin import auth as firebase_auth

    from hushh_mcp.services import marketing_preferences, subagent_discovery_email_service
    from hushh_mcp.services.signup_welcome_email_service import unsubscribe_welcome_followups

    _configure_lane_authority(monkeypatch, lane="uat")
    owner_id = "acct_44444444444444444444444444444444"
    firebase_uid = "firebase-uid-4444"
    owner_hash = account_deletion_user_hash(owner_id)
    now_ms = 1_700_000_500_000
    # Simulate PostgreSQL NOW() executing 650ms AFTER `now_ms // 1000`
    db_clock = {"now": datetime.fromtimestamp(1_700_000_500.650421, tz=timezone.utc)}

    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda uid: firebase_uid if uid == owner_id else uid,
    )
    claims: dict[str, object] = {}
    monkeypatch.setattr(
        firebase_auth,
        "get_user",
        lambda uid, **_kw: SimpleNamespace(
            uid=uid,
            disabled=False,
            user_metadata=SimpleNamespace(
                creation_timestamp=now_ms - 2_000,
                last_sign_in_timestamp=None,
            ),
            custom_claims=claims,
            email_verified=True,
            email="subsecond@hushh.ai",
            display_name="Subsecond Signup",
            provider_data=[],
        ),
    )

    state: dict[str, dict[str, object] | None] = {
        "mkt": None,
        "attempt": None,
        "epoch": {"generation": uuid4()},
    }
    if initial_attempt_opt_out:
        prior_consent = db_clock["now"] - timedelta(seconds=1)
        state["mkt"] = {
            "user_id": owner_id,
            "user_hash": owner_hash,
            "enabled": True,
            "frequency": "weekly",
            "revision": 1,
            "generation": uuid4(),
            "disclosure_version": marketing_preferences.DISCLOSURE_VERSION,
            "email_hash": marketing_preferences._email_hash("subsecond@hushh.ai"),
            "consent_at": prior_consent,
            "chosen_at": prior_consent,
        }
        state["attempt"] = {
            "user_id": owner_id,
            "user_hash": owner_hash,
            "enabled": False,
            "delivery_blocked": False,
            "revision": 2,
            "generation": uuid4(),
            "activity_generation": state["epoch"]["generation"],
            "email_hash": marketing_preferences._email_hash("subsecond@hushh.ai"),
            "consent_at": prior_consent,
            "chosen_at": prior_consent,
        }
    initial_attempt_preference = dict(state["attempt"]) if state["attempt"] is not None else None

    class FakeTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

    class FakeConn:
        def transaction(self) -> FakeTx:
            return FakeTx()

        async def execute(self, sql: str, *args, **_kwargs):
            if "INSERT INTO one_attempt_email_preferences" in sql and "ON CONFLICT" in sql:
                # Re-opt-in branch inside marketing_preferences.choose_preference
                state["attempt"] = {
                    "user_id": args[0],
                    "user_hash": owner_hash,
                    "enabled": True,
                    "delivery_blocked": False,
                    "revision": (int(state["attempt"]["revision"]) + 1) if state["attempt"] else 1,
                    "generation": args[1],
                    "activity_generation": args[2],
                    "email_hash": args[3],
                    "consent_at": db_clock["now"],
                    "chosen_at": db_clock["now"],
                }
            return "OK"

        async def fetchval(self, sql: str, *_args, **_kwargs):
            if "to_regclass" in sql:
                return True
            if "INSERT INTO one_product_activity_epochs" in sql:
                return state["epoch"]["generation"]
            return None

        async def fetchrow(self, sql: str, *args, **_kwargs):
            if "SELECT user_id FROM one_marketing_preferences WHERE user_hash=$1" in sql:
                if state["mkt"] and args[0] == owner_hash:
                    return {"user_id": owner_id}
                return None
            if "SELECT user_id FROM one_attempt_email_preferences WHERE user_hash=$1" in sql:
                if state["attempt"] and args[0] == owner_hash:
                    return {"user_id": owner_id}
                return None
            if "SELECT * FROM one_marketing_preferences WHERE user_id=$1" in sql:
                return state["mkt"]
            if "SELECT * FROM one_attempt_email_preferences WHERE user_id=$1" in sql:
                return state["attempt"]
            if "INSERT INTO one_marketing_preferences" in sql and "surface) VALUES" not in sql:
                if "ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id" in sql:
                    if state["mkt"] is None:
                        state["mkt"] = {
                            "user_id": args[0],
                            "user_hash": args[1],
                            "enabled": True,
                            "frequency": "weekly",
                            "revision": 1,
                            "generation": args[2],
                            "disclosure_version": args[3],
                            "email_hash": args[4],
                            "consent_at": db_clock["now"],
                            "chosen_at": db_clock["now"],
                        }
                    return state["mkt"]
                # marketing_preferences.choose_preference upsert
                renewed = bool(args[8])
                state["mkt"] = {
                    "user_id": args[0],
                    "user_hash": args[1],
                    "enabled": bool(args[2]),
                    "frequency": args[3],
                    "revision": int(args[4]),
                    "generation": args[5],
                    "disclosure_version": args[6],
                    "email_hash": args[7],
                    "consent_at": db_clock["now"] if renewed else args[9],
                    "chosen_at": db_clock["now"],
                }
                return state["mkt"]
            if "INSERT INTO one_attempt_email_preferences" in sql and "RETURNING *" in sql:
                state["attempt"] = {
                    "user_id": args[0],
                    "user_hash": owner_hash,
                    "enabled": True,
                    "delivery_blocked": False,
                    "revision": 1,
                    "generation": args[1],
                    "activity_generation": args[2],
                    "email_hash": args[3],
                    "consent_at": db_clock["now"],
                    "chosen_at": db_clock["now"],
                }
                return state["attempt"]
            if "UPDATE one_marketing_preferences" in sql and "generation=$2" in sql:
                mkt = state["mkt"]
                if (
                    mkt
                    and mkt["enabled"]
                    and mkt["generation"] == args[1]
                    and mkt["consent_at"] <= args[2]
                ):
                    mkt["enabled"] = False
                    mkt["revision"] = int(mkt["revision"]) + 1
                    return {"revision": mkt["revision"]}
                return None
            if "UPDATE one_marketing_preferences" in sql and "consent_at <= $2" in sql:
                mkt = state["mkt"]
                if mkt and mkt["enabled"] and mkt["consent_at"] <= args[1]:
                    mkt["enabled"] = False
                    mkt["revision"] = int(mkt["revision"]) + 1
                    return {"revision": mkt["revision"]}
                return None
            if "UPDATE one_attempt_email_preferences" in sql and "generation=$2" in sql:
                att = state["attempt"]
                if (
                    att
                    and att["enabled"]
                    and att["generation"] == args[1]
                    and (att["consent_at"] is None or att["consent_at"] <= args[2])
                ):
                    att["enabled"] = False
                    att["revision"] = int(att["revision"]) + 1
                    return {"revision": att["revision"]}
                return None
            return None

    class FakeAcquire:
        async def __aenter__(self):
            return FakeConn()

        async def __aexit__(self, *_args):
            return False

    class FakePool:
        def acquire(self, **_kwargs):
            return FakeAcquire()

    async def fake_get_pool():
        return FakePool()

    monkeypatch.setattr("db.connection.get_pool", fake_get_pool)
    monkeypatch.setattr(marketing_preferences, "get_pool", fake_get_pool)
    monkeypatch.setattr(
        welcome_service.AccountDeletionLifecycleService,
        "active_projection_user_ids",
        lambda _conn, *, user_ids: asyncio.sleep(0, result=set(user_ids)),
    )
    monkeypatch.setattr(
        subagent_discovery_email_service.AccountDeletionLifecycleService,
        "active_projection_user_ids",
        lambda _conn, *, user_ids: asyncio.sleep(0, result=set(user_ids)),
    )
    monkeypatch.setattr(
        marketing_preferences,
        "_active_owner",
        lambda _conn, _uid: asyncio.sleep(0),
    )
    monkeypatch.setattr(
        marketing_preferences,
        "verified_recipient",
        lambda _uid: asyncio.sleep(
            0,
            result={
                "email": "subsecond@hushh.ai",
                "email_hash": marketing_preferences._email_hash("subsecond@hushh.ai"),
                "name": "Subsecond Signup",
                "created_at": db_clock["now"],
            },
        ),
    )

    sent_envelopes: list[bytes] = []

    class FakeSession:
        def __init__(self) -> None:
            self.trust_env = True

        def __enter__(self) -> "FakeSession":
            return self

        def __exit__(self, *_args) -> None:
            return None

        def mount(self, *_args, **_kwargs) -> None:
            return None

        def post(self, _url: str, *, json: dict, **_kwargs):
            sent_envelopes.append(base64.urlsafe_b64decode(json["raw"] + "==="))
            return SimpleNamespace(status_code=200, json=lambda: {"id": "gmail-welcome-subsec"})

    monkeypatch.setattr(welcome_service.requests, "Session", FakeSession)
    monkeypatch.setattr(
        welcome_service,
        "get_signup_welcome_email_service",
        lambda: SignupWelcomeEmailService(
            token_provider=SimpleNamespace(_get=lambda: "delegated-one-token")
        ),
    )

    async def fake_mutation_runner(target_owner: str, *, operation, **_kwargs):
        assert target_owner == owner_id
        return account.account_firebase_mutations.FirebaseMutationResult(
            operation(firebase_uid), settled=True
        )

    fake_app = SimpleNamespace(project_id="hushh-pda-uat")
    result = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert result["status"] == "sent"
    # Strict opt-in policy (#10554): Tier 2 welcome NEVER auto-enrolls marketing or Tier 4 discovery
    if initial_attempt_opt_out:
        assert state["attempt"] == initial_attempt_preference
        assert state["mkt"] is not None and state["mkt"]["enabled"] is True
    else:
        assert state["attempt"] is None
        assert state["mkt"] is None

    mime = message_from_bytes(sent_envelopes[0], policy=email_default_policy)
    list_unsub = str(mime["List-Unsubscribe"])
    match = re.search(r"/email/unsubscribe/(welcome\.[^>]+)", list_unsub)
    assert match is not None
    welcome_token = match.group(1)
    assert len(welcome_token) <= 220

    # 1. Clicking welcome unsubscribe revokes only pre-existing enrolled marketing (or no-ops if unenrolled)
    unsub_res = asyncio.run(unsubscribe_welcome_followups(welcome_token))
    assert unsub_res == {
        "version": 1,
        "unsubscribed": True,
        "revoked": bool(initial_attempt_opt_out),
    }

    # 2. Negative control: explicit opt-in after welcome (+100ms) is protected against the earlier token
    db_clock["now"] = db_clock["now"] + timedelta(milliseconds=100)
    expected_rev = int(state["mkt"]["revision"]) if state["mkt"] is not None else 0
    reopted = asyncio.run(
        marketing_preferences.choose_preference(
            owner_id,
            enabled=True,
            frequency="weekly",
            expected_revision=expected_rev,
            disclosure_version=marketing_preferences.DISCLOSURE_VERSION,
            surface="account",
        )
    )
    assert reopted["enabled"] is True
    assert state["mkt"]["enabled"] is True
    # Marketing opt-in never silently auto-enrolls attempt/discovery emails
    assert state["attempt"] is None or state["attempt"]["enabled"] is False

    stale_replay = asyncio.run(unsubscribe_welcome_followups(welcome_token))
    assert stale_replay == {"version": 1, "unsubscribed": True, "revoked": False}
    assert state["mkt"]["enabled"] is True


def test_start_fresh_replacement_generation_sends_alternating_welcome_on_retained_firebase_uid(
    monkeypatch,
):
    from firebase_admin import auth as firebase_auth

    from api.routes import account
    from hushh_mcp.services import signup_welcome_email_service as welcome_mod

    _configure_lane_authority(monkeypatch, lane="uat")
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "test")
    monkeypatch.setenv("SUPPORT_EMAIL_TEST_TO", "qa-sink@hushh.ai")
    monkeypatch.setenv("ONE_EMAIL_DELEGATED_USER", "one@hushh.ai")
    monkeypatch.setenv(
        "GOOGLE_SERVICE_ACCOUNT_EMAIL", "mailer@hushh-pda-uat.iam.gserviceaccount.com"
    )
    monkeypatch.setenv(
        "GOOGLE_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----"
    )
    monkeypatch.setattr(
        welcome_mod,
        "get_signup_welcome_email_service",
        lambda: SignupWelcomeEmailService(
            token_provider=SimpleNamespace(_get=lambda: "delegated-one-token")
        ),
    )

    now_ms = 1_796_400_000_000
    old_fb_created_ms = now_ms - (90 * 24 * 60 * 60 * 1000)  # 90 days old retained Firebase UID
    firebase_uid = "firebase-uid-retained-start-fresh"
    # Previous deleted generation 0 already stamped hushhWelcomeMailAt 30 days ago
    claims: dict[str, object] = {
        "hushhWelcomeMailAt": (now_ms // 1000) - (30 * 24 * 60 * 60),
        "hushhWelcomeVariant": "A",
    }

    gen1_owner = "acct_55555555555555555555555555555555"
    gen2_owner = "acct_66666666666666666666666666666666"
    expired_owner = "acct_77777777777777777777777777777777"

    enrollment_times_ms = {
        gen1_owner: now_ms - 5_000,  # 5s ago -> eligible
        gen2_owner: now_ms + 20_000,  # enrolled after gen1 was deleted -> eligible
        expired_owner: now_ms - (20 * 60 * 1000),  # 20 min ago -> outside 15 min window
    }

    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda _owner: firebase_uid,
    )
    monkeypatch.setattr(
        firebase_auth,
        "get_user",
        lambda uid, **_kw: SimpleNamespace(
            uid=uid,
            disabled=False,
            user_metadata=SimpleNamespace(
                creation_timestamp=old_fb_created_ms,
                last_sign_in_timestamp=now_ms - 6_000,
            ),
            custom_claims=dict(claims),
            email_verified=True,
            email="neeleshhushh@gmail.com",
            display_name="Neelesh Hushh",
            provider_data=[],
        ),
    )

    sent_variants: list[str] = []

    class _FakeResp:
        status_code = 200

        @staticmethod
        def json():
            return {"id": "gmail-start-fresh-msg"}

    def _fake_post(_self, _url, *, json=None, **_kw):
        sent_variants.append(str((json or {}).get("raw", "")))
        return _FakeResp()

    monkeypatch.setattr(welcome_mod.requests.Session, "post", _fake_post)

    async def fake_enroll(_owner_id, *, verified_email=None):
        return None

    monkeypatch.setattr(
        "hushh_mcp.services.subagent_discovery_email_service.ensure_default_subagent_email_enrollment",
        fake_enroll,
    )

    claimed_owners: set[str] = set()
    claim_counter = {"count": 0}

    async def fake_mutation_runner(target_owner: str, *, operation, **_kwargs):
        if target_owner in claimed_owners:
            raise account.account_firebase_mutations.FirebaseMutationRejected(
                "welcome_already_claimed"
            )
        variant = "welcome_option_a" if claim_counter["count"] % 2 == 0 else "welcome_option_b"
        tok = account.account_firebase_mutations._CURRENT_WELCOME_VARIANT.set(variant)
        try:
            res = operation(firebase_uid)
        finally:
            account.account_firebase_mutations._CURRENT_WELCOME_VARIANT.reset(tok)
        claimed_owners.add(target_owner)
        claim_counter["count"] += 1
        return account.account_firebase_mutations.FirebaseMutationResult(res, settled=True)

    fake_app = SimpleNamespace(project_id="hushh-pda-uat")

    # 1. Start-Fresh generation 1 on old retained Firebase UID receives Welcome Option A
    gen1_res = asyncio.run(
        deliver_first_account_welcome(
            gen1_owner,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
            generation_created_ms_lookup=enrollment_times_ms.get,
        )
    )
    assert gen1_res == {"status": "sent", "kind": "welcome", "variant": "welcome_option_a"}
    assert int(claims["hushhWelcomeMailAt"]) >= enrollment_times_ms[gen1_owner] // 1000

    # 2. Repeat call for the SAME Start-Fresh generation 1 is skipped (zero duplicates)
    gen1_dup = asyncio.run(
        deliver_first_account_welcome(
            gen1_owner,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms + 2_000,
            generation_created_ms_lookup=enrollment_times_ms.get,
        )
    )
    assert gen1_dup == {"status": "skipped", "reason": "not_first_sign_in"}

    # 3. Expired Start-Fresh generation (>15 min old) is skipped
    expired_res = asyncio.run(
        deliver_first_account_welcome(
            expired_owner,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
            generation_created_ms_lookup=enrollment_times_ms.get,
        )
    )
    assert expired_res == {"status": "skipped", "reason": "not_first_sign_in"}

    # 4. Subsequent Start-Fresh generation 2 alternates to Welcome Option B
    gen2_res = asyncio.run(
        deliver_first_account_welcome(
            gen2_owner,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms + 25_000,
            generation_created_ms_lookup=enrollment_times_ms.get,
        )
    )
    assert gen2_res == {"status": "sent", "kind": "welcome", "variant": "welcome_option_b"}
    assert len(sent_variants) == 2
