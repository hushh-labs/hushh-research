# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Prove that generation-bound WorkOS authority remains closed during rollout.

This is an initial-rollout qualifier, not an SSO activation or rollback waiver.
Cloud documents and database credentials stay in memory; receipts contain only
release metadata, aggregate booleans and counts. Unknown history refuses proof.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import subprocess
import time
from contextlib import closing
from datetime import datetime, timezone
from functools import lru_cache, partial
from pathlib import Path
from runpy import run_path

from consumer_compatibility import BASELINE
from emergency_admission import (
    is_published_production_or_emergency_source,
    validate_emergency_receipt,
)
from qualify_image import run
from workos_database import _database_empty

ROOT = Path(__file__).resolve().parents[2]
REGION = "us-central1"
SERVICE = "consent-protocol"
SOURCE_ANCHOR = "134c748d842655bd21fd47fc8e65a6146c93198a"
# Before the first membership/profile-token source existed (05:04:46 UTC).
HISTORY_START = "2026-10-26T05:00:00Z"
LIMIT = 500
AUDIT_DOCUMENT_MAX_BYTES = 16 * 1024 * 1024
TARGETS = {
    "hushh-pda-dev": ("hushh-pda-dev:us-central1:hushh-dev-pg", "postgres"),
    "hushh-pda-uat": ("hushh-pda-uat:us-central1:hushh-uat-pg", "postgres"),
    "hushh-pda": ("hushh-pda:us-central1:hushh-vault-db", "hushh_vault"),
}
METHODS = frozenset(
    {
        "google.cloud.run.v1.Services.CreateService",
        "google.cloud.run.v1.Services.ReplaceService",
        "/Services.CreateService",
        "/Services.ReplaceService",
    }
)


def _instant(value: str) -> datetime:
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("workos_history_timestamp_invalid")
    return stamp.astimezone(timezone.utc)


def _capability_from_anchor(sha: str) -> bool:
    run(
        [
            "git",
            "cat-file",
            "-e",
            f"{SOURCE_ANCHOR}:consent-protocol/hushh_mcp/services/enterprise_sso/membership.py",
        ]
    )
    try:
        run(["git", "merge-base", "--is-ancestor", SOURCE_ANCHOR, sha])
    except subprocess.CalledProcessError as exc:
        if exc.returncode != 1:
            raise
    else:
        return True
    try:
        run(["git", "merge-base", "--is-ancestor", sha, BASELINE])
    except subprocess.CalledProcessError as exc:
        if exc.returncode != 1:
            raise
        return True
    return False


@lru_cache(maxsize=512)
def source_capable(sha: str) -> bool:
    """Only known main history at/before c2 is admitted as pre-427 source.

    Treat every other main source conservatively as capable, including sources
    whose author copied the new claims without the membership migration.
    """
    if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("workos_history_source_unknown")
    run(["git", "merge-base", "--is-ancestor", sha, "origin/main"])
    return _capability_from_anchor(sha)


@lru_cache(maxsize=512)
def _emergency_source_capable(sha: str) -> bool:
    if not is_published_production_or_emergency_source(ROOT, sha):
        raise ValueError("workos_history_source_unknown")
    return _capability_from_anchor(sha)


def _capable(
    sha: str,
    restoration_sha: str | None,
    emergency_sha: str | None = None,
    project: str | None = None,
) -> bool:
    if restoration_sha is not None and sha == restoration_sha:
        run_path(str(ROOT / "deploy/account-deletion/compatibility_restoration.py"))[
            "qualify_source"
        ](sha)
        # Exact reviewed recovery still requires directly closed issuer history.
        return True
    if (
        isinstance(sha, str)
        and re.fullmatch(r"[0-9a-f]{40}", sha)
        and emergency_sha is not None
        and sha == emergency_sha
    ):
        return _capability_from_anchor(sha)
    try:
        return source_capable(sha)
    except subprocess.CalledProcessError as exc:
        if exc.returncode != 1 or project != "hushh-pda":
            raise
        return _emergency_source_capable(sha)


