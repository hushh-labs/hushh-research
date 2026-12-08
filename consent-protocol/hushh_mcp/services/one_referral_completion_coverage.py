"""Closed completion-coverage inventory for scoring activation.

This is a release prerequisite, never a proof verifier or award issuer. A signed
private-runtime report authenticates its author; it does not establish that an
external operation happened. Keep coverage unavailable until an independent
producer exists, rather than treating an unobserved action as inactivity.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from enum import StrEnum


class CompletionRuntime(StrEnum):
    SHARED = "shared"
    HOSTED_ACE = "hosted_ace"
    OWNER_CLOUD = "owner_cloud"


class CompletionSource(StrEnum):
    GMAIL_SEND = "gmail_send"
    CALENDAR_CHANGE = "calendar_change"
    PKM_COMMIT = "pkm_commit"
    LOCATION_OPERATION = "location_operation"
    CRM_INTENT = "crm_intent"
    DRIVE_PERMISSION = "drive_permission"


class CompletionProof(StrEnum):
    HUB_SENT_TRANSITION = "hub_sent_transition"
    HUB_EXECUTED_PROPOSAL = "hub_executed_proposal"
    HUB_CONFIRMED_COMMIT = "hub_confirmed_commit"
    HUB_LOCATION_DOMAIN_RECEIPT = "hub_location_domain_receipt"
    HUB_CRM_APPROVED_READBACK = "hub_crm_approved_readback"
    HUB_APPROVED_DRIVE_GRANT = "hub_approved_drive_grant"
    SIGNED_POD_REPORT = "signed_pod_report"
    PROVIDER_RESOURCE_READBACK = "provider_resource_readback"
    CLIENT_SUCCESS = "client_success"


VERIFIED_UAT_SOURCES = (
    CompletionSource.GMAIL_SEND,
    CompletionSource.CALENDAR_CHANGE,
    CompletionSource.PKM_COMMIT,
)


@dataclass(frozen=True)
class CompletionCoverage:
    runtime: CompletionRuntime
    source: CompletionSource
    admitted_proof: CompletionProof | None
    blocker: str | None

    @property
    def ready(self) -> bool:
        return self.admitted_proof is not None and self.blocker is None


_SHARED_PROOFS = {
    CompletionSource.GMAIL_SEND: CompletionProof.HUB_SENT_TRANSITION,
    CompletionSource.CALENDAR_CHANGE: CompletionProof.HUB_EXECUTED_PROPOSAL,
    CompletionSource.PKM_COMMIT: CompletionProof.HUB_CONFIRMED_COMMIT,
}
_PRIVATE_BLOCKERS = {
    CompletionSource.GMAIL_SEND: "independent_send_receipt_required",
    CompletionSource.CALENDAR_CHANGE: "independent_calendar_operation_receipt_required",
    CompletionSource.PKM_COMMIT: "independent_confirmed_commit_receipt_required",
    CompletionSource.LOCATION_OPERATION: "independent_location_operation_receipt_required",
    CompletionSource.CRM_INTENT: "independent_approved_crm_readback_required",
    CompletionSource.DRIVE_PERMISSION: "independent_approved_drive_grant_receipt_required",
}


def completion_coverage(runtime: CompletionRuntime, source: CompletionSource) -> CompletionCoverage:
    """Describe an implemented producer; no environment flag upgrades authority."""
    runtime = CompletionRuntime(runtime)
    source = CompletionSource(source)
    if runtime is CompletionRuntime.SHARED:
        proof = _SHARED_PROOFS.get(source)
        return CompletionCoverage(
            runtime, source, proof, None if proof else "outside_verified_uat_pilot"
        )
    return CompletionCoverage(runtime, source, None, _PRIVATE_BLOCKERS[source])


def completion_proof_is_admitted(
    *, runtime: CompletionRuntime, source: CompletionSource, proof: CompletionProof
) -> bool:
    """Check the closed producer catalog, not caller-reported outcome fields.

    Only trusted backend wiring may select a hub proof. This function must never
    convert a public request's proof string into permission to insert a receipt.
    """
    try:
        coverage = completion_coverage(runtime, source)
        supplied = CompletionProof(proof)
    except (TypeError, ValueError):
        return False
    return coverage.ready and supplied is coverage.admitted_proof


def completion_coverage_blockers(
    runtimes: Iterable[CompletionRuntime] = tuple(CompletionRuntime),
    *,
    sources: Iterable[CompletionSource] = tuple(CompletionSource),
) -> list[str]:
    """Fail closed for every required runtime, including unknown future ones."""
    blockers: set[str] = set()
    requested_sources = []
    for source in sources:
        try:
            requested_sources.append(CompletionSource(source))
        except (TypeError, ValueError):
            blockers.add("completion_coverage:unknown_source")
    for raw_runtime in runtimes:
        try:
            runtime = CompletionRuntime(raw_runtime)
        except (TypeError, ValueError):
            blockers.add("completion_coverage:unknown_runtime")
            continue
        for source in requested_sources:
            coverage = completion_coverage(runtime, source)
            if not coverage.ready:
                blockers.add(f"completion_coverage:{runtime}:{source}:{coverage.blocker}")
    return sorted(blockers)
