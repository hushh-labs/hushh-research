#!/usr/bin/env python3
"""Schedule zero-traffic candidates alongside image readiness probes.

Derive from the shared build rather than duplicating its deployment or policy.
The shared template itself keeps the predeployment Vertex gate, so any caller
that does not ask for this schedule, or is refused by it, still runs in series.
"""

from __future__ import annotations

import argparse
import json
import re
from copy import deepcopy
from pathlib import Path

import yaml

FRONTEND_STEPS = (
    "resolve-google-contacts-client-config",
    "build-frontend-image",
    "deploy-frontend",
)
SHARED_SUBSTITUTIONS = {
    "_REGION",
    "_DEPLOY_ENV",
    "_DEPLOY_SOURCE",
    "_DEPLOY_SHA",
    "_GITHUB_RUN_ID",
    "_GITHUB_RUN_ATTEMPT",
}
LOCATION_CHAT_FLAG = "_ONE_MAIN_CHAT_LOCATION_ENABLED"
CONNECTOR_SWITCHES_FLAG = "_ONE_CONNECTOR_SWITCHES"
PUPPY_FLAG = "_PUPPY_ONE_ENABLED"
CUSTOM_SUBSTITUTION = re.compile(r"(?<!\$)\$\{(_[A-Z0-9_]+)\}")


def substitutions(raw: str, separator: str) -> dict[str, str]:
    values = {}
    for pair in raw.split(separator):
        key, equal, value = pair.partition("=")
        if not equal or not re.fullmatch(r"_[A-Z0-9_]+", key) or key in values:
            raise ValueError("Malformed or duplicate deployment substitution")
        values[key] = value
    return values


def _rename_frontend(value, names: dict, pending: bool):
    if isinstance(value, str):
        return CUSTOM_SUBSTITUTION.sub(
            lambda match: (
                "$${UAT_FRONTEND_IMAGE_REFERENCE}"
                if pending and match[1] == "_IMAGE_REFERENCE"
                else "${" + names[match[1]] + "}"
            ),
            value,
        )
    if isinstance(value, list):
        return [_rename_frontend(item, names, pending) for item in value]
    if isinstance(value, dict):
        return {
            key: _rename_frontend(item, names, pending) for key, item in value.items()
        }
    return value


def _validate_frontend_release(
    values: dict, backend: dict, *, pending: bool = False
) -> None:
    required = {
        "_FRONTEND_SERVICE": "hushh-webapp",
        "_FRONTEND_RUNTIME_SERVICE_ACCOUNT": "hushh-webapp-runtime@hushh-pda-uat.iam.gserviceaccount.com",
        "_APP_ENV": "uat",
        "_DEPLOY_ENV": "uat",
        "_DEPLOY_SOURCE": "deploy-uat",
        "_SKIP_IMAGE_BUILD": "true",
        "_CLOUD_RUN_NO_TRAFFIC": "true",
        "_SECRET_PREFIX": "",
        "_OBSERVABILITY_ENABLED": "true",
    }
    if (
        any(values.get(key) != value for key, value in required.items())
        or any(values[key] != backend.get(key) for key in SHARED_SUBSTITUTIONS)
        or not re.fullmatch(r"[0-9a-f]{40}", values["_DEPLOY_SHA"])
        or not re.fullmatch(r"[0-9]+", values["_GITHUB_RUN_ID"])
        or not re.fullmatch(r"[1-9][0-9]*", values["_GITHUB_RUN_ATTEMPT"])
        or (
            values["_IMAGE_REFERENCE"] != ""
            if pending
            else not re.fullmatch(
                r"gcr\.io/hushh-pda-uat/hushh-webapp@sha256:[0-9a-f]{64}",
                values["_IMAGE_REFERENCE"],
            )
        )
    ):
        raise ValueError(
            "Parallel frontend requires the exact pinned zero-traffic UAT release"
        )


def _validate_frontend_template(
    config: dict, frontend: dict, values: dict, frontend_values: dict
) -> None:
    if (
        set(frontend)
        != {"steps", "timeout", "substitutions", "availableSecrets", "options"}
        or frontend["timeout"] != config["timeout"]
        or {
            key: value
            for key, value in frontend["options"].items()
            if key != "dynamicSubstitutions"
        }
        != config["options"]
        or any(not isinstance(value, str) or "$" in value for value in values.values())
        or frontend_values.keys() - frontend["substitutions"].keys()
        or [step["id"] for step in frontend["steps"]] != list(FRONTEND_STEPS)
        or any(
            step.get("waitFor")
            or step.get("allowFailure")
            or step.get("allowExitCodes")
            for step in frontend["steps"]
        )
        or "availableSecrets" in config
    ):
        raise ValueError(
            "Parallel frontend requires the complete compatible frontend template"
        )