def _source(labels: dict, check=None) -> str:
    if not isinstance(labels, dict):
        raise ValueError("workos_history_labels_invalid")
    sha = labels.get("deploy-sha")
    (check or source_capable)(sha)
    return sha


def revision_inventory(
    rows: list,
    restoration_sha: str | None = None,
    *,
    service=SERVICE,
    check=None,
    flag="WORKOS_SSO_ENABLED",
    closed_key="direct_sso_false",
    container_name=None,
    project=None,
    emergency_sha: str | None = None,
) -> dict[str, dict]:
    check = check or lru_cache(maxsize=512)(
        lambda sha: _capable(sha, restoration_sha, emergency_sha, project)
    )
    if not isinstance(rows, list) or not rows or len(rows) >= LIMIT:
        raise ValueError("workos_revision_inventory_incomplete")
    result = {}
    for row in rows:
        metadata, spec = row.get("metadata") or {}, row.get("spec") or {}
        name, created = metadata.get("name"), metadata.get("creationTimestamp")
        labels = metadata.get("labels") or {}
        if (
            not isinstance(name, str)
            or not re.fullmatch(
                rf"{re.escape(service)}-[a-z0-9-]{{1,{62 - len(service)}}}", name
            )
            or name in result
            or labels.get("serving.knative.dev/service") != service
        ):
            raise ValueError("workos_revision_identity_invalid")
        _instant(created)
        from workos_history import is_maintenance_notice
        from workos_recovery_bridge import contract, live, scope

        if (
            scope(project, service, flag, closed_key, container_name)
            and name == contract()["REVISION"]
        ):
            if not live(row):
                raise ValueError("workos_recorded_bridge_revision_unqualified")
            result[name] = {
                "revision": name,
                "source": labels["deploy-sha"],
                "created_at": created,
                "capable": False,
                closed_key: False,
            }
            continue
        if is_maintenance_notice(row, project=project, service=service, live=True):
            continue
        sha = _source(labels, check)
        containers = spec.get("containers") or []
        if container_name:
            containers = [
                row for row in containers if row.get("name") == container_name
            ]
        if len(containers) != 1:
            raise ValueError("workos_revision_container_unknown")
        entries = containers[0].get("env") or []
        flags = [item for item in entries if item.get("name") == flag]
        closed = (
            len(flags) == 1
            and flags[0].get("value") == "false"
            and "valueFrom" not in flags[0]
        )
        capable = check(sha)
        if capable and not closed:
            raise ValueError("workos_capable_revision_was_not_directly_closed")
        result[name] = {
            "revision": name,
            "source": sha,
            "created_at": created,
            "capable": capable,
            closed_key: closed,
        }
    return result


