#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
set -euo pipefail

# Opt-in, off-by-default production worker release for the isolated Drive
# removals stage. This worker binds ZERO Stripe secrets, mounts no ClamAV
# sidecar, admits strictly {"stage":"removals"}, and never touches
# consent-protocol-drive-worker or the legacy drive-work-* scheduler jobs.

readonly PROJECT_ID="hushh-pda"
readonly REGION="us-central1"
readonly SERVICE="consent-protocol-drive-removals-worker"
readonly SCHEDULER_AUDIENCE="https://api.hushh.ai"
readonly SCHEDULER_ID="drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com"
readonly CONTRACT_HELPER="deploy/drive/removals_worker_contract.py"

ENABLE_PRODUCTION_DRIVE_REMOVALS_WORKER="${ENABLE_PRODUCTION_DRIVE_REMOVALS_WORKER:-false}"
if [[ "${ENABLE_PRODUCTION_DRIVE_REMOVALS_WORKER}" != "true" || "${GCP_PROJECT_ID:-}" != "${PROJECT_ID}" ]]; then
  echo "Isolated production Drive removals worker deploy is off by default; set GCP_PROJECT_ID=${PROJECT_ID} and ENABLE_PRODUCTION_DRIVE_REMOVALS_WORKER=true" >&2
  exit 1
fi

IMAGE_REFERENCE="${IMAGE_REFERENCE:?immutable backend image required}"
DEPLOY_SHA="${DEPLOY_SHA:?release SHA required}"
RUNTIME_SERVICE_ACCOUNT="${RUNTIME_SERVICE_ACCOUNT:?runtime identity required}"
CLOUDSQL_INSTANCE="${CLOUDSQL_INSTANCE:?Cloud SQL instance required}"
RELEASE_RUN_ID="${RELEASE_RUN_ID:?release run id required}"
DRIVE_RUNTIME_CONFIG_SECRET="${DRIVE_RUNTIME_CONFIG_SECRET:-BACKEND_RUNTIME_CONFIG_JSON}"

if [[ ! "${IMAGE_REFERENCE}" =~ ^gcr\.io/hushh-pda/consent-protocol@sha256:[0-9a-f]{64}$ \
  || ! "${DEPLOY_SHA}" =~ ^[0-9a-f]{40}$ \
  || ! "${RELEASE_RUN_ID}" =~ ^[0-9]+$ \
  || "${RUNTIME_SERVICE_ACCOUNT}" != "consent-protocol-runtime@${PROJECT_ID}.iam.gserviceaccount.com" \
  || "${CLOUDSQL_INSTANCE}" != "${PROJECT_ID}:${REGION}:hushh-vault-db" ]]; then
  echo "Removals worker release inputs do not match the reviewed production boundary" >&2
  exit 1
fi

if [[ "${DRIVE_RUNTIME_CONFIG_SECRET}" != "BACKEND_RUNTIME_CONFIG_JSON" \
  && ! "${DRIVE_RUNTIME_CONFIG_SECRET}" =~ ^BACKEND_RUNTIME_CONFIG_JSON_DRIVE_[1-9][0-9]*_[1-9][0-9]*$ ]]; then
  echo "Removals worker runtime config secret is outside the reviewed production boundary" >&2
  exit 1
fi

if ! gcloud iam service-accounts describe "${SCHEDULER_ID}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "Production Drive scheduler identity must exist before deploying removals worker" >&2
  exit 1
fi

for required_secret in \
  "${DRIVE_RUNTIME_CONFIG_SECRET}" \
  DB_USER \
  DB_PASSWORD \
  APP_SIGNING_KEY \
  VAULT_DATA_KEY \
  GOOGLE_DRIVE_OAUTH_CLIENT_ID \
  GOOGLE_DRIVE_OAUTH_CLIENT_SECRET \
  EXTERNAL_CONNECTOR_CREDENTIAL_KEY \
  DRIVE_DOCUMENT_KEY_V1 \
  DRIVE_SHARING_KEY_V1; do
  if ! gcloud secrets describe "${required_secret}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    echo "Required Drive removals secret ${required_secret} is unavailable" >&2
    exit 1
  fi
done

previous_revision=""
traffic_flags=()
if gcloud run services describe "${SERVICE}" --project="${PROJECT_ID}" --region="${REGION}" >/dev/null 2>&1; then
  previous_revision="$(gcloud run services describe "${SERVICE}" \
    --project="${PROJECT_ID}" --region="${REGION}" --format=json \
    | python3 -c 'import json,sys; data=json.load(sys.stdin); rows=[r for r in ((data.get("status") or {}).get("traffic") or []) if r.get("percent",0)>0]; print(rows[0].get("revisionName","") if len(rows)==1 and rows[0].get("percent")==100 else "")')"
  if [[ -n "${previous_revision}" ]]; then
    traffic_flags=(--no-traffic)
  fi
fi