def frontend_parallel_config(
    config: dict,
    frontend: dict,
    backend_values: dict,
    frontend_values: dict,
    *,
    frontend_image_build_id: str | None = None,
) -> dict:
    """Append the unchanged frontend checks and rollout to one required build.

    Pin an already-built image, or await the exact in-flight image build inside
    this DAG. The canonical frontend steps still receive an immutable executable
    digest. Namespace settings and keep Cloud Build dynamic substitutions off.
    """
    config = deepcopy(config)
    values = {**frontend["substitutions"], **frontend_values}
    backend = {**config["substitutions"], **backend_values}
    pending = frontend_image_build_id is not None
    if pending and not re.fullmatch(
        r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
        frontend_image_build_id,
    ):
        raise ValueError("Parallel frontend requires an exact image build ID")
    _validate_frontend_release(values, backend, pending=pending)
    _validate_frontend_template(config, frontend, values, frontend_values)
    if backend.get("_SECRET_PREFIX") != values["_SECRET_PREFIX"]:
        raise ValueError(
            "Parallel UAT requires matching frontend and backend secret prefixes"
        )
    shared = SHARED_SUBSTITUTIONS | {"_SECRET_PREFIX"}
    location_enabled = values.get(LOCATION_CHAT_FLAG, "false")
    if location_enabled not in {"true", "false"} or location_enabled != backend.get(
        LOCATION_CHAT_FLAG, "false"
    ):
        raise ValueError(
            "Parallel UAT Location Chat requires matching frontend and backend flags"
        )
    if LOCATION_CHAT_FLAG in values and LOCATION_CHAT_FLAG in backend:
        # Both steps consume the same reviewed flag; one slot covers both templates.
        shared = shared | {LOCATION_CHAT_FLAG}
    puppy = values.get(PUPPY_FLAG, "")
    if puppy not in {"", "0", "1"} or puppy != backend.get(PUPPY_FLAG, ""):
        raise ValueError(
            "Parallel UAT Puppy requires matching frontend and backend flags"
        )
    if PUPPY_FLAG in values and PUPPY_FLAG in backend:
        shared = shared | {PUPPY_FLAG}
    connectors = values.get(CONNECTOR_SWITCHES_FLAG, "mail=true:calendar=true")
    if connectors != backend.get(
        CONNECTOR_SWITCHES_FLAG, "mail=true:calendar=true"
    ) or not re.fullmatch(
        r"(?:|mail=(?:true|false):calendar=(?:true|false))", connectors
    ):
        raise ValueError(
            "Parallel UAT connector switches require matching frontend and backend flags"
        )
    if CONNECTOR_SWITCHES_FLAG in values and CONNECTOR_SWITCHES_FLAG in backend:
        shared = shared | {CONNECTOR_SWITCHES_FLAG}
    # Both UAT steps use the same reviewed network inputs. Share slots only
    # for equal effective values to stay within the 200 substitution limit.
    for key in ("_VPC_CONNECTOR", "_RATE_LIMIT_STORAGE_URI_SECRET"):
        if key in values and values[key] == backend.get(key):
            shared.add(key)
    names = {key: key if key in shared else "_WEB_" + key[1:] for key in values}
    # These templates use braced custom substitutions. Refuse a future syntax
    # change instead of accidentally sharing an unnamespaced backend setting.
    if re.search(r"(?<!\$)\$_[A-Z0-9_]+", json.dumps(frontend)):
        raise ValueError("Parallel frontend requires braced custom substitutions")

    prerequisites = ["build-backend-image", "verify-runtime-iam"]
    if pending:
        preparation = _pending_frontend_steps(frontend, values, frontend_image_build_id)
        if {step["id"] for step in preparation} & {
            step["id"] for step in config["steps"]
        }:
            raise ValueError("Cloud Build step identities must be unique")
        config["steps"].extend(preparation)
        prerequisites = ["pin-frontend-image"]
    for index, step in enumerate(_rename_frontend(frontend["steps"], names, pending)):
        step["waitFor"] = prerequisites if index == 0 else [FRONTEND_STEPS[index - 1]]
        if pending and index in {1, 2}:
            _bind_pending_pin(step, values, frontend_image_build_id)
        if step["id"] in {existing["id"] for existing in config["steps"]}:
            raise ValueError("Cloud Build step identities must be unique")
        config["steps"].append(step)
    config["availableSecrets"] = _rename_frontend(
        frontend["availableSecrets"], names, pending
    )
    for key, value in values.items():
        if pending and key == "_IMAGE_REFERENCE":
            # The guarded workspace pin supplies this value at execution time.
            # Keep manual-build substitution matching strict: no unused key.
            continue
        if key not in shared:
            if names[key] in config["substitutions"]:
                raise ValueError("Frontend substitution namespace collision")
            config["substitutions"][names[key]] = value
    if len(config["substitutions"]) > 200 or any(
        len(key.encode()) > 100 or len(value.encode()) > 4000
        for key, value in config["substitutions"].items()
    ):
        raise ValueError("Combined build exceeds Cloud Build substitution limits")
    return config


