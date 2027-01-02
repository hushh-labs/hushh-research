"""Gmail read in the owner's own agent: its own login, the same bounds, no hub door.

Covers ``pod_gmail_local``: the stand-in for the hub service's three credential seams
runs the unchanged ``GmailMetadataReader``; the email specialist's local port keeps the
``EmailReadOptions`` bounds, the signed ``MailObservation`` round trip and the
fail-closed ``expect_account``; the port is chosen only in an owner-cloud agent that
holds a Gmail login; and nothing reaches ``PodHubClient.read_specialist``.
"""

from __future__ import annotations

import pytest

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.pod_gmail_local import (
    HubTableRefused,
    PodGmailConnection,
    PodLocalEmailReadPort,
    email_read_port,
)
from hushh_mcp.services.pod_specialist_runtime import (
    PodEmailReadPort,
    PodSpecialistInformationUnavailable,
)
from tests import pod_connector_harness as h

# ruff: noqa: S106 -- token-shaped strings below name test fixtures, not credentials.


async def _local_verifier(*_a, **_k):  # the pod session authority's verifier stand-in
    raise AssertionError("the port never calls the verifier itself")


OWNER_SESSION = ("pod-session:sid", _local_verifier)


@pytest.fixture
def agent(monkeypatch, tmp_path):
    log, tokens, google = h.install(
        monkeypatch, tmp_path, connectors={"gmail": h.credential("gmail", h.SCOPES["gmail"])}
    )
    from hushh_mcp.services import pod_hub_client

    def _hub(*_a, **_k):
        raise AssertionError("an owner-cloud agent must never read a hub door")

    monkeypatch.setattr(pod_hub_client.PodHubClient, "read_specialist", _hub)
    h.route_inbox(google)
    yield log, tokens, google
    h.uninstall()


async def test_nudges_and_search_read_gmail_with_the_agents_own_token(agent):
    _log, tokens, google = agent
    port = email_read_port(h.OWNER_UID, "hub-scope-token-never-used", *OWNER_SESSION)
    assert isinstance(port, PodLocalEmailReadPort)
    assert port._scope_token == "", "the local port carries no hub scope token at all"

    state = await port.list_nudges(user_id=h.OWNER_UID, limit=5)
    results = await port.search_inbox(user_id=h.OWNER_UID, query="from:ravi", limit=2)

    assert isinstance(state, dict)
    assert [r["subject"] for r in results] == ["Hello", "Hello"]
    assert set(tokens.asks) == {("gmail", "read")}
    hosts = {r.url.host for r in google.requests}
    assert hosts == {"gmail.googleapis.com"}, "Gmail only: no Hussh host is on this path"
    assert all(r.headers["authorization"] == "Bearer ya29.gmail.read" for r in google.requests)


async def test_a_metadata_read_issues_an_observation_that_revalidates_locally(agent):
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def owner_ok() -> None:
        return None

    reader = port.metadata_reader(gmail=port, user_id=h.OWNER_UID, require_access=owner_ok)
    page = await reader.read("list_recent", {"limit": 2, "mailbox": "inbox"})
    await reader.require_current()

    assert page["metadata_only"] is True
    assert len(page["untrusted_external_content"]) == 2
    first = page["untrusted_external_content"][0]
    assert (
        first["gmail_web_link"]
        == "https://mail.google.com/mail/?authuser=owner%40example.com#all/t-m1"
    )
    assert first["thread_ref"] == "thread:1"
    assert "body" not in first


