#!/usr/bin/env python3
"""Read-only production retirement diagnostics. No authority to retire resources."""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

import resolve_protected_document_release as documents
import staged_worker
import work_drain_scheduler_snapshot_prod as scheduler

# Include future and in-flight obligations, even when no job is currently due.
# A nonterminal or unfamiliar state warrants review. Counts overlap across lanes.
WORK = {
    "connected_documents": "status NOT IN ('ready','unsupported') OR lease_id IS NOT NULL",
    "drive_share_requests": "status NOT IN ('completed','declined','expired','cancelled') OR preparation_lease_id IS NOT NULL",
    "drive_owner_search_jobs": "status NOT IN ('completed','stopped') OR lease_id IS NOT NULL",
    "drive_packet_heads": "dirty OR awaiting_collection OR lease_id IS NOT NULL",
    "drive_document_facts": "status <> 'complete' OR lease_id IS NOT NULL",
    "drive_share_permission_operations": "state NOT IN ('succeeded','preexisting','rejected','absent') OR lease_id IS NOT NULL",
    "drive_share_file_claims": "erased_at IS NULL",
    "drive_rest_call_leases": "expires_at > statement_timestamp()",
    "drive_share_events": "notification_state NOT IN ('settled','suppressed')",
    "drive_query_events": "notification_state NOT IN ('settled','suppressed')",
    "drive_bulk_shares": "status NOT IN ('completed','stopped')",
    "drive_bulk_share_effects": "state NOT IN ('succeeded','preexisting','skipped','absent') OR lease_id IS NOT NULL",
    "drive_bulk_share_notifications": "state <> 'settled' OR lease_id IS NOT NULL",
    "drive_request_bulk_removals": "state NOT IN ('removed','absent') OR lease_id IS NOT NULL",
    "drive_request_payment_orders": "reconciliation_required OR status NOT IN ('paid','refunded','expired')",
    "drive_request_payment_obligations": "reconciliation_required OR status NOT IN ('paid','refunded','expired')",
    "drive_request_payment_refunds": "status <> 'succeeded'",
    "drive_request_owner_payouts": "status NOT IN ('transferred','reversed','void')",
    "pkm_packet_orders": "status NOT IN ('refunded','expired') AND NOT (status='paid' AND owner_earning_status='transferred')",
    "pkm_credit_subscription_cancellations": "TRUE",
    "advisor_billing_cleanup": "completed_at IS NULL",
    "document_delivery_contracts": "status NOT IN ('revoked','expired') OR drive_revoke_status NOT IN ('not_requested','removed')",
    "document_delivery_cleanup": "status <> 'removed'",
    "document_delivery_artifacts": "state <> 'deleted'",
    "document_delivery_file_receipts": "drive_state NOT IN ('not_required','confirmed')",
    "document_delivery_background_files": "state <> 'revoked' OR lease_id IS NOT NULL",
}


def outstanding(connection) -> dict[str, int]:
    """One consistent aggregate snapshot. Missing relations or filtered rows must fail."""
    from psycopg2 import sql

    if connection.readonly is not True:
        raise ValueError("read-only inventory connection required")
    with connection.cursor() as cursor:
        cursor.execute("SET statement_timeout = '30s'")
        cursor.execute("SET row_security = off")
        cursor.execute(
            sql.SQL(" UNION ALL ").join(
                sql.SQL(
                    "SELECT {}, count(*) FROM public.{} WHERE ({}) IS NOT FALSE"
                ).format(sql.Literal(table), sql.Identifier(table), sql.SQL(predicate))
                for table, predicate in WORK.items()
            )
        )
        rows = cursor.fetchall()
    counts = dict(rows)
    if (
        len(rows) != len(WORK)
        or counts.keys() != WORK.keys()
        or any(type(count) is not int or count < 0 for count in counts.values())
    ):
        raise ValueError("incomplete worker inventory")
    return counts


def release_clear() -> bool:
    sys.path.insert(0, str(documents.ROOT / "scripts/ci"))
    import production_backend_successor_control as control
    import production_backend_successor_proof as proof

    if control.record_anchor(proof.read_original()) is not None:
        return False
    with tempfile.TemporaryDirectory() as directory:
        control.authority().assert_no_pending_mutations(
            proof.REPOSITORY, Path(directory), "production"
        )
    return True


def hibernated() -> bool:
    service = staged_worker.service()
    status = service["status"]
    origin = status["url"]
    if service["metadata"][
        "name"
    ] != staged_worker.SERVICE or not scheduler.WORKER_ORIGIN.fullmatch(origin):
        return False
    for metadata in (service["metadata"], service["spec"]["template"]["metadata"]):
        annotations = metadata.get("annotations", {})
        if any(
            str(annotations.get(key, "0")) != "0"
            for key in (
                "run.googleapis.com/minScale",
                "autoscaling.knative.dev/minScale",
            )
        ):
            return False
    names = {name for name in scheduler._job_names() if name.startswith("drive-work-")}
    if names != set(scheduler.JOB_STAGES):
        return False
    for name in scheduler.JOB_STAGES:
        job = scheduler._normalize(
            scheduler._describe(name), name=name, worker_origin=origin
        )
        if job["state"] != "PAUSED" or job["uri"] != origin + scheduler.DRAIN_PATH:
            return False
    return True


def report() -> dict:
    project = staged_worker.PROJECT
    counts = documents.read_inventory(project, outstanding)
    sources, _ = documents._previous_sources(project)
    return {
        "project": project,
        "service": staged_worker.SERVICE,
        "outstanding": counts,
        "release_clear": release_clear(),
        "hibernated": hibernated(),
        "background_readers": {
            name: documents.background_reader_supported(sources[name]["sha"])
            for name in documents.SERVICES
            if name not in documents.OPTIONAL_SERVICES
        },
        # Existing reader compatibility and empty queues do not prove a replacement.
        "unverified": ["replacement_drain", "reviewer_access", "new_work_fenced"],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--database-only",
        action="store_true",
        help="Print outstanding counts only. This cannot qualify a retirement.",
    )
    args = parser.parse_args()
    try:
        if args.database_only:
            counts = documents.read_inventory(staged_worker.PROJECT, outstanding)
            print(json.dumps({"outstanding": counts}, sort_keys=True))
            return int(any(counts.values()))
        print(json.dumps(report(), sort_keys=True))
    except Exception:
        print(
            "Worker retirement inventory unavailable. Retirement blocked.",
            file=sys.stderr,
        )
        return 2
    print(
        "Retirement blocked pending replacement and access evidence.", file=sys.stderr
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
