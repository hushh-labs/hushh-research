#!/usr/bin/env python3
"""Decide whether a backend rollout needs the migration-201 deletion fence.

This is only the static half of the decision. The workflow also verifies the
live database in unfenced mode before it may skip installing the fence.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

LIFECYCLE_PREFIXES = (
    "deploy/account-deletion/",
    "consent-protocol/hushh_mcp/services/account_deletion_",
    "consent-protocol/db/migrations/",
    # A reset erases what a deletion erases. A prefix, because releases before
    # these files existed are still reproduced with this classifier.
    "consent-protocol/hushh_mcp/services/account_reset_",
)
# Bind the 508 replay adapter to this train without rewriting historical lifecycle reports.
ERASURE_ADOPTION_FILES = {
    "consent-protocol/db/private_agent_adoption.py",
    "consent-protocol/db/mixed_writer_erasure_adoption.py",
}
ERASURE_RUNTIME_FILES = {
    "consent-protocol/hushh_mcp/services/account_cleanup_runtime.py",
    "consent-protocol/hushh_mcp/services/account_connection_sharing_erasure.py",
    "consent-protocol/hushh_mcp/services/account_erasure_policy.py",
    "consent-protocol/hushh_mcp/services/account_external_connector_erasure.py",
    "consent-protocol/hushh_mcp/services/account_personal_agent_erasure.py",
    "consent-protocol/hushh_mcp/services/information_exchange/envelope_escrow.py",
    "consent-protocol/hushh_mcp/services/information_exchange/secret_share_authority.py",
    "consent-protocol/hushh_mcp/services/information_exchange/secret_share_connections.py",
    "consent-protocol/hushh_mcp/services/one_location_circle_service.py",
    "consent-protocol/hushh_mcp/services/phone_holder_release.py",
    "consent-protocol/hushh_mcp/services/phone_linked_deletion.py",
    "consent-protocol/hushh_mcp/services/pod_crypto_erase.py",
    "consent-protocol/hushh_mcp/services/pooled_sandbox_cutover.py",
    "consent-protocol/hushh_mcp/services/shared_files/erasure.py",
    "consent-protocol/hushh_mcp/services/shared_files/registry.py",
    "consent-protocol/hushh_mcp/services/vault_keys_service.py",
}
REHEARSED_DELETION_TOOLS = {
    "deploy/account-deletion/activate_release.py",
    "deploy/account-deletion/activation_retirement.py",
    "deploy/account-deletion/release_target.py",
    "deploy/account-deletion/setup_cleanup_scheduler.sh",
}
LIFECYCLE_FILES = {
    "consent-protocol/config/account-deletion-authority.json",
    "consent-protocol/api/routes/account.py",
    "consent-protocol/hushh_mcp/services/account_service.py",
    "consent-protocol/db/migrate.py",
    "consent-protocol/db/migration_authority.py",
    "consent-protocol/db/release_migration_manifest.json",
}
# This verifier reads catalog state and issues zero-row probes. Only the exact
# reviewed version that adds unfenced verification may be exempted from the
# lifecycle diff; future edits must take the fenced path.
READ_ONLY_VERIFIER = "deploy/account-deletion/verify_release_boundary.sql"
REVIEWED_VERIFIER_SHA256 = (
    "c9bfc21d6c6a93104c8dfa2f1599062bbe5e7ce7cffb640d81c50d1939a53bc1"
)
# This release helper recognizes strictly verified unrouted maintenance notices
# from earlier stopped windows during activation inventory checks. Only the
# exact reviewed version may be exempted from the lifecycle diff; future edits
# must take the fenced path.
ACTIVATION_RETIREMENT_TOOL = "deploy/account-deletion/activation_retirement.py"
REVIEWED_ACTIVATION_RETIREMENT_SHA256 = (
    "05a0573db241ea40d1ff874cdec0292e3998a8f2f4247e38c9e3a9faa7d46fb8"
)
MAINTENANCE_NOTICE_SERVICE = "consent-protocol"
MAINTENANCE_NOTICE_TARGETS = {
    "hushh-pda": (
        "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
        "production",
    ),
    "hushh-pda-uat": (
        "maintenance-notice-uat@hushh-pda-uat.iam.gserviceaccount.com",
        "uat",
    ),
}
MIGRATION_MANIFEST = "consent-protocol/db/release_migration_manifest.json"
SAFE_CIRCLE_MIGRATION = "350_circle_chat_full_emoji_reactions.sql"
SAFE_CIRCLE_MIGRATION_FILES = {
    f"consent-protocol/db/migrations/{SAFE_CIRCLE_MIGRATION}": (
        "7fb0eac2a69c5713cbf996ffd8b44c73f7d878ab1dd1f2ab842ff53c0de1d5c9"
    ),
    "consent-protocol/db/migrations/rollback/350_circle_chat_full_emoji_reactions.rollback.sql": (
        "5ab99a2c47133533c765c55e914a66af718cd6213fcd983e5edb234f5adc1ef7"
    ),
}
SAFE_CIRCLE_CHANGE_SET = {*SAFE_CIRCLE_MIGRATION_FILES, MIGRATION_MANIFEST}


DARK_STAGE_508_BASE = "8ad5c7d4e86d38f8876633a4213a88c0e4abba63"
# After reviewing the frozen train, run this script with
# --print-dark-stage-508-digest <full-main-sha> and review both
# this pin and the classifier hash in review_dark_lifecycle.py.
# No runtime input may set this pin. Empty keeps the exception disabled.
REVIEWED_DARK_STAGE_508_SHA256 = (
    "cae767f8984a976eedc060790c350a67d82c39848fecbc152a4c04559e473617"
)
DARK_STAGE_508_MIGRATIONS = (
    "495_gmail_mailbox_portrait",
    "496_calendar_booking_short_links",
    "497_gmail_request_monitor_grant",
    "498_calendar_followup_same_subject_mail",
    "499_feed_attention_settings",
    "500_one_signup_campaign_attributions",
    "501_one_signup_campaign_attributions_erasure_safe",
    "502_consent_history_cleared_at",
    "503_gmail_request_monitor_expand",
    "504_omnichannel_push_preferences_and_telemetry",
    "505_connection_request_budgets",
    "506_one_owner_preference_budget",
    "507_information_subscriptions",
    "508_mixed_writer_erasure_hooks",
)
DARK_STAGE_508_FILES = {
    "consent-protocol/hushh_mcp/services/account_reset_cleanup.py",
    "consent-protocol/hushh_mcp/services/account_reset_erasure.py",
    "consent-protocol/hushh_mcp/services/account_reset_files.py",
    "consent-protocol/hushh_mcp/services/account_reset_proof.py",
    "consent-protocol/hushh_mcp/services/account_service.py",
    MIGRATION_MANIFEST,
    "consent-protocol/db/migration_authority.py",
    *ERASURE_ADOPTION_FILES,
    *ERASURE_RUNTIME_FILES,
    *REHEARSED_DELETION_TOOLS,
    "consent-protocol/db/contracts/dev_minimum_schema.json",
    "consent-protocol/db/contracts/prod_core_schema.json",
    "consent-protocol/db/contracts/uat_integrated_schema.json",
    *(
        f"consent-protocol/db/migrations/{name}.sql"
        for name in DARK_STAGE_508_MIGRATIONS
    ),
    *(
        f"consent-protocol/db/migrations/rollback/{name}.rollback.sql"
        for name in DARK_STAGE_508_MIGRATIONS
    ),
}
REVIEWED_ACCOUNT_ROUTE = "consent-protocol/api/routes/account.py"
REVIEWED_ACCOUNT_ROUTE_SHA256 = (
    "5e717edfd0145505edfa15ff70b3eff312ed9484aa4eb8fc3245f52f5d44d983"
)


def is_unrouted_maintenance_notice(
    revision: object, service: object, *, project: str | None = None
) -> bool:
    """Match only strictly verified, zero-traffic, untagged maintenance notices."""
    if not isinstance(revision, dict) or not isinstance(service, dict):
        return False
    metadata = revision.get("metadata")
    spec = revision.get("spec")
    status = revision.get("status")
    service_status = service.get("status")
    if (
        not isinstance(metadata, dict)
        or not isinstance(spec, dict)
        or not isinstance(status, dict)
        or not isinstance(service_status, dict)
    ):
        return False
    service_metadata = service.get("metadata")
    if isinstance(service_metadata, dict):
        service_name = service_metadata.get("name")
        if service_name is not None and service_name != MAINTENANCE_NOTICE_SERVICE:
            return False
    traffic = service_status.get("traffic")
    if (
        not isinstance(traffic, list)
        or not traffic
        or not all(isinstance(route, dict) for route in traffic)
    ):
        return False
    name = metadata.get("name")
    if not isinstance(name, str):
        return False
    match = re.fullmatch(r"consent-protocol-notice-([0-9]{1,56})", name)
    labels = metadata.get("labels")
    containers = spec.get("containers")
    if (
        match is None
        or not isinstance(labels, dict)
        or labels.get("maintenance-notice") != match[1]
        or "deploy-sha" in labels
        or "serving.knative.dev/route" in labels
        or labels.get("serving.knative.dev/service", MAINTENANCE_NOTICE_SERVICE)
        != MAINTENANCE_NOTICE_SERVICE
        or spec.get("volumes")
        or spec.get("initContainers")
        or not isinstance(containers, list)
        or len(containers) != 1
        or not isinstance(containers[0], dict)
    ):
        return False
    container = containers[0]
    if any(
        container.get(key) for key in ("command", "args", "envFrom", "volumeMounts")
    ):
        return False
    image_digest = status.get("imageDigest")
    container_image = container.get("image")
    if (
        not isinstance(image_digest, str)
        or not isinstance(container_image, str)
        or container_image != image_digest
    ):
        return False
    if project is not None:
        if project not in MAINTENANCE_NOTICE_TARGETS:
            return False
        candidates = ((project, *MAINTENANCE_NOTICE_TARGETS[project]),)
    else:
        candidates = tuple(
            (proj, *values) for proj, values in MAINTENANCE_NOTICE_TARGETS.items()
        )
    if not any(
        re.fullmatch(
            rf"gcr\.io/{re.escape(proj)}/maintenance-responder@sha256:[0-9a-f]{{64}}",
            image_digest,
        )
        is not None
        and spec.get("serviceAccountName") == account
        and container.get("env") == [{"name": "MAINTENANCE_TARGET", "value": target}]
        for proj, account, target in candidates
    ):
        return False
    latest = {
        service_status.get("latestReadyRevisionName"),
        service_status.get("latestCreatedRevisionName"),
    }
    if any(
        route.get("revisionName") == name
        or (bool(route.get("latestRevision")) and name in latest)
        for route in traffic
    ):
        return False
    conditions = status.get("conditions")
    if conditions is not None:
        if not isinstance(conditions, list):
            return False
        for condition in conditions:
            if not isinstance(condition, dict):
                return False
            if (
                condition.get("type") == "Active"
                and str(condition.get("status", "")).lower() != "false"
            ):
                return False
    return True


def revision_contracts_are_v201(
    revisions: object, service: object = None, *, project: str | None = None
) -> bool:
    if not isinstance(revisions, list) or not revisions:
        return False
    has_v201 = False
    for revision in revisions:
        if not isinstance(revision, dict):
            return False
        metadata = revision.get("metadata")
        if not isinstance(metadata, dict):
            return False
        labels = metadata.get("labels")
        if not isinstance(labels, dict):
            return False
        if labels.get("account-deletion-contract") == "v201":
            has_v201 = True
        elif not is_unrouted_maintenance_notice(revision, service, project=project):
            return False
    return has_v201


def changes_lifecycle_boundary(path: str) -> bool:
    return path in LIFECYCLE_FILES or path.startswith(LIFECYCLE_PREFIXES)


def changes_erasure_boundary(path: str) -> bool:
    return (
        changes_lifecycle_boundary(path)
        or path in ERASURE_ADOPTION_FILES
        or path in ERASURE_RUNTIME_FILES
    )


def git_file(sha: str, path: str) -> bytes | None:
    result = subprocess.run(  # noqa: S603 - validated SHA and fixed repository path
        ["git", "show", f"{sha}:{path}"], capture_output=True, check=False
    )
    return result.stdout if result.returncode == 0 else None


def is_reviewed_verifier(target_sha: str) -> bool:
    contents = git_file(target_sha, READ_ONLY_VERIFIER)
    return (
        contents is not None
        and hashlib.sha256(contents).hexdigest() == REVIEWED_VERIFIER_SHA256
    )


def is_reviewed_activation_retirement(target_sha: str) -> bool:
    contents = git_file(target_sha, ACTIVATION_RETIREMENT_TOOL)
    return (
        contents is not None
        and hashlib.sha256(contents).hexdigest()
        == REVIEWED_ACTIVATION_RETIREMENT_SHA256
    )


def is_reviewed_circle_migration_only(
    base_sha: str, target_sha: str, paths: list[str]
) -> bool:
    """Allow the audited circle-only 350 migration without opening this for new DDL."""
    changed_migrations = {path for path in paths if changes_lifecycle_boundary(path)}
    if changed_migrations != SAFE_CIRCLE_CHANGE_SET:
        return False
    for path, expected_digest in SAFE_CIRCLE_MIGRATION_FILES.items():
        contents = git_file(target_sha, path)
        if (
            git_file(base_sha, path) is not None
            or contents is None
            or hashlib.sha256(contents).hexdigest() != expected_digest
        ):
            return False
    try:
        before = json.loads(git_file(base_sha, MIGRATION_MANIFEST) or b"")
        after = json.loads(git_file(target_sha, MIGRATION_MANIFEST) or b"")
        expected = copy.deepcopy(before)
        expected["ordered_migrations"].append(SAFE_CIRCLE_MIGRATION)
        expected["rollback_migrations"][SAFE_CIRCLE_MIGRATION] = (
            "rollback/350_circle_chat_full_emoji_reactions.rollback.sql"
        )
    except (KeyError, TypeError, ValueError):
        return False
    return bool(after == expected)


def raw_changed_paths(base_sha: str, target_sha: str) -> list[str] | None:
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base_sha, target_sha)):
        return None
    # An intentional rollback to older code is not a routine forward release.
    ancestor = subprocess.run(  # noqa: S603 - full hex SHAs only
        ["git", "merge-base", "--is-ancestor", base_sha, target_sha],
        check=False,
    )
    if ancestor.returncode != 0:
        return None
    result = subprocess.run(  # noqa: S603 - full hex SHAs only
        [
            "git",
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            f"{base_sha}..{target_sha}",
        ],
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    return [os.fsdecode(path) for path in result.stdout.split(b"\0") if path]


def dark_stage_508_digest(base_sha: str, target_sha: str) -> str | None:
    """Bind the unfiltered lifecycle and contract delta to regular target blobs."""
    if base_sha != DARK_STAGE_508_BASE:
        return None
    paths = raw_changed_paths(base_sha, target_sha)
    if paths is None:
        return None
    selected = {
        path
        for path in paths
        if changes_erasure_boundary(path)
        or path.startswith("consent-protocol/db/contracts/")
    }
    if selected != DARK_STAGE_508_FILES | {REVIEWED_ACCOUNT_ROUTE}:
        return None
    tree = subprocess.run(  # noqa: S603 - validated SHA and exact path allowlist
        ["git", "ls-tree", "-z", target_sha, "--", *sorted(selected)],
        capture_output=True,
        check=False,
    )
    if tree.returncode != 0:
        return None
    blobs = {
        os.fsdecode(entry.partition(b"\t")[2])
        for entry in tree.stdout.split(b"\0")
        if entry.startswith(b"100644 blob ")
    }
    if blobs != selected:
        return None
    route = git_file(target_sha, REVIEWED_ACCOUNT_ROUTE)
    if (
        route is None
        or hashlib.sha256(route).hexdigest() != REVIEWED_ACCOUNT_ROUTE_SHA256
    ):
        return None
    selected.remove(REVIEWED_ACCOUNT_ROUTE)
    digest = hashlib.sha256()
    for path in sorted(selected):
        contents = git_file(target_sha, path)
        if contents is None:
            return None
        digest.update(
            path.encode()
            + b"\0"
            + hashlib.sha256(contents).hexdigest().encode()
            + b"\n"
        )
    return digest.hexdigest()


def eligible_for_dark_stage_508(
    revisions: object,
    base_sha: str,
    target_sha: str,
    service: object = None,
    *,
    project: str | None = None,
) -> bool:
    """Static candidate only. The protected workflow owns approval and live checks."""
    if (
        not REVIEWED_DARK_STAGE_508_SHA256
        or not revision_contracts_are_v201(revisions, service, project=project)
        or os.getenv("TRAFFIC_POSTURE") != "stage_dark"
        or os.getenv("PHONE_DEPLOY_PHASE") != "standard"
        or os.getenv("HELD_REVIEW") not in ("", "false")
    ):
        return False
    try:
        inputs = json.loads(os.getenv("DARK_DISPATCH_INPUTS", ""))
    except ValueError:
        return False
    required = {
        "operation": "deploy",
        "sha": target_sha,
        "traffic_posture": "stage_dark",
        "phone_phase": "standard",
        "scope": "all",
        "drive_live_mode": "preserve",
        "promote_dark_train": "false",
    }
    must_be_empty = (
        "restoration_validation_run",
        "restoration_activation_run_id",
        "restoration_activation_attempt",
        "emergency_source_ref",
    )
    return (
        isinstance(inputs, dict)
        and required.items() <= inputs.items()
        and all(inputs.get(key, "") == "" for key in must_be_empty)
        and dark_stage_508_digest(base_sha, target_sha)
        == REVIEWED_DARK_STAGE_508_SHA256
    )


def changed_paths(base_sha: str, target_sha: str) -> list[str] | None:
    paths = raw_changed_paths(base_sha, target_sha)
    if paths is None:
        return None
    if READ_ONLY_VERIFIER in paths and is_reviewed_verifier(target_sha):
        paths.remove(READ_ONLY_VERIFIER)
    if ACTIVATION_RETIREMENT_TOOL in paths and is_reviewed_activation_retirement(
        target_sha
    ):
        paths.remove(ACTIVATION_RETIREMENT_TOOL)
    if is_reviewed_circle_migration_only(base_sha, target_sha, paths):
        return [path for path in paths if path not in SAFE_CIRCLE_CHANGE_SET]
    return paths


def eligible_for_unfenced_release(
    revisions: object,
    paths: list[str] | None,
    service: object = None,
    *,
    project: str | None = None,
) -> bool:
    return (
        revision_contracts_are_v201(revisions, service, project=project)
        and paths is not None
        and not any(changes_erasure_boundary(path) for path in paths)
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    if sys.argv[1:2] == ["--print-dark-stage-508-digest"]:
        parser.add_argument(
            "--print-dark-stage-508-digest", required=True, metavar="APPLICATION_SHA"
        )
        digest = dark_stage_508_digest(
            DARK_STAGE_508_BASE, parser.parse_args().print_dark_stage_508_digest
        )
        if digest is None:
            parser.error(
                "expected exact 495-508 lifecycle and contract delta from serving base"
            )
        print(digest)
        return
    parser.add_argument("--dark-stage-508", action="store_true")
    parser.add_argument("--revisions-json", type=Path, required=True)
    parser.add_argument("--service-json", type=Path)
    parser.add_argument("--project")
    parser.add_argument("--backend-base-sha", required=True)
    parser.add_argument("--target-sha", required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    args = parser.parse_args()

    try:
        revisions = json.loads(args.revisions_json.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        revisions = None
    service = None
    if args.service_json is not None:
        try:
            service = json.loads(args.service_json.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            service = None
    if args.dark_stage_508:
        eligible = eligible_for_dark_stage_508(
            revisions,
            args.backend_base_sha,
            args.target_sha,
            service=service,
            project=args.project,
        )
    else:
        paths = changed_paths(args.backend_base_sha, args.target_sha)
        eligible = eligible_for_unfenced_release(
            revisions, paths, service=service, project=args.project
        )
    with args.github_output.open("a", encoding="utf-8") as output:
        output.write(f"eligible_for_unfenced={'true' if eligible else 'false'}\n")
    print("unfenced_candidate" if eligible else "fence_required")


if __name__ == "__main__":
    main()