def _audit_templates(
    event: dict, *, kind="Service", project=None
) -> list[tuple[dict, str | None, bool]]:
    """Accept the observed v1 request/completion envelopes and v2 template restores."""
    payload = event.get("protoPayload") or {}
    request, response = payload.get("request") or {}, payload.get("response") or {}
    if (
        kind == "Service"
        and project in TARGETS
        and payload.get("methodName") == "google.cloud.run.v2.Services.UpdateService"
    ):
        svc = request.get("service")
        tmpl = svc.get("template") if isinstance(svc, dict) else None
        if (
            request.get("@type")
            != "type.googleapis.com/google.cloud.run.v2.UpdateServiceRequest"
            or not set(request).issubset({"@type", "service", "updateMask"})
            or not isinstance(svc, dict)
            or not isinstance(tmpl, dict)
            or not isinstance(tmpl.get("revision"), str)
            or not isinstance(tmpl.get("containers"), list)
            or bool(response)
        ):
            raise ValueError("workos_audit_request_shape_unknown")
        return [
            (
                {
                    "metadata": {
                        "name": tmpl["revision"],
                        "labels": tmpl.get("labels") or {},
                    },
                    "spec": {"containers": tmpl["containers"]},
                },
                None,
                False,
            )
        ]
    is_v2_system_completion = (
        kind == "Service"
        and project in TARGETS
        and event.get("logName")
        == f"projects/{project}/logs/cloudaudit.googleapis.com%2Fsystem_event"
        and not request
        and payload.get("methodName") == "/Services.UpdateService"
    )
    methods = (
        METHODS
        if kind == "Service"
        else {
            method.replace("Services", "Jobs").replace("Service", "Job")
            for method in METHODS
        }
    )
    if kind not in {"Service", "Job"} or (
        payload.get("methodName") not in methods and not is_v2_system_completion
    ):
        raise ValueError("workos_audit_method_unknown")
    found = []
    field = kind.lower()
    service = request.get(field)
    if "parent" in request and not (
        kind == "Service"
        and project in TARGETS
        and payload.get("methodName") == "google.cloud.run.v1.Services.CreateService"
        and request.get("@type")
        == "type.googleapis.com/google.cloud.run.v1.CreateServiceRequest"
        and request["parent"] == f"namespaces/{project}"
        and isinstance(service, dict)
        and service.get("metadata", {}).get("namespace") in (None, project)
    ):
        raise ValueError("workos_audit_request_parent_unknown")
    if request and (
        not set(request).issubset({"@type", "name", "parent", field})
        or not isinstance(service, dict)
        or not isinstance((service.get("spec") or {}).get("template"), dict)
    ):
        raise ValueError("workos_audit_request_shape_unknown")
    if isinstance(service, dict) and isinstance(
        (service.get("spec") or {}).get("template"), dict
    ):
        found.append((service["spec"]["template"], None, False))
    if isinstance(response.get("spec"), dict) and isinstance(
        response["spec"].get("template"), dict
    ):
        if response.get("kind") != kind:
            raise ValueError("workos_audit_response_unknown")
        name = (
            (response.get("status") or {}).get("latestCreatedRevisionName")
            if kind == "Service"
            else (response.get("metadata") or {}).get("name")
        )
        found.append((response["spec"]["template"], name, True))
    if not found:
        # Only explicit pre-creation RPC refusals may lack a template. A generic
        # provider/internal failure does not establish that no revision started.
        code = (payload.get("status") or {}).get("code")
        if not request and type(code) is int and code in {3, 5, 7, 16}:
            return []
        raise ValueError("workos_audit_template_unavailable")
    return found


def _completion_closed(
    template: dict, flag="WORKOS_SSO_ENABLED", container_name=None
) -> bool:
    containers = (template.get("spec") or {}).get("containers") or []
    if container_name:
        containers = [row for row in containers if row.get("name") == container_name]
    if len(containers) != 1:
        raise ValueError("workos_audit_container_unknown")
    flags = [row for row in containers[0].get("env", []) if row.get("name") == flag]
    return (
        len(flags) == 1
        and flags[0].get("value") == "false"
        and "valueFrom" not in flags[0]
    )


