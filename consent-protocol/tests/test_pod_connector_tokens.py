"""The agent mints its own Google access tokens: narrowed, cached, single flight, honest.

Each behaviour carries its negative control: a scope never granted is refused before
Google is asked, a cached token is reused until 90 seconds before it expires, ten
concurrent asks cost one refresh, ``invalid_grant`` turns into ``needs_reauth`` in the
log, a rotated refresh token becomes the next generation, and no token, secret or
code ever reaches a log line.
"""

# ruff: noqa: S106, S107 -- token strings here are synthetic fixtures, not credentials.
from __future__ import annotations

import asyncio
import logging
from typing import Any

import pytest

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services import pod_google_oauth as google
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_connector_credential_seal import OpenedConnectorCredential
from hushh_mcp.services.pod_connector_tokens import (
    NEEDS_REAUTH,
    NOT_CONNECTED,
    SCOPE_NOT_GRANTED,
    ConnectorTokenError,
    PodGoogleTokenSource,
)

OWNER = "ha1_token_owner"
CLIENT = "123456789012-abcdefghijklmnop.apps.googleusercontent.com"
REFRESH = "1//refresh-secret-never-logged"
G = "https://www.googleapis.com/auth/"
READ_GMAIL = G + "gmail.readonly"


class _Google:
    """Google's token endpoint, answering from a script and remembering every form."""

    def __init__(self, *answers: tuple[int, dict]) -> None:
        self.answers = list(answers)
        self.forms: list[dict] = []

    async def __call__(self, url: str, form: Any) -> tuple[int, dict]:
        assert url == google.TOKEN_URL
        self.forms.append(dict(form))
        await asyncio.sleep(0)
        return self.answers.pop(0) if self.answers else _ok()


def _ok(token: str = "ya29.access-secret", scope: str = READ_GMAIL, **extra: Any) -> tuple:
    return 200, {"access_token": token, "expires_in": 3600, "scope": scope, **extra}


@pytest.fixture
async def log(monkeypatch, tmp_path):
    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.setenv("GOOGLE_IOS_CONNECTOR_CLIENT_ID", CLIENT)
    commit_log = PodCommitLog(LocalObjectStore(str(tmp_path / "s")), b"\x07" * 32, owner_id=OWNER)
    store.set_active_connector_credentials({})
    yield commit_log
    store.set_active_connector_credentials({})


async def _connect(
    log,
    scopes: tuple[str, ...] = (READ_GMAIL,),
    connector: str = "gmail",
    *,
    issued: int = 1,
    credential_id: str = "3b9f6a0e-7c2d-4e1f-9a8b-5c4d3e2f1a0b",
    subject: str = "1234567890",
    mail_account: dict | None = None,
    refresh_token: str = REFRESH,
    client_profile: str = "hussh_ios",
    client_id: str = CLIENT,
):
    opened = OpenedConnectorCredential(
        kind="authorization_code",
        connector_id=connector,
        provider="google",
        credential_id=credential_id,
        issued_at_ms=issued,
        client_profile=client_profile,
        client_id=client_id,
        scopes=scopes,
        mail_account=mail_account,
    )
    return await store.record_connector_credential(
        log,
        hushh_id=OWNER,
        opened=opened,
        account_subject=subject,
        granted_scopes=scopes,
        refresh_token=refresh_token,
        now_ms=1,
    )


def _source(log, post, clock=lambda: 1000.0) -> PodGoogleTokenSource:
    return PodGoogleTokenSource(log_resolver=lambda: log, post=post, clock=clock)


