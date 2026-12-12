"""Multi-mailbox HTTP regression using the existing admitted pod harness."""

# ruff: noqa: S106 -- synthetic credentials only.
import uuid

from hushh_mcp.services import pod_connector_credentials
from hushh_mcp.services.pod_connector_credential_seal import seal_connector_credential
from hushh_mcp.services.pod_sealed_envelope import b64url_decode
from tests.test_pod_connector_doors import (
    HUB,
    OWNER,
    OWNER_SESSION,
    PATH,
    TRANSITION,
    VECTOR,
    _client,
    _id_token,
    _now_ms,
    pod,  # noqa: F401 -- shared pytest fixture
)


def _mail_envelope(issued: int, intent: dict) -> dict:
    sealed = seal_connector_credential(
        {**VECTOR["plaintext"], "mailAccount": intent},
        pod_public_key_raw=b64url_decode(VECTOR["podPublicKey"]),
        aad={**VECTOR["aad"], "issuedAtMs": issued, "credentialId": str(uuid.uuid4())},
    )
    return {"envelope": sealed, "transition": TRANSITION}


async def test_two_google_mailboxes_keep_separate_custody_and_targeted_disconnect(request):
    log, google = request.getfixturevalue("pod")
    client = _client()
    issued = _now_ms() - 1000
    accounts_path = PATH + "/accounts"
    first = _mail_envelope(issued, {"mode": "add"})
    assert client.put(PATH, json=first, headers=OWNER_SESSION).status_code == 200
    original = pod_connector_credentials.active_connector_credential("gmail")
    google.token_answer[1]["id_token"] = _id_token(
        sub="222222222", email="personal@example.com", email_verified=True
    )
    google.token_answer[1]["refresh_token"] = "synthetic-personal-refresh"
    second = _mail_envelope(issued + 1, {"mode": "add"})
    assert client.put(PATH, json=second, headers=OWNER_SESSION).status_code == 200
    accounts = client.get(accounts_path, headers=OWNER_SESSION).json()["accounts"]
    assert len(accounts) == 2
    personal = next(item for item in accounts if not item["isDefault"])
    assert personal["email"] == "personal@example.com"
    assert pod_connector_credentials.active_connector_credential("gmail") == original
    # Replaying a recorded native request retries transition cleanup, never code redemption.
    token_calls = len(google.calls)
    assert client.put(PATH, json=second, headers=OWNER_SESSION).status_code == 200
    assert len(google.calls) == token_calls
    # A worker can have a healthy but older projection than the durable log.
    pod_connector_credentials.set_active_connector_credentials({"gmail": original})
    duplicate = client.put(
        PATH, json=_mail_envelope(issued + 2, {"mode": "add"}), headers=OWNER_SESSION
    )
    assert (
        duplicate.status_code == 422
        and duplicate.json()["code"] == "MAIL_ACCOUNT_ALREADY_CONNECTED"
    )
    assert duplicate.json()["accountId"] == personal["accountId"]
    assert client.get(accounts_path, headers=OWNER_SESSION).json()["accounts"] == accounts
    wrong = client.put(
        PATH,
        json=_mail_envelope(
            issued + 3,
            {
                "mode": "reconnect",
                "accountId": accounts[0]["accountId"],
                "credentialId": original.credential_id,
            },
        ),
        headers=OWNER_SESSION,
    )
    assert wrong.status_code == 422 and wrong.json()["code"] == "MAIL_ACCOUNT_MISMATCH"
    assert not google.revoked(), "duplicate or mismatched sign-in must not revoke an existing grant"
    # Reconnect only the selected mailbox, then reject a stale disconnect of its former credential.
    replacement = _mail_envelope(
        issued + 4,
        {
            "mode": "reconnect",
            "accountId": personal["accountId"],
            "credentialId": personal["credentialId"],
        },
    )
    assert client.put(PATH, json=replacement, headers=OWNER_SESSION).status_code == 200
    target = accounts_path + "/" + personal["accountId"]
    assert (
        client.delete(
            target, params={"credential_id": personal["credentialId"]}, headers=OWNER_SESSION
        ).status_code
        == 409
    )
    new_credential = replacement["envelope"]["aad"]["credentialId"]
    assert (
        client.delete(
            target, params={"credential_id": new_credential}, headers=OWNER_SESSION
        ).json()["status"]
        == "absent"
    )
    assert pod_connector_credentials.active_connector_credential("gmail") == original
    assert client.put(PATH, json=second, headers=OWNER_SESSION).json()["code"] == "STALE_CREDENTIAL"
    restored, _ = await pod_connector_credentials.read_connector_credentials(log, hushh_id=OWNER)
    assert list(restored) == ["gmail"]
    assert client.get(accounts_path, headers=HUB).status_code == 403


