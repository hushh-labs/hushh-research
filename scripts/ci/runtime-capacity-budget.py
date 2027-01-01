#!/usr/bin/env python3
"""Fail-closed Cloud Run to Cloud SQL connection admission check.

This command is read only. The default pre-deploy phase reserves one new
revision of each ordinary database-using service during deployment overlap.
Isolated qualification candidates require an explicit candidate-service request.
Scoped releases may name only the services that will create a new revision.
Use --phase post-release to check retained capacity without another hypothetical
candidate. Both phases include retained revisions, jobs and administrative reserve.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import re
import subprocess
import sys
from functools import lru_cache, partial
from pathlib import Path
from typing import Any, Literal

# Existing observability and worker callers import this entrypoint by file path.
# Resolve the companion from this exact checkout, without ambient PYTHONPATH or
# a process-wide sys.path change.
_INVENTORY_SPEC = importlib.util.spec_from_file_location(
    "runtime_capacity_inventory", Path(__file__).with_name("runtime_capacity_inventory.py")
)
assert _INVENTORY_SPEC and _INVENTORY_SPEC.loader
_inventory = importlib.util.module_from_spec(_INVENTORY_SPEC)
_INVENTORY_SPEC.loader.exec_module(_inventory)
BudgetError = _inventory.BudgetError
positive_int = _inventory.positive_int
_CLI_SPEC = importlib.util.spec_from_file_location(
    "runtime_capacity_cli", Path(__file__).with_name("runtime_capacity_cli.py")
)
assert _CLI_SPEC and _CLI_SPEC.loader
_cli = importlib.util.module_from_spec(_CLI_SPEC)
_CLI_SPEC.loader.exec_module(_cli)

DEFAULT_PROFILE = Path(__file__).resolve().parents[2] / "config/runtime-capacity.json"
CAPACITY_PHASES = ("pre-deploy", "post-release")
CapacityPhase = Literal["pre-deploy", "post-release"]


@lru_cache(maxsize=1)
def production_recovery_profile():
    # Historical UAT checkouts overlay the shared budget reader. Resolve this
    # production-only companion only for the exact production backend budget.
    spec = importlib.util.spec_from_file_location(
        "production_recovery_capacity", Path(__file__).with_name("production_recovery_capacity.py")
    )
    if spec is None or spec.loader is None:
        raise BudgetError("Production recovery capacity policy is unavailable")
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except OSError as exc:
        raise BudgetError("Production recovery capacity policy is unavailable") from exc
    return module


def selected_uat_profile(profile: dict[str, Any], target_sha: str) -> dict[str, Any]:
    """Keep Main's admission policy; bind worker size to the approved source."""
    if not re.fullmatch(r"[0-9a-f]{40}", target_sha):
        raise BudgetError("selected capacity requires a full application SHA")
    reference = f"{target_sha}:config/runtime-capacity.json"
    try:
        size = int(
            subprocess.check_output(
                ["git", "cat-file", "-s", reference], stderr=subprocess.PIPE, timeout=15
            )
        )
    except (subprocess.SubprocessError, ValueError):
        raise BudgetError("selected capacity profile is unavailable") from None
    if not 0 < size <= 131072:
        raise BudgetError("selected capacity profile exceeds its bound")
    try:
        source = json.loads(
            subprocess.check_output(
                ["git", "show", reference], stderr=subprocess.PIPE, timeout=15
            )
        )
    except (subprocess.SubprocessError, ValueError, UnicodeError):
        raise BudgetError(
            "selected capacity profile is unavailable or malformed"
        ) from None
    if not all(
        isinstance(value, dict) and type(value.get("schema_version")) is int
        and value["schema_version"] == 1 for value in (profile, source)
    ):
        raise BudgetError("selected capacity profile schema is unsupported")
    try:
        trusted = profile["environments"]["uat"]
        selected = source["environments"]["uat"]
        if profile["region"] != source["region"] or any(
            trusted[key] != selected[key] for key in ("project", "database_instance")
        ):
            raise BudgetError("selected worker capacity identifies another environment")
        name = "consent-protocol-drive-worker"
        expected, observed = trusted["services"][name], selected["services"][name]
        if any(
            type(expected[key]) is not type(observed[key])
            or expected[key] != observed[key]
            for key in ("container", "workers_per_instance")
        ):
            raise BudgetError("selected worker identity differs from admission policy")
        ceiling, desired = expected["candidate"], observed["candidate"]
        if set(ceiling) != set(desired) or any(
            type(ceiling[key]) is not type(desired[key]) or ceiling[key] != desired[key]
            for key in ceiling
            if key != "max_instances"
        ):
            raise BudgetError("selected worker pools differ from admission policy")
        maximum = positive_int(desired["max_instances"], "selected worker maximum")
        if maximum > positive_int(ceiling["max_instances"], "reviewed worker ceiling"):
            raise BudgetError(
                "selected worker size exceeds the reviewed admission ceiling"
            )
    except (KeyError, TypeError):
        raise BudgetError("selected worker capacity contract is incomplete") from None
    effective = copy.deepcopy(profile)
    effective["environments"]["uat"]["services"][name]["candidate"]["max_instances"] = (
        maximum
    )
    return effective