async def test_owner_read_settles_only_returned_notification_ids_and_fences_replay(
    agent, monkeypatch
):
    from hushh_mcp.services import pod_gmail_doorbell as bell

    _log, _tokens, google = agent
    doorbell = bell.PodGmailDoorbell()
    monkeypatch.setattr(bell, "_DOORBELL", doorbell)
    monkeypatch.setattr(bell, "_LISTENERS", [])
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {
            "historyId": "130",
            "history": [
                {
                    "messagesAdded": [
                        {"message": {"id": "m1"}},
                        {"message": {"id": "m2"}},
                    ]
                }
            ],
        },
    )
    await doorbell.stored_point()
    await doorbell._store(100, h.EMAIL)
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    old_delivery = await doorbell.queued_work()
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def allowed():
        return None

    reader = port.metadata_reader(
        gmail=port,
        user_id=h.OWNER_UID,
        require_access=allowed,
        expect_account=h.SUBJECT,
    )
    await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
    assert reader.offered_message_ids() == ("m1",)
    assert (await doorbell.queued_work())["messageIds"] == ["m2"]
    assert google.calls("POST", f"{h.GMAIL}/messages/m1/modify") == []
    # New notification work cannot be settled by an older read receipt.
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {
            "historyId": "150",
            "history": [{"messagesAdded": [{"message": {"id": "m3"}}]}],
        },
    )
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "140"})
    with pytest.raises(ValueError, match="WORK_CHANGED_RETRY"):
        await doorbell.acknowledge_read(old_delivery, ("m2",))
    assert (await doorbell.queued_work())["messageIds"] == ["m2", "m3"]
    # A deleted message must not permanently consume backlog capacity; only a
    # provider-confirmed 404 under this owner's current grant can release it.
    google.on("GET", f"{h.GMAIL}/messages/m2", {"error": "not found"}, status=404)
    google.on("GET", f"{h.GMAIL}/messages/m3", {"error": "not found"}, status=404)
    delivery = await doorbell.queued_work()
    await doorbell.reconcile_missing(delivery, allowed)
    assert await doorbell.queued_work() is None
    store.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail",
                h.SCOPES["gmail"],
                credential_id="99999999-2222-4333-8444-555555555555",
            )
        }
    )
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {
            "historyId": "180",
            "history": [{"messagesAdded": [{"message": {"id": "m4"}}]}],
        },
    )
    assert (await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "170"}))[
        "status"
    ] == "queued_for_owner_read"
    assert (await doorbell.queued_work())["messageIds"] == ["m4"]


async def test_a_reconnected_account_invalidates_the_observation(agent):
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def owner_ok() -> None:
        return None

    reader = port.metadata_reader(gmail=port, user_id=h.OWNER_UID, require_access=owner_ok)
    await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
    store.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail", h.SCOPES["gmail"], credential_id="99999999-2222-4333-8444-555555555555"
            )
        }
    )

    with pytest.raises(GmailMetadataError) as refused:
        await reader.require_current()
    assert refused.value.code == "connection_changed"


async def test_ids_from_an_earlier_list_fail_closed(agent):
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def owner_ok() -> None:
        return None

    with pytest.raises(GmailMetadataError) as refused:
        port.metadata_reader(
            gmail=port, user_id=h.OWNER_UID, require_access=owner_ok, expect_account="sub-x"
        )
    assert refused.value.code == "connection_changed"


async def test_a_foreign_owner_is_refused_before_any_read(agent):
    _log, tokens, google = agent
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
    with pytest.raises(PermissionError):
        await port.list_nudges(user_id="someone-else")
    assert tokens.asks == [] and google.requests == []


async def test_no_gmail_login_reads_as_connect_required_or_unavailable(agent):
    store.set_active_connector_credentials({})
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def owner_ok() -> None:
        return None

    reader = port.metadata_reader(gmail=port, user_id=h.OWNER_UID, require_access=owner_ok)
    with pytest.raises(GmailMetadataError) as refused:
        await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
    assert refused.value.code == "connect_required"
    with pytest.raises(PodSpecialistInformationUnavailable):
        await port.list_nudges(user_id=h.OWNER_UID)


async def test_the_reader_bounds_are_the_hub_doors_bounds(agent):
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
    with pytest.raises(ValueError):
        await port._read(h.OWNER_UID, operation="search", limit=26, query="x")


def test_inherited_hub_table_paths_refuse_instead_of_degrading(agent):
    with pytest.raises(HubTableRefused):
        _ = PodGmailConnection(h.OWNER_UID).db