def _bind_pending_pin(step: dict, values: dict, frontend_image_build_id: str) -> None:
    # The original immutable-image checks/deploy stay intact. The only
    # new source is the exact pin produced by the prerequisite step.
    if (
        step.get("entrypoint") != "bash"
        or step["args"][:1] != ["-c"]
        or len(step["args"]) != 2
    ):
        raise ValueError("Parallel frontend requires the known shell entrypoint")
    if any(
        item.split("=", 1)[0].startswith("UAT_FRONTEND_IMAGE_")
        or item.startswith("UAT_EXPECTED_IMAGE_CONTEXT=")
        for item in step.get("env", [])
    ):
        raise ValueError("Frontend image handoff namespace collision")
    step.setdefault("env", []).append(
        "UAT_EXPECTED_IMAGE_CONTEXT="
        + "|".join(
            (
                values["_DEPLOY_SHA"],
                values["_GITHUB_RUN_ID"],
                values["_GITHUB_RUN_ATTEMPT"],
                frontend_image_build_id,
                "$BUILD_ID",
            )
        )
    )
    step["args"][1] = PENDING_IMAGE_GUARD.replace("$", "$$") + step["args"][1]


PENDING_IMAGE_GUARD = """set -euo pipefail
uat_image_context=""; UAT_FRONTEND_IMAGE_REFERENCE=""; uat_image_extra=""
if ! { IFS= read -r uat_image_context && IFS= read -r UAT_FRONTEND_IMAGE_REFERENCE && ! IFS= read -r uat_image_extra; } < /workspace/.uat-frontend-image-reference ||
   [[ "$uat_image_context" != "$UAT_EXPECTED_IMAGE_CONTEXT" ||
      ! "$UAT_FRONTEND_IMAGE_REFERENCE" =~ ^gcr[.]io/hushh-pda-uat/hushh-webapp@sha256:[0-9a-f]{64}$ ]]; then
  echo "UAT frontend image handoff does not match this exact release." >&2; exit 1
fi
"""


def _pending_frontend_steps(frontend: dict, values: dict, build_id: str) -> list[dict]:
    arguments = [
        "--image-build-id",
        build_id,
        "--deployment-build-id",
        "$BUILD_ID",
        "--sha",
        values["_DEPLOY_SHA"],
        "--github-run",
        values["_GITHUB_RUN_ID"],
        "--github-attempt",
        values["_GITHUB_RUN_ATTEMPT"],
    ]
    module = "scripts/ci/uat_frontend_image_handoff.py"
    inspect = """set -euo pipefail
image_reference="$(cat /workspace/.uat-frontend-image-parent)"
if [[ ! "$image_reference" =~ ^gcr[.]io/hushh-pda-uat/hushh-webapp@sha256:[0-9a-f]{64}$ ]]; then
  echo "UAT frontend parent image is not pinned." >&2; exit 1
fi
docker buildx imagetools inspect --raw "$image_reference" > /workspace/.uat-frontend-image-manifest.json
"""
    return [
        {
            "id": "await-frontend-image",
            "name": frontend["steps"][0]["name"],
            "env": frontend["steps"][0].get("env", []),
            "entrypoint": "python3",
            "args": [module, "wait", *arguments],
            "waitFor": ["build-backend-image", "verify-runtime-iam"],
        },
        {
            "id": "inspect-frontend-image-manifest",
            "name": frontend["steps"][1]["name"],
            "entrypoint": "bash",
            "args": ["-c", inspect.replace("$", "$$")],
            "waitFor": ["await-frontend-image"],
        },
        {
            "id": "pin-frontend-image",
            "name": frontend["steps"][0]["name"],
            "env": frontend["steps"][0].get("env", []),
            "entrypoint": "python3",
            "args": [module, "pin", *arguments],
            "waitFor": ["inspect-frontend-image-manifest"],
        },
    ]