POOL_KEYS = (
    "DB_POOL_MAX_SIZE",
    "DB_SQLALCHEMY_POOL_SIZE",
    "DB_SQLALCHEMY_MAX_OVERFLOW",
)
FRONTEND_SERVICE = "hushh-webapp"
FRONTEND_DB_ENV = re.compile(
    r"^(?:DB|DATABASE|POSTGRES|PG|CLOUD_SQL|CLOUDSQL|SQLALCHEMY|JDBC)"
)
FRONTEND_DB_VALUE = re.compile(
    r"(?:postgres(?:ql)?://|/cloudsql/|hushh-uat-pg|cloudsql-instances)", re.I
)
FRONTEND_ALLOWED_PROJECT_ROLES = frozenset(
    {
        "roles/secretmanager.secretAccessor",
        "roles/logging.logWriter",
        "roles/monitoring.metricWriter",
        "roles/cloudtrace.agent",
    }
)


def gcloud_json(*args: str) -> Any:
    command = ["gcloud", *args, "--format=json"]
    try:
        result = subprocess.run(command, check=True, capture_output=True, text=True)
        return json.loads(result.stdout)
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as exc:
        detail = (
            exc.stderr.strip()
            if isinstance(exc, subprocess.CalledProcessError)
            else str(exc)
        )
        raise BudgetError(
            f"Cloud inventory unavailable ({' '.join(command[:4])}): {detail}"
        ) from exc


def named_container(spec: dict[str, Any], name: str, label: str) -> dict[str, Any]:
    containers = spec.get("containers")
    if not isinstance(containers, list):
        raise BudgetError(f"{label}: container list unavailable")
    matches = [item for item in containers if item.get("name") == name]
    if len(matches) == 1:
        return matches[0]
    # Older Cloud Run revisions were deployed with an autogenerated container
    # name (for example consent-protocol-1). A single container is unambiguous.
    if not matches and len(containers) == 1:
        return containers[0]
    raise BudgetError(f"{label}: expected exactly one application container")


def env_values(container: dict[str, Any], label: str) -> dict[str, str]:
    env = container.get("env")
    if not isinstance(env, list):
        raise BudgetError(f"{label}: environment unavailable")
    result: dict[str, str] = {}
    for item in env:
        name = item.get("name")
        if name in result:
            raise BudgetError(f"{label}: duplicate {name}")
        if isinstance(name, str) and "value" in item:
            result[name] = str(item["value"])
    return result


def revision_workers(
    container: dict[str, Any], settings: dict[str, Any], name: str
) -> int:
    """Count the actual launcher workers; conflicting declarations fail closed."""
    command = container.get("command") or []
    if command and Path(command[0]).name in {"sh", "bash", "dash", "zsh"}:
        raise BudgetError(f"{name}: uninspectable explicit shell launcher")
    declarations: list[int] = []
    for item in container.get("env", []):
        if item.get("name") == "WEB_CONCURRENCY":
            if "value" not in item:
                raise BudgetError(f"{name}: WEB_CONCURRENCY must be inspectable")
            declarations.append(positive_int(item["value"], f"{name} WEB_CONCURRENCY"))
    args = [*(container.get("command") or []), *(container.get("args") or [])]
    for index, argument in enumerate(args):
        if argument in {"-w", "--workers"}:
            if index + 1 >= len(args):
                raise BudgetError(f"{name}: malformed worker count")
            declarations.append(positive_int(args[index + 1], f"{name} workers"))
        elif isinstance(argument, str) and argument.startswith("--workers="):
            declarations.append(
                positive_int(argument.split("=", 1)[1], f"{name} workers")
            )
        elif (
            isinstance(argument, str)
            and argument.startswith("-w")
            and len(argument) > 2
        ):
            declarations.append(positive_int(argument[2:], f"{name} workers"))
        elif isinstance(argument, str) and (
            re.search(r"(?:^|[\s\'\"])(?:--workers(?:=|\b)|-w)", argument)
        ):
            raise BudgetError(f"{name}: uninspectable shell worker override")
    if len(set(declarations)) > 1:
        raise BudgetError(f"{name}: conflicting worker declarations")
    return (
        declarations[0]
        if declarations
        else positive_int(
            settings["workers_per_instance"], f"{name} reviewed image default workers"
        )
    )


def pool_capacity(
    container: dict[str, Any], label: str, *, required: bool = True
) -> int:
    """Count the runtime's effective finite pools, including optional modifiers."""
    env = env_values(container, label)
    controls = {*POOL_KEYS, "DB_POOL_MIN_SIZE", "DB_SQLALCHEMY_USE_NULL_POOL"}
    for item in container.get("env", []):
        if item.get("name") in controls and item["name"] not in env:
            raise BudgetError(f"{label}: uninspectable {item['name']}")
    if env.get("DB_SQLALCHEMY_USE_NULL_POOL", "").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }:
        raise BudgetError(f"{label}: NullPool has no reviewed finite connection bound")
    present = [key in env for key in POOL_KEYS]
    if not required and not any(present) and "DB_POOL_MIN_SIZE" not in env:
        return 0
    if not all(present):
        raise BudgetError(f"{label}: partial DB pool settings: missing {', '.join(key for key in POOL_KEYS if key not in env)}")
    asynchronous, synchronous, overflow = [
        positive_int(
            env[key], f"{label} {key}", zero_ok=key == "DB_SQLALCHEMY_MAX_OVERFLOW"
        )
        for key in POOL_KEYS
    ]
    # Match db.connection.get_pool: an omitted minimum defaults to two and
    # a larger minimum raises the effective asyncpg maximum.
    minimum = positive_int(
        env.get("DB_POOL_MIN_SIZE", "2"), f"{label} DB_POOL_MIN_SIZE", zero_ok=True
    )
    return max(asynchronous, minimum) + synchronous + overflow


