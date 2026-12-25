#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
set -euo pipefail

# Idempotently configure the 5-minute OIDC Cloud Scheduler drain that powers
# the Hussh One omnichannel multi-timezone proactive push & win-back engine
# (POST /api/internal/notifications/lifecycle-drain, #11810).
#
# Defaults target Dev (strictly Dev-only until post-26.12.9 promotion).
# Pass PROJECT_ID, JOB_NAME, BACKEND_URL, and optional BATCH_LIMIT (1..200)
# explicitly for governed promotion. Pass DRY_RUN=1 to validate arguments and
# print the exact OIDC target without mutating Cloud Scheduler.

PROJECT_ID="${PROJECT_ID:-hushh-pda-dev}"
SCHEDULER_LOCATION="${SCHEDULER_LOCATION:-us-central1}"
BACKEND_URL="${BACKEND_URL:-}"
JOB_NAME="${JOB_NAME:-one-omnichannel-push-drain-dev}"
CRON="${CRON:-*/5 * * * *}"
TIMEZONE="${TIMEZONE:-Etc/UTC}"
BATCH_LIMIT="${BATCH_LIMIT:-200}"
SCHEDULER_SERVICE_ACCOUNT_NAME="${SCHEDULER_SERVICE_ACCOUNT_NAME:-one-push-lifecycle-sched}"
SCHEDULER_SERVICE_ACCOUNT_EMAIL="${SCHEDULER_SERVICE_ACCOUNT_EMAIL:-}"
OIDC_AUDIENCE="${OIDC_AUDIENCE:-${BACKEND_URL%/}}"
DRY_RUN="${DRY_RUN:-0}"

if [[ -z "${BACKEND_URL}" ]]; then
  echo "BACKEND_URL is required" >&2
  exit 1
fi

if ! [[ "${BACKEND_URL}" =~ ^https://[A-Za-z0-9._-]+(:[0-9]+)?/?$ ]]; then
  echo "BACKEND_URL must be an https:// origin without a path" >&2
  exit 1
fi

if (( ${#SCHEDULER_SERVICE_ACCOUNT_NAME} < 6 || ${#SCHEDULER_SERVICE_ACCOUNT_NAME} > 30 )) \
  || ! [[ "${SCHEDULER_SERVICE_ACCOUNT_NAME}" =~ ^[a-z][a-z0-9-]*[a-z0-9]$ ]]; then
  echo "SCHEDULER_SERVICE_ACCOUNT_NAME must be a valid 6-30 character Google service-account ID" >&2
  exit 1
fi

EXPECTED_SCHEDULER_SERVICE_ACCOUNT_EMAIL="${SCHEDULER_SERVICE_ACCOUNT_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
if [[ -n "${SCHEDULER_SERVICE_ACCOUNT_EMAIL}" \
  && "${SCHEDULER_SERVICE_ACCOUNT_EMAIL}" != "${EXPECTED_SCHEDULER_SERVICE_ACCOUNT_EMAIL}" ]]; then
  echo "SCHEDULER_SERVICE_ACCOUNT_EMAIL must match SCHEDULER_SERVICE_ACCOUNT_NAME and PROJECT_ID" >&2
  exit 1
fi

if ! [[ "${BATCH_LIMIT}" =~ ^[1-9][0-9]{0,2}$ ]] || (( BATCH_LIMIT > 200 )); then
  echo "BATCH_LIMIT must be an integer from 1 through 200" >&2
  exit 1
fi

if [[ -z "${SCHEDULER_SERVICE_ACCOUNT_EMAIL}" ]]; then
  SCHEDULER_SERVICE_ACCOUNT_EMAIL="${EXPECTED_SCHEDULER_SERVICE_ACCOUNT_EMAIL}"
fi

URI="${BACKEND_URL%/}/api/internal/notifications/lifecycle-drain?limit=${BATCH_LIMIT}"

if [[ "${DRY_RUN}" == "1" ]]; then
  echo "DRY_RUN job=${JOB_NAME} project=${PROJECT_ID} location=${SCHEDULER_LOCATION} schedule='${CRON}' tz=${TIMEZONE} uri=${URI} sa=${SCHEDULER_SERVICE_ACCOUNT_EMAIL} audience=${OIDC_AUDIENCE} auth=oidc"
  exit 0
fi

if ! command -v gcloud >/dev/null 2>&1; then
  echo "gcloud is required" >&2
  exit 1
fi

if ! gcloud iam service-accounts describe "${SCHEDULER_SERVICE_ACCOUNT_EMAIL}" \
  --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud iam service-accounts create "${SCHEDULER_SERVICE_ACCOUNT_NAME}" \
    --project="${PROJECT_ID}" \
    --display-name="Hussh One omnichannel push lifecycle scheduler" >/dev/null
fi

COMMON_ARGS=(
  --project="${PROJECT_ID}"
  --location="${SCHEDULER_LOCATION}"
  --schedule="${CRON}"
  --time-zone="${TIMEZONE}"
  --uri="${URI}"
  --http-method=POST
  --oidc-service-account-email="${SCHEDULER_SERVICE_ACCOUNT_EMAIL}"
  --oidc-token-audience="${OIDC_AUDIENCE}"
  --attempt-deadline=300s
  --max-retry-attempts=3
  --min-backoff=10s
  --max-backoff=120s
  --max-doublings=3
)

if gcloud scheduler jobs describe "${JOB_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${SCHEDULER_LOCATION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --update-headers="Content-Type=application/json" >/dev/null
else
  gcloud scheduler jobs create http "${JOB_NAME}" "${COMMON_ARGS[@]}" \
    --headers="Content-Type=application/json" >/dev/null
fi

JOB_EVIDENCE="$(gcloud scheduler jobs describe "${JOB_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${SCHEDULER_LOCATION}" \
  --format='value(state,schedule,httpTarget.uri,httpTarget.httpMethod,httpTarget.oidcToken.serviceAccountEmail,httpTarget.oidcToken.audience)')"

EXPECTED="ENABLED"$'\t'"${CRON}"$'\t'"${URI}"$'\t'"POST"$'\t'"${SCHEDULER_SERVICE_ACCOUNT_EMAIL}"$'\t'"${OIDC_AUDIENCE}"
if [[ "${JOB_EVIDENCE}" != "${EXPECTED}" ]]; then
  echo "Cloud Scheduler verification failed for ${JOB_NAME}" >&2
  exit 1
fi

# The job stores only an OIDC service-account identity and audience; no reusable
# bearer token or shared secret is embedded in Scheduler metadata.
echo "Configured and verified Cloud Scheduler job ${JOB_NAME}: ${JOB_EVIDENCE} auth=oidc"