UAT_CANDIDATE_COMMAND = """set -euo pipefail
if [[ "$PROJECT_ID" != "hushh-pda-uat" || "$_DEPLOY_ENV" != "uat" ||
      "$_DEPLOY_SOURCE" != "deploy-uat" || "$_BACKEND_SERVICE" != "consent-protocol" ]]; then
  echo "Parallel candidate deployment requires the canonical UAT lane." >&2; exit 1
fi
source scripts/deploy/backend-capacity-settings.sh
IFS='|' read -r prebuilt image tag pod prefix rollback_sha rollback_image phase extra <<< "$_IMAGE_SETTINGS"
phase="${phase:-standard}"
if [[ "$prebuilt" != "true" || "$pod" != "false" ||
      -n "$prefix$rollback_sha$rollback_image$extra" || "$phase" != "standard" ||
      ! "$image" =~ ^gcr[.]io/hushh-pda-uat/consent-protocol@sha256:[0-9a-f]{64}$ ||
      ! "$_GITHUB_RUN_ID" =~ ^[0-9]+$ || "$tag" != "account-deletion-${_GITHUB_RUN_ID}" ||
      "${_CLOUD_RUN_NO_TRAFFIC:-}" != "true" ]]; then
  echo "Parallel candidate requires a pinned, zero-traffic UAT image." >&2; exit 1
fi
exec bash scripts/deploy/backend-deploy.sh
"""


# Dev and Production stop on their own Vertex verdict; only UAT delegates it to
# the provider aggregate. Failing inside the probe step would cancel a candidate
# rollout halfway, so hold the verdict and let the final gate refuse the build.
HELD_VERTEX_COMMAND = """set -euo pipefail
status=0
bash scripts/deploy/verify-managed-vertex-runtime.sh || status=$?
printf '%s %s\\n' "$BUILD_ID" "$status" > /workspace/.vertex-gate-verdict
"""
VERTEX_VERDICT_GUARD = """set -euo pipefail
if [[ "$(cat /workspace/.vertex-gate-verdict 2>/dev/null)" != "$READINESS_BUILD_ID 0" ]]; then
  echo "Managed Vertex verification did not pass; refusing this candidate." >&2; exit 1
fi
"""
GATED_CANDIDATE_COMMAND = """set -euo pipefail
if [[ "$PROJECT_ID" != "@PROJECT@" || "$_DEPLOY_ENV" != "@ENVIRONMENT@" ||
      "$_DEPLOY_SOURCE" != "@SOURCE@" || "$_BACKEND_SERVICE" != "consent-protocol" ]]; then
  echo "Parallel candidate deployment requires the canonical @ENVIRONMENT@ lane." >&2; exit 1
fi
source scripts/deploy/backend-capacity-settings.sh
IFS='|' read -r prebuilt image tag _pod prefix _rollback_sha _rollback_image phase _edge <<< "$_IMAGE_SETTINGS"
if [[ "$prebuilt" != "true" || -n "$prefix" || "${phase:-standard}" != "standard" ||
      ! "$image" =~ ^gcr[.]io/@PROJECT@/consent-protocol@sha256:[0-9a-f]{64}$ ||
      ! "$_GITHUB_RUN_ID" =~ ^[0-9]+$ || "$tag" != "@TAG@" ||
      "${_CLOUD_RUN_NO_TRAFFIC:-}" != "true" ]]; then
  echo "Parallel candidate requires a pinned, zero-traffic image." >&2; exit 1
fi
exec bash scripts/deploy/backend-deploy.sh
"""
# Dev candidates carry no tag; a Production one names its own release run.
GATED_LANES = {
    "dev": ("hushh-pda-dev", "deploy-dev", ""),
    "production": (
        "hushh-pda",
        "deploy-production",
        "account-deletion-${_GITHUB_RUN_ID}",
    ),
}


