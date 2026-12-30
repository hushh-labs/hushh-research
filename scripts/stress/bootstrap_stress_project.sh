#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
# Provision a disposable, production-mirrored stress environment inside an
# explicitly allowed hussh-stress-* GCP project.
#
# Safety invariants:
# - Hard-refuses hushh-pda, hushh-pda-uat, hushh-pda-dev, and any project not
#   matching ^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$.
# - Defaults to --dry-run; requires explicit --execute to create GCP resources.
# - Authenticates strictly via local Application Default Credentials (ADC)
#   using CLOUDSDK_AUTH_ACCESS_TOKEN without ever calling gcloud config set
#   account or printing tokens.
# - Mirrors Production Cloud Run + Regional HA Cloud SQL + GKE Autopilot
#   topology with instance ceilings and two independent cloud stops.

set -euo pipefail

PROJECT_ID=""
REGION="us-central1"
EXECUTE="false"
STRESS_MAX_TTL_HOURS="${STRESS_MAX_TTL_HOURS:-4}"
BUDGET_CAP_USD="500"
BILLING_ACCOUNT="${STRESS_BILLING_ACCOUNT:-}"
STUB_IMAGE="${STRESS_STUB_IMAGE:-}"
BACKEND_IMAGE="${STRESS_BACKEND_IMAGE:-}"
EDGE_IMAGE="${STRESS_EDGE_IMAGE:-}"

# Limit concurrent capacity independently of delayed billing reports.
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
  --project <id>            Fresh disposable stress GCP project (required for execution)
  --region <region>         GCP region (default: us-central1)
  --billing-account <id>    Linked USD billing account ID (or STRESS_BILLING_ACCOUNT)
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

if [[ "$EXECUTE" == false && -z "$PROJECT_ID" ]]; then
  PROJECT_ID=hussh-stress-example
fi
validate_stress_project "$PROJECT_ID"
if [[ ! "$REGION" =~ ^[a-z]+-[a-z]+[0-9]+$ || ! "$STRESS_MAX_TTL_HOURS" =~ ^[1-4]$ ]]; then
  echo "ERROR: Expected a GCP region and STRESS_MAX_TTL_HOURS between 1 and 4." >&2
  exit 2
fi
if [[ "$EXECUTE" == true && -z "$BILLING_ACCOUNT" ]]; then
  echo "ERROR: --billing-account or STRESS_BILLING_ACCOUNT is required." >&2
  exit 2
fi
STUB_IMAGE="${STUB_IMAGE:-$REGION-docker.pkg.dev/$PROJECT_ID/stress-images/stub-model-responder:latest}"

run_gcloud() {
  if [[ "${EXECUTE}" == "false" ]]; then
    printf '[dry-run] gcloud'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  if [[ -n "$EXPIRES_AT" ]] && (( $(date -u +%s) + 120 >= EXPIRES_AT )); then
    echo "ERROR: Less than two minutes of project TTL remaining. Refusing to provision." >&2
    exit 2
  fi
  CLOUDSDK_AUTH_ACCESS_TOKEN="${ADC_TOKEN}" gcloud "$@"
}

ADC_TOKEN=""
EXPIRES_AT=""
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
  PROJECT_NUMBER="$(run_gcloud projects describe "$PROJECT_ID" --project="$PROJECT_ID" --format='value(projectNumber)')"
  CREATED="$(run_gcloud projects describe "$PROJECT_ID" --project="$PROJECT_ID" --format='value(createTime)')"
  if [[ ! "$PROJECT_NUMBER" =~ ^[0-9]+$ ]]; then
    echo "ERROR: Missing disposable project number." >&2
    exit 2
  fi
  TIMING="$(python3 - "$CREATED" "$STRESS_MAX_TTL_HOURS" <<'PY'
from datetime import datetime, timedelta, timezone
import math
import sys

created = datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00")).astimezone(timezone.utc)
expires = math.ceil((created + timedelta(hours=int(sys.argv[2]))).timestamp() / 60) * 60
# Include the preceding UTC day to cover the billing timezone across month boundaries.
print(expires, created.date() - timedelta(days=1), datetime.fromtimestamp(expires, timezone.utc).strftime("%M %H %d %m *"))
PY
)"
  read -r EXPIRES_AT BUDGET_START SCHEDULE <<< "$TIMING"
else
  PROJECT_NUMBER=PROJECT_NUMBER
  BILLING_ACCOUNT=BILLING_ACCOUNT
  BUDGET_START=PROJECT_CREATION_MINUS_ONE_DAY
  EXPIRES_AT="created+${STRESS_MAX_TTL_HOURS}h"
  SCHEDULE="$EXPIRES_AT"
  URL="https://hussh-stress-cutoff.run.app"
fi

echo "=== Hussh Disposable Stress Bootstrap ==="
echo "Project:        ${PROJECT_ID} (verified disposable stress allowlist)"
echo "Region:         ${REGION}"
echo "Mode:           $([[ "${EXECUTE}" == "true" ]] && echo "EXECUTE" || echo "DRY-RUN (pass --execute to apply)")"
echo "Spend stop:     USD $BUDGET_CAP_USD reported actual cost (billing data can lag)"
echo "Deadman:        project creation + $STRESS_MAX_TTL_HOURS hours ($SCHEDULE UTC)"
echo ""

