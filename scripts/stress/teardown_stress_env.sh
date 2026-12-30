#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
# Automated hard-teardown and spend guard for disposable hussh-stress-* GCP projects.
#
# Safety invariants:
# - Hard-refuses hushh-pda, hushh-pda-uat, hushh-pda-dev, and any project not
#   matching ^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$.
# - Defaults to --dry-run; requires explicit --execute to scale down or delete.
# - Authenticates strictly via local Application Default Credentials (ADC)
#   using CLOUDSDK_AUTH_ACCESS_TOKEN without ever calling gcloud config set
#   account or printing tokens.

set -euo pipefail

PROJECT_ID="hussh-stress-261230"
PROJECT_EXPLICIT="false"
REGION="us-central1"
MODE="delete" # "scale-down" | "delete"
EXECUTE="false"

SQL_INSTANCE_NAME="hussh-stress-pg"
TASKS_QUEUE_NAME="hussh-sandbox-schedules-stress"
RUN_SERVICES=(
  "sandbox-edge-gateway-stress"
  "consent-protocol-stress"
  "hussh-stress-stub"
  "stub-model-responder"
)

usage() {
  cat <<'EOF'
Usage: scripts/stress/teardown_stress_env.sh [options]

Options:
  --project <id>         Disposable stress GCP project (required for --execute)
  --region <region>      GCP region (default: us-central1)
  --mode <mode>          'scale-zero' (alias 'scale-down', pause SQL + min-instances=0) or 'delete' (full cleanup, default)
  --dry-run              Print planned teardown commands without mutating GCP (default)
  --execute              Execute teardown against the disposable stress project
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      PROJECT_ID="${2:-}"
      PROJECT_EXPLICIT="true"
      shift 2
      ;;
    --region)
      REGION="${2:-}"
      shift 2
      ;;
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --dry-run)
      EXECUTE="false"
      shift
      ;;
    --execute)
      EXECUTE="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# --- HARD FAIL-CLOSED SAFETY FENCE ---
validate_stress_project() {
  local proj="$1"
  local lowered
  lowered="$(printf '%s' "${proj}" | tr '[:upper:]' '[:lower:]')"
  case "${lowered}" in
    ""|hushh-pda|hushh-pda-uat|hushh-pda-dev|hushh-ai-prod|hushh-ai-uat|hushh-tech-prod|hussh-wiki-prod|hussh-developer-platform|hushh-gemini-bridge)
      echo "SAFETY FENCE REFUSAL: Refusing to touch protected non-stress project '${proj}'." >&2
      exit 2
      ;;
  esac
  if [[ "${lowered}" == *"hushh-pda"* ]]; then
    echo "SAFETY FENCE REFUSAL: Refusing project containing 'hushh-pda': '${proj}'." >&2
    exit 2
  fi
  if [[ ! "${proj}" =~ ^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$ ]]; then
    echo "SAFETY FENCE REFUSAL: Project '${proj}' must match '^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$'." >&2
    exit 2
  fi
}

if [[ "${EXECUTE}" == "true" && "${PROJECT_EXPLICIT}" == "false" ]]; then
  echo "SAFETY FENCE REFUSAL: --execute requires an explicit --project." >&2
  exit 2
fi
validate_stress_project "${PROJECT_ID}"

if [[ "${MODE}" == "scale-zero" ]]; then
  MODE="scale-down"
fi
if [[ "${MODE}" != "scale-down" && "${MODE}" != "delete" ]]; then
  echo "ERROR: --mode must be 'scale-zero', 'scale-down' or 'delete', got '${MODE}'." >&2
  exit 2
fi

ADC_TOKEN=""
if [[ "${EXECUTE}" == "true" ]]; then
  if ! command -v gcloud >/dev/null 2>&1; then
    echo "ERROR: gcloud CLI not found on PATH." >&2
    exit 1
  fi
  ADC_TOKEN="$(gcloud auth application-default print-access-token 2>/dev/null || true)"
  if [[ -z "${ADC_TOKEN}" ]]; then
    echo "ERROR: Local GCP Application Default Credentials are missing or expired." >&2
    echo "Run 'gcloud auth application-default login' and retry." >&2
    exit 1
  fi
fi

run_gcloud_idempotent() {
  if [[ "${EXECUTE}" == "false" ]]; then
    printf '[dry-run] gcloud'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  CLOUDSDK_AUTH_ACCESS_TOKEN="${ADC_TOKEN}" gcloud "$@" || true
}

echo "=== Hussh Disposable Stress Teardown ==="
echo "Project: ${PROJECT_ID} (verified disposable stress allowlist)"
echo "Region:  ${REGION}"
echo "Action:  ${MODE}"
echo "Mode:    $([[ "${EXECUTE}" == "true" ]] && echo "EXECUTE" || echo "DRY-RUN (pass --execute to apply)")"
echo ""

if [[ "${MODE}" == "scale-down" ]]; then
  for svc in "${RUN_SERVICES[@]}"; do
    run_gcloud_idempotent run services update "${svc}" \
      --project="${PROJECT_ID}" \
      --region="${REGION}" \
      --min-instances=0 \
      --quiet
  done

  run_gcloud_idempotent tasks queues pause "${TASKS_QUEUE_NAME}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --quiet

  run_gcloud_idempotent sql instances patch "${SQL_INSTANCE_NAME}" \
    --project="${PROJECT_ID}" \
    --activation-policy=NEVER \
    --quiet

  echo ""
  echo "Scale-down sequence complete for ${PROJECT_ID}."
  exit 0
fi

# Full delete sequence (zero idle billable compute or Regional HA SQL).
for svc in "${RUN_SERVICES[@]}"; do
  run_gcloud_idempotent run services delete "${svc}" \
    --project="${PROJECT_ID}" \
    --region="${REGION}" \
    --quiet
done

run_gcloud_idempotent tasks queues delete "${TASKS_QUEUE_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${REGION}" \
  --quiet

for cluster in hussh-stress-sandbox hussh-one-sandbox-stress; do
  run_gcloud_idempotent container clusters delete "${cluster}" \
    --project="${PROJECT_ID}" \
    --region="${REGION}" \
    --quiet
done

run_gcloud_idempotent sql instances patch "${SQL_INSTANCE_NAME}" \
  --project="${PROJECT_ID}" \
  --no-deletion-protection \
  --quiet

run_gcloud_idempotent sql instances delete "${SQL_INSTANCE_NAME}" \
  --project="${PROJECT_ID}" \
  --quiet

# Post-teardown verification: confirm zero billable Cloud Run, GKE, or SQL leftovers.
if [[ "${EXECUTE}" == "true" ]]; then
  echo ""
  echo "Verifying remaining billable resources in ${PROJECT_ID}:"
  CLOUDSDK_AUTH_ACCESS_TOKEN="${ADC_TOKEN}" gcloud run services list \
    --project="${PROJECT_ID}" --region="${REGION}" --format="table(metadata.name)" || true
  CLOUDSDK_AUTH_ACCESS_TOKEN="${ADC_TOKEN}" gcloud container clusters list \
    --project="${PROJECT_ID}" --region="${REGION}" --format="table(name,status)" || true
  CLOUDSDK_AUTH_ACCESS_TOKEN="${ADC_TOKEN}" gcloud sql instances list \
    --project="${PROJECT_ID}" --format="table(name,state)" || true
fi

echo ""
echo "Teardown sequence complete for ${PROJECT_ID}."
