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

if [[ -z "$SERVICE" || -z "$REVISION" ]]; then
  echo "Usage: $0 <service> [region] <revision>" >&2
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

# Verify target revision is not a staged or dark-posture candidate before moving traffic.
svc_inspect=(gcloud run services describe "$SERVICE" "--region=$REGION" --format=json)
rev_inspect=(gcloud run revisions describe "$REVISION" "--region=$REGION" --format=json)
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

service, revision = sys.argv[1], sys.argv[2]
try:
    svc = json.loads(os.environ["ROLLBACK_SVC_JSON"])
    rev = json.loads(os.environ["ROLLBACK_REV_JSON"])
except (KeyError, json.JSONDecodeError) as exc:
    raise SystemExit(
        f"Refusing rollback of '{service}' to '{revision}': invalid Cloud Run metadata."
    ) from exc

if not isinstance(svc, dict) or not isinstance(rev, dict):
    raise SystemExit(
        f"Refusing rollback of '{service}' to '{revision}': invalid Cloud Run metadata."
    )

for section in ("status", "spec"):
    traffic = (svc.get(section) or {}).get("traffic") or []
    if not isinstance(traffic, list):
        raise SystemExit(
            f"Refusing rollback of '{service}' to '{revision}': unreadable service traffic."
        )
    for row in traffic:
        if not isinstance(row, dict) or row.get("revisionName") != revision:
            continue
        tag = str(row.get("tag") or "").strip()
        if tag == "stage" or tag.startswith("dark-"):
            raise SystemExit(
                f"Refusing rollback of '{service}' to '{revision}': revision carries staged tag '{tag}'."
            )

labels = ((rev.get("metadata") or {}).get("labels") or {})
if isinstance(labels, dict) and str(labels.get("traffic-posture") or "").strip().lower() == "stage_dark":
    raise SystemExit(
        f"Refusing rollback of '{service}' to '{revision}': revision label indicates stage_dark posture."
    )

containers = ((rev.get("spec") or {}).get("containers") or [])
if not isinstance(containers, list):
    raise SystemExit(
        f"Refusing rollback of '{service}' to '{revision}': unreadable revision containers."
    )
for container in containers:
    if not isinstance(container, dict):
        continue
    for entry in container.get("env") or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("name") == "HUSHH_TRAFFIC_POSTURE":
            posture = str(entry.get("value") or "").strip().lower()
            if posture == "stage_dark":
                raise SystemExit(
                    f"Refusing rollback of '{service}' to '{revision}': revision was deployed with HUSHH_TRAFFIC_POSTURE=stage_dark."
                )
PY

echo "Rolling back service '$SERVICE' in region '$REGION' to revision '$REVISION'"
"${cmd[@]}"