async def test_three_mailboxes_resolve_separate_refresh_grants_after_disconnect(
    request, monkeypatch
):
    from hushh_mcp.services.pod_connector_tokens import PodGoogleTokenSource

    log, google = request.getfixturevalue("pod")
    client = _client()
    issued = _now_ms() - 1000
    addresses = ["a@team.example", "b@team.example", "c@other.example"]
    for index, address in enumerate(addresses):
        google.token_answer[1]["id_token"] = _id_token(
            sub=str(10000 + index), email=address, email_verified=True
        )
        google.token_answer[1]["refresh_token"] = "fixture-" + address
        response = client.put(
            PATH, json=_mail_envelope(issued + index, {"mode": "add"}), headers=OWNER_SESSION
        )
        assert response.status_code == 200

    async def refresh(_url, form):
        return 200, {
            "access_token": "access-" + form["refresh_token"],
            "expires_in": 3600,
            "scope": "https://www.googleapis.com/auth/gmail.readonly",
        }

    tokens = PodGoogleTokenSource(log_resolver=lambda: log, post=refresh, clock=lambda: 1000)
    inventory = PATH + "/accounts"
    accounts = {
        row["email"]: row for row in client.get(inventory, headers=OWNER_SESSION).json()["accounts"]
    }
    assert set(accounts) == set(addresses)

    from hushh_mcp.services import pod_gmail_local, pod_mail_followups
    from hushh_mcp.services.pod_hub_client import PodHubClient

    monkeypatch.setattr(pod_gmail_local, "_hosted_ace_brokered_gmail", lambda: True)
    monkeypatch.setattr(pod_gmail_local, "google_token_source", lambda: tokens)

    def unexpected_broker(*args, **kwargs):
        raise AssertionError("a verified pod mailbox must use its own grant")

    monkeypatch.setattr(PodHubClient, "broker_google_connector_token", unexpected_broker)

    async def assess(operation, selection, *, delivery_context, **kwargs):
        connection, held = delivery_context
        row = connection._fetch_connection_row(user_id=OWNER)
        assert row["credential_id"] == selection.connection == held.credential_id
        return await connection._token(OWNER, "read")

    monkeypatch.setattr(pod_mail_followups, "assess_mail", assess)

    async def admitted():
        pass

    async def verify(address):
        row = accounts[address]
        held = pod_connector_credentials.active_mail_account(row["accountId"])
        assert held.credential_id == row["credentialId"]
        selection = pod_mail_followups.Selection(
            account=row["accountId"], connection=row["credentialId"]
        )
        result = await pod_mail_followups.run_mail(
            "brief", selection, owner=OWNER, check=admitted, consent_token="", model_factory=None
        )
        assert result == "access-fixture-" + address

    for address in addresses:
        await verify(address)
    removed = accounts[addresses[1]]
    assert (
        client.delete(
            inventory + "/" + removed["accountId"],
            params={"credential_id": removed["credentialId"]},
            headers=OWNER_SESSION,
        ).json()["status"]
        == "absent"
    )
    assert pod_connector_credentials.active_mail_account(removed["accountId"]) is None
    await verify(addresses[0])
    await verify(addresses[2])


async def test_multi_account_calendar_and_drive_keep_separate_custody_and_roster(request):
    _log, google = request.getfixturevalue("pod")
    client = _client()
    issued = _now_ms() - 1000
    for idx, (cid, scopes) in enumerate(
        [
            (
                "calendar",
                [
                    "openid",
                    "email",
                    "https://www.googleapis.com/auth/calendar.events.readonly",
                    "https://www.googleapis.com/auth/calendar.freebusy",
                ],
            ),
            ("drive", ["openid", "email", "https://www.googleapis.com/auth/drive.readonly"]),
        ]
    ):
        base_path = f"/api/one/pod/connectors/{cid}"
        accounts_path = f"{base_path}/accounts"
        for acct_idx, email in enumerate([f"work-{cid}@hussh.si", f"personal-{cid}@hussh.si"]):
            google.token_answer[1]["id_token"] = _id_token(
                sub=f"99{idx}{acct_idx}", email=email, email_verified=True
            )
            google.token_answer[1]["scope"] = " ".join(scopes)
            google.token_answer[1]["refresh_token"] = f"refresh-{cid}-{acct_idx}"
            sealed = seal_connector_credential(
                {**VECTOR["plaintext"], "scopes": scopes, "mailAccount": {"mode": "add"}},
                pod_public_key_raw=b64url_decode(VECTOR["podPublicKey"]),
                aad={
                    **VECTOR["aad"],
                    "connectorId": cid,
                    "issuedAtMs": issued + idx * 10 + acct_idx,
                    "credentialId": str(uuid.uuid4()),
                },
            )
            res = client.put(
                base_path,
                json={"envelope": sealed, "transition": TRANSITION},
                headers=OWNER_SESSION,
            )
            assert res.status_code == 200, res.text
        roster = client.get(accounts_path, headers=OWNER_SESSION).json()["accounts"]
        assert [row["email"] for row in roster] == [
            f"work-{cid}@hussh.si",
            f"personal-{cid}@hussh.si",
        ]
        secondary = next(row for row in roster if not row["isDefault"])
        del_res = client.delete(
            f"{accounts_path}/{secondary['accountId']}",
            params={"credential_id": secondary["credentialId"]},
            headers=OWNER_SESSION,
        )
        assert del_res.status_code == 200 and del_res.json()["status"] == "absent"
        remaining = client.get(accounts_path, headers=OWNER_SESSION).json()["accounts"]
        assert [row["email"] for row in remaining] == [f"work-{cid}@hussh.si"]


