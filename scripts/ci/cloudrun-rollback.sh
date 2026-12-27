#!/usr/bin/env bash
set -euo pipefail

SERVICE="${1:-}"
REGION="${2:-us-central1}"
REVISION="${3:-}"
PROJECT="${GCP_PROJECT_ID:-}"

if [[ "$SERVICE" == "-h" || "$SERVICE" == "--help" ]]; then
  echo "Usage: $0 <service> [region] <revision>" >&2
  echo "Environment: optional GCP_PROJECT_ID to target a specific project" >&2
  exit 0
fi

# A resolver may inspect the target before the rollback workflow runs. Always
# read it again immediately before mutation, including automatic rollback.
verify_target_posture() {
  local SERVICE="$1" REGION="$2" PROJECT="$3" REVISION="$4"
  local ROLLBACK_SVC_JSON ROLLBACK_REV_JSON
  local -a svc_inspect=(gcloud run services describe "$SERVICE" "--region=$REGION" --format=json)
  local -a rev_inspect=(gcloud run revisions describe "$REVISION" "--region=$REGION" --format=json)
  if [[ -n "$PROJECT" ]]; then
    svc_inspect+=("--project=$PROJECT")
    rev_inspect+=("--project=$PROJECT")
  fi
  if ! ROLLBACK_SVC_JSON="$("${svc_inspect[@]}")"; then
    echo "Refusing rollback of '${SERVICE}' to '${REVISION}': unable to inspect Cloud Run service traffic." >&2
    exit 1
  fi
  if ! ROLLBACK_REV_JSON="$("${rev_inspect[@]}")"; then
    echo "Refusing rollback of '${SERVICE}' to '${REVISION}': unable to inspect Cloud Run revision metadata." >&2
    exit 1
  fi
  ROLLBACK_SVC_JSON="$ROLLBACK_SVC_JSON" ROLLBACK_REV_JSON="$ROLLBACK_REV_JSON" python3 - "$SERVICE" "$REVISION" <<'PY'
import json
import os
import sys

service, revision = sys.argv[1:]


def reject(reason):
    raise SystemExit(f"Refusing rollback of '{service}' to '{revision}': {reason}.")


def obj(value):
    if not isinstance(value, dict):
        reject("invalid Cloud Run metadata")
    return value


def rows(values):
    if not isinstance(values, list):
        reject("invalid Cloud Run list")
    return [obj(row) for row in values]


try:
    svc = obj(json.loads(os.environ["ROLLBACK_SVC_JSON"]))
    rev = obj(json.loads(os.environ["ROLLBACK_REV_JSON"]))
except (KeyError, json.JSONDecodeError):
    reject("invalid Cloud Run metadata")

if obj(svc.get("metadata", {})).get("name", service) != service:
    reject("unexpected service")
for section in ("status", "spec"):
    traffic = rows(obj(svc.get(section, {})).get("traffic", []))
    for row in traffic:
        tag = str(row.get("tag") or "").strip()
        if tag == "stage" or tag.startswith("dark-"):
            if not row.get("revisionName") or row["revisionName"] == revision:
                reject(f"revision carries staged tag '{tag}'")
if not any(row.get("revisionName") for row in svc.get("status", {}).get("traffic", [])):
    reject("missing observed service traffic")

meta = obj(rev.get("metadata", {}))
labels = obj(meta.get("labels", {}))
if meta.get("name", revision) != revision or labels.get("serving.knative.dev/service", service) != service:
    reject("unexpected revision identity")
if str(labels.get("traffic-posture", "live")).strip().lower() != "live":
    reject("revision label indicates non-live posture")
if "status" in rev:
    conditions = rows(obj(rev["status"]).get("conditions", []))
    if [c.get("status") for c in conditions if c.get("type") == "Ready"] != ["True"]:
        reject("revision is not ready")

containers = rows(obj(rev.get("spec")).get("containers"))
if not containers:
    reject("missing revision containers")
for container in containers:
    for entry in rows(container.get("env", [])):
        name = entry.get("name")
        if not isinstance(name, str) or not name:
            reject("invalid environment entry")
        # A superseded dark web revision loses the stage tag but keeps its
        # immutable binding from deploy/frontend.cloudbuild.yaml.
        if service == "hushh-webapp" and name == "STAGE_BACKEND_URL":
            reject("revision carries STAGE_BACKEND_URL")
        if name == "HUSHH_TRAFFIC_POSTURE":
            posture = str(entry.get("value", "")).strip().lower()
            if posture != "live":
                reject("HUSHH_TRAFFIC_POSTURE=stage_dark" if posture == "stage_dark" else "unknown posture")
PY
}