run_gcloud services enable cloudbilling.googleapis.com --project="$PROJECT_ID"
if [[ "$EXECUTE" == true ]]; then
  LINKED_ACCOUNT="$(run_gcloud billing projects describe "$PROJECT_ID" --project="$PROJECT_ID" --format='value(billingAccountName)')"
  if [[ "$LINKED_ACCOUNT" != "billingAccounts/$BILLING_ACCOUNT" ]]; then
    echo "ERROR: Billing account does not match the disposable project." >&2
    exit 2
  fi
fi
run_gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  container.googleapis.com \
  cloudtasks.googleapis.com \
  compute.googleapis.com \
  monitoring.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  pubsub.googleapis.com \
  cloudscheduler.googleapis.com \
  billingbudgets.googleapis.com \
  --project="${PROJECT_ID}"

# Arm both independent stops before provisioning any test workload.
TOPIC=hussh-stress-budget-alerts
CUTOFF=hussh-stress-cutoff
INVOKER=hussh-stress-trigger
RUNTIME_SA="${CUTOFF}@${PROJECT_ID}.iam.gserviceaccount.com"
INVOKER_SA="${INVOKER}@${PROJECT_ID}.iam.gserviceaccount.com"
SOURCE="$(cd "$(dirname "$0")" && pwd)/cutoff"

run_gcloud iam service-accounts create "$CUTOFF" --project="$PROJECT_ID"
run_gcloud iam service-accounts create "$INVOKER" --project="$PROJECT_ID"
run_gcloud iam roles create stressCutoff --project="$PROJECT_ID" \
  --title="Disposable stress cutoff" --stage=GA \
  --permissions=run.services.delete,cloudsql.instances.delete,container.clusters.delete,cloudtasks.queues.delete,resourcemanager.projects.deleteBillingAssignment,resourcemanager.projects.get,serviceusage.services.use
run_gcloud projects add-iam-policy-binding "$PROJECT_ID" --project="$PROJECT_ID" \
  --member="serviceAccount:$RUNTIME_SA" --role="projects/$PROJECT_ID/roles/stressCutoff" --condition=None

run_gcloud run deploy "$CUTOFF" --source="$SOURCE" --project="$PROJECT_ID" --region="$REGION" \
  --service-account="$RUNTIME_SA" --no-allow-unauthenticated --ingress=internal \
  --min-instances=0 --max-instances=1 --concurrency=1 --timeout=90 --quiet \
  --set-env-vars="STRESS_PROJECT_ID=$PROJECT_ID,STRESS_REGION=$REGION,STRESS_EXPIRES_AT=$EXPIRES_AT"
if [[ "$EXECUTE" == true ]]; then
  URL="$(run_gcloud run services describe "$CUTOFF" --project="$PROJECT_ID" --region="$REGION" --format='value(status.url)')"
  [[ "$URL" =~ ^https://[a-z0-9.-]+\.run\.app$ ]] || exit 1
fi
run_gcloud run services add-iam-policy-binding "$CUTOFF" --project="$PROJECT_ID" --region="$REGION" \
  --member="serviceAccount:$INVOKER_SA" --role=roles/run.invoker

run_gcloud scheduler jobs create http hussh-stress-deadman --project="$PROJECT_ID" --location="$REGION" \
  --schedule="$SCHEDULE" --time-zone=Etc/UTC --uri="$URL/deadline" --http-method=POST \
  --oidc-service-account-email="$INVOKER_SA" --oidc-token-audience="$URL" \
  --attempt-deadline=100s --max-retry-attempts=5 --min-backoff=30s

run_gcloud pubsub topics create "$TOPIC" --project="$PROJECT_ID"
run_gcloud pubsub topics add-iam-policy-binding "$TOPIC" --project="$PROJECT_ID" \
  --member=serviceAccount:billing-budget-alerts@system.gserviceaccount.com --role=roles/pubsub.publisher
run_gcloud iam service-accounts add-iam-policy-binding "$INVOKER_SA" --project="$PROJECT_ID" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role=roles/iam.serviceAccountTokenCreator
run_gcloud pubsub subscriptions create hussh-stress-budget-cutoff --project="$PROJECT_ID" \
  --topic="$TOPIC" --push-endpoint="$URL/budget" --push-auth-service-account="$INVOKER_SA" \
  --push-auth-token-audience="$URL" --ack-deadline=100
run_gcloud billing budgets create --project="$PROJECT_ID" \
  --billing-account="$BILLING_ACCOUNT" --display-name="${PROJECT_ID}-cap-${BUDGET_CAP_USD}usd" \
  --budget-amount="${BUDGET_CAP_USD}USD" --filter-projects="projects/$PROJECT_NUMBER" \
  --start-date="$BUDGET_START" --notifications-rule-pubsub-topic="projects/$PROJECT_ID/topics/$TOPIC" \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.8 \
  --threshold-rule=percent=0.95 --threshold-rule=percent=1.0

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
GKE_LABELS="env=stress,disposable=true,auto-teardown=true"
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
    --set-env-vars="HUSSH_STRESS_MODE=true,SANDBOX_MEMORY_LIMIT=6Gi,SANDBOX_SPOT=false,STRESS_DISABLE_EXTERNAL_EFFECTS=true"
fi

echo ""
echo "Bootstrap plan complete for ${PROJECT_ID}."
echo "IMPORTANT: Always run teardown immediately after stress qualification:"
echo "  bash scripts/stress/teardown_stress_env.sh --project ${PROJECT_ID} --mode delete --execute"