def revision_connections(
    revision: dict[str, Any],
    service: str,
    settings: dict[str, Any],
    database_connection_name: str,
) -> dict[str, Any]:
    metadata = revision.get("metadata") or {}
    name = metadata.get("name")
    if not isinstance(name, str) or not name.startswith(f"{service}-"):
        raise BudgetError(f"{service}: revision name missing or mismatched")
    annotations = metadata.get("annotations") or {}
    cloudsql = annotations.get("run.googleapis.com/cloudsql-instances", "")
    if database_connection_name not in cloudsql.split(","):
        raise BudgetError(
            f"{name}: expected Cloud SQL attachment {database_connection_name}"
        )
    maximum = positive_int(
        annotations.get("autoscaling.knative.dev/maxScale"),
        f"{name} revision max instances",
    )
    spec = revision.get("spec") or {}
    container = named_container(spec, settings["container"], name)
    connections_per_worker = pool_capacity(container, name)
    workers = revision_workers(container, settings, name)
    return {
        "name": name,
        "max_instances": maximum,
        "workers_per_instance": workers,
        "connections_per_worker": connections_per_worker,
        "connections": maximum * workers * connections_per_worker,
    }


def candidate_connections(service: str, settings: dict[str, Any]) -> dict[str, Any]:
    candidate = settings["candidate"]
    maximum = positive_int(
        candidate["max_instances"], f"{service} candidate max instances"
    )
    workers = positive_int(
        candidate["workers_per_instance"], f"{service} candidate workers"
    )
    pools = [
        positive_int(
            candidate[key],
            f"{service} candidate {key}",
            zero_ok=(key == "sqlalchemy_max_overflow"),
        )
        for key in (
            "asyncpg_pool_max",
            "sqlalchemy_pool_size",
            "sqlalchemy_max_overflow",
        )
    ]
    return {
        "name": f"{service}:new-candidate",
        "max_instances": maximum,
        "workers_per_instance": workers,
        "connections_per_worker": sum(pools),
        "connections": maximum * workers * sum(pools),
    }


def inherited_candidate_connections(
    service: str,
    settings: dict[str, Any],
    service_doc: dict[str, Any],
    revisions: list[dict[str, Any]],
    database_connection_name: str,
) -> dict[str, Any]:
    """Reserve the largest of policy, the service template, and serving revision.

    A service update that changes only image and selected env vars inherits the
    live template's scale and DB pools. The serving revision is a second bound
    for scale, pool, or explicit worker-argument drift from that template.
    """
    template = (service_doc.get("spec") or {}).get("template")
    if not isinstance(template, dict):
        raise BudgetError(f"{service}: service template unavailable")
    template_row = revision_connections(
        {
            "metadata": {
                "name": f"{service}-candidate-template",
                "annotations": (template.get("metadata") or {}).get("annotations"),
            },
            "spec": template.get("spec"),
        },
        service,
        settings,
        database_connection_name,
    )
    traffic = (service_doc.get("status") or {}).get("traffic")
    if not isinstance(traffic, list):
        raise BudgetError(f"{service}: service traffic unavailable")
    serving = [
        target.get("revisionName")
        for target in traffic
        if positive_int(
            target.get("percent", 0), f"{service} traffic percent", zero_ok=True
        ) > 0
    ]
    if len(serving) != 1 or not isinstance(serving[0], str) or sum(
        positive_int(
            target.get("percent", 0), f"{service} traffic percent", zero_ok=True
        )
        for target in traffic
    ) != 100:
        raise BudgetError(f"{service}: inherited candidate needs one 100% serving revision")
    matching = [
        revision
        for revision in revisions
        if (revision.get("metadata") or {}).get("name") == serving[0]
    ]
    if len(matching) != 1:
        raise BudgetError(f"{service}: serving revision inventory is ambiguous")
    serving_row = revision_connections(
        matching[0], service, settings, database_connection_name
    )
    policy_row = candidate_connections(service, settings)
    largest = max(
        (policy_row, template_row, serving_row),
        key=lambda row: row["connections"],
    )
    return {
        **policy_row,
        "max_instances": largest["max_instances"],
        "workers_per_instance": largest["workers_per_instance"],
        "connections_per_worker": largest["connections_per_worker"],
        "connections": largest["connections"],
    }


