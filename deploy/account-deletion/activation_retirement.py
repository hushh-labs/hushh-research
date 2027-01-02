"""Inventory evidence for activation; retirement remains with its existing owner."""

from __future__ import annotations

import re
from collections.abc import Callable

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
    service_spec = service.get("spec")
    spec_traffic: list[dict] = []
    if service_spec is not None:
        if not isinstance(service_spec, dict):
            return False
        raw_spec_traffic = service_spec.get("traffic")
        if raw_spec_traffic is not None:
            if not isinstance(raw_spec_traffic, list) or not all(
                isinstance(route, dict) for route in raw_spec_traffic
            ):
                return False
            spec_traffic = raw_spec_traffic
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
        for route in (*traffic, *spec_traffic)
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


def without_unrouted_maintenance_notices(
    service: object, revisions: list[dict], *, project: str | None = None
) -> list[dict]:
    """Drop strictly verified unrouted notices; fail closed on any other notice."""
    filtered = []
    for row in revisions:
        metadata = row.get("metadata") if isinstance(row, dict) else None
        name = metadata.get("name", "") if isinstance(metadata, dict) else ""
        labels = metadata.get("labels") if isinstance(metadata, dict) else None
        is_notice_like = (
            isinstance(name, str)
            and name.startswith(f"{MAINTENANCE_NOTICE_SERVICE}-notice-")
        ) or (isinstance(labels, dict) and "maintenance-notice" in labels)
        if is_notice_like:
            if not is_unrouted_maintenance_notice(row, service, project=project):
                raise ValueError("maintenance_notice_unqualified")
            continue
        filtered.append(row)
    return filtered


def _earlier_notices(args, traffic, revisions):
    """Find notices kept from a stopped window; none may hold a route."""
    earlier = []
    for row in revisions:
        metadata, spec = row.get("metadata", {}), row.get("spec", {})
        match = re.fullmatch(
            r"consent-protocol-notice-([0-9]{1,56})", metadata.get("name", "")
        )
        if match is None or match[1] == args.expected_run_id:
            continue
        labels, containers = metadata.get("labels", {}), spec.get("containers", [])
        if (
            labels.get("maintenance-notice") != match[1]
            or "deploy-sha" in labels
            or not re.fullmatch(
                rf"gcr\.io/{re.escape(args.project)}/maintenance-responder@sha256:[0-9a-f]{{64}}",
                row.get("status", {}).get("imageDigest", ""),
            )
            or spec.get("serviceAccountName") != args.maintenance_account
            or spec.get("volumes")
            or len(containers) != 1
            or any(
                containers[0].get(key)
                for key in ("command", "args", "envFrom", "volumeMounts")
            )
            or containers[0].get("env")
            != [{"name": "MAINTENANCE_TARGET", "value": args.maintenance_target}]
        ):
            raise ValueError("maintenance_notice_unqualified")
        if any(route.get("revisionName") == metadata["name"] for route in traffic):
            raise ValueError("maintenance_notice_still_routable")
        earlier.append(metadata["name"])
    return earlier


def without_maintenance_notice(args, service, revisions):
    name = f"consent-protocol-notice-{args.expected_run_id}"
    notices = [row for row in revisions if row.get("metadata", {}).get("name") == name]
    if args.maintenance_notice != name or len(notices) != 1:
        raise ValueError("maintenance_notice_unresolved")
    notice = notices[0]
    spec = notice.get("spec", {})
    containers = spec.get("containers", [])
    if (
        notice["metadata"].get("labels", {}).get("maintenance-notice")
        != args.expected_run_id
        or notice.get("status", {}).get("imageDigest") != args.maintenance_image
        or spec.get("serviceAccountName") != args.maintenance_account
        or spec.get("volumes")
        or len(containers) != 1
        or any(containers[0].get(key) for key in ("command", "args", "volumeMounts"))
        or containers[0].get("env")
        != [{"name": "MAINTENANCE_TARGET", "value": args.maintenance_target}]
    ):
        raise ValueError("maintenance_notice_unqualified")
    status = service["status"]
    traffic = status["traffic"]
    if any(
        row.get("revisionName") == name and int(row.get("percent") or 0) != 0
        for row in traffic
    ):
        raise ValueError("maintenance_notice_still_serves")
    remaining = [row for row in traffic if row.get("revisionName") != name]
    kept = {name, *_earlier_notices(args, traffic, revisions)}
    return (
        {**service, "status": {**status, "traffic": remaining}},
        [row for row in revisions if row.get("metadata", {}).get("name") not in kept],
    )


