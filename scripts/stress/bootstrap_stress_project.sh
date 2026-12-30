#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
# Provision a disposable, production-mirrored stress environment inside an
# explicitly allowed hussh-stress-* GCP project (default: hussh-stress-261230).
#
# Safety invariants:
# - Hard-refuses hushh-pda, hushh-pda-uat, hushh-pda-dev, and any project not
#   matching ^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$.
# - Defaults to --dry-run; requires explicit --execute to create GCP resources.
# - Authenticates strictly via local Application Default Credentials (ADC)
#   using CLOUDSDK_AUTH_ACCESS_TOKEN without ever calling gcloud config set
#   account or printing tokens.
# - Mirrors Production Cloud Run + Regional HA Cloud SQL + GKE Autopilot
#   topology with hard --max-instances ceilings and optional Spot opt-in
#   strictly confined to disposable stress clusters.

set -euo pipefail

PROJECT_ID="hussh-stress-261230"
REGION="us-central1"
EXECUTE="false"
STRESS_SANDBOX_SPOT="${STRESS_SANDBOX_SPOT:-false}"
BUDGET_CAP_USD="500"
BILLING_ACCOUNT="${STRESS_BILLING_ACCOUNT:-}"
STUB_IMAGE="${STRESS_STUB_IMAGE:-us-central1-docker.pkg.dev/hussh-stress-261230/stress-images/stub-model-responder:latest}"
BACKEND_IMAGE="${STRESS_BACKEND_IMAGE:-}"
EDGE_IMAGE="${STRESS_EDGE_IMAGE:-}"

# Hard ceilings to keep disposable monthly spend strictly under $500.
BACKEND_MAX_INSTANCES="${STRESS_BACKEND_MAX_INSTANCES:-20}"
EDGE_MAX_INSTANCES="${STRESS_EDGE_MAX_INSTANCES:-12}"
STUB_MAX_INSTANCES="${STRESS_STUB_MAX_INSTANCES:-10}"
SQL_INSTANCE_NAME="hussh-stress-pg"
SQL_TIER="${STRESS_SQL_TIER:-db-custom-4-16384}"
GKE_CLUSTER_NAME="hussh-one-sandbox-stress"
TASKS_QUEUE_NAME="hussh-sandbox-schedules-stress"

usage() {
  cat <<'EOF'
Usage: scripts/stress/bootstrap_stress_project.sh [options]

Options:
  --project <id>            Disposable stress GCP project (default: hussh-stress-261230)
  --region <region>         GCP region (default: us-central1)
  --spot                    Opt in to GKE Spot nodes (STRESS CLUSTERS ONLY)
  --billing-account <id>    Optional billing account ID for $500 budget alert
  --backend-image <ref>     Optional consent-protocol image digest for stress Cloud Run
  --edge-image <ref>        Optional sandbox-edge-gateway image digest for stress Cloud Run
  --stub-image <ref>        Optional stub-model-responder image digest
  --dry-run                 Print planned commands without mutating GCP (default)
  --execute                 Execute provisioning against the disposable stress project
  -h, --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      PROJECT_ID="${2:-}"
      shift 2
      ;;
    --region)
      REGION="${2:-}"
      shift 2
      ;;
    --spot)
      STRESS_SANDBOX_SPOT="true"
      shift
      ;;
    --billing-account)
      BILLING_ACCOUNT="${2:-}"
      shift 2
      ;;
    --backend-image)
      BACKEND_IMAGE="${2:-}"
      shift 2
      ;;
    --edge-image)
      EDGE_IMAGE="${2:-}"
      shift 2
      ;;
    --stub-image)
      STUB_IMAGE="${2:-}"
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
      echo "SAFETY FENCE REFUSAL: Refusing to bootstrap protected non-stress project '${proj}'." >&2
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

validate_stress_project "${PROJECT_ID}"

if [[ "${STRESS_SANDBOX_SPOT}" != "true" && "${STRESS_SANDBOX_SPOT}" != "false" ]]; then
  echo "ERROR: STRESS_SANDBOX_SPOT must be 'true' or 'false'." >&2
  exit 2
fi

run_gcloud() {
  if [[ "${EXECUTE}" == "false" ]]; then
    printf '[dry-run] gcloud'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  CLOUDSDK_AUTH_ACCESS_TOKEN="${ADC_TOKEN}" gcloud "$@"
}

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

echo "=== Hussh Disposable Stress Bootstrap ==="
echo "Project:        ${PROJECT_ID} (verified disposable stress allowlist)"
echo "Region:         ${REGION}"
echo "Mode:           $([[ "${EXECUTE}" == "true" ]] && echo "EXECUTE" || echo "DRY-RUN (pass --execute to apply)")"
echo "Spot Opt-In:    ${STRESS_SANDBOX_SPOT} (disposable stress cluster only)"
echo "Budget Ceiling: \$${BUDGET_CAP_USD}/month"
echo ""