@pytest.mark.parametrize("extra", ["drive", "gmail.modify"])
async def test_hosted_refresh_keeps_service_boundary_across_rotation_and_restart(
    log, monkeypatch, extra
):
    """A later bearer must not add another service or replace a working login on refusal."""
    monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_ID", CLIENT)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    original = await _connect(log, client_profile="hussh_web")
    calls = []
    mixed = _ok("extra", scope=f"{READ_GMAIL} {G}{extra}", refresh_token="untrusted")
    answers = [mixed, _ok("scoped", refresh_token="rotated"), mixed]

    async def exchange(_url, form, *, connector=None):
        calls.append((connector, form["refresh_token"]))
        return answers.pop(0)

    monkeypatch.setattr(google, "hosted_web_oauth_exchange", exchange)
    source = _source(log, None)
    with pytest.raises(ConnectorTokenError) as refused:
        await source.access_token("gmail")
    assert refused.value.code == SCOPE_NOT_GRANTED
    assert store.active_connector_credential("gmail") == original
    assert await source.access_token("gmail") == "scoped"
    restored, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
    store.set_active_connector_credentials(restored)
    with pytest.raises(ConnectorTokenError) as again:
        await _source(log, None).access_token("gmail")
    assert again.value.code == SCOPE_NOT_GRANTED
    assert calls == [("gmail", REFRESH), ("gmail", REFRESH), ("gmail", "rotated")]
    assert store.active_connector_credential("gmail") == restored["gmail"]

    # A stored login from before service binding keeps the previous exchange contract.
    payload = store._payload(OWNER, original)
    payload.pop("serviceBoundRefresh")
    legacy = store._from_payload(payload)
    assert legacy is not None
    store.set_active_connector_credentials({"gmail": legacy})
    answers.append(_ok("legacy", scope=f"{READ_GMAIL} {G}drive"))
    assert await _source(log, None).access_token("gmail") == "legacy"
    assert calls[-1] == (None, REFRESH)


async def test_account_scoped_refresh_cache_and_late_refresh_cannot_cross_mailboxes(log):
    work = await _connect(log, mail_account={"mode": "add"})
    personal = await _connect(
        log,
        issued=2,
        credential_id="11111111-2222-4333-8444-555555555555",
        subject="22222222",
        mail_account={"mode": "add"},
        refresh_token="synthetic-personal",
    )
    fake = _Google(_ok("work-access"), _ok("personal-access", refresh_token="rotated-personal"))
    source = _source(log, fake)
    assert await source.access_token("gmail") == "work-access"
    assert await source.access_token("gmail", account_id=personal.account_id) == "personal-access"
    assert store.active_connector_credential("gmail") == work
    assert (
        store.active_connector_credential("gmail", account_id=personal.account_id).refresh_token
        == "rotated-personal"
    )
    source.forget("gmail", account_id=personal.account_id)
    started, finish = asyncio.Event(), asyncio.Event()

    async def delayed(_url, _form):
        started.set()
        await finish.wait()
        return _ok("must-not-escape")

    source._post = delayed
    pending = asyncio.create_task(source.access_token("gmail", account_id=personal.account_id))
    await started.wait()
    await store.clear_connector_credential(
        log, hushh_id=OWNER, connector_id="gmail", account_id=personal.account_id
    )
    finish.set()
    with pytest.raises(ConnectorTokenError):
        await pending
    assert await source.access_token("gmail") == "work-access"


@pytest.mark.parametrize("outcome", ["revoked", "fresh", "unavailable"])
async def test_explicit_revocation_rechecks_a_sibling_without_cached_authority(log, outcome):
    held = await _connect(log)
    answer = {
        "revoked": (400, {"error": "invalid_grant"}),
        "fresh": _ok(),
        "unavailable": (503, {}),
    }[outcome]
    fake = _Google(answer)
    source = _source(log, fake)
    source._cache[("gmail", (READ_GMAIL,))] = (
        held.credential_id,
        held.generation,
        "cached-old-bearer",
        10_000,
    )
    if outcome == "fresh":
        await source.validate_current(held)
    else:
        with pytest.raises(ConnectorTokenError) as refused:
            await source.validate_current(held)
        assert refused.value.code == (
            NEEDS_REAUTH if outcome == "revoked" else "PROVIDER_UNREACHABLE"
        )
    assert len(fake.forms) == 1, "even a cached bearer must be checked at Google"
    current = store.active_connector_credential("gmail")
    assert current.status == (
        store.STATUS_NEEDS_REAUTH if outcome == "revoked" else store.STATUS_CONNECTED
    )
    if outcome == "fresh":
        await source.validate_current(held)
        assert store.active_connector_credential("gmail") == held, (
            "a fresh sibling survives every retry"
        )
    else:
        assert source._cache == {}