def serving_candidate(service, revisions, *, expected_sha, expected_run, supports):
    traffic = [
        row
        for row in service.get("status", {}).get("traffic", [])
        if int(row.get("percent") or 0) > 0
    ]
    if len(traffic) != 1 or int(traffic[0].get("percent") or 0) != 100:
        raise ValueError("candidate_does_not_have_exact_serving_traffic")
    name = traffic[0].get("revisionName")
    matches = [row for row in revisions if row.get("metadata", {}).get("name") == name]
    if len(matches) != 1:
        raise ValueError("candidate_revision_unresolved")
    labels = matches[0]["metadata"].get("labels", {})
    if (
        labels.get("deploy-sha") != expected_sha
        or labels.get("github-run-id") != expected_run
        or labels.get("account-deletion-contract") != "v201"
    ):
        raise ValueError("candidate_provenance_unqualified")
    if not supports(expected_sha):
        raise ValueError("candidate_lacks_current_provider_contract")
    return name


def legacy_inventory(service, revisions, candidate, *, supports, phone_floor=False):
    legacy = set()
    for row in revisions:
        metadata = row.get("metadata", {})
        name, labels = metadata.get("name", ""), metadata.get("labels", {})
        if not re.fullmatch(r"[a-z0-9-]+", name):
            raise ValueError("invalid_revision_name")
        if labels.get("account-deletion-contract") != "v201" or not supports(
            labels.get("deploy-sha", ""), rollback=phone_floor
        ):
            legacy.add(name)
    if candidate in legacy:
        raise ValueError("candidate_is_legacy")
    tags = set()
    for row in service.get("status", {}).get("traffic", []):
        if row.get("revisionName") not in legacy:
            continue
        if int(row.get("percent") or 0) > 0:
            raise ValueError("legacy_revision_still_serves")
        if row.get("tag"):
            if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", row["tag"]):
                raise ValueError("invalid_legacy_tag")
            tags.add(row["tag"])
    return sorted(legacy), sorted(tags)


def _identity(metadata: dict) -> dict:
    uid, source = metadata.get("uid"), metadata.get("labels", {}).get("deploy-sha")
    if (
        not isinstance(uid, str)
        or not 0 < len(uid) <= 256
        or not isinstance(source, str)
        or not re.fullmatch(r"[0-9a-f]{40}", source)
    ):
        raise ValueError("activation_revision_identity_unknown")
    return {"revision": metadata["name"], "uid": uid, "source": source}


def activation_identity(
    args, service: dict, revisions: list[dict], candidate: str
) -> dict:
    """Bind successful retirement evidence to the exact observed activation."""
    matches = [
        row for row in revisions if row.get("metadata", {}).get("name") == candidate
    ]
    if len(matches) != 1:
        raise ValueError("activation_revision_inventory_ambiguous")
    identity = _identity(matches[0]["metadata"])
    service_uid = service.get("metadata", {}).get("uid")
    if (
        identity["source"] != args.expected_sha
        or not isinstance(service_uid, str)
        or not 0 < len(service_uid) <= 256
    ):
        raise ValueError("activation_service_identity_unknown")
    return {
        "schema_version": 1,
        "kind": "account-lifecycle-activation",
        "project": args.project,
        "region": args.region,
        "service": args.backend_service,
        "sha": args.expected_sha,
        "run_id": args.expected_run_id,
        "required_provider_contract": 2,
        "service_uid": service_uid,
        "candidate_revision": candidate,
        "candidate_uid": identity["uid"],
    }


