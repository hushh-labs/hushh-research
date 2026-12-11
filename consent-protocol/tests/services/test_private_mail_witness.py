"""Independent send evidence, exact owner review and no redispatch after uncertainty."""

import copy
import json
from types import SimpleNamespace
from uuid import uuid4

import pytest

from hushh_mcp.operons.referral_scoring.mail_witness import (
    KIND,
    PURPOSE,
    MailWitnessRefused,
    account_hash,
    public_receipt_key,
    receipt_signer,
    request_commitment,
    sign_receipt,
    validate_intent,
    verify_outcome,
    verify_receipt,
)
from hushh_mcp.services.agent_sandbox.sentinel_mail_gateway import (
    GOOGLE_IDENTITY,
    GOOGLE_SEND,
    HUB_ORIGIN,
    SentinelMailGateway,
)

NOW = 1_800_000_000
ROOT = b"\x21" * 32
SUBJECT = "google-owner"
DRAFT = {
    "to": ["recipient@example.com"],
    "cc": [],
    "bcc": [],
    "subject": "Reviewed",
    "body": "Reviewed message",
    "html_body": "",
}


def intent():
    return {
        "kind": KIND,
        "purpose": PURPOSE,
        "environment": "uat",
        "owner_id": "owner",
        "operation_id": str(uuid4()),
        "proposal_id": "gmod_" + "x" * 24,
        "device_id": "device",
        "hushh_id": "ha1_owner",
        "pod_key_id": "pod-key",
        "service_uid": "ace-pool-ha1_owner",
        "binding_version": 1,
        "lease_id": "lease_current",
        "placement_epoch": 2,
        "account_hash": account_hash(SUBJECT),
        "credential_id": "credential",
        "request_digest": request_commitment(
            DRAFT, subject=SUBJECT, sender_email="owner@example.com", credential_id="credential"
        ),
        "nonce": "n" * 43,
        "expires_at": NOW + 90,
        "witness_key_id": public_receipt_key(receipt_signer(ROOT))["key_id"],
    }


@pytest.fixture
def harness():
    value = intent()
    request = {
        "draft": copy.deepcopy(DRAFT),
        "google_sub": SUBJECT,
        "sender_email": "owner@example.com",
        "credential_id": "credential",
        "access_token": "synthetic-provider-token",
        "proof": {"intent": value, "signature": "synthetic-owner-signature"},
    }
    grant = SimpleNamespace(owner_id="ha1_owner", lease_id="lease_current")
    calls = []
    responses = {"claim": {"status": "claimed"}, "send_status": 200}

    def transport(url, method, headers, body):
        calls.append((url, method, headers, body))
        if url.endswith("/claim"):
            return 200, {}, json.dumps(responses["claim"]).encode()
        if url == GOOGLE_IDENTITY:
            return (
                200,
                {},
                json.dumps(
                    responses.get(
                        "identity",
                        {"sub": SUBJECT, "email": "owner@example.com", "email_verified": True},
                    )
                ).encode(),
            )
        if url == GOOGLE_SEND:
            return responses["send_status"], {}, b'{"id":"message_123"}'
        if url.endswith("/receipts"):
            return 200, {}, b'{"status":"accepted"}'
        raise AssertionError("unapproved destination")

    gateway = SentinelMailGateway(
        root_key=ROOT,
        transport=transport,
        token_provider=lambda: "synthetic-workload-id",
        clock=lambda: NOW,
    )
    return SimpleNamespace(
        request=request, grant=grant, calls=calls, responses=responses, gateway=gateway
    )


def run(h):
    return h.gateway.send(grant=h.grant, request=h.request, reauthorize=lambda: h.grant)


def test_only_google_send_success_mints_independent_content_free_receipt(harness):
    h = harness
    result = run(h)
    assert result["message_id"] == "message_123"
    verified = verify_receipt(
        result["witness_receipt"], public_key=h.gateway.public_key()["public_key"]
    )
    assert verified["provider_operation"] == "gmail.messages.send"
    assert [call[0] for call in h.calls if call[0] == GOOGLE_SEND] == [GOOGLE_SEND]
    for url, _, _, body in h.calls:
        if url.startswith(HUB_ORIGIN):
            assert b"Reviewed message" not in body and b"recipient@example.com" not in body
            assert b"synthetic-provider-token" not in body and b"owner@example.com" not in body


@pytest.mark.parametrize("change", ["draft", "sender", "lease", "owner", "extra"])
def test_changed_review_or_placement_never_reaches_google(harness, change):
    h = harness
    if change == "draft":
        h.request["draft"]["body"] = "Unreviewed"
    if change == "sender":
        h.request["google_sub"] = "another-owner"
    if change == "lease":
        h.grant.lease_id = "old-lease"
    if change == "owner":
        h.grant.owner_id = "ha1_other"
    if change == "extra":
        h.request["threadId"] = "another-thread"
    with pytest.raises(MailWitnessRefused):
        run(h)
    assert h.calls == []


@pytest.mark.parametrize("status", [202, 302, 401, 429, 500])
def test_non_success_provider_outcome_never_mints_receipt(harness, status):
    h = harness
    h.responses["send_status"] = status
    outcome = run(h)
    assert outcome["status"] == "outcome_unknown"
    verify_outcome(outcome["witness_receipt"], public_key=h.gateway.public_key()["public_key"])
    with pytest.raises(MailWitnessRefused):
        verify_receipt(outcome["witness_receipt"], public_key=h.gateway.public_key()["public_key"])


