"""Private-runtime identity and provider state must not become reward authority."""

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
from hushh_mcp.services.one_referral_completion_coverage import (
    VERIFIED_UAT_SOURCES,
    CompletionProof,
    CompletionRuntime,
    CompletionSource,
    completion_coverage_blockers,
    completion_proof_is_admitted,
)


@pytest.mark.parametrize("runtime", [CompletionRuntime.HOSTED_ACE, CompletionRuntime.OWNER_CLOUD])
@pytest.mark.parametrize("proof", list(CompletionProof))
def test_private_identity_or_sent_resource_readback_never_substitutes_for_send_receipt(
    runtime, proof
):
    # Gmail messages.insert can produce a SENT-labelled message with the owner's
    # From header without sending it. A fresh hub nonce in that raw message does
    # not distinguish insert from messages.send. Even a valid signed pod cannot
    # certify an outbound operation from this object alone.
    assert not completion_proof_is_admitted(
        runtime=runtime, source=CompletionSource.GMAIL_SEND, proof=proof
    )


@pytest.mark.parametrize("source", list(CompletionSource))
def test_client_or_pod_success_is_not_admitted_even_on_shared_runtime(source):
    for proof in (
        CompletionProof.CLIENT_SUCCESS,
        CompletionProof.SIGNED_POD_REPORT,
        CompletionProof.PROVIDER_RESOURCE_READBACK,
    ):
        assert not completion_proof_is_admitted(
            runtime=CompletionRuntime.SHARED, source=source, proof=proof
        )


@pytest.mark.parametrize(
    ("source", "proof"),
    [
        (CompletionSource.GMAIL_SEND, CompletionProof.HUB_SENT_TRANSITION),
        (CompletionSource.CALENDAR_CHANGE, CompletionProof.HUB_EXECUTED_PROPOSAL),
        (CompletionSource.PKM_COMMIT, CompletionProof.HUB_CONFIRMED_COMMIT),
    ],
)
def test_only_the_existing_canonical_producer_is_admitted_as_its_own_kind(source, proof):
    assert completion_proof_is_admitted(
        runtime=CompletionRuntime.SHARED, source=source, proof=proof
    )
    other_source = next(item for item in CompletionSource if item is not source)
    assert not completion_proof_is_admitted(
        runtime=CompletionRuntime.SHARED, source=other_source, proof=proof
    )


@pytest.mark.parametrize("runtime", [CompletionRuntime.HOSTED_ACE, CompletionRuntime.OWNER_CLOUD])
@pytest.mark.parametrize("source", list(CompletionSource))
def test_every_private_source_stays_closed_even_with_a_shared_proof_label(runtime, source):
    for proof in CompletionProof:
        assert not completion_proof_is_admitted(runtime=runtime, source=source, proof=proof)


def test_activation_inventory_names_unobserved_private_sources_and_refuses_unknown_runtime():
    blockers = completion_coverage_blockers()
    assert len(blockers) == 2 * len(CompletionSource) + 3
    assert "completion_coverage:hosted_ace:gmail_send:independent_send_receipt_required" in blockers
    assert (
        "completion_coverage:owner_cloud:pkm_commit:independent_confirmed_commit_receipt_required"
        in blockers
    )
    assert (
        completion_coverage_blockers([CompletionRuntime.SHARED], sources=VERIFIED_UAT_SOURCES) == []
    )
    assert completion_coverage_blockers(["future-runtime"]) == [
        "completion_coverage:unknown_runtime"
    ]
    assert not completion_proof_is_admitted(
        runtime="future-runtime",
        source=CompletionSource.GMAIL_SEND,
        proof=CompletionProof.HUB_SENT_TRANSITION,
    )


@pytest.mark.parametrize(
    "source",
    [
        CompletionSource.LOCATION_OPERATION,
        CompletionSource.CRM_INTENT,
        CompletionSource.DRIVE_PERMISSION,
    ],
)
def test_actions_outside_the_approved_pilot_never_admit_a_shared_proof(source):
    for proof in CompletionProof:
        assert not completion_proof_is_admitted(
            runtime=CompletionRuntime.SHARED, source=source, proof=proof
        )
    assert completion_coverage_blockers([CompletionRuntime.SHARED], sources=[source]) == [
        f"completion_coverage:shared:{source}:outside_verified_uat_pilot"
    ]


def test_unknown_source_is_not_silently_removed_from_coverage():
    assert completion_coverage_blockers([CompletionRuntime.SHARED], sources=["future"]) == [
        "completion_coverage:unknown_source"
    ]


def test_verified_pilot_scope_is_exactly_the_three_approved_sources():
    assert set(VERIFIED_UAT_SOURCES) == {
        CompletionSource.GMAIL_SEND,
        CompletionSource.CALENDAR_CHANGE,
        CompletionSource.PKM_COMMIT,
    }


NOW = 1_800_000_000
ROOT = b"\x21" * 32
SUBJECT = "google-owner"
SALT = "a1" * 32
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
            DRAFT,
            subject=SUBJECT,
            sender_email="owner@example.com",
            credential_id="credential",
            review_salt=SALT,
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
        "proof": {"intent": value, "signature": "synthetic-owner-signature", "review_salt": SALT},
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
            assert SALT.encode() not in body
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


async def test_courier_acknowledgement_never_turns_failed_mail_into_sent(monkeypatch):
    from hushh_mcp.services.pod_action_proposals import PodActionProposalStore

    class Log:
        def __init__(self):
            self.records = []

        async def append(self, kind, payload):
            self.records.append({"kind": kind, "payload": payload, "seq": len(self.records) + 1})

        async def replay(self):
            return list(self.records)

    monkeypatch.setenv("HUSSH_ID", "ha1_owner")
    log = Log()
    store = PodActionProposalStore(log_resolver=lambda: log)
    proposal = await store.issue(
        kind="gmail_mailbox", owner_id="owner", payload={"action": "send_email"}
    )
    pid = proposal["proposal_id"]
    await store.settle(
        proposal_id=pid,
        status="failed",
        mail_witness_receipt={"kind": "sentinel_gmail_send_outcome_v1", "state": "not_sent"},
    )
    await store.ack_mail_witness_receipt(proposal_id=pid)
    assert (await store.email_send_status(proposal_id=pid, owner_id="owner"))["state"] == "failed"
    assert await store.pending_mail_witness_receipts() == []