async def test_pod_adk_gmail_insights_and_workspace_tools_never_touch_hub_db(request, monkeypatch):
    from types import SimpleNamespace

    import db.connection as db_conn
    import db.db_client as db_client
    from hushh_mcp.agents.email import chat_tools, workspace_tools
    from hushh_mcp.one_adk.request_secrets import store_request_secret

    _log, google = request.getfixturevalue("pod")
    client = _client()
    issued = _now_ms() - 1000
    accounts_path = PATH + "/accounts"

    # Connect two Gmail accounts into the pod's sealed credential log.
    assert (
        client.put(
            PATH, json=_mail_envelope(issued, {"mode": "add"}), headers=OWNER_SESSION
        ).status_code
        == 200
    )
    google.token_answer[1]["id_token"] = _id_token(
        sub="777888999", email="secondary-pod@hussh.si", email_verified=True
    )
    google.token_answer[1]["refresh_token"] = "synthetic-secondary-refresh"
    assert (
        client.put(
            PATH, json=_mail_envelope(issued + 1, {"mode": "add"}), headers=OWNER_SESSION
        ).status_code
        == 200
    )

    from hushh_mcp.services import pod_authority_store

    def _forbid_hub_db(*_args, **_kwargs):
        raise AssertionError("Private Pod ADK runtime must never touch Shared Hub Postgres")

    fake_authority = SimpleNamespace(
        trusted_subjects=lambda: [SimpleNamespace(binding={"hushh_id": OWNER, "user_id": OWNER})]
    )
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_SANDBOX_PROFILE", "virgin_pool_v1")
    monkeypatch.setenv("HUSSH_LEASE_ID", "lease-zero-db-fixture")
    monkeypatch.setattr(pod_authority_store, "active_authority_store", lambda: fake_authority)
    monkeypatch.setattr(db_conn, "get_pool", _forbid_hub_db)
    monkeypatch.setattr(db_client, "get_db", _forbid_hub_db)

    secret_ref = store_request_secret("pod-session:test-local-owner-token")
    ctx = SimpleNamespace(
        user_id=OWNER,
        state={
            "hussh:user_id": OWNER,
            "hussh:conversation_id": "conv-pod-zero-db",
            "hussh:consent_token": secret_ref,
            "temp:one_execution_surface": "typed_chat",
        },
    )

    status_res = await chat_tools.gmail_mailbox_insights(ctx, mode="status")
    assert status_res["status"] == "ok", status_res
    assert status_res["connected"] is True
    emails = [a["google_email"] for a in status_res["accounts"]]
    assert "secondary-pod@hussh.si" in emails
    assert len(emails) == len(set(emails)), f"Duplicate accounts in status: {emails}"

    sched_res = await workspace_tools.gmail_manage_drafts(ctx, action="list_scheduled")
    assert sched_res["status"] == "ok" and sched_res["count"] == 0
    cancel_res = await workspace_tools.gmail_manage_drafts(ctx, action="cancel_scheduled")
    assert cancel_res["status"] == "unavailable"

    # Disconnect the default slot and verify seamless fallback to the remaining connected account.
    roster = client.get(accounts_path, headers=OWNER_SESSION).json()["accounts"]
    default_acct = next(row for row in roster if row["isDefault"])
    del_default = client.delete(
        f"{accounts_path}/{default_acct['accountId']}",
        params={"credential_id": default_acct["credentialId"]},
        headers=OWNER_SESSION,
    )
    assert del_default.status_code == 200

    after_del = await chat_tools.gmail_mailbox_insights(ctx, mode="status")
    assert after_del["status"] == "ok"
    assert after_del["connected"] is True
    assert after_del["google_email"] == "secondary-pod@hussh.si"