# Two arguments only. Older copies require three for any mutation and fail closed.
if [[ "$SERVICE" == --verify-posture ]]; then
  [[ $# == 2 ]] || exit 1
  verify_target_posture "${ROLLBACK_VERIFY_SERVICE:?}" "${ROLLBACK_VERIFY_REGION:?}" \
    "${ROLLBACK_VERIFY_PROJECT:?}" "${2:?}"
  exit 0
fi

if [[ -z "$SERVICE" || -z "$REVISION" ]]; then
  echo "Usage: $0 <service> [region] <revision>" >&2
  exit 1
fi

# This helper moves public percentages. Staging can only move tags.
if [[ "${TRAFFIC_POSTURE:-}" == stage_dark ]]; then
  echo "Refusing public traffic rollback from a dark-stage operation." >&2
  exit 1
fi

if [[ -n "${HUSHH_DOCUMENT_READER_GUARD_REPORT:-}" ]]; then
  "${PROTOCOL_PYTHON:-python3}" deploy/drive/resolve_protected_document_release.py \
    --project "${PROJECT}" --environment "${HUSHH_DOCUMENT_READER_ENVIRONMENT:?reader environment required}" \
    --rollback-report "${HUSHH_DOCUMENT_READER_GUARD_REPORT}" \
    --service "${SERVICE}" --revision "${REVISION}"
fi

manual_reader_guard="${HUSHH_DOCUMENT_MANUAL_ROLLBACK_GUARD:-false}"
case "${manual_reader_guard}" in
  true|false) ;;
  *) echo "Invalid document rollback guard setting" >&2; exit 1 ;;
esac
if [[ "${manual_reader_guard}" == true ]]; then
  [[ "${REGION}" == us-central1 ]] || { echo "Invalid document rollback region" >&2; exit 1; }
  case "${PROJECT}" in
    hushh-pda) reader_environment=production ;;
    hushh-pda-uat) reader_environment=uat ;;
    *) echo "Invalid document rollback project" >&2; exit 1 ;;
  esac
  reader_ancestor="$(git log -1 --diff-filter=A --format=%H -- consent-protocol/api/routes/document_delivery.py)"
  "${PROTOCOL_PYTHON:-python3}" deploy/drive/resolve_protected_document_release.py \
    --project "${PROJECT}" --environment "${reader_environment}" \
    --manual-rollback --required-ancestor "${reader_ancestor}" \
    --service "${SERVICE}" --revision "${REVISION}"
fi

restoration_plan="${HUSHH_PRODUCTION_RESTORATION_PLAN:-}"
if [[ -n "$restoration_plan" ]]; then
  [[ "$PROJECT" == hushh-pda && "$REGION" == us-central1 ]] || {
    echo "Recovery rollback requires canonical production." >&2; exit 1;
  }
  python3 deploy/account-deletion/restoration_operation.py rollback \
    --sha "${HUSHH_PRODUCTION_RESTORATION_SHA:?recovery SHA required}" \
    --run-id "${GITHUB_RUN_ID:?recovery run required}" --plan "$restoration_plan" \
    --service "$SERVICE" --revision "$REVISION"
fi

if [[ "$SERVICE" == "consent-protocol" && -z "$restoration_plan" ]]; then
  REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  inspect=(gcloud run revisions describe "$REVISION" "--region=$REGION"
    '--format=value(metadata.labels.deploy-sha)')
  if [[ -n "$PROJECT" ]]; then
    inspect+=("--project=$PROJECT")
  fi
  rollback_sha="$("${inspect[@]}")"
  # Bootstrap producer admission remains separate from the conservative phone floor.
  python3 "$REPO_ROOT/deploy/account-deletion/activate_release.py" \
    --qualify-rollback-source "$rollback_sha"
fi

cmd=(
  gcloud run services update-traffic "$SERVICE"
  "--region=$REGION"
  "--to-revisions=${REVISION}=100"
)

if [[ -n "$PROJECT" ]]; then
  cmd+=("--project=$PROJECT")
fi

verify_target_posture "$SERVICE" "$REGION" "$PROJECT" "$REVISION"

echo "Rolling back service '$SERVICE' in region '$REGION' to revision '$REVISION'"
"${cmd[@]}"