async def test_transition_refusal_cannot_retire_a_concurrent_fresh_credential(log):
    old = await _connect(log)

    async def post(_url, _form):
        await _connect(log, issued=2, credential_id="3b9f6a0e-7c2d-4e1f-9a8b-5c4d3e2f1a0c")
        return 400, {"error": "invalid_grant"}

    await _source(log, post).validate_current(old)
    assert store.active_connector_credential("gmail").status == store.STATUS_CONNECTED
    assert store.active_connector_credential("gmail").credential_id != old.credential_id


async def test_transition_blocks_if_a_revoked_generation_cannot_be_fenced(log, monkeypatch):
    held = await _connect(log)

    async def unavailable(*args, **kwargs):
        return None

    monkeypatch.setattr(store, "advance_credential", unavailable)
    with pytest.raises(ConnectorTokenError) as refusal:
        await _source(log, _Google((400, {"error": "invalid_grant"}))).validate_current(held)
    assert refusal.value.code == "CREDENTIALS_UNAVAILABLE"


async def test_a_refresh_is_narrowed_to_the_level_and_needs_no_client_secret(log, caplog):
    caplog.set_level(logging.DEBUG)
    await _connect(log, scopes=(READ_GMAIL, G + "gmail.modify"))
    fake = _Google()

    token = await _source(log, fake).access_token("gmail", "read")

    assert token == "ya29.access-secret"
    (form,) = fake.forms
    assert form == {
        "grant_type": "refresh_token",
        "client_id": CLIENT,
        "refresh_token": REFRESH,
        "scope": READ_GMAIL,
    }, "narrowed to the read scope; a native client sends no secret"
    for secret in (REFRESH, "ya29.access-secret"):
        assert secret not in caplog.text


async def test_a_level_never_granted_is_refused_before_google_is_asked(log):
    await _connect(log)
    fake = _Google()
    with pytest.raises(ConnectorTokenError) as refused:
        await _source(log, fake).access_token("gmail", "manage")
    assert refused.value.code == SCOPE_NOT_GRANTED and fake.forms == []
    with pytest.raises(ConnectorTokenError) as absent:
        await _source(log, fake).access_token("calendar", "read")
    assert absent.value.code == NOT_CONNECTED


async def test_owner_permission_metadata_is_derived_from_the_actual_live_grant(log):
    read = await _connect(log)
    assert store.connector_permissions(read) == {
        "accessLevel": "read",
        "capabilities": {"read": True, "manage": False},
    }
    manage = await _connect(
        log,
        scopes=(G + "gmail.modify",),
        issued=2,
        credential_id="3b9f6a0e-7c2d-4e1f-9a8b-5c4d3e2f1a0c",
    )
    assert store.connector_permissions(manage) == {
        "accessLevel": "manage",
        "capabilities": {"read": True, "manage": True},
    }
    dead = await store.advance_credential(
        log,
        hushh_id=OWNER,
        connector_id="gmail",
        expected_generation=manage.generation,
        expected_credential_id=manage.credential_id,
        needs_reauth=True,
    )
    assert (
        store.connector_permissions(dead)
        == store.connector_permissions(None)
        == {"accessLevel": None, "capabilities": {"read": False, "manage": False}}
    )


async def test_an_answer_missing_the_narrowed_scope_is_refused(log):
    await _connect(log)
    fake = _Google(_ok(scope="openid"))
    with pytest.raises(ConnectorTokenError) as refused:
        await _source(log, fake).access_token("gmail")
    assert refused.value.code == SCOPE_NOT_GRANTED


