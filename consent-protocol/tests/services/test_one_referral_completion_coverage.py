"""Private-runtime identity and provider state must not become reward authority."""

import pytest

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