def notice_max_instances(
    revision: dict[str, Any], settings: dict[str, Any], database_connection_name: str
) -> int:
    targets = {
        "hushh-pda-uat:us-central1:hushh-uat-pg": ("uat", "hushh-pda-uat"),
        "hushh-pda:us-central1:hushh-vault-db": ("production", "hushh-pda"),
    }
    metadata = revision["metadata"]
    name = metadata["name"]
    identity = re.fullmatch(r"consent-protocol-notice-([0-9]{1,56})", name)
    target = targets.get(database_connection_name)
    if not identity or not target:
        raise BudgetError(f"{name}: invalid maintenance notice identity")
    environment, project = target
    account = settings.get("maintenance_notice_account")
    if not isinstance(account, str) or not re.fullmatch(
        rf"maintenance-notice(?:-[a-z0-9-]+)?@{project}\.iam\.gserviceaccount\.com", account
    ):
        raise BudgetError(f"{name}: maintenance notice account is not pinned")
    try:
        labels = metadata["labels"]
        annotations = metadata["annotations"]
        spec = revision["spec"]
        (container,) = spec["containers"]
        (port,) = container["ports"]
        image = container["image"]
        maximum = positive_int(annotations["autoscaling.knative.dev/maxScale"], name)
        minimum = positive_int(
            annotations.get("autoscaling.knative.dev/minScale", 0), name, zero_ok=True
        )
        if (
            labels.get("maintenance-notice") == identity[1]
            and labels.get("serving.knative.dev/service", "consent-protocol") == "consent-protocol"
            and spec["serviceAccountName"] == account
            and re.fullmatch(rf"gcr\.io/{project}/maintenance-responder@sha256:[0-9a-f]{{64}}", image)
            and revision.get("status", {}).get("imageDigest", image) == image
            and container["env"] == [{"name": "MAINTENANCE_TARGET", "value": environment}]
            and pool_capacity(container, name, required=False) == 0
            and all(
                container.get(k, []) == []
                for k in ("command", "args", "volumeMounts", "envFrom")
            )
            and spec.get("volumes", []) == []
            and port["containerPort"] == 8080
            and container["resources"]["limits"] == {"cpu": "1", "memory": "512Mi"}
            and spec["containerConcurrency"] == 32
            and spec["timeoutSeconds"] == 30
            and not any(f"run.googleapis.com/{key}" in annotations for key in (
                "cloudsql-instances", "vpc-access-connector", "vpc-access-egress",
                "network-interfaces", "secrets",
            ))
            and minimum <= maximum <= 10
        ):
            return maximum
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    raise BudgetError(f"{name}: unverified maintenance notice")


def service_budget(
    service: str,
    settings: dict[str, Any],
    service_doc: dict[str, Any],
    revisions: list[dict[str, Any]],
    database_connection_name: str,
    *,
    maintenance_continue_notice: tuple[str, str] | None = None,
) -> list[dict[str, Any]]:
    traffic = (service_doc.get("status") or {}).get("traffic")
    if not isinstance(traffic, list) or not traffic:
        raise BudgetError(f"{service}: service traffic unavailable")
    referenced: set[str] = set()
    for target in traffic:
        revision = target.get("revisionName") if isinstance(target, dict) else None
        if not isinstance(revision, str):
            raise BudgetError(f"{service}: traffic target has no revision name")
        percent = target.get("percent", 0)
        if positive_int(
            percent, f"{service} traffic percent", zero_ok=True
        ) > 0 or target.get("tag"):
            referenced.add(revision)
    if not referenced:
        raise BudgetError(f"{service}: no serving or tagged revision")
    status = service_doc.get("status") or {}
    latest = status.get("latestReadyRevisionName")
    if latest:
        referenced.add(latest)  # in-flight or just-created candidate
    by_name = {(rev.get("metadata") or {}).get("name"): rev for rev in revisions}
    if len(by_name) != len(revisions) or not all(
        isinstance(key, str) and key for key in by_name
    ):
        raise BudgetError(f"{service}: missing or duplicate revision identity")
    missing = referenced - by_name.keys()
    if missing:
        raise BudgetError(
            f"{service}: referenced revisions missing from inventory: {sorted(missing)}"
        )
    recovery = (
        production_recovery_profile()
        if service == "consent-protocol"
        and database_connection_name == "hushh-pda:us-central1:hushh-vault-db"
        else None
    )
    inert: dict[str, int] = {}
    for name, revision in by_name.items():
        if service != "consent-protocol":
            continue
        metadata = revision["metadata"]
        # A restored application can retain the label. Its SQL pools still count.
        if name.startswith("consent-protocol-notice-") or (
            "maintenance-notice" in (metadata.get("labels") or {})
            and not (metadata.get("annotations") or {}).get("run.googleapis.com/cloudsql-instances")
        ):
            inert[name] = notice_max_instances(revision, settings, database_connection_name)
        elif recovery is not None and recovery.has_inert_identity(revision):
            if not recovery.verified_inert(service_doc, revision):
                raise BudgetError(f"{name}: inert recovery revision is unverified or routable")
            inert[name] = 1
    allowed_notice: str | None = None
    if maintenance_continue_notice is not None and service == "consent-protocol":
        notice_name, notice_image = maintenance_continue_notice
        if (
            notice_name not in inert
            or not re.fullmatch(
                r"gcr\.io/hushh-pda/maintenance-responder@sha256:[0-9a-f]{64}",
                notice_image,
            )
            or (by_name[notice_name].get("spec", {}).get("containers") or [{}])[0].get(
                "image"
            )
            != notice_image
            or by_name[notice_name].get("status", {}).get("imageDigest", notice_image)
            != notice_image
        ):
            raise BudgetError(f"{service}: unverified maintenance_continue notice")
        allowed_notice = notice_name
    if inert:
        for lane in ("spec", "status"):
            routes = service_doc.get(lane, {}).get("traffic", [])
            if not isinstance(routes, list):
                raise BudgetError(f"{service}: cannot verify maintenance routes")
            for route in routes:
                if not isinstance(route, dict):
                    raise BudgetError(f"{service}: invalid maintenance route")
                percent = positive_int(route.get("percent", 0), service, zero_ok=True)
                if not percent and not route.get("tag"):
                    continue
                target = route.get("revisionName")
                if route.get("latestRevision"):
                    if target in inert or status.get("latestCreatedRevisionName") in inert:
                        raise BudgetError(f"{service}: latest route may reach maintenance")
                    target = latest
                if not isinstance(target, str) or (
                    target in inert and target != allowed_notice
                ):
                    raise BudgetError(f"{service}: maintenance route is unsafe")
    # A database-free revision cannot fill the rollback slot for an application.
    referenced.update(inert)
    if allowed_notice is not None:
        # During maintenance_continue, count every non-inert application revision
        # (the closed old copy, any failed candidate, and any rollback copy).
        referenced.update(name for name in by_name if name not in inert)
    unreferenced = [
        rev
        for rev in revisions
        if (rev.get("metadata") or {}).get("name") not in referenced
    ]
    if unreferenced:
        rollback = max(
            unreferenced,
            key=lambda rev: (rev.get("metadata") or {}).get("creationTimestamp", ""),
        )
        referenced.add(rollback["metadata"]["name"])
    if settings.get("count_retained_revisions"):
        # Deferred UAT retirement allows several old generations to drain at
        # once. Until they are deleted, reserve each one's full connection cap.
        referenced.update(by_name)
    rows = []
    for name in sorted(referenced):
        revision = by_name[name]
        if name in inert:
            rows.append({
                "name": name, "max_instances": inert[name], "workers_per_instance": 0,
                "connections_per_worker": 0, "connections": 0,
            })
        else:
            rows.append(revision_connections(revision, service, settings, database_connection_name))
    return rows