async def test_the_cache_holds_until_ninety_seconds_before_expiry(log):
    await _connect(log)
    now = [1000.0]
    fake = _Google(_ok("first"), _ok("second"))
    source = _source(log, fake, clock=lambda: now[0])

    assert await source.access_token("gmail") == "first"
    now[0] = 1000.0 + 3600 - 91
    assert await source.access_token("gmail") == "first", "still outside the skew"
    now[0] = 1000.0 + 3600 - 89
    assert await source.access_token("gmail") == "second", "inside the skew: refreshed"
    assert len(fake.forms) == 2


async def test_concurrent_asks_share_one_refresh(log):
    await _connect(log)
    fake = _Google()
    source = _source(log, fake)

    tokens = await asyncio.gather(*(source.access_token("gmail") for _ in range(10)))

    assert set(tokens) == {"ya29.access-secret"}
    assert len(fake.forms) == 1, "single flight per connector"


async def test_invalid_grant_marks_needs_reauth_in_the_log(log, caplog):
    caplog.set_level(logging.DEBUG)
    await _connect(log)
    fake = _Google((400, {"error": "invalid_grant", "error_description": REFRESH}))
    source = _source(log, fake)

    with pytest.raises(ConnectorTokenError) as refused:
        await source.access_token("gmail")

    assert refused.value.code == NEEDS_REAUTH
    held = store.active_connector_credential("gmail")
    assert held.status == "needs_reauth" and held.refresh_token == "" and held.generation == 2
    reread, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
    assert reread["gmail"].status == "needs_reauth", "durable, not just in memory"
    with pytest.raises(ConnectorTokenError) as again:
        await source.access_token("gmail")
    assert again.value.code == NEEDS_REAUTH and len(fake.forms) == 1, "Google is not asked again"
    assert store.connector_states() == {
        "gmail": "needs_reauth",
        "calendar": "absent",
        "drive": "absent",
        "contacts": "absent",
    }
    assert REFRESH not in caplog.text


async def test_a_rotated_refresh_token_is_recorded_as_the_next_generation(log):
    await _connect(log)
    fake = _Google(_ok(refresh_token="1//rotated"))
    await _source(log, fake).access_token("gmail")
    held, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
    assert held["gmail"].refresh_token == "1//rotated" and held["gmail"].generation == 2
    # A writer holding the old generation does not overwrite the rotation.
    stale = await store.advance_credential(
        log, hushh_id=OWNER, connector_id="gmail", expected_generation=1, needs_reauth=True
    )
    assert stale.generation == 2 and stale.status == "connected"


@pytest.mark.parametrize("rotation", [False, True])
@pytest.mark.parametrize("replacement", [False, True])
async def test_an_inflight_refresh_cannot_survive_disconnect_or_change_a_replacement(
    log, rotation, replacement
):
    await _connect(log)
    new_id = "3b9f6a0e-7c2d-4e1f-9a8b-5c4d3e2f1a0c"

    async def post(_url, _form):
        await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
        if replacement:
            await _connect(log, issued=2, credential_id=new_id)
        extra = {"refresh_token": "1//stale-rotation"} if rotation else {}
        return _ok("stale-access", **extra)

    source = _source(log, post)
    with pytest.raises(ConnectorTokenError):
        await source.access_token("gmail")
    assert source._cache == {}, "a refresh admitted under the old login cannot escape"
    held, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
    if replacement:
        assert held["gmail"].credential_id == new_id and held["gmail"].refresh_token == REFRESH
        assert held["gmail"].generation == 1, (
            "same generation, different credential: CAS must refuse"
        )
    else:
        assert "gmail" not in held


async def test_invalid_grant_of_an_old_login_does_not_mark_a_replacement_dead(log):
    await _connect(log)

    async def post(_url, _form):
        await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
        await _connect(log, issued=2, credential_id="3b9f6a0e-7c2d-4e1f-9a8b-5c4d3e2f1a0c")
        return 400, {"error": "invalid_grant"}

    with pytest.raises(ConnectorTokenError):
        await _source(log, post).access_token("gmail")
    assert store.active_connector_credential("gmail").status == store.STATUS_CONNECTED