def _record_service_completions(
    service_completions,
    completions: dict,
    *,
    project: str,
    service: str,
    start: str,
    until: str,
    check,
    flag: str,
    container_name: str | None,
    bridge_scope: bool,
    bridge_name: str | None,
    nonce_revisions: dict[str, tuple[str, str]] | None = None,
    generation_completions: dict[int, tuple[str, str, bool, datetime]] | None = None,
) -> dict:
    if not service_completions:
        return {}
    from workos_history import validate_service_completions
    from workos_recovery_bridge import contract

    preserved = frozenset()
    service_uid = None
    if bridge_scope:
        import operational_workos_observation as operational_obs
        import restoration_workos_observation as restoration_obs

        preserved = frozenset({restoration_obs.REVISION, operational_obs.REVISION})
        service_uid = contract()["BACKEND_SERVICE_UID"]
    validated, stamps = validate_service_completions(
        list(service_completions),
        project=project,
        region=REGION,
        service=service,
        start=start,
        until=until,
        instant=_instant,
        limit=LIMIT,
        service_uid=service_uid,
        skip_names=frozenset({bridge_name}) if bridge_name else frozenset(),
    )
    for event in validated:
        gen = (
            ((event.get("protoPayload") or {}).get("response") or {})
            .get("metadata", {})
            .get("generation")
        )
        comp_stamp = _instant(event["timestamp"])
        for template, completed_name, completion in _audit_templates(
            event, project=project
        ):
            if not completion:
                continue
            metadata = template.get("metadata") or {}
            sha = _source(metadata.get("labels") or {}, check)
            name = completed_name or metadata.get("name")
            if nonce_revisions is not None and isinstance(name, str) and name:
                nonce = (metadata.get("labels") or {}).get("client.knative.dev/nonce")
                if isinstance(nonce, str) and re.fullmatch(r"[a-z0-9]{6,32}", nonce):
                    if nonce in nonce_revisions and nonce_revisions[nonce] != (
                        name,
                        sha,
                    ):
                        raise ValueError("workos_audit_revision_ambiguous")
                    nonce_revisions[nonce] = (name, sha)
            closed = _completion_closed(template, flag, container_name)
            if (
                generation_completions is not None
                and type(gen) is int
                and isinstance(name, str)
                and name
            ):
                generation_completions[gen] = (name, sha, closed, comp_stamp)
            if name in preserved and closed:
                stamps.pop(name, None)
                continue
            observation = (sha, closed)
            if name in completions and completions[name] != observation:
                raise ValueError("workos_audit_completion_changed")
            completions[name] = observation
    return stamps


def _is_bracketed_v1_metadata_noop(
    event: dict,
    name: str,
    sha: str,
    stamp: datetime,
    generation_completions: dict[int, tuple[str, str, bool, datetime]],
) -> bool:
    """Prove a v1 ReplaceService request mutated only service metadata without advancing spec.generation."""
    payload = event.get("protoPayload") or {}
    if payload.get("methodName") != "google.cloud.run.v1.Services.ReplaceService":
        return False
    svc = (payload.get("request") or {}).get("service")
    if not isinstance(svc, dict):
        return False
    req_gen = (svc.get("metadata") or {}).get("generation")
    if type(req_gen) is not int:
        return False
    current = generation_completions.get(req_gen)
    successor = generation_completions.get(req_gen + 1)
    if current is None or successor is None:
        return False
    cur_name, cur_sha, cur_closed, cur_stamp = current
    _next_name, _next_sha, _next_closed, next_stamp = successor
    return (
        cur_name == name
        and cur_sha == sha
        and cur_closed is True
        and cur_stamp <= stamp < next_stamp
    )


def _unnamed_request_revision(
    event: dict,
    sha: str,
    stamp: datetime,
    generation_requests: dict[int, int],
    generation_completions: dict[int, tuple[str, str, bool, datetime]],
) -> str | None:
    """Join a nameless v1 request to the one completion of the generation it produced."""
    from workos_history import unnamed_request_generation

    produced = unnamed_request_generation(event)
    completion = generation_completions.get(produced) if produced else None
    if completion is None:
        return None
    name, completed_sha, _closed, completed = completion
    previous = generation_completions.get(produced - 1)
    if (
        generation_requests.get(produced) != 1
        or completed < stamp
        or (previous is not None and stamp < previous[3])
    ):
        raise ValueError("workos_audit_revision_ambiguous")
    if completed_sha != sha:
        raise ValueError("workos_audit_revision_source_changed")
    return name