def test_every_owner_cloud_agent_stays_local_even_without_a_login(agent, monkeypatch):
    assert isinstance(email_read_port(h.OWNER_UID, "t"), PodLocalEmailReadPort)

    store.set_active_connector_credentials({})
    door = email_read_port(h.OWNER_UID, "t")
    assert isinstance(door, PodLocalEmailReadPort), "a missing login never grants hub access"

    store.set_active_connector_credentials({"gmail": h.credential("gmail", h.SCOPES["gmail"])})
    monkeypatch.delenv("HUSSH_POD_KMS_KEY")
    assert type(email_read_port(h.OWNER_UID, "t")) is PodEmailReadPort, "hosted pod: door"

    monkeypatch.setenv("HUSSH_POD_KMS_KEY", "projects/p/locations/l/keyRings/r/cryptoKeys/k")
    monkeypatch.setattr(store, "_LOAD_FAILED", True)
    assert isinstance(email_read_port(h.OWNER_UID, "t"), PodLocalEmailReadPort), (
        "an unreadable login store stays local and fails closed, never the hub"
    )


async def test_a_turn_the_hub_admitted_gets_no_mail_from_the_agents_own_login(agent):
    _log, tokens, google = agent
    hub_turns = [("hub-verified-consent-token", None), ("pod-session:sid", None)]
    hub_turns.append(("hub-verified-consent-token", _local_verifier))
    for turn_token, verifier in hub_turns:
        port = email_read_port(h.OWNER_UID, "hub-email-scope", turn_token, verifier)
        assert isinstance(port, PodLocalEmailReadPort), "never the hub door either"
        with pytest.raises(PermissionError):
            port.require_owner_session()
        with pytest.raises(PermissionError):
            await port.list_nudges(user_id=h.OWNER_UID)
        with pytest.raises(PermissionError):
            await port.search_inbox(user_id=h.OWNER_UID, query="from:ravi")
    assert tokens.asks == [] and google.requests == []


async def test_pod_local_email_preflight_checks_connection_without_llm_or_network(
    agent, monkeypatch
):
    _log, tokens, google = agent
    port = email_read_port(h.OWNER_UID, "hub-scope-token-never-used", *OWNER_SESSION)
    assert isinstance(port, PodLocalEmailReadPort)
    assert await port.preflight_mail_read_status(user_id=h.OWNER_UID) is None

    store.set_active_connector_credentials({})
    assert await port.preflight_mail_read_status(user_id=h.OWNER_UID) == "connect_required"

    store.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail",
                h.SCOPES["gmail"],
                status=store.STATUS_NEEDS_REAUTH,
            )
        }
    )
    assert await port.preflight_mail_read_status(user_id=h.OWNER_UID) == "reconnect_required"

    store.set_active_connector_credentials(
        {"gmail": h.credential("gmail", ("https://www.googleapis.com/auth/gmail.send",))}
    )
    assert await port.preflight_mail_read_status(user_id=h.OWNER_UID) == "reconnect_required"
    assert tokens.asks == [] and google.requests == []

    # Negative control: a hub-admitted turn cannot bypass owner_session checks.
    hub_port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=False)
    with pytest.raises(PermissionError):
        await hub_port.preflight_mail_read_status(user_id=h.OWNER_UID)


def test_gmail_singletons_bind_pod_connection_in_personal_sandbox_and_project_modify_scopes(
    agent, monkeypatch
):
    from hushh_mcp.services.gmail_labels_drafts_settings_service import (
        get_gmail_labels_drafts_settings_service,
    )
    from hushh_mcp.services.gmail_receipts_service import (
        GmailReceiptsService,
        get_gmail_receipts_service,
    )

    # Personal Sandbox / owner-cloud runtime uses PodGmailConnection (no hub Cloud SQL).
    svc = get_gmail_receipts_service()
    assert isinstance(svc, PodGmailConnection)
    labels_svc = get_gmail_labels_drafts_settings_service()
    assert isinstance(labels_svc._gmail, PodGmailConnection)

    # gmail.modify projects readonly, compose, and send for draft/send/modify tools.
    store.set_active_connector_credentials(
        {"gmail": h.credential("gmail", ("https://www.googleapis.com/auth/gmail.modify",))}
    )
    row = svc._fetch_connection_row(user_id=h.OWNER_UID)
    assert row is not None
    scopes = set(row["scope_csv"].split())
    assert "https://www.googleapis.com/auth/gmail.readonly" in scopes
    assert "https://www.googleapis.com/auth/gmail.compose" in scopes
    assert "https://www.googleapis.com/auth/gmail.send" in scopes

    # Negative control: gmail.readonly does NOT project compose or send.
    store.set_active_connector_credentials(
        {"gmail": h.credential("gmail", ("https://www.googleapis.com/auth/gmail.readonly",))}
    )
    ro_row = svc._fetch_connection_row(user_id=h.OWNER_UID)
    assert ro_row is not None
    ro_scopes = set(ro_row["scope_csv"].split())
    assert "https://www.googleapis.com/auth/gmail.readonly" in ro_scopes
    assert "https://www.googleapis.com/auth/gmail.compose" not in ro_scopes
    assert "https://www.googleapis.com/auth/gmail.send" not in ro_scopes

    # Negative control: outside pod mode, hub singletons stay standard hub services.
    monkeypatch.delenv("HUSSH_POD_MODE", raising=False)
    monkeypatch.delenv("HUSSH_POD_KMS_KEY", raising=False)
    monkeypatch.delenv("HUSSH_SANDBOX_PROFILE", raising=False)
    assert type(get_gmail_receipts_service()) is GmailReceiptsService
    assert type(get_gmail_labels_drafts_settings_service()._gmail) is GmailReceiptsService