async def test_an_unreadable_store_is_never_read_as_not_connected(log):
    class _Broken:
        async def replay(self):
            raise OSError("down")

    await store.load_connector_credentials(_Broken())
    with pytest.raises(ConnectorTokenError) as refused:
        await _source(log, _Google()).access_token("gmail")
    assert refused.value.code == "CREDENTIALS_UNAVAILABLE"
    assert store.connector_states() is None


async def test_the_store_rechecks_the_floor_under_its_own_compare_and_set(log):
    """Two writes that both opened against the same floor cannot both land."""
    from hushh_mcp.services.pod_connector_credential_seal import ConnectorCredentialRefused

    await _connect(log)
    with pytest.raises(ConnectorCredentialRefused) as refused:
        await _connect(log)  # same issuedAtMs: a replay that raced past the seal's check
    assert refused.value.code == "STALE_CREDENTIAL"
    cleared = await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
    assert cleared is not None and cleared.refresh_token == REFRESH
    with pytest.raises(ConnectorCredentialRefused):
        await _connect(log)  # the floor survives a disconnect: still a rollback


@pytest.mark.parametrize("failure", ["PodLogConflict", "PodLogFenced", "ConnectorStoreMissing"])
async def test_a_write_that_cannot_land_is_a_typed_refusal_never_a_raw_store_error(
    log, monkeypatch, failure
):
    """A rotation the log refused is CREDENTIALS_UNAVAILABLE; a dead grant stays NEEDS_REAUTH."""
    from hushh_mcp.services import pod_commit_log

    error = getattr(pod_commit_log, failure, None) or getattr(store, failure)
    await _connect(log)

    async def refused_write(*_args: Any, **_kwargs: Any) -> None:
        raise error("refused")

    monkeypatch.setattr(store, "advance_credential", refused_write)
    with pytest.raises(ConnectorTokenError) as rotated:
        await _source(log, _Google(_ok(refresh_token="1//rotated"))).access_token("gmail")
    assert rotated.value.code == "CREDENTIALS_UNAVAILABLE"
    with pytest.raises(ConnectorTokenError) as dead:
        await _source(log, _Google((400, {"error": "invalid_grant"}))).access_token("gmail")
    assert dead.value.code == NEEDS_REAUTH, (
        "the login is dead at Google whether or not it is written"
    )


