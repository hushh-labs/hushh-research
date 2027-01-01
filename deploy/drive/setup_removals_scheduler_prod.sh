#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
set -euo pipefail

# Off-by-default Cloud Scheduler setup for the isolated production Drive
# removals job (drive-removals-prod). Creates or updates the job PAUSED by
# default; pass ENABLE_REMOVALS_SCHEDULER=true only after operator approval.
# Never touches legacy drive-work-* scheduler jobs.

readonly PROJECT_ID="hushh-pda"
readonly LOCATION="us-central1"
readonly JOB_NAME="drive-removals-prod"
readonly PUBLIC_ORIGIN="https://api.hushh.ai"
readonly WORKER_SERVICE="consent-protocol-drive-removals-worker"
readonly SCHEDULER_ACCOUNT="drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com"
readonly CONTRACT_HELPER="deploy/drive/removals_worker_contract.py"

TARGET_MODE="${TARGET_MODE:-worker}"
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

case "${TARGET_MODE}" in
  api)
    TARGET_ORIGIN="${PUBLIC_ORIGIN}"
    ;;
  worker)
    TARGET_ORIGIN="$(gcloud run services describe "${WORKER_SERVICE}" \
      --project="${PROJECT_ID}" --region="${LOCATION}" \
      --format='value(status.url)')"
    TARGET_ORIGIN="${TARGET_ORIGIN%/}"
    if [[ ! "${TARGET_ORIGIN}" =~ ^https://consent-protocol-drive-removals-worker-[a-z0-9-]+\.a\.run\.app$ ]]; then
      echo "Verified removals worker origin is unavailable" >&2
      exit 1
    fi
    ;;
  *)
    echo "TARGET_MODE must be api or worker" >&2
    exit 1
    ;;
esac

if ! gcloud iam service-accounts describe "${SCHEDULER_ACCOUNT}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "Production Drive scheduler identity is missing" >&2
  exit 1
fi

URI="${TARGET_ORIGIN}/api/internal/drive-work/drain"
COMMON_ARGS=(
  --project="${PROJECT_ID}"
  --location="${LOCATION}"
  --schedule="${CRON}"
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

if gcloud scheduler jobs describe "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --update-headers="Content-Type=application/json" >/dev/null
else
  gcloud scheduler jobs create http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --headers="Content-Type=application/json" >/dev/null
  # Newly provisioned jobs always start paused until explicitly enabled.
  gcloud scheduler jobs pause "${JOB_NAME}" --project="${PROJECT_ID}" --location="${LOCATION}" --quiet >/dev/null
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