async def test_labels_drafts_service_requests_manage_token_for_pod_writes(agent):
    from hushh_mcp.services.gmail_labels_drafts_settings_service import (
        _GMAIL_COMPOSE_SCOPE,
        _GMAIL_MODIFY_SCOPE,
        _GMAIL_READONLY_SCOPE,
        GmailLabelsDraftsSettingsService,
    )

    _log, tokens, _google = agent
    store.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail",
                (_GMAIL_READONLY_SCOPE, _GMAIL_MODIFY_SCOPE),
            )
        }
    )
    svc = GmailLabelsDraftsSettingsService(
        gmail=PodGmailConnection(h.OWNER_UID, token_source=tokens)
    )
    await svc._token_for_scope(user_id=h.OWNER_UID, required_scope=_GMAIL_COMPOSE_SCOPE)
    assert tokens.asks[-1][:2] == ("gmail", "manage")
    await svc._token_for_scope(user_id=h.OWNER_UID, required_scope=_GMAIL_READONLY_SCOPE)
    assert tokens.asks[-1][:2] == ("gmail", "read")


async def test_pod_gmail_modify_grant_enables_send_grant_identity(agent):
    from hushh_mcp.services.gmail_receipts_service import GmailApiError

    _log, tokens, _google = agent
    store.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail",
                (
                    "https://www.googleapis.com/auth/gmail.readonly",
                    "https://www.googleapis.com/auth/gmail.modify",
                ),
            )
        }
    )
    conn = PodGmailConnection(h.OWNER_UID, token_source=tokens)
    conn._email = "owner@example.com"
    identity = await conn.send_grant_identity(user_id=h.OWNER_UID)
    assert identity["account_label"] == "owner@example.com"
    assert identity["grant_generation"] >= 1

    # Combined readonly + modify grant must mint manage-level tokens for send and compose,
    # never narrow to gmail.readonly.
    send_tok = await conn.get_send_access_token(user_id=h.OWNER_UID, expected_sender=identity)
    assert send_tok == "ya29.gmail.manage"
    assert tokens.asks[-1][:2] == ("gmail", "manage")

    compose_identity = await conn.compose_grant_identity(user_id=h.OWNER_UID)
    compose_tok = await conn.get_compose_access_token(
        user_id=h.OWNER_UID, expected_sender=compose_identity
    )
    assert compose_tok == "ya29.gmail.manage"
    assert tokens.asks[-1][:2] == ("gmail", "manage")

    # Negative control: readonly-only grant is refused before requesting a manage token.
    asks_before = len(tokens.asks)
    store.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail",
                ("https://www.googleapis.com/auth/gmail.readonly",),
            )
        }
    )
    with pytest.raises(GmailApiError) as send_err:
        await conn.get_send_access_token(user_id=h.OWNER_UID)
    assert send_err.value.code == "GMAIL_SEND_PERMISSION_REQUIRED"
    with pytest.raises(GmailApiError) as compose_err:
        await conn.get_compose_access_token(user_id=h.OWNER_UID)
    assert compose_err.value.code == "GMAIL_COMPOSE_PERMISSION_REQUIRED"
    assert len(tokens.asks) == asks_before