@pytest.mark.parametrize(
    ("state", "code", "reason"),
    [
        ("absent", None, "google_not_connected"),
        ("needs_reauth", None, "google_reauthorization_required"),
        ("connected", NOT_CONNECTED, "google_not_connected"),
        ("connected", NEEDS_REAUTH, "google_reauthorization_required"),
        ("connected", SCOPE_NOT_GRANTED, "google_permission_required"),
        ("connected", "PROVIDER_UNREACHABLE", None),
        ("connected", "LEVEL_UNSUPPORTED", None),
    ],
)
async def test_pod_connection_recovery_reason_only_names_actual_grant_failures(
    monkeypatch, state, code, reason
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections

    held = None if state == "absent" else SimpleNamespace(status=state, credential_id="synthetic")
    monkeypatch.setattr(store, "active_connector_credential", lambda service, **_kwargs: held)
    source = SimpleNamespace(access_token=AsyncMock(side_effect=ConnectorTokenError(code)))
    connections = PodGoogleConnections(token_source=source, owner_user_id=OWNER)
    with pytest.raises(GoogleConnectionError) as error:
        await connections.access_token(user_id=OWNER, service="calendar", access_level="read")
    assert error.value.reason_code == reason
    assert source.access_token.await_count == (1 if state == "connected" else 0)
    source.access_token.reset_mock()
    with pytest.raises(GoogleConnectionError) as mismatch:
        await connections.access_token(
            user_id="other-owner", service="calendar", access_level="read"
        )
    assert mismatch.value.status_code == 403 and mismatch.value.reason_code is None
    source.access_token.assert_not_awaited()


def _install_recovery(log, monkeypatch, **limits):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_session_authority
    from hushh_mcp.services.pod_recovery_projection import OwnerRecoveryProjection

    authority = SimpleNamespace(
        store=SimpleNamespace(_log=log),
        recovery_projection=OwnerRecoveryProjection(owner=OWNER, **limits),
        require_held=AsyncMock(),
    )
    monkeypatch.setattr(pod_session_authority, "_ACTIVE", authority)
    return authority


async def test_verified_connector_tail_keeps_account_floors_and_actual_head(
    log, monkeypatch, tmp_path
):
    from hushh_mcp.services.pod_commit_log import PodLogFenced
    from hushh_mcp.services.pod_connector_credential_seal import ConnectorCredentialRefused

    primary = await _connect(log)
    extra = await _connect(
        log,
        issued=2,
        credential_id="11111111-2222-4333-8444-555555555555",
        subject="22222222",
        mail_account={"mode": "add"},
    )
    authority = _install_recovery(log, monkeypatch)
    await authority.recovery_projection.recover(log)
    # The request resolves a fresh handle, not the log object used during startup.
    current = PodCommitLog(LocalObjectStore(str(tmp_path / "s")), b"\x07" * 32, owner_id=OWNER)
    reads = []
    original = current._store.get

    async def track(key):
        if key.startswith("records/"):
            reads.append(key)
        return await original(key)

    monkeypatch.setattr(current._store, "get", track)
    held, floors = await store.read_connector_credentials(current, hushh_id=OWNER)
    assert len(held) == 2 and floors == {"gmail": 2}
    assert reads == []
    await log.append("unrelated", {})
    await store.read_connector_credentials(current, hushh_id=OWNER)
    assert len(reads) == 1
    # The retained credential ends at seq 2, but append must use the full head (3).
    with pytest.raises(store.MailAccountAlreadyConnected) as duplicate:
        await _connect(
            current, issued=3, subject=extra.account_subject, mail_account={"mode": "add"}
        )
    assert duplicate.value.account_id == extra.account_id
    with pytest.raises(ConnectorCredentialRefused, match="MAIL_ACCOUNT_CHANGED"):
        await _connect(current, issued=3, credential_id=extra.credential_id)
    assert store.active_connector_credential("gmail") == primary
    assert (
        await store.clear_connector_credential(
            current, hushh_id=OWNER, connector_id="gmail", account_id=extra.account_id
        )
        == extra
    )
    with pytest.raises(ConnectorCredentialRefused, match="STALE_CREDENTIAL"):
        await _connect(current, issued=2)
    assert await store.read_connector_credentials(current, hushh_id=OWNER) == (
        {"gmail": primary},
        {"gmail": 2},
    )
    await log.fence_for_erasure(owner_id=OWNER, attempt_id="erase")
    with pytest.raises(PodLogFenced):
        await store.read_connector_credentials(current, hushh_id=OWNER)


async def test_connector_recovery_fallback_and_fence_do_not_publish_credentials(
    log, monkeypatch, tmp_path
):
    from hushh_mcp.services.pod_commit_log import PodLogFenced

    await _connect(log, issued=7)
    await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
    authority = _install_recovery(log, monkeypatch, max_records=1)
    other = PodCommitLog(LocalObjectStore(str(tmp_path / "other")), b"\x07" * 32, owner_id=OWNER)
    assert await store.read_connector_credentials(other, hushh_id=OWNER) == ({}, {})
    assert await store.read_connector_credentials(log, hushh_id=OWNER) == ({}, {"gmail": 7})
    assert authority.recovery_projection._uncached
    authority.require_held.side_effect = [None, None, PodLogFenced("lease lost during full replay")]
    with pytest.raises(PodLogFenced):
        await _connect(log, issued=8)
    assert store.held_connector_ids() == ()
    assert store.credentials_from_records(await log.replay(), hushh_id=OWNER) == ({}, {"gmail": 7})


async def test_client_configuration_failure_preserves_the_saved_login(log):
    """A client error cannot destroy a refresh token that works after configuration repair."""
    held = await _connect(log)
    fake = _Google((401, {"error": "unauthorized_client"}), _ok())
    source = _source(log, fake)
    with pytest.raises(ConnectorTokenError) as refusal:
        await source.access_token("gmail")
    assert refusal.value.code == "PROVIDER_UNREACHABLE"
    saved, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
    assert saved["gmail"] == held
    assert await source.access_token("gmail") == "ya29.access-secret"


async def test_competing_clear_invalidates_projected_rotation(log, monkeypatch):
    held = await _connect(log)
    authority = _install_recovery(log, monkeypatch)
    await authority.recovery_projection.recover(log)
    append = log.append

    async def competing_clear(kind, payload, *, expected_seq):
        monkeypatch.setattr(log, "append", append)
        await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
        return await append(kind, payload, expected_seq=expected_seq)

    monkeypatch.setattr(log, "append", competing_clear)
    assert (
        await store.advance_credential(
            log,
            hushh_id=OWNER,
            connector_id="gmail",
            expected_generation=held.generation,
            expected_credential_id=held.credential_id,
            refresh_token="synthetic-rotation",
        )
        is None
    )
    assert store.held_connector_ids() == ()
    assert await store.read_connector_credentials(log, hushh_id=OWNER) == ({}, {"gmail": 1})


async def test_rotated_oauth_client_projects_needs_reauth_across_inventory_and_advances_log(
    log, monkeypatch
):
    primary = await _connect(log, mail_account={"mode": "add"})
    secondary = await _connect(
        log,
        issued=2,
        credential_id="22222222-3333-4444-8555-666666666666",
        subject="33333333",
        mail_account={"mode": "add"},
    )
    assert store.effective_credential_status(primary) == store.STATUS_CONNECTED

    # Negative control: an unset env var must not degrade read-time status.
    monkeypatch.delenv("GOOGLE_IOS_CONNECTOR_CLIENT_ID", raising=False)
    assert store.effective_credential_status(primary) == store.STATUS_CONNECTED

    # Active OAuth client rotation (e.g. v1 -> v2 project cutover) projects needs_reauth immediately.
    rotated_client = "987654321098-zyxwvutsrqponmlk.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_IOS_CONNECTOR_CLIENT_ID", rotated_client)
    assert store.effective_credential_status(primary) == store.STATUS_NEEDS_REAUTH
    assert store.effective_credential_status(secondary) == store.STATUS_NEEDS_REAUTH
    assert store.connector_states()["gmail"] == store.STATUS_NEEDS_REAUTH

    from unittest.mock import AsyncMock

    from api.routes.one import pod_connectors, pod_mail_accounts

    monkeypatch.setattr(pod_connectors, "_admit", AsyncMock())
    monkeypatch.setattr(pod_mail_accounts, "admit_owner_local", AsyncMock())
    status_body = await pod_connectors.run_connector_get("gmail", consent_token="tok", log=log)
    assert status_body["status"] == store.STATUS_NEEDS_REAUTH
    assert status_body["capabilities"] == {"read": False, "manage": False}

    inventory = await pod_mail_accounts.account_inventory(
        consent_token="tok", connector_id="gmail", log=log
    )
    assert [row["status"] for row in inventory["accounts"]] == [
        store.STATUS_NEEDS_REAUTH,
        store.STATUS_NEEDS_REAUTH,
    ]
    assert all(
        row["capabilities"] == {"read": False, "manage": False} for row in inventory["accounts"]
    )

    fake = _Google(_ok("must-not-call-google"))
    source = _source(log, fake)
    with pytest.raises(ConnectorTokenError) as exc_info:
        await source.access_token("gmail")
    assert exc_info.value.code == NEEDS_REAUTH
    assert fake.forms == []
    # Non-destructive: sealed refresh token survives transient env rollback, while effective status is needs_reauth.
    assert store.active_connector_credential("gmail").refresh_token == REFRESH
    assert (
        store.effective_credential_status(store.active_connector_credential("gmail"))
        == store.STATUS_NEEDS_REAUTH
    )
    monkeypatch.setenv("GOOGLE_IOS_CONNECTOR_CLIENT_ID", CLIENT)
    assert (
        store.effective_credential_status(store.active_connector_credential("gmail"))
        == store.STATUS_CONNECTED
    )