def uat_tags_rollback(
    evidence,
    *,
    activation_succeeded,
    project,
    region,
    service,
    candidate,
    source,
    run_id,
    rollback,
) -> str:
    """Omit only a rollback deleted by this run's successful canonical activation."""
    if activation_succeeded is not True or evidence is None:
        return rollback
    expected = {
        "schema_version": 1,
        "kind": "account-lifecycle-activation",
        "status": "activated",
        "project": project,
        "region": region,
        "service": service,
        "sha": source,
        "run_id": run_id,
        "required_provider_contract": 2,
        "candidate_revision": candidate,
        "database_preflight": "qualified",
        "fence_removal": "confirmed_absent",
    }
    if (
        project != "hushh-pda-uat"
        or region != "us-central1"
        or service != "consent-protocol"
        or not isinstance(source, str)
        or not re.fullmatch(r"[0-9a-f]{40}", source)
        or not isinstance(run_id, str)
        or not re.fullmatch(r"[1-9][0-9]*", run_id)
        or not isinstance(candidate, str)
        or not re.fullmatch(r"consent-protocol-[a-z0-9-]+", candidate)
        or not isinstance(evidence, dict)
        or type(evidence.get("schema_version")) is not int
        or any(evidence.get(key) != value for key, value in expected.items())
        or any(
            not isinstance(evidence.get(key), str) or not 0 < len(evidence[key]) <= 256
            for key in ("service_uid", "candidate_uid")
        )
    ):
        raise ValueError("uat_activation_retirement_origin_unqualified")
    retirement = evidence.get("retirement")
    retired = (
        retirement.get("retired_revisions") if isinstance(retirement, dict) else None
    )
    if (
        not isinstance(retired, list)
        or any(
            not isinstance(name, str)
            or not re.fullmatch(r"consent-protocol-[a-z0-9-]+", name)
            for name in retired
        )
        or len(set(retired)) != len(retired)
        or candidate in retired
        or retirement.get("status") != "retired"
        or type(retirement.get("retired_count")) is not int
        or retirement["retired_count"] != len(retired)
    ):
        raise ValueError("uat_activation_retired_inventory_unqualified")
    return "" if rollback in retired else rollback


def production_boundary(
    service: dict,
    revisions: list[dict],
    candidate: str,
    *,
    supports: Callable,
    fence_required: bool,
) -> dict:
    """Report observed zero-traffic revisions, without granting drain authority."""
    legacy, _tags = legacy_inventory(
        service, revisions, candidate, supports=supports, phone_floor=True
    )
    indexed = {row["metadata"]["name"]: _identity(row["metadata"]) for row in revisions}
    if len(indexed) != len(revisions):
        raise ValueError("activation_revision_inventory_ambiguous")
    if any(
        row.get("revisionName") not in indexed
        for row in service.get("status", {}).get("traffic", [])
    ):
        raise ValueError("activation_revision_inventory_incomplete")
    service_uid = service.get("metadata", {}).get("uid")
    if not isinstance(service_uid, str) or not 0 < len(service_uid) <= 256:
        raise ValueError("activation_service_identity_unknown")
    identity = indexed[candidate]
    result = {
        "service_uid": service_uid,
        "candidate_revision": candidate,
        "candidate_uid": identity["uid"],
    }
    if not legacy:
        return result
    if fence_required is not True:
        raise ValueError("pending_activation_requires_release_fence")
    pending = []
    for name in legacy:
        traffic = [
            row
            for row in service.get("status", {}).get("traffic", [])
            if row.get("revisionName") == name
        ]
        if any(int(row.get("percent") or 0) != 0 for row in traffic):
            raise ValueError("activation_pending_traffic_unknown")
        pending.append(
            {
                **indexed[name],
                "traffic_percent": 0,
                "tags": sorted({row["tag"] for row in traffic if row.get("tag")}),
            }
        )
    return {
        **result,
        "status": "pending_activation",
        "fence_required": True,
        "retirement": {
            "status": "pending",
            "pending_count": len(pending),
            "phone_admission_floor_required": True,
            "pending_revisions": pending,
        },
    }
