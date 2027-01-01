#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
set -euo pipefail

# Off-by-default Cloud Scheduler setup for the isolated production Drive
# removals job (drive-removals-prod) targeting strictly the dedicated
# consent-protocol-drive-removals-worker service. New jobs are created on an
# inert non-firing schedule 6 months out, paused, verified PAUSED, and only
# then updated to the reviewed cadence so Cloud Scheduler cannot fire between
# create and pause. Pass ENABLE_REMOVALS_SCHEDULER=true only after explicit
# operator/founder approval. Never touches legacy drive-work-* scheduler jobs.

readonly PROJECT_ID="hushh-pda"
readonly LOCATION="us-central1"
readonly JOB_NAME="drive-removals-prod"
readonly PUBLIC_ORIGIN="https://api.hushh.ai"
readonly WORKER_SERVICE="consent-protocol-drive-removals-worker"
readonly SCHEDULER_ACCOUNT="drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com"
readonly CONTRACT_HELPER="deploy/drive/removals_worker_contract.py"

CRON="${CRON:-*/5 * * * *}"
ENABLE_REMOVALS_SCHEDULER="${ENABLE_REMOVALS_SCHEDULER:-false}"

case "${ENABLE_REMOVALS_SCHEDULER}" in
  true|false) ;;
  *) echo "ENABLE_REMOVALS_SCHEDULER must be true or false" >&2; exit 1 ;;
esac

case "${CRON}" in
  "* * * * *"|"*/5 * * * *"|"*/15 * * * *") ;;
  *) echo "Unsupported removals scheduler cadence: ${CRON}" >&2; exit 1 ;;
esac

TARGET_ORIGIN="$(gcloud run services describe "${WORKER_SERVICE}" \
  --project="${PROJECT_ID}" --region="${LOCATION}" \
  --format='value(status.url)')"
TARGET_ORIGIN="${TARGET_ORIGIN%/}"
if [[ ! "${TARGET_ORIGIN}" =~ ^https://consent-protocol-drive-removals-worker-[a-z0-9-]+\.a\.run\.app$ ]]; then
  echo "Verified removals worker origin is unavailable" >&2
  exit 1
fi

if ! gcloud iam service-accounts describe "${SCHEDULER_ACCOUNT}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "Production Drive scheduler identity is missing" >&2
  exit 1
fi

URI="${TARGET_ORIGIN}/api/internal/drive-work/drain"
COMMON_ARGS=(
  --project="${PROJECT_ID}"
  --location="${LOCATION}"
  --time-zone="Etc/UTC"
  --uri="${URI}"
  --http-method=POST
  --message-body='{"stage":"removals"}'
  --oidc-service-account-email="${SCHEDULER_ACCOUNT}"
  --oidc-token-audience="${PUBLIC_ORIGIN}"
  --attempt-deadline=240s
  --max-retry-attempts=3
  --min-backoff=10s
  --max-backoff=120s
  --max-doublings=3
)

require_paused_before_schedule_update() {
  local current_state
  current_state="$(gcloud scheduler jobs describe "${JOB_NAME}" \
    --project="${PROJECT_ID}" --location="${LOCATION}" \
    --format='value(state)')"
  if [[ "${current_state}" != "PAUSED" ]]; then
    echo "Refusing to set active removals schedule while job state is ${current_state:-unknown}" >&2
    exit 1
  fi
}

if gcloud scheduler jobs describe "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" >/dev/null 2>&1; then
  if [[ "${ENABLE_REMOVALS_SCHEDULER}" != "true" ]]; then
    gcloud scheduler jobs pause "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" --quiet >/dev/null
    require_paused_before_schedule_update
  fi
  gcloud scheduler jobs update http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --schedule="${CRON}" \
    --update-headers="Content-Type=application/json" >/dev/null
else
  # Create on a valid unix-cron ~6 months in the future (Etc/UTC) so Cloud
  # Scheduler cannot fire between create and pause, then verify PAUSED before
  # applying the reviewed cadence.
  INERT_CRON="$(python3 -c 'from datetime import datetime, timezone; m = ((datetime.now(timezone.utc).month + 5) % 12) + 1; print(f"0 0 15 {m} *")')"
  if [[ ! "${INERT_CRON}" =~ ^0\ 0\ 15\ ([1-9]|1[0-2])\ \*$ ]]; then
    echo "Failed to compute inert bootstrap schedule" >&2
    exit 1
  fi
  gcloud scheduler jobs create http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --schedule="${INERT_CRON}" \
    --headers="Content-Type=application/json" >/dev/null
  gcloud scheduler jobs pause "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" --quiet >/dev/null
  require_paused_before_schedule_update
  gcloud scheduler jobs update http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --schedule="${CRON}" \
    --update-headers="Content-Type=application/json" >/dev/null
fi

expected_state="PAUSED"
if [[ "${ENABLE_REMOVALS_SCHEDULER}" == "true" ]]; then
  gcloud scheduler jobs resume "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" --quiet >/dev/null
  expected_state="ENABLED"
else
  gcloud scheduler jobs pause "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" --quiet >/dev/null
fi

gcloud scheduler jobs describe "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" --format=json \
  | python3 "${CONTRACT_HELPER}" verify-job \
      --target-origin="${TARGET_ORIGIN}" \
      --expected-state="${expected_state}"