promoted=false
rollback() {
  local status="$?"
  trap - EXIT INT TERM
  if [[ "${promoted}" == true && -n "${previous_revision}" ]]; then
    gcloud run services update-traffic "${SERVICE}" \
      --project="${PROJECT_ID}" --region="${REGION}" \
      --to-revisions="${previous_revision}=100" --quiet >/dev/null 2>&1 || true
  fi
  echo "Removals worker release failed; legacy Drive worker and schedulers were not modified" >&2
  exit "${status}"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Zero Stripe secrets and zero ClamAV sidecar: removals only revokes Drive ACLs
# and marks expired Drive requests stopped.
gcloud --quiet run deploy "${SERVICE}" \
  --project="${PROJECT_ID}" --region="${REGION}" --platform=managed \
  --service-account="${RUNTIME_SERVICE_ACCOUNT}" \
  --ingress=internal --no-allow-unauthenticated \
  --add-custom-audiences="${SCHEDULER_AUDIENCE}" \
  --add-cloudsql-instances="${CLOUDSQL_INSTANCE}" \
  --concurrency=1 --timeout=240 --max-instances=1 --min-instances=0 \
  "${traffic_flags[@]}" \
  --labels="managed-by=hushh-github-actions,deploy-env=production,deploy-sha=${DEPLOY_SHA},github-run-id=${RELEASE_RUN_ID}" \
  --container=drive-worker \
  --image="${IMAGE_REFERENCE}" --port=8080 --cpu=1 --memory=2Gi \
  --command=gunicorn \
  --args=server_drive_worker:app,-w,1,-k,uvicorn.workers.UvicornWorker,--timeout,220,--worker-tmp-dir,/tmp,-b,0.0.0.0:8080 \
  --startup-probe=httpGet.port=8080,httpGet.path=/ready,periodSeconds=10,timeoutSeconds=5,failureThreshold=18 \
  --set-env-vars="^|^ENVIRONMENT=production|GOOGLE_CLOUD_PROJECT=${PROJECT_ID}|DRIVE_WORKER_MODE=true|DRIVE_WORK_DRAIN_ENABLED=true|DRIVE_WORKER_REMOVALS_ONLY=true|DRIVE_WORKER_V1_ONLY=false|DRIVE_ISSUED_MAINTENANCE_ENABLED=false|DRIVE_REMOVALS_MAINTENANCE_ENABLED=false|DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID=${PROJECT_ID}|DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL=${SCHEDULER_ID}|DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE=${SCHEDULER_AUDIENCE}|DB_POOL_MIN_SIZE=0|DB_POOL_MAX_SIZE=2|DB_SQLALCHEMY_POOL_SIZE=1|DB_SQLALCHEMY_MAX_OVERFLOW=0" \
  --set-secrets="BACKEND_RUNTIME_CONFIG_JSON=${DRIVE_RUNTIME_CONFIG_SECRET}:latest,DB_USER=DB_USER:latest,DB_PASSWORD=DB_PASSWORD:latest,APP_SIGNING_KEY=APP_SIGNING_KEY:latest,VAULT_DATA_KEY=VAULT_DATA_KEY:latest,GOOGLE_DRIVE_OAUTH_CLIENT_ID=GOOGLE_DRIVE_OAUTH_CLIENT_ID:latest,GOOGLE_DRIVE_OAUTH_CLIENT_SECRET=GOOGLE_DRIVE_OAUTH_CLIENT_SECRET:latest,EXTERNAL_CONNECTOR_CREDENTIAL_KEY=EXTERNAL_CONNECTOR_CREDENTIAL_KEY:latest,DRIVE_DOCUMENT_KEY_V1=DRIVE_DOCUMENT_KEY_V1:latest,DRIVE_SHARING_KEY_V1=DRIVE_SHARING_KEY_V1:latest"

candidate_revision="$(gcloud run services describe "${SERVICE}" \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --format='value(status.latestCreatedRevisionName)')"
if [[ ! "${candidate_revision}" =~ ^consent-protocol-drive-removals-worker-[a-z0-9-]+$ ]]; then
  echo "Removals worker candidate revision is invalid" >&2
  exit 1
fi

gcloud run revisions describe "${candidate_revision}" \
  --project="${PROJECT_ID}" --region="${REGION}" --format=json \
  | python3 "${CONTRACT_HELPER}" verify-revision \
      --expected-sha="${DEPLOY_SHA}" \
      --expected-image="${IMAGE_REFERENCE}" \
      --expected-runtime-secret="${DRIVE_RUNTIME_CONFIG_SECRET}"

gcloud run services add-iam-policy-binding "${SERVICE}" \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --member="serviceAccount:${SCHEDULER_ID}" \
  --role=roles/run.invoker --quiet >/dev/null

if [[ -n "${previous_revision}" ]]; then
  promoted=true
  gcloud run services update-traffic "${SERVICE}" \
    --project="${PROJECT_ID}" --region="${REGION}" \
    --to-revisions="${candidate_revision}=100" --quiet
fi

worker_url="$(gcloud run services describe "${SERVICE}" \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --format='value(status.url)')"
if [[ ! "${worker_url}" =~ ^https://consent-protocol-drive-removals-worker-[a-z0-9-]+\.a\.run\.app$ ]]; then
  echo "Removals worker origin is outside the reviewed boundary" >&2
  exit 1
fi

trap - EXIT INT TERM
echo "Verified isolated Drive removals worker ${candidate_revision} at ${worker_url}, SHA ${DEPLOY_SHA} (zero Stripe bindings)"