def job_budget(
    job: dict[str, Any], settings: dict[str, Any], database_connection_name: str
) -> dict[str, Any]:
    name = (job.get("metadata") or {}).get("name")
    spec = ((job.get("spec") or {}).get("template") or {}).get("spec") or {}
    annotations = (
        ((job.get("spec") or {}).get("template") or {})
        .get("metadata", {})
        .get("annotations", {})
    )
    task = (spec.get("template") or {}).get("spec") or {}
    task_count = positive_int(spec.get("taskCount"), f"{name} task count")
    # The API omits parallelism when it uses the default. Task count is the
    # conservative ceiling, regardless of which default Cloud Run applies.
    parallelism = positive_int(
        spec.get("parallelism", task_count), f"{name} parallelism"
    )
    configured = positive_int(
        settings["connections_per_task"], f"{name} connections per task"
    )
    executions = positive_int(
        settings["concurrent_executions"], f"{name} concurrent executions"
    )
    attached = database_connection_name in annotations.get(
        "run.googleapis.com/cloudsql-instances", ""
    ).split(",")
    containers = task.get("containers") or []
    if not isinstance(containers, list) or not containers:
        raise BudgetError(f"{name}: task containers unavailable")
    live_pool = 0
    for container in containers:
        live_pool += pool_capacity(container, name, required=False)
    if not attached and live_pool:
        raise BudgetError(
            f"{name}: DB pools configured without expected Cloud SQL attachment"
        )
    per_task = max(configured, live_pool) if attached else configured
    connections = min(parallelism, task_count) * executions * per_task
    return {
        "name": name,
        "parallel_tasks": min(parallelism, task_count),
        "concurrent_executions": executions,
        "connections_per_task": per_task,
        "cloudsql_attached": attached,
        "connections": connections,
    }


def connection_policy(
    profile: dict[str, Any], environment: str | None = None
) -> dict[str, int]:
    """Resolve one complete policy; incomplete overrides never inherit authority."""
    if profile.get("schema_version") != 1:
        raise BudgetError("unsupported capacity profile version")
    config = profile["environments"][environment] if environment else {}
    fields = ("database_max_connections", "admission_limit", "administrative_reserve")
    source = config.get("connection_policy", profile)
    if not isinstance(source, dict) or any(field not in source for field in fields):
        raise BudgetError("incomplete database connection policy")
    policy = {field: positive_int(source[field], field) for field in fields}
    if (
        policy["admission_limit"] > policy["database_max_connections"]
        or policy["administrative_reserve"] >= policy["admission_limit"]
    ):
        raise BudgetError("invalid database connection policy")
    return policy