# 1. Enable required APIs inside the disposable stress project.
run_gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  container.googleapis.com \
  cloudtasks.googleapis.com \
  compute.googleapis.com \
  monitoring.googleapis.com \
  artifactregistry.googleapis.com \
  billingbudgets.googleapis.com \
  --project="${PROJECT_ID}"

# 2. Optional $500 billing budget alert (when billing account is supplied).
if [[ -n "${BILLING_ACCOUNT}" ]]; then
  run_gcloud billing budgets create \
    --billing-account="${BILLING_ACCOUNT}" \
    --display-name="hussh-stress-${PROJECT_ID}-cap-${BUDGET_CAP_USD}usd" \
    --budget-amount="${BUDGET_CAP_USD}USD" \
    --filter-projects="projects/${PROJECT_ID}" \
    --threshold-rule=percent=0.5 \
    --threshold-rule=percent=0.8 \
    --threshold-rule=percent=0.95 \
    --threshold-rule=percent=1.0
fi

# 3. Regional HA Cloud SQL PostgreSQL mirroring Production HA failover topology.
# Deletion protection is intentionally disabled so teardown_stress_env.sh can
# remove the instance cleanly after each run for zero idle spend.
run_gcloud beta sql instances create "${SQL_INSTANCE_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --database-version=POSTGRES_15 \
  --tier="${SQL_TIER}" \
  --availability-type=REGIONAL \
  --storage-type=SSD \
  --storage-size=50GB \
  --database-flags=max_connections=1000 \
  --no-deletion-protection \
  --labels="env=stress,disposable=true,auto-teardown=true"

# 4. GKE Autopilot sandbox cluster mirroring hussh-one-sandbox-prod (6Gi pod parity).
GKE_LABELS="env=stress,disposable=true,auto-teardown=true,stress-spot-optin=${STRESS_SANDBOX_SPOT}"
run_gcloud container clusters create-auto "${GKE_CLUSTER_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --release-channel=regular \
  --labels="${GKE_LABELS}"

# 5. Cloud Tasks queue for Scenario B (8 AM scheduled briefing burst).
run_gcloud tasks queues create "${TASKS_QUEUE_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${REGION}" \
  --max-dispatches-per-second=200 \
  --max-concurrent-dispatches=300

# 6. Stubbed streaming Helium + Live Voice responder on Cloud Run (zero Vertex AI spend).
run_gcloud run deploy stub-model-responder \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --image="${STUB_IMAGE}" \
  --platform=managed \
  --min-instances=0 \
  --max-instances="${STUB_MAX_INSTANCES}" \
  --concurrency=250 \
  --cpu=2 \
  --memory=2Gi \
  --timeout=300 \
  --no-allow-unauthenticated \
  --labels="env=stress,disposable=true,auto-teardown=true" \
  --set-env-vars="STRESS_EXTERNAL_SIDE_EFFECTS=disabled,STRESS_REAL_CANARY_RATIO=0.0"

# 7. Optional mirrored Cloud Run backend and edge gateway deployments when images are provided.
if [[ -n "${BACKEND_IMAGE}" ]]; then
  run_gcloud run deploy consent-protocol-stress \
    --project="${PROJECT_ID}" \
    --region="${REGION}" \
    --image="${BACKEND_IMAGE}" \
    --platform=managed \
    --min-instances=0 \
    --max-instances="${BACKEND_MAX_INSTANCES}" \
    --concurrency=80 \
    --cpu=2 \
    --memory=2Gi \
    --timeout=300 \
    --add-cloudsql-instances="${PROJECT_ID}:${REGION}:${SQL_INSTANCE_NAME}" \
    --labels="env=stress,disposable=true,auto-teardown=true" \
    --set-env-vars="HUSSH_STRESS_MODE=true,STRESS_DISABLE_EXTERNAL_EFFECTS=true"
fi

if [[ -n "${EDGE_IMAGE}" ]]; then
  run_gcloud run deploy sandbox-edge-gateway-stress \
    --project="${PROJECT_ID}" \
    --region="${REGION}" \
    --image="${EDGE_IMAGE}" \
    --platform=managed \
    --min-instances=0 \
    --max-instances="${EDGE_MAX_INSTANCES}" \
    --concurrency=250 \
    --cpu=2 \
    --memory=2Gi \
    --timeout=300 \
    --labels="env=stress,disposable=true,auto-teardown=true" \
    --set-env-vars="HUSSH_STRESS_MODE=true,SANDBOX_MEMORY_LIMIT=6Gi,SANDBOX_SPOT=${STRESS_SANDBOX_SPOT},STRESS_DISABLE_EXTERNAL_EFFECTS=true"
fi

echo ""
echo "Bootstrap plan complete for ${PROJECT_ID}."
echo "IMPORTANT: Always run teardown immediately after stress qualification so monthly spend stays well under \$${BUDGET_CAP_USD}:"
echo "  bash scripts/stress/teardown_stress_env.sh --project ${PROJECT_ID} --mode delete --execute"