async def test_draft_edit_uses_listed_revision_and_original_mime(agent, monkeypatch):
    import base64
    from email import policy
    from email.message import EmailMessage
    from email.parser import BytesParser
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    import httpx

    from hushh_mcp.agents.email import workspace_tools
    from hushh_mcp.services.gmail_labels_drafts_settings_service import (
        GmailLabelsDraftsSettingsService,
    )
    from hushh_mcp.services.gmail_receipts_service import GmailApiError

    _, tokens, google = agent
    store.set_active_connector_credentials(
        {"gmail": h.credential("gmail", h.SCOPES["gmail_manage"])}
    )
    service = GmailLabelsDraftsSettingsService(
        gmail=PodGmailConnection(h.OWNER_UID, token_source=tokens)
    )
    monkeypatch.setattr(workspace_tools, "_owner_id", AsyncMock(return_value=h.OWNER_UID))
    monkeypatch.setattr(
        workspace_tools, "get_gmail_labels_drafts_settings_service", lambda: service
    )
    message = EmailMessage()
    message["To"] = "pat@example.test"
    message["Cc"] = "keep@example.test"
    message["Bcc"] = "remove@example.test"
    message["In-Reply-To"] = "<previous@example.test>"
    message["References"] = "<original@example.test> <previous@example.test>"
    message.set_content("परीक्षा " * 1500 + "important ending")
    message.add_alternative("<p><strong>Important</strong></p>", subtype="html")
    message.add_attachment(
        b"file content", maintype="application", subtype="pdf", filename="document.pdf"
    )
    url = f"{h.GMAIL}/drafts"
    google.on("GET", url, {"drafts": [{"id": "d1"}]})
    google.on(
        "GET",
        url + "/d1",
        {
            "id": "d1",
            "message": {
                "id": "v1",
                "threadId": "thread1",
                "raw": base64.urlsafe_b64encode(message.as_bytes()).decode(),
            },
        },
    )
    google.on("PUT", url + "/d1", {"id": "d1"})
    context = SimpleNamespace(state={})
    await workspace_tools.gmail_manage_drafts(context, action="list")
    result = await workspace_tools.gmail_manage_drafts(
        context, action="update", ordinal=1, bcc="", subject="Changed"
    )
    assert result["status"] == "draft_saved" and not result["sent"]
    assert "proposal_id" not in result and "_prepared" not in result
    (request,) = google.calls("PUT", url + "/d1")
    payload = h.body(request)["message"]
    assert payload["threadId"] == "thread1"
    updated = BytesParser(policy=policy.default).parsebytes(
        base64.urlsafe_b64decode(payload["raw"])
    )
    assert (
        updated["Subject"] == "Changed" and updated["Cc"] == message["Cc"] and "Bcc" not in updated
    )
    for name in ("In-Reply-To", "References"):
        assert updated[name] == message[name]
    for part in ("plain", "html"):
        assert (
            updated.get_body((part,)).get_content().strip()
            == message.get_body((part,)).get_content().strip()
        )
    assert next(updated.iter_attachments()).get_content() == b"file content"
    for version in ("v1", "v2"):
        with pytest.raises(GmailApiError) as refused:
            await service.update_draft(
                user_id=h.OWNER_UID, draft_id="d1", version=version, body="loses rich parts"
            )
        assert refused.value.code == (
            "GMAIL_DRAFT_UNSUPPORTED" if version == "v1" else "GMAIL_DRAFT_CHANGED"
        )
    assert len(google.calls("PUT", url + "/d1")) == 1
    google.routes[("DELETE", url + "/d1")] = lambda _: httpx.Response(403)
    with pytest.raises(GmailApiError) as denied:
        await service.delete_draft(user_id=h.OWNER_UID, draft_id="d1")
    assert denied.value.status_code == 403