def test_ambiguous_prior_claim_cannot_send_again(harness):
    h = harness
    h.responses["claim"] = {"status": "dispatching"}
    with pytest.raises(MailWitnessRefused, match="CLAIM_REFUSED"):
        run(h)
    assert all(url not in {GOOGLE_SEND, GOOGLE_IDENTITY} for url, *_ in h.calls)


def test_accepted_replay_returns_same_receipt_without_provider_dispatch(harness):
    h = harness
    h.responses["claim"] = {
        "status": "accepted",
        "message_id": "message_123",
        "completed_at_ms": NOW * 1000,
    }
    result = run(h)
    assert result["message_id"] == "message_123"
    assert not any(url == GOOGLE_SEND for url, *_ in h.calls)


def test_google_identity_and_revocation_are_checked_before_send(harness):
    h = harness
    h.responses["identity"] = {
        "sub": "different",
        "email": "owner@example.com",
        "email_verified": True,
    }
    assert run(h)["status"] == "not_sent"
    assert not any(url == GOOGLE_SEND for url, *_ in h.calls)
    h.responses.pop("identity")

    def revoked():
        raise MailWitnessRefused("REVOKED", 403)

    assert (
        h.gateway.send(grant=h.grant, request=h.request, reauthorize=revoked)["status"]
        == "not_sent"
    )
    assert not any(url == GOOGLE_SEND for url, *_ in h.calls)


def test_pod_key_or_altered_receipt_cannot_create_completion():
    signer = receipt_signer(ROOT)
    value = intent()
    packet = sign_receipt(
        signer, value, message_id="message_123", subject=SUBJECT, completed_at_ms=NOW * 1000
    )
    with pytest.raises(MailWitnessRefused, match="SIGNATURE_INVALID"):
        verify_receipt(
            packet, public_key=public_receipt_key(receipt_signer(b"\x32" * 32))["public_key"]
        )
    packet["message_id"] = "forged"
    with pytest.raises(MailWitnessRefused):
        verify_receipt(packet, public_key=public_receipt_key(signer)["public_key"])


def test_expired_intent_cannot_dispatch_but_original_receipt_is_verifiable():
    value = intent()
    with pytest.raises(MailWitnessRefused, match="EXPIRED"):
        validate_intent(value, now=NOW + 100)
    packet = sign_receipt(
        receipt_signer(ROOT),
        value,
        message_id="message_123",
        subject=SUBJECT,
        completed_at_ms=NOW * 1000,
    )
    assert (
        verify_receipt(packet, public_key=public_receipt_key(receipt_signer(ROOT))["public_key"])
        == packet
    )


async def test_non_opted_in_owners_keep_existing_send_route(monkeypatch):
    from hushh_mcp.services import private_mail_witness_service as service

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setattr(service.store, "policy", lambda _: None)
    result = await service.prepare(
        "other-owner",
        device_id="device",
        proposal_id="untrusted",
        request_digest="",
        account_hash="",
        credential_id="",
    )
    assert result == {"enabled": False}
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    with pytest.raises(MailWitnessRefused, match="UNAVAILABLE"):
        await service.prepare(
            "owner",
            device_id="device",
            proposal_id="untrusted",
            request_digest="",
            account_hash="",
            credential_id="",
        )


def test_edge_mail_lease_read_signature_cannot_cross_owner_time_or_purpose():
    from hushh_mcp.services.agent_sandbox.edge_mail_lease import sign, verify

    owner = "ha1_" + "a" * 32
    headers = sign(ROOT, owner, now=NOW)
    assert verify(ROOT, owner, headers, now=NOW + 1)
    assert not verify(ROOT, "ha1_" + "b" * 32, headers, now=NOW)
    assert not verify(ROOT, owner, headers, now=NOW + 31)
    assert not verify(b"\x32" * 32, owner, headers, now=NOW)
    assert not verify(
        ROOT,
        owner,
        {"x-sandbox-edge-placement-sig": headers["x-hussh-mail-lease-signature"]},
        now=NOW,
    )


async def test_transient_edge_failure_keeps_signed_receipt_retryable(monkeypatch):
    from unittest.mock import Mock

    from hushh_mcp.services import private_mail_witness_service as service

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    key = public_receipt_key(receipt_signer(ROOT))
    monkeypatch.setattr(
        service.store,
        "policy",
        lambda *a, **kw: {"witness_public_key": key["public_key"], "witness_email": "witness"},
    )
    completed = Mock()
    monkeypatch.setattr(service.store, "complete", completed)

    async def unavailable(_):
        raise MailWitnessRefused("MAIL_WITNESS_LEASE_UNAVAILABLE", 503)

    monkeypatch.setattr(service, "_verify_current", unavailable)
    packet = sign_receipt(
        receipt_signer(ROOT),
        intent(),
        message_id="message_123",
        subject=SUBJECT,
        completed_at_ms=NOW * 1000,
    )
    with pytest.raises(MailWitnessRefused, match="LEASE_UNAVAILABLE"):
        await service.admit_receipt(packet)
    completed.assert_not_called()