def gated_parallel_config(source: dict, environment: str) -> dict:
    """Overlap a Dev or Production candidate with its Vertex gate.

    The candidate takes no traffic and the build cannot succeed until the gate
    has passed, so promotion still waits for exactly the same evidence.
    """
    project, deploy_source, tag = GATED_LANES[environment]
    config = candidate_parallel_config(source)
    steps = {step["id"]: step for step in config["steps"]}
    vertex = steps["verify-managed-vertex-runtime"]
    aggregate = steps["verify-managed-provider-readiness"]
    if (
        vertex.get("entrypoint") != "bash"
        or vertex.get("args") != ["scripts/deploy/verify-managed-vertex-runtime.sh"]
        or "BUILD_ID=${BUILD_ID}" not in vertex.get("env", [])
        or aggregate.get("entrypoint") != "bash"
        or aggregate["args"][:1] != ["-c"]
        or len(aggregate["args"]) != 2
        or "READINESS_BUILD_ID=${BUILD_ID}" not in aggregate.get("env", [])
    ):
        raise ValueError("Gated scheduling requires the known Vertex gate")
    command = GATED_CANDIDATE_COMMAND
    for key, value in (
        ("@PROJECT@", project),
        ("@ENVIRONMENT@", environment),
        ("@SOURCE@", deploy_source),
        ("@TAG@", tag),
    ):
        command = command.replace(key, value)
    steps["deploy-backend"]["args"] = ["-c", command.replace("$", "$$")]
    vertex["args"] = ["-c", HELD_VERTEX_COMMAND.replace("$", "$$")]
    aggregate["args"] = [
        "-c",
        VERTEX_VERDICT_GUARD.replace("$", "$$") + aggregate["args"][1],
    ]
    return config


def candidate_parallel_config(source: dict) -> dict:
    config = deepcopy(source)
    steps = {step["id"]: step for step in config["steps"]}
    if len(steps) != len(config["steps"]):
        raise ValueError("Cloud Build step identities must be unique")
    deploy = steps["deploy-backend"]
    aggregate = steps["verify-managed-provider-readiness"]
    providers = {"verify-azure-pwm-runtime", "verify-managed-vertex-runtime"}
    if (
        deploy.get("waitFor")
        != [
            "resolve-pod-image-digest",
            "publish-azure-pod-release",
            "verify-managed-vertex-runtime",
        ]
        or deploy.get("entrypoint") != "bash"
        or deploy.get("args") != ["scripts/deploy/backend-deploy.sh"]
        or aggregate.get("waitFor")
        != [
            "deploy-backend",
            "verify-azure-pwm-runtime",
            "verify-managed-vertex-runtime",
        ]
        or aggregate.get("allowFailure", False)
        or aggregate.get("allowExitCodes")
        or any(
            steps[provider].get("waitFor")
            != ["build-backend-image", "verify-runtime-iam"]
            for provider in providers
        )
    ):
        raise ValueError("UAT scheduling requires the complete known readiness DAG")
    deploy["waitFor"] = [
        "resolve-pod-image-digest",
        "publish-azure-pod-release",
        "verify-runtime-iam",
    ]
    # Shell variables come from the unchanged step env, not substitutions.
    deploy["args"] = ["-c", UAT_CANDIDATE_COMMAND.replace("$", "$$")]
    return config


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source", type=Path, default=Path("deploy/backend.cloudbuild.yaml")
    )
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--environment", choices=("uat", *GATED_LANES), default="uat")
    parser.add_argument("--frontend-source", type=Path)
    parser.add_argument("--frontend-substitutions")
    parser.add_argument("--backend-substitutions")
    parser.add_argument("--frontend-image-build-id")
    args = parser.parse_args()
    source = yaml.safe_load(args.source.read_text())
    if args.environment != "uat":
        if args.frontend_source or args.frontend_image_build_id:
            parser.error("Only UAT schedules the frontend in this build")
        config = gated_parallel_config(source, args.environment)
        args.output.write_text(json.dumps(config, indent=2) + "\n")
        return
    config = candidate_parallel_config(source)
    if args.frontend_source:
        config = frontend_parallel_config(
            config,
            yaml.safe_load(args.frontend_source.read_text()),
            substitutions(args.backend_substitutions, "##"),
            substitutions(args.frontend_substitutions, ","),
            frontend_image_build_id=args.frontend_image_build_id,
        )
    elif args.frontend_image_build_id:
        parser.error("--frontend-image-build-id requires the frontend template")
    args.output.write_text(json.dumps(config, indent=2) + "\n")


if __name__ == "__main__":
    main()