async def test_modular_provider_validator_and_active_account_fallback_on_rotated_primary(
    log, monkeypatch
):
    """Any connector provider inherits client-config validation and active_connector_credential prefers live extras."""
    # 1. Modular non-Google provider client-config validator registry + negative control.
    custom_cred = store.ConnectorCredential(
        credential_id="aaaa1111-2222-4333-8444-555555555555",
        connector_id="hubspot",
        provider="hubspot",
        account_subject="hs-user-1",
        granted_scopes=("crm.objects.contacts.read",),
        client_profile="curated_oauth",
        client_id="hs-client-v1",
        generation=1,
        status=store.STATUS_CONNECTED,
        connected_at_ms=100,
        issued_at_ms=100,
        refresh_token="hs-refresh-secret",
    )
    active_hs_client = ["hs-client-v1"]
    monkeypatch.setitem(
        store._PROVIDER_CLIENT_VALIDATORS,
        "hubspot",
        lambda cred: cred.client_id == active_hs_client[0],
    )
    assert store.effective_credential_status(custom_cred) == store.STATUS_CONNECTED
    active_hs_client[0] = "hs-client-v2"
    assert store.effective_credential_status(custom_cred) == store.STATUS_NEEDS_REAUTH

    # 2. When primary account is on a rotated OAuth client profile, active_connector_credential falls back to a valid secondary account.
    WEB_CLIENT = "111222333444-webactiveclient.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_ID", WEB_CLIENT)
    await _connect(log, mail_account={"mode": "add"})
    secondary = await _connect(
        log,
        client_profile="hussh_web",
        client_id=WEB_CLIENT,
        issued=2,
        credential_id="22222222-3333-4444-8555-777777777777",
        subject="77777777",
        mail_account={"mode": "add"},
    )
    monkeypatch.setenv(
        "GOOGLE_IOS_CONNECTOR_CLIENT_ID",
        "987654321098-rotatedios.apps.googleusercontent.com",
    )
    resolved = store.active_connector_credential("gmail")
    assert resolved is not None
    assert resolved.credential_id == secondary.credential_id
    assert store.effective_credential_status(resolved) == store.STATUS_CONNECTED


async def test_cached_read_never_renews_or_uses_a_stale_or_bridged_grant(log):
    from dataclasses import replace

    from hushh_mcp.services.pod_connector_tokens import SKEW_S

    held = await _connect(log)
    now = [1000.0]
    fake = _Google(_ok("cached"), (400, {"error": "invalid_grant"}))
    source = _source(log, fake, clock=lambda: now[0])
    with pytest.raises(ConnectorTokenError):
        source.cached_read(held, "read")
    assert not fake.forms
    assert await source.access_token("gmail") == source.cached_read(held, "read") == "cached"
    for invalid in (
        replace(held, generation=2),
        replace(held, client_profile=store.HUB_BRIDGED_PROFILE),
    ):
        store.set_active_connector_credentials({"gmail": invalid})
        with pytest.raises(ConnectorTokenError):
            source.cached_read(invalid, "read")
    store.set_active_connector_credentials({"gmail": held})
    now[0] += 3600 - SKEW_S
    with pytest.raises(ConnectorTokenError):
        source.cached_read(held, "read")
    assert len(fake.forms) == 1
    assert store.active_connector_credential("gmail") == held