@pytest.mark.parametrize("changed", ["generation", "subject", "missing_email"])
async def test_named_login_rechecks_the_grant_after_access_before_tokens(agent, changed):
    """Reusing a slot or credential id must not defeat the original named grant."""
    from dataclasses import replace

    _, tokens, google = agent
    login = replace(h.credential("gmail", h.SCOPES["gmail"]), account_email=h.EMAIL)
    store.set_active_connector_credentials({"gmail": login})
    replacement = {
        "generation": replace(login, generation=login.generation + 1),
        "subject": replace(login, account_subject="another"),
        "missing_email": replace(login, account_email=""),
    }[changed]
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def change_during_authorization():
        store.set_active_connector_credentials({"gmail": replacement})

    reader = port.all_mail_reader(
        gmail=port,
        user_id=h.OWNER_UID,
        require_access=change_during_authorization,
        mailbox=h.EMAIL,
    )
    with pytest.raises(GmailMetadataError, match="connection_changed"):
        await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
    assert not tokens.asks and not google.requests


@pytest.mark.parametrize("switch", ["before_token", "after_token", "wrong_profile", "same"])
async def test_older_named_login_checks_identity_on_both_sides_of_token_fetch(
    agent, monkeypatch, switch
):
    """An addressless grant must prove the listed address before any message request."""
    _, tokens, google = agent
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_gmail_local._brokered_gmail_accounts",
        lambda *_: [{"account_id": "default", "google_email": h.EMAIL, "connected": True}],
    )
    if switch == "wrong_profile":
        google.on("GET", f"{h.GMAIL}/profile", {"emailAddress": "other@example.test"})
    replacement = h.credential(
        "gmail", h.SCOPES["gmail"], credential_id="replacement", subject="other"
    )
    fetch = PodGmailConnection._token

    async def changing(self, user_id, level):
        if switch == "before_token":
            store.set_active_connector_credentials({"gmail": replacement})
        token = await fetch(self, user_id, level)
        if switch == "after_token":
            store.set_active_connector_credentials({"gmail": replacement})
        return token

    monkeypatch.setattr(PodGmailConnection, "_token", changing)

    async def owner_ok():
        return None

    reader = port.all_mail_reader(
        gmail=port, user_id=h.OWNER_UID, require_access=owner_ok, mailbox=h.EMAIL
    )
    if switch == "same":
        page = await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
        assert len(page["untrusted_external_content"]) == 1
        assert google.calls("GET", f"{h.GMAIL}/profile")
    else:
        with pytest.raises(GmailMetadataError, match="connection_changed"):
            await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
        assert bool(tokens.asks) == (switch != "before_token")
        assert [request.url.path.rsplit("/", 1)[-1] for request in google.requests] == (
            ["profile"] if switch == "wrong_profile" else []
        )


@pytest.mark.parametrize("change", ["legacy", "changed_login", "wrong_address"])
async def test_secondary_broker_listing_binds_the_first_grant_and_confirms_legacy_address(
    agent, monkeypatch, change
):
    """A broker listing gives only an address, so pin its first matching grant before use."""
    from dataclasses import replace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_gmail_local as local

    _, _, google = agent
    login = h.credential("gmail", h.SCOPES["gmail"], account_id="work", credential_id="work")
    if change == "wrong_address":
        login = replace(login, account_email="other@example.test")
    primary = local._held
    monkeypatch.setattr(local, "_hosted_ace_brokered_gmail", lambda: True)
    monkeypatch.setattr(
        local,
        "_brokered_gmail_accounts",
        lambda *_: [{"account_id": "work", "google_email": h.EMAIL, "connected": True}],
    )
    monkeypatch.setattr(local, "_held", lambda key: login if key == "work" else primary(key))
    broker = AsyncMock(return_value=("synthetic", 60))
    monkeypatch.setattr(local, "brokered_access_token", broker)
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)

    async def owner_ok():
        nonlocal login
        if change == "changed_login":
            login = replace(login, credential_id="replacement")

    reader = port.all_mail_reader(
        gmail=port, user_id=h.OWNER_UID, require_access=owner_ok, mailbox=h.EMAIL
    )
    if change == "legacy":
        page = await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
        assert len(page["untrusted_external_content"]) == 1
        assert google.calls("GET", f"{h.GMAIL}/profile")
        broker.assert_awaited_once_with(login, "read")
    else:
        with pytest.raises(GmailMetadataError, match="connection_changed"):
            await reader.read("list_recent", {"limit": 1, "mailbox": "inbox"})
        broker.assert_not_awaited()
        assert not google.requests