def review_history(
    events: list,
    inventory: dict[str, dict],
    *,
    project: str,
    until: str,
    restoration_sha: str | None = None,
    service=SERVICE,
    start=HISTORY_START,
    check=None,
    flag="WORKOS_SSO_ENABLED",
    closed_key="direct_sso_false",
    require_retained=False,
    container_name=None,
    historical_observation=None,
    operational_observation=None,
    bridge_completions=(),
    service_completions=(),
    emergency_sha: str | None = None,
) -> int:
    check = check or lru_cache(maxsize=512)(
        lambda sha: _capable(sha, restoration_sha, emergency_sha, project)
    )
    if not isinstance(events, list) or len(events) >= LIMIT:
        raise ValueError("workos_audit_history_incomplete")
    if historical_observation is not None or operational_observation is not None:
        from restoration_workos_observation import covers, validate_scope

        if (
            project != "hushh-pda"
            or service != SERVICE
            or flag != "WORKOS_SSO_ENABLED"
            or closed_key != "direct_sso_false"
            or require_retained
            or container_name is not None
        ):
            raise ValueError("workos_historical_observation_scope_invalid")
        context = (inventory, restoration_sha, start, until, SOURCE_ANCHOR)
        if historical_observation is not None:
            validate_scope(historical_observation, *context)
        if operational_observation is not None:
            from operational_workos_observation import (
                validate_scope as validate_operational,
            )

            validate_operational(operational_observation, *context)
    from workos_history import (
        audit_scope,
        is_maintenance_notice,
        require_closed,
        revision_name,
    )
    from workos_recovery_bridge import (
        DISPLACED_COMPLETIONS,
        contract,
        displaced_completion,
        review,
        scope,
    )

    bridge_scope = scope(project, service, flag, closed_key, container_name)
    bridge_name, bridge_events, displaced = None, set(), []
    if bridge_scope and not require_retained:
        if (
            not isinstance(bridge_completions, (list, tuple))
            or len(bridge_completions) >= 8
        ):
            raise ValueError("workos_recorded_bridge_audit_unqualified")
        bridge_name = contract()["REVISION"]
        marker_completions = []
        for event in bridge_completions:
            if event.get("insertId") in DISPLACED_COMPLETIONS:
                displaced_completion(event, start=start, until=until, instant=_instant)
                displaced.append(event)
            else:
                marker_completions.append(event)
        bridge_events = review(
            events,
            marker_completions,
            present=bridge_name in inventory,
            until=until,
            instant=_instant,
        )
    templates, completions, request_stamps = [], {}, {}
    nonce_revisions: dict[str, tuple[str, str]] = {}
    generation_completions: dict[int, tuple[str, str, bool, datetime]] = {}
    service_stamps = (
        _record_service_completions(
            service_completions,
            completions,
            project=project,
            service=service,
            start=start,
            until=until,
            check=check,
            flag=flag,
            container_name=container_name,
            bridge_scope=bridge_scope,
            bridge_name=bridge_name,
            nonce_revisions=nonce_revisions,
            generation_completions=generation_completions,
        )
        if not require_retained
        else {}
    )
    from workos_history import unnamed_request_generation

    generation_requests: dict[int, int] = {}
    for event in events:
        produced = unnamed_request_generation(event)
        if produced is not None:
            generation_requests[produced] = generation_requests.get(produced, 0) + 1
    for event in [*events, *displaced]:
        in_displaced = event in displaced
        stamp = (
            _instant(event["timestamp"])
            if in_displaced
            else audit_scope(event, project, service, start, until, _instant)
        )
        audit_templates = _audit_templates(event, project=project)
        if id(event) in bridge_events:
            continue
        for template, completed_name, completion in audit_templates:
            if is_maintenance_notice(
                template,
                project=project,
                service=service,
                completed_name=completed_name,
            ):
                continue
            metadata = template.get("metadata") or {}
            sha = _source(metadata.get("labels") or {}, check)
            if not completion and not metadata.get("name") and completed_name is None:
                nonce = (metadata.get("labels") or {}).get("client.knative.dev/nonce")
                mapped = nonce_revisions.get(nonce) if isinstance(nonce, str) else None
                if mapped is not None:
                    if mapped[1] != sha:
                        raise ValueError("workos_audit_revision_source_changed")
                    completed_name = mapped[0]
                elif nonce is None and not in_displaced:
                    completed_name = _unnamed_request_revision(
                        event, sha, stamp, generation_requests, generation_completions
                    )
            name = revision_name(metadata, completed_name, service)
            if (
                not in_displaced
                and not completion
                and not _is_bracketed_v1_metadata_noop(
                    event, name, sha, stamp, generation_completions
                )
            ):
                request_stamps[name] = max(request_stamps.get(name, stamp), stamp)
            carried = historical_observation is not None and covers(
                historical_observation, name, sha, stamp, metadata
            )
            if operational_observation is not None:
                carried = (
                    covers(operational_observation, name, sha, stamp, metadata)
                    or carried
                )
            templates.append((name, sha, carried))
            if completion:
                observation = (sha, _completion_closed(template, flag, container_name))
                if name in completions and completions[name] != observation:
                    raise ValueError("workos_audit_completion_changed")
                completions[name] = observation
    for name, req_stamp in request_stamps.items():
        if (
            name not in inventory
            and name in service_stamps
            and req_stamp > service_stamps[name]
            and completions.get(name, (None, False))[1] is True
        ):
            completions.pop(name, None)
    require_closed(
        templates,
        {name: row for name, row in inventory.items() if name != bridge_name},
        completions,
        check=check,
        closed_key=closed_key,
        require_retained=require_retained,
        start=start,
        instant=_instant,
    )
    return len(events)