def verify_frontend_without_sql(
    workload: dict[str, Any], *, name: str, template: bool, project: str
) -> None:
    """Check the frontend's declared Cloud Run configuration for SQL bindings.

    This is an incremental admission check. It is deliberately restricted to
    the reviewed web runtime identity and never classifies arbitrary jobs as
    database-free.
    """
    metadata = workload.get("metadata") or {}
    if not template and metadata.get("name") != name:
        raise BudgetError(f"{name}: frontend revision identity is ambiguous")
    annotations = metadata.get("annotations") or {}
    if not isinstance(annotations, dict) or any(
        "cloudsql" in str(key).lower() or "cloud-sql" in str(key).lower()
        for key in annotations
    ):
        raise BudgetError(f"{name}: frontend Cloud SQL attachment is present or uninspectable")
    spec = workload.get("spec") or {}
    expected_account = f"hushh-webapp-runtime@{project}.iam.gserviceaccount.com"
    if spec.get("serviceAccountName") != expected_account:
        raise BudgetError(f"{name}: frontend runtime identity differs from reviewed identity")
    containers = spec.get("containers")
    if not isinstance(containers, list) or len(containers) != 1:
        raise BudgetError(f"{name}: frontend container inventory is unavailable")
    if spec.get("volumes"):
        raise BudgetError(f"{name}: frontend volumes require a database access review")
    env = containers[0].get("env")
    if not isinstance(env, list):
        raise BudgetError(f"{name}: frontend environment inventory is unavailable")
    for item in env:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise BudgetError(f"{name}: frontend environment inventory is malformed")
        secret_ref = ((item.get("valueFrom") or {}).get("secretKeyRef") or {})
        if (
            FRONTEND_DB_ENV.match(item["name"])
            or FRONTEND_DB_VALUE.search(str(item.get("value", "")))
            or FRONTEND_DB_ENV.match(str(secret_ref.get("name", "")))
        ):
            raise BudgetError(f"{name}: frontend database configuration is present")


def verify_frontend_project_iam(project: str) -> None:
    """Reject direct project grants beyond the web runtime's reviewed roles."""
    policy = gcloud_json("projects", "get-iam-policy", project)
    bindings = policy.get("bindings")
    if not isinstance(bindings, list):
        raise BudgetError("frontend project IAM inventory is unavailable")
    member = f"serviceAccount:hushh-webapp-runtime@{project}.iam.gserviceaccount.com"
    for binding in bindings:
        if not isinstance(binding, dict) or not isinstance(binding.get("members"), list):
            raise BudgetError("frontend project IAM inventory is malformed")
        if member in binding["members"] and binding.get("role") not in FRONTEND_ALLOWED_PROJECT_ROLES:
            raise BudgetError("frontend runtime identity has an unreviewed project IAM role")


def frontend_only_report(
    profile: dict[str, Any], environment: str, *, candidate_revision: str | None = None
) -> dict[str, Any]:
    """Admit a reviewed web-only release by its zero declared SQL demand.

    A web release does not create a database service revision. Global SQL
    inventory, including unrelated temporary jobs, is therefore not an
    admission dependency for this narrow lane. Backend/all releases retain the
    full fail-closed capacity calculation.
    """
    if environment != "uat":
        raise BudgetError("frontend-only incremental admission is limited to UAT")
    policy = connection_policy(profile, environment)
    config = profile["environments"][environment]
    if FRONTEND_SERVICE not in config.get("non_database_services", ()):
        raise BudgetError("frontend service lacks reviewed non-database classification")
    project, region = config["project"], profile["region"]
    verify_frontend_project_iam(project)
    opts = (f"--project={project}", f"--region={region}")
    service = gcloud_json("run", "services", "describe", FRONTEND_SERVICE, *opts)
    template = (service.get("spec") or {}).get("template")
    if not isinstance(template, dict):
        raise BudgetError("frontend service template is unavailable")
    verify_frontend_without_sql(
        template, name=f"{FRONTEND_SERVICE} template", template=True, project=project
    )
    status = service.get("status") or {}
    traffic = status.get("traffic")
    if not isinstance(traffic, list) or not traffic:
        raise BudgetError("frontend serving traffic is unavailable")
    revision_names: set[str] = set()
    serving_percent = 0
    for target in traffic:
        revision_name = target.get("revisionName")
        percent = positive_int(
            target.get("percent", 0), "frontend traffic percent", zero_ok=True
        )
        if not isinstance(revision_name, str) or not revision_name.startswith(
            f"{FRONTEND_SERVICE}-"
        ):
            raise BudgetError("frontend traffic revision identity is invalid")
        serving_percent += percent
        if percent or target.get("tag"):
            revision_names.add(revision_name)
    if serving_percent != 100:
        raise BudgetError("frontend serving traffic is not exactly 100%")
    latest = status.get("latestReadyRevisionName")
    if not isinstance(latest, str) or not latest.startswith(f"{FRONTEND_SERVICE}-"):
        raise BudgetError("frontend latest ready revision is unavailable")
    revision_names.add(latest)
    if candidate_revision is not None:
        if not re.fullmatch(r"hushh-webapp-[a-z0-9-]+", candidate_revision):
            raise BudgetError("frontend candidate revision identity is invalid")
        revision_names.add(candidate_revision)
    for revision_name in sorted(revision_names):
        revision = gcloud_json("run", "revisions", "describe", revision_name, *opts)
        verify_frontend_without_sql(
            revision, name=revision_name, template=False, project=project
        )
    return {
        "environment": environment,
        "phase": "pre-deploy",
        "project": project,
        "admission_mode": "frontend-only-incremental",
        "projected_connections": 0,
        "incremental_connections": 0,
        "admission_limit": policy["admission_limit"],
        "admitted": True,
        "verified_frontend_revisions": sorted(revision_names),
    }