def _document(command: list[str]) -> object:
    try:
        raw = run(command, timeout=120, max_bytes=AUDIT_DOCUMENT_MAX_BYTES)
    except TypeError:
        raw = run(command, timeout=120)
    return json.loads(raw)


def _revisions(
    project: str,
    restoration_sha: str | None = None,
    emergency_sha: str | None = None,
) -> dict[str, dict]:
    return revision_inventory(
        _document(
            [
                "gcloud",
                "run",
                "revisions",
                "list",
                f"--project={project}",
                f"--region={REGION}",
                f"--service={SERVICE}",
                f"--limit={LIMIT}",
                "--format=json",
            ]
        ),
        restoration_sha,
        project=project,
        emergency_sha=emergency_sha,
    )


def database_evidence(project: str, *, inspect=None) -> dict:
    """Read only aggregates through this invocation's bounded, owned proxy."""
    import psycopg2

    instance, database = TARGETS[project]
    credentials = [
        run(
            [
                "gcloud",
                "secrets",
                "versions",
                "access",
                "latest",
                f"--secret={name}",
                f"--project={project}",
            ]
        )
        .decode()
        .strip()
        for name in ("DB_USER", "DB_PASSWORD")
    ]
    if not all(credentials):
        raise ValueError("workos_database_credentials_unavailable")
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    command = ["cloud-sql-proxy", "--address=127.0.0.1", f"--port={port}", instance]
    if os.environ.get("GOOGLE_GHA_CREDS_PATH"):
        command.append("--credentials-file=" + os.environ["GOOGLE_GHA_CREDS_PATH"])
    group = run_path(str(ROOT / "scripts/ci/process_group.py"))["command_group"]
    with group(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as (
        proxy,
        stop,
    ):
        try:
            deadline = time.monotonic() + 20
            while True:
                if proxy.poll() is not None or time.monotonic() >= deadline:
                    raise ValueError("workos_owned_proxy_unavailable")
                with socket.socket() as probe:
                    probe.settimeout(0.2)
                    if probe.connect_ex(("127.0.0.1", port)) == 0:
                        break
                time.sleep(0.1)
            with closing(
                psycopg2.connect(
                    host="127.0.0.1",
                    port=port,
                    dbname=database,
                    user=credentials[0],
                    password=credentials[1],
                    connect_timeout=5,
                )
            ) as connection:
                try:
                    evidence = (inspect or _database_empty)(connection)
                finally:
                    connection.rollback()
        finally:
            stop()
            try:
                proxy.wait(timeout=5)
            except subprocess.TimeoutExpired:
                stop(force=True)
                proxy.wait(timeout=5)
    return {**evidence, "owned_proxy_exited": True}


def qualify(
    project: str,
    restoration_sha: str | None = None,
    *,
    emergency_receipt: Path | None = None,
) -> dict:
    if project not in TARGETS:
        raise ValueError("workos_rollout_project_invalid")
    if emergency_receipt is not None and (
        project != "hushh-pda" or restoration_sha is not None
    ):
        raise ValueError("workos_emergency_scope_invalid")
    emergency_sha = validate_emergency_receipt(emergency_receipt, root=ROOT)
    if project == "hushh-pda" and restoration_sha is None:
        authority = run_path(
            str(ROOT / "deploy/account-deletion/compatibility_restoration.py")
        )
        restoration_sha = authority["qualify_recorded_source"]()["sourceSha"]
    if restoration_sha is not None:
        if project != "hushh-pda":
            raise ValueError("workos_restoration_project_invalid")
        _capable(restoration_sha, restoration_sha)
    before = (
        _revisions(project, restoration_sha)
        if emergency_sha is None
        else _revisions(project, restoration_sha, emergency_sha)
    )
    until = datetime.now(timezone.utc).isoformat()
    query = (
        f'logName="projects/{project}/logs/cloudaudit.googleapis.com%2Factivity" '
        'protoPayload.serviceName="run.googleapis.com" '
        f'resource.labels.service_name="{SERVICE}" '
        'protoPayload.methodName=~"(CreateService|ReplaceService|UpdateService)$" '
        f'timestamp>="{HISTORY_START}" timestamp<="{until}"'
    )
    events = _document(
        [
            "gcloud",
            "logging",
            "read",
            query,
            f"--project={project}",
            f"--limit={LIMIT}",
            "--order=asc",
            "--format=json",
        ]
    )
    from restoration_workos_observation import receipt_provenance, review
    from workos_history import (
        SERVICE_COMPLETION_FORMAT,
        autonamed_request_nonces,
        retired_capable_revisions,
        service_completion_filter,
        service_completion_generation_filter,
        service_completion_nonce_filter,
        unnamed_request_generations,
    )
    from workos_recovery_bridge import (
        completion_filter,
        needs_completion_history,
    )
    from workos_recovery_bridge import (
        contract as bridge_contract,
    )

    reviewer = (
        review_history
        if emergency_sha is None
        else partial(review_history, emergency_sha=emergency_sha)
    )
    if project == "hushh-pda" and needs_completion_history(events, before):
        completions = _document(
            [
                "gcloud",
                "logging",
                "read",
                completion_filter(until),
                f"--project={project}",
                "--limit=8",
                "--order=asc",
                "--format=json",
            ]
        )
        reviewer = partial(reviewer, bridge_completions=completions)
    excluded = frozenset()
    if project == "hushh-pda":
        import operational_workos_observation as operational_obs
        import restoration_workos_observation as restoration_obs

        bridge_meta = bridge_contract()
        excluded = frozenset(
            {
                restoration_obs.REVISION,
                operational_obs.REVISION,
                bridge_meta["REVISION"],
                bridge_meta["DISPLACED"],
            }
        )
    retired = retired_capable_revisions(
        events,
        before,
        service=SERVICE,
        check=lambda sha: _capable(sha, restoration_sha, emergency_sha, project),
        excluded=excluded,
    )
    autonamed_nonces = autonamed_request_nonces(
        events,
        check=lambda sha: _capable(sha, restoration_sha, emergency_sha, project),
    )
    unnamed = unnamed_request_generations(events)
    # The generation before each one proves the request's place in the sequence.
    unnamed_targets = sorted({n for g in unnamed for n in (g - 1, g) if n > 0})
    if retired or autonamed_nonces or unnamed_targets:
        service_completions = []
        seen_completion_ids: set[str] = set()
        completion_targets = (
            sorted(set(retired) | (set(before) - excluded)) if retired else []
        )
        for index in range(0, len(completion_targets), 8):
            batch = _document(
                [
                    "gcloud",
                    "logging",
                    "read",
                    service_completion_filter(
                        project,
                        SERVICE,
                        HISTORY_START,
                        until,
                        completion_targets[index : index + 8],
                    ),
                    f"--project={project}",
                    "--limit=64",
                    "--order=asc",
                    f"--format={SERVICE_COMPLETION_FORMAT}",
                ]
            )
            if not isinstance(batch, list) or len(batch) >= 64:
                raise ValueError("workos_audit_history_incomplete")
            for row in batch:
                rid = row.get("insertId") if isinstance(row, dict) else None
                if isinstance(rid, str) and rid in seen_completion_ids:
                    continue
                if isinstance(rid, str) and rid:
                    seen_completion_ids.add(rid)
                service_completions.append(row)
        for index in range(0, len(autonamed_nonces), 8):
            batch = _document(
                [
                    "gcloud",
                    "logging",
                    "read",
                    service_completion_nonce_filter(
                        project,
                        SERVICE,
                        HISTORY_START,
                        until,
                        autonamed_nonces[index : index + 8],
                    ),
                    f"--project={project}",
                    "--limit=64",
                    "--order=asc",
                    f"--format={SERVICE_COMPLETION_FORMAT}",
                ]
            )
            if not isinstance(batch, list) or len(batch) >= 64:
                raise ValueError("workos_audit_history_incomplete")
            for row in batch:
                rid = row.get("insertId") if isinstance(row, dict) else None
                if isinstance(rid, str) and rid in seen_completion_ids:
                    continue
                if isinstance(rid, str) and rid:
                    seen_completion_ids.add(rid)
                service_completions.append(row)
        for index in range(0, len(unnamed_targets), 8):
            batch = _document(
                [
                    "gcloud",
                    "logging",
                    "read",
                    service_completion_generation_filter(
                        project,
                        SERVICE,
                        HISTORY_START,
                        until,
                        unnamed_targets[index : index + 8],
                    ),
                    f"--project={project}",
                    "--limit=64",
                    "--order=asc",
                    f"--format={SERVICE_COMPLETION_FORMAT}",
                ]
            )
            if not isinstance(batch, list) or len(batch) >= 64:
                raise ValueError("workos_audit_history_incomplete")
            for row in batch:
                rid = row.get("insertId") if isinstance(row, dict) else None
                if isinstance(rid, str) and rid in seen_completion_ids:
                    continue
                if isinstance(rid, str) and rid:
                    seen_completion_ids.add(rid)
                service_completions.append(row)
        reviewer = partial(reviewer, service_completions=service_completions)
    count, historical = review(
        events,
        before,
        project=project,
        until=until,
        source=restoration_sha,
        reviewer=reviewer,
    )
    database = database_evidence(project)
    after = (
        _revisions(project, restoration_sha)
        if emergency_sha is None
        else _revisions(project, restoration_sha, emergency_sha)
    )
    if before != after:
        raise ValueError("workos_revision_inventory_changed_during_proof")
    return {
        "schema_version": 1,
        "qualification": "passed",
        "project": project,
        "region": REGION,
        "service": SERVICE,
        "captured_at": datetime.now(timezone.utc).isoformat(),
        "scope": "workos427_closed_initial_rollout",
        "history_start": HISTORY_START,
        "history_until": until,
        "source_anchor": SOURCE_ANCHOR,
        "restoration_source": restoration_sha,
        "audit_event_count": count,
        "audit_truncated": False,
        "revisions": sorted(before.values(), key=lambda row: row["revision"]),
        "database": database,
        "sso_activation_qualified": False,
        **receipt_provenance(historical),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", choices=tuple(TARGETS), required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--restoration-sha", help="Exact reviewed production recovery source only"
    )
    parser.add_argument(
        "--emergency-receipt",
        type=Path,
        help="Immutable manual-emergency receipt for governed incident rollout",
    )
    args = parser.parse_args()
    try:
        # A failed rerun must not leave an earlier passing receipt at this path.
        args.output.write_text(json.dumps({"qualification": "refused"}) + "\n")
        receipt = qualify(
            args.project,
            args.restoration_sha,
            emergency_receipt=args.emergency_receipt,
        )
        args.output.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n")
    except Exception as exc:
        # Never print subprocess output, SQL errors, credentials or cloud bodies.
        code = (
            str(exc)
            if isinstance(exc, ValueError)
            and re.fullmatch(r"workos_[a-z0-9_]+", str(exc))
            else "unavailable"
        )
        print(
            f"WorkOS closed-rollout qualification refused: {type(exc).__name__}/{code}"
        )
        return 1
    print("WorkOS closed-rollout qualification passed; activation remains unqualified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