def sql_alert_thresholds(
    profile: dict[str, Any], project: str, instance: str
) -> dict[str, int]:
    matches = [name for name, config in profile["environments"].items()
               if config["project"] == project]
    if len(matches) != 1:
        raise BudgetError("expected one reviewed capacity policy for the project")
    environment = matches[0]
    if profile["environments"][environment]["database_instance"] != instance:
        raise BudgetError("SQL instance differs from reviewed capacity policy")
    maximum = connection_policy(profile, environment)["database_max_connections"]
    return {"warning": maximum * 70 // 100, "critical": maximum * 85 // 100}


def candidate_reservations(
    config: dict[str, Any],
    environment: str,
    phase: CapacityPhase,
    services: tuple[str, ...],
    candidates: frozenset[str] | None,
    inherited: frozenset[str],
    maintenance: dict[str, Any] | None,
) -> tuple[frozenset[str], list[dict[str, Any]]]:
    """Resolve the candidate set before reserving any additional revision."""
    candidates = _inventory._scope.candidate_selection(config, environment, candidates)
    if candidates - config["services"].keys():
        raise BudgetError("candidate service is not in the capacity profile")
    if inherited - candidates:
        raise BudgetError("inherited candidate must be a reserved candidate service")
    if services and inherited:
        raise BudgetError("additional candidates cannot use inherited capacity")
    if services and (
        environment != "production"
        or phase != "pre-deploy"
        or maintenance is not None
        or len(services) != len(set(services))
        or set(services) - candidates
    ):
        raise BudgetError("additional candidates require an ordinary production reservation")
    return candidates, [
        {**candidate_connections(name, config["services"][name]), "name": f"{name}:additional-candidate"}
        for name in services
    ]


def evaluate(
    profile: dict[str, Any],
    environment: str,
    inventory: dict[str, Any],
    *,
    phase: CapacityPhase = "pre-deploy",
    candidate_services: frozenset[str] | None = None,
    inherited_candidate_services: frozenset[str] = frozenset(),
    additional_candidate_services: tuple[str, ...] = (),
    maintenance_profile: str | None = None,
    maintenance_continue_notice: tuple[str, str] | None = None,
) -> dict[str, Any]:
    if phase not in CAPACITY_PHASES:
        raise BudgetError(f"unsupported capacity phase: {phase}")
    policy = connection_policy(profile, environment)
    config = profile["environments"][environment]
    non_target_services, non_target_jobs = _inventory.non_target_rows(
        inventory.get("non_target_workloads"), config, environment, profile["region"]
    )
    maintenance, candidate_services = _inventory._scope.maintenance_reservation(
        config, environment, phase, maintenance_profile,
        candidate_services, inherited_candidate_services,
    )
    candidate_services, extra_rows = candidate_reservations(
        config, environment, phase, additional_candidate_services,
        candidate_services, inherited_candidate_services, maintenance,
    )
    maximum = policy["database_max_connections"]
    limit = policy["admission_limit"]
    reserve = policy["administrative_reserve"]
    live_maximum = inventory["database_max_connections"]
    if live_maximum != maximum:
        raise BudgetError(
            f"Cloud SQL max_connections is {live_maximum}; profile requires {maximum}"
        )
    connection_name = (
        f"{config['project']}:{profile['region']}:{config['database_instance']}"
    )
    retained_fn = (
        partial(
            service_budget, maintenance_continue_notice=maintenance_continue_notice
        )
        if maintenance_continue_notice is not None
        else service_budget
    )
    service_rows = _inventory._scope.service_reservations(
        config, inventory["services"], phase, candidate_services,
        inherited_candidate_services, maintenance, connection_name, non_target_services,
        retained_budget=retained_fn, candidate_budget=candidate_connections,
        inherited_budget=inherited_candidate_connections,
    )
    observers = _inventory.observer_rows(inventory, config["project"])
    expected_jobs = set(config["jobs"]) | {row["name"] for row in non_target_jobs + observers}
    if set(inventory["jobs"]) != expected_jobs:
        extra = set(inventory["jobs"]) - expected_jobs
        missing = expected_jobs - set(inventory["jobs"])
        raise BudgetError(
            f"job inventory drift: unprofiled={sorted(extra)}, missing={sorted(missing)}"
        )
    job_rows = [
        job_budget(inventory["jobs"][name], settings, connection_name)
        for name, settings in config["jobs"].items()
    ]
    service_rows.extend(non_target_services)
    job_rows.extend(non_target_jobs)
    job_rows.extend(observers)
    service_rows.extend(extra_rows)
    projected = reserve + sum(row["connections"] for row in service_rows + job_rows)
    return {
        "environment": environment,
        "phase": phase,
        "project": config["project"],
        "database": connection_name,
        "admission_scope": (
            "isolated-project" if _inventory.isolated_dev_scope(config, profile["region"], environment)
            else "profiled-application"
        ),
        "verified_max_connections": live_maximum,
        "admission_limit": limit,
        "administrative_reserve": reserve,
        "services": service_rows,
        "jobs": job_rows,
        "projected_connections": projected,
        "headroom_to_limit": limit - projected,
        "admitted": projected <= limit,
    }


def collect(
    profile: dict[str, Any], environment: str, *, resolve_secret=None
) -> dict[str, Any]:
    return _inventory.collect_inventory(
        profile["environments"][environment],
        profile["region"],
        gcloud_json,
        parallel=environment == "uat",
        environment=environment,
        resolve_secret=resolve_secret,
    )


def dark_api_pair(profile: dict[str, Any], args: Any) -> dict[str, Any]:
    """Only the isolated main-owned dark lane deploys this two-revision shape."""
    if (
        args.environment != "production"
        or args.phase != "pre-deploy"
        or args.candidate_service != ["consent-protocol"]
        or args.additional_candidate_service != ["consent-protocol"]
        or args.frontend_only
        or args.resolve_profile_only
        or args.profile != DEFAULT_PROFILE
    ):
        raise BudgetError("dark API pair requires both production candidates")
    effective = copy.deepcopy(profile)
    api = effective["environments"]["production"]["services"]["consent-protocol"]
    # Keep retained revisions, job reservations, pools and headroom unchanged.
    if positive_int(api["candidate"]["max_instances"], "production API ceiling") < 2:
        raise BudgetError("dark API pair exceeds the production ceiling")
    api["candidate"]["max_instances"] = 2
    return effective


def main() -> int:
    args = _cli.parse_args(__doc__, CAPACITY_PHASES, DEFAULT_PROFILE)
    try:
        profile = json.loads(args.profile.read_text())
        if args.dark_api_pair:
            profile = dark_api_pair(profile, args)
        if args.target_sha:
            if args.environment != "uat":
                raise BudgetError("source-bound worker capacity is UAT-only")
            profile = selected_uat_profile(profile, args.target_sha)
        if args.resolve_profile_only:
            if not args.target_sha:
                raise BudgetError("profile resolution requires an approved source")
            print(json.dumps(profile, sort_keys=True, indent=2))
            return 0
        if args.frontend_only:
            if args.additional_candidate_service:
                raise BudgetError("frontend-only admission cannot reserve a fallback")
            if args.phase != "pre-deploy":
                raise BudgetError("frontend-only admission requires the pre-deploy phase")
            report = frontend_only_report(
                profile, args.environment, candidate_revision=args.frontend_revision
            )
        else:
            if args.frontend_revision:
                raise BudgetError("frontend revision verification requires --frontend-only")
            candidate_services = (
                frozenset()
                if args.no_candidates
                else frozenset(args.candidate_service)
                if args.candidate_service is not None
                else frozenset(args.inherit_candidate_service)
                if args.inherit_candidate_service is not None
                else None
            )
            maintenance_continue_notice = None
            if args.maintenance_continue_notice or args.maintenance_continue_image:
                if (
                    not args.maintenance_continue_notice
                    or not args.maintenance_continue_image
                    or args.environment != "production"
                    or args.phase != "pre-deploy"
                ):
                    raise BudgetError(
                        "maintenance_continue notice requires both notice name and image on production pre-deploy"
                    )
                maintenance_continue_notice = (
                    args.maintenance_continue_notice,
                    args.maintenance_continue_image,
                )
            reader = _cli.dev_route_secret_reader(profile, args.environment, _inventory)
            reader_options = {"resolve_secret": reader} if reader is not None else {}
            report = evaluate(
                profile,
                args.environment,
                collect(profile, args.environment, **reader_options),
                phase=args.phase,
                candidate_services=candidate_services,
                inherited_candidate_services=frozenset(args.inherit_candidate_service or ()),
                additional_candidate_services=tuple(args.additional_candidate_service),
                maintenance_continue_notice=maintenance_continue_notice,
            )
    except (OSError, KeyError, TypeError, json.JSONDecodeError, BudgetError) as exc:
        print(f"capacity budget blocked: {exc}", file=sys.stderr)
        return 2
    if args.output == "json":
        print(json.dumps(report, indent=2, sort_keys=True))
    elif args.frontend_only:
        print(
            f"{args.environment}: frontend-only incremental Cloud SQL demand 0 "
            "(service template and reachable revisions verified without SQL bindings)"
        )
        print("ADMIT")
    else:
        capacity_label = "projected" if args.phase == "pre-deploy" else "current"
        print(
            f"{args.environment}: {capacity_label} {report['projected_connections']} / {report['admission_limit']} "
            f"(Cloud SQL max {report['verified_max_connections']}, admin reserve {report['administrative_reserve']}; "
            f"scope {report['admission_scope']})"
        )
        for row in report["services"] + report["jobs"]:
            print(f"  {row['name']}: {row['connections']}")
        print("ADMIT" if report["admitted"] else "BLOCK: connection budget exceeded")
    return 0 if report["admitted"] or args.report_only else 1


if __name__ == "__main__":
    raise SystemExit(main())
