#!/usr/bin/env bash
# Backend deploy step for deploy/backend.cloudbuild.yaml.
#
# Kept outside YAML because Cloud Build limits each step argument to 10,000 characters.
# test_pod_image_build_contract.py guards that packaging boundary.
#
# HOW SUBSTITUTIONS REACH THIS SCRIPT
# Cloud Build substitutes ${_FOO} in the build CONFIG only, never inside a file from the
# source tarball. Every value therefore arrives as a real environment variable, declared
# in the step's `env:` list in the YAML. `${_FOO}` below is an ordinary shell read of
# that env var, which is why this body is byte-identical to the inline version.
#
# Two things depend on those `env:` entries keeping the literal ${_FOO} tokens in the
# YAML, so do NOT collapse them:
#   1. deploy-dev.yml's skew guard greps backend.cloudbuild.yaml for "${_KEY}" and
#      SILENTLY DROPS any substitution it cannot find -- the deploy would then run on
#      template defaults with no error.
#   2. scripts/ci/runtime-contract-check.sh greps the YAML for specific RIA env pairs.
#
# `set -u` is on, so every variable referenced here must appear in that `env:` list.
# consent-protocol/tests/test_pod_image_build_contract.py asserts exactly that, and
# also asserts every step arg stays under the 10,000 limit.

set -euo pipefail

# The pinned Cloud SDK image bundles Python outside its default shell PATH.
# Keep this inside the entrypoint because the build step already uses 100 env entries.
if ! command -v python3 >/dev/null && [[ -x /usr/lib/google-cloud-sdk/platform/bundledpythonunix/bin/python3 ]]; then
  export PATH="/usr/lib/google-cloud-sdk/platform/bundledpythonunix/bin:$PATH"
fi

# Image selection travels together to remain within Cloud Build's env-entry cap.
IFS='|' read -r _SKIP_IMAGE_BUILD _IMAGE_REFERENCE _CLOUD_RUN_TAG _BUILD_POD_IMAGE _SECRET_PREFIX _PHONE_ROLLBACK_SHA _PHONE_ROLLBACK_IMAGE_REFERENCE _PHONE_DEPLOY_PHASE _DARK_EDGE_ROUTE _image_extra <<< "${_IMAGE_SETTINGS:?missing image settings}"
_PHONE_DEPLOY_PHASE="${_PHONE_DEPLOY_PHASE:-standard}"
source scripts/deploy/backend-phone-rollback.sh
if [[ "${_SKIP_IMAGE_BUILD}" != "true" && "${_SKIP_IMAGE_BUILD}" != "false" ]] ||
  [[ "${_BUILD_POD_IMAGE}" != "true" && "${_BUILD_POD_IMAGE}" != "false" ]] ||
  [[ -n "${_image_extra}" ]] || ! phone_deploy_phase_valid "${_PHONE_DEPLOY_PHASE}"; then
  echo "Invalid image settings." >&2; exit 1
fi
validate_phone_rollback_image "${_PHONE_ROLLBACK_SHA}" "${_PHONE_ROLLBACK_IMAGE_REFERENCE}"

source scripts/deploy/commerce-preview-bindings.sh

# Preserve both reviewers' configured secret references within the step env cap.
IFS='|' read -r _REVIEWER_UID_SECRET _REVIEWER_VAULT_PASSPHRASE_SECRET _REVIEWER_COUNTERPART_UID_SECRET _REVIEWER_COUNTERPART_VAULT_PASSPHRASE_SECRET _reviewer_extra <<< "${_REVIEWER_SECRET_SETTINGS:?missing reviewer settings}"
if [[ -n "${_reviewer_extra}" ]]; then
  echo "Invalid reviewer settings." >&2; exit 1
fi

# The Cloud Run capacity knobs are decoded by the bounded capacity helper.
source scripts/deploy/backend-capacity-settings.sh
if [[ -n "$_DARK_EDGE_ROUTE" ]]; then
  [[ "${_DEPLOY_ENV}:${PROJECT_ID}:${_REGION}:${_BACKEND_SERVICE}" == production:hushh-pda:us-central1:consent-protocol &&
     -z "${_SECRET_PREFIX}" && "${_CLOUD_RUN_NO_TRAFFIC}" == true &&
     "${_CLOUD_RUN_TAG}" == "account-deletion-${_GITHUB_RUN_ID}" &&
     "$_DARK_EDGE_ROUTE" =~ ^dark-${_GITHUB_RUN_ID}-[1-9][0-9]*:sandbox-edge-gateway-[a-z0-9-]+$ ]] || {
    echo "Invalid dark production route." >&2
    exit 1
  }
fi
if [[ -n "${_DB_POOL_SETTINGS:-}" ]]; then
  IFS=',' read -r -a _pool_pairs <<<"${_DB_POOL_SETTINGS}"
  for _pair in "${_pool_pairs[@]}"; do
    _key="${_pair%%=*}"; _value="${_pair#*=}"
    case "${_key}" in
      acquire_timeout) _DB_POOL_ACQUIRE_TIMEOUT_SECONDS="${_value}" ;;
      max) _DB_POOL_MAX_SIZE="${_value}" ;;
      min) _DB_POOL_MIN_SIZE="${_value}" ;;
      sa_max_overflow) _DB_SQLALCHEMY_MAX_OVERFLOW="${_value}" ;;
      sa_pool_size) _DB_SQLALCHEMY_POOL_SIZE="${_value}" ;;
      *) echo "_DB_POOL_SETTINGS carries an unknown key: ${_key}" >&2; exit 1 ;;
    esac
  done
  for _required in _DB_POOL_ACQUIRE_TIMEOUT_SECONDS _DB_POOL_MAX_SIZE _DB_POOL_MIN_SIZE _DB_SQLALCHEMY_MAX_OVERFLOW _DB_SQLALCHEMY_POOL_SIZE; do
    if [[ -z "${!_required:-}" ]]; then
      echo "_DB_POOL_SETTINGS is missing ${_required}." >&2; exit 1
    fi
  done
  export _DB_POOL_ACQUIRE_TIMEOUT_SECONDS _DB_POOL_MAX_SIZE _DB_POOL_MIN_SIZE _DB_SQLALCHEMY_MAX_OVERFLOW _DB_SQLALCHEMY_POOL_SIZE
fi
# Keep version-compatible search and rollback controls in one packed entry.
source scripts/deploy/backend-drive-search-settings.sh
source scripts/deploy/backend-model-settings.sh
source scripts/deploy/backend-drive-secret-settings.sh
# Both Drive roles require the scheduler identity packed with the payment switches.
_PKM_ANSWER_REQUESTS_ENABLED=""
_answer_requests_seen=0
_PROTECTED_DOCUMENT_DELIVERY_ENABLED=false
_protected_documents_seen=0
IFS=',' read -r -a _drive_work_pairs <<< "${_DRIVE_WORK_DRAIN_SETTINGS:?missing Drive work-drain settings}"
for _pair in "${_drive_work_pairs[@]}"; do
  [[ "${_pair}" == *=* ]] || { echo "Invalid Drive work-drain settings." >&2; exit 1; }
  _key="${_pair%%=*}"; _value="${_pair#*=}"
  case "${_key}" in
    enabled) _DRIVE_WORK_DRAIN_ENABLED="${_value}" ;;
    project) _DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID="${_value}" ;;
    service_account) _DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL="${_value}" ;;
    audience) _DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE="${_value}" ;;
    payments_enabled) _DRIVE_REQUEST_PAYMENTS_ENABLED="${_value}" ;;
    owner_payouts_enabled) _DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED="${_value}" ;;
    stripe_mode) _STRIPE_MODE="${_value}" ;;
    connect_mode) _STRIPE_CONNECT_MODE="${_value}" ;;
    hashcoins_enabled) _DRIVE_REQUEST_HASHCOINS_ENABLED="${_value}" ;;
    hashcoins_live_enabled) _DRIVE_REQUEST_HASHCOINS_LIVE_ENABLED="${_value}" ;;
    answer_requests)
      [[ "${_answer_requests_seen}" == "0" ]] || { echo "Duplicate answer requests flag." >&2; exit 1; }
      _answer_requests_seen=1
      _PKM_ANSWER_REQUESTS_ENABLED="${_value}" ;;
    protected_documents)
      [[ "${_protected_documents_seen}" == "0" ]] || { echo "Duplicate protected documents flag." >&2; exit 1; }
      _protected_documents_seen=1
      _PROTECTED_DOCUMENT_DELIVERY_ENABLED="${_value}" ;;
    answer_payments) _PKM_ANSWER_PAYMENTS_ENABLED="${_value}" ;;
    answer_composer) _PKM_ANSWER_COMPOSER_ENABLED="${_value}" ;;
    answer_live_provider_reviewed) _PKM_ANSWER_LIVE_PROVIDER_REVIEWED="${_value}" ;;
    answer_stripe_mode) _PKM_ANSWER_STRIPE_MODE="${_value}" ;;
    answer_drain_enabled) _ANSWER_WORK_DRAIN_ENABLED="${_value}" ;;
    answer_drain_audience) _ANSWER_WORK_DRAIN_AUDIENCE="${_value}" ;;
    *) echo "Drive work-drain settings carry an unknown key." >&2; exit 1 ;;
  esac
done
if [[ "${#_drive_work_pairs[@]}" -ne $((16 + _answer_requests_seen + _protected_documents_seen)) ]] ||
  [[ "${_PROTECTED_DOCUMENT_DELIVERY_ENABLED}" != "true" && "${_PROTECTED_DOCUMENT_DELIVERY_ENABLED}" != "false" ]] ||
  [[ "${_DRIVE_WORK_DRAIN_ENABLED:-}" != "true" && "${_DRIVE_WORK_DRAIN_ENABLED:-}" != "false" ]] ||
  [[ "${_DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED:-}" != "true" && "${_DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED:-}" != "false" ]] ||
  [[ "${_DRIVE_REQUEST_PAYMENTS_ENABLED:-}" != "true" && "${_DRIVE_REQUEST_PAYMENTS_ENABLED:-}" != "false" ]]; then
  echo "Drive work-drain settings require all base keys and explicit rollout booleans." >&2; exit 1
fi
_DRIVE_ISSUED_MAINTENANCE_ENABLED="${_DRIVE_ISSUED_MAINTENANCE_ENABLED:-false}"
if [[ "${_DRIVE_ISSUED_MAINTENANCE_ENABLED}" == true ]]; then
  if [[ "${_DRIVE_WORK_DRAIN_ENABLED}" != false || "${DRIVE_WORKER_MODE:-false}" != false ||
        "${DRIVE_WORKER_V1_ONLY:-false}" != false || "${DRIVE_WORKER_REMOVALS_ONLY:-false}" != false ]]; then
    echo "DRIVE_ISSUED_MAINTENANCE_ENABLED requires DRIVE_WORK_DRAIN_ENABLED, DRIVE_WORKER_MODE, DRIVE_WORKER_V1_ONLY and DRIVE_WORKER_REMOVALS_ONLY to be false." >&2
    exit 1
  fi
  if [[ -n "${_DARK_EDGE_ROUTE:-}" || "${_PHONE_DEPLOY_PHASE:-standard}" == cold ||
        "${_CLOUD_RUN_TAG:-}" == *dark* ||
        "${_CLOUD_RUN_TAG:-}" == stage* || "${_CLOUD_RUN_TAG:-}" == staging* ||
        "${HUSHH_TRAFFIC_POSTURE:-}" == stage_dark || "${TRAFFIC_POSTURE:-}" == stage_dark ]]; then
    _DRIVE_ISSUED_MAINTENANCE_ENABLED=false
  elif [[ "${_BACKEND_SERVICE}" != consent-protocol || ! "${_DEPLOY_ENV}" =~ ^(production|uat)$ ||
          "${_RUNTIME_ENVIRONMENT:-${_DEPLOY_ENV}}" != "${_DEPLOY_ENV}" ]]; then
    echo "Drive issued maintenance requires the production or UAT consent-protocol service." >&2
    exit 1
  fi
elif [[ "${_DRIVE_ISSUED_MAINTENANCE_ENABLED}" != false ]]; then
  echo "DRIVE_ISSUED_MAINTENANCE_ENABLED must be true or false." >&2
  exit 1
fi
if [[ -n "${_STRIPE_MODE}" && "${_STRIPE_MODE}" != "test" && "${_STRIPE_MODE}" != "live" ]]; then
  echo "Stripe mode must be test or live." >&2; exit 1
fi
for _required in _DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID _DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL _DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE; do
  if ! declare -p "${_required}" >/dev/null 2>&1; then
    echo "Drive work-drain settings are missing ${_required}." >&2; exit 1
  fi
done
if [[ "${_DRIVE_WORK_DRAIN_ENABLED}" == true || "${_DRIVE_ISSUED_MAINTENANCE_ENABLED}" == true ]]; then
  for _required in _DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID _DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL _DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE; do
    if [[ -z "${!_required}" ]]; then
      echo "Enabled Drive work-drain settings require ${_required}." >&2; exit 1
    fi
  done
fi
# Every added control must be declared; recovery credentials stay bound even when
# new financial admission is disabled.
for _required in _STRIPE_CONNECT_SECRET_KEY_SECRET _STRIPE_CONNECT_TEST_WEBHOOK_SECRET_SECRET _PKM_ANSWER_STRIPE_SECRET_KEY_SECRET _PKM_ANSWER_STRIPE_WEBHOOK_SECRET_SECRET _STRIPE_CONNECT_MODE _DRIVE_REQUEST_HASHCOINS_ENABLED _DRIVE_REQUEST_HASHCOINS_LIVE_ENABLED _PKM_ANSWER_PAYMENTS_ENABLED _PKM_ANSWER_COMPOSER_ENABLED _PKM_ANSWER_LIVE_PROVIDER_REVIEWED _PKM_ANSWER_STRIPE_MODE _ANSWER_WORK_DRAIN_ENABLED _ANSWER_WORK_DRAIN_AUDIENCE; do
  declare -p "${_required}" >/dev/null 2>&1 || { echo "Missing payment settings key." >&2; exit 1; }
done
# Dev's optional bank setup has its own test credential and signed endpoint.
# Fixed local secret names never fall back to UAT or the scope-commerce key.
# Missing secrets keep bank setup unavailable; this does not enable spending.
if [[ "${_DEPLOY_ENV}" == "dev" ]]; then
  _STRIPE_CONNECT_SECRET_KEY_SECRET="${_STRIPE_CONNECT_SECRET_KEY_SECRET:-STRIPE_CONNECT_SECRET_KEY}"
  _STRIPE_CONNECT_TEST_WEBHOOK_SECRET_SECRET="${_STRIPE_CONNECT_TEST_WEBHOOK_SECRET_SECRET:-STRIPE_CONNECT_TEST_WEBHOOK_SECRET}"
  _STRIPE_MODE="${_STRIPE_MODE:-test}"
  _STRIPE_CONNECT_MODE="${_STRIPE_CONNECT_MODE:-test}"
fi
case "${_PKM_ANSWER_REQUESTS_ENABLED:-}" in
  ""|true|false) ;;
  *) echo "_PKM_ANSWER_REQUESTS_ENABLED must be true, false, or empty." >&2; exit 1 ;;
esac
for _required in _DRIVE_REQUEST_HASHCOINS_ENABLED _DRIVE_REQUEST_HASHCOINS_LIVE_ENABLED _PKM_ANSWER_PAYMENTS_ENABLED _PKM_ANSWER_COMPOSER_ENABLED _PKM_ANSWER_LIVE_PROVIDER_REVIEWED _ANSWER_WORK_DRAIN_ENABLED; do
  if [[ "${!_required}" != "true" && "${!_required}" != "false" ]]; then
    echo "Payment settings require explicit rollout booleans." >&2; exit 1
  fi
done
if [[ "${_PKM_ANSWER_STRIPE_MODE}" != "test" && "${_PKM_ANSWER_STRIPE_MODE}" != "live" ]]; then
  echo "Answer Stripe mode must be test or live." >&2; exit 1
fi
source deploy/drive/verify_hashcoin_config.sh "$PROJECT_ID"
# Pack the related application flags to stay below Cloud Build's env cap.
# Validate shape and booleans before any cloud mutation; never evaluate values.
source scripts/deploy/backend-app-surface-settings.sh
# The account-deletion cleanup scheduler identity travels as one packed Cloud
# Build entry (the step is at Cloud Build's 100-entry env cap). Both keys must be
# present, even when empty, so a typo cannot silently drop the OIDC audience.
IFS=',' read -r -a _account_deletion_pairs <<< "${_ACCOUNT_DELETION_CLEANUP_SETTINGS:?missing account-deletion cleanup settings}"
if [[ "${#_account_deletion_pairs[@]}" -ne 2 ]]; then
  echo "Account-deletion cleanup settings must contain two keys." >&2; exit 1
fi
for _pair in "${_account_deletion_pairs[@]}"; do
  [[ "${_pair}" == *=* ]] || { echo "Invalid account-deletion cleanup settings." >&2; exit 1; }
  _key="${_pair%%=*}"; _value="${_pair#*=}"
  case "${_key}" in
    audience) _ACCOUNT_DELETION_CLEANUP_AUDIENCE="${_value}" ;;
    service_account) _ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL="${_value}" ;;
    *) echo "Account-deletion cleanup settings carry an unknown key." >&2; exit 1 ;;
  esac
done
for _required in _ACCOUNT_DELETION_CLEANUP_AUDIENCE _ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL; do
  if ! declare -p "${_required}" >/dev/null 2>&1; then
    echo "Account-deletion cleanup settings are missing ${_required}." >&2; exit 1
  fi
done
# The runtime-IAM preflight -- runtime service-account validity, the cross-project
# managed Vertex profile, and the aiplatform.user / serviceUsageConsumer role
# checks -- runs in the dedicated `verify-runtime-iam` build step BEFORE this one,
# so it is not repeated here. This body only needs the resolved genai project id,
# which the deployed service carries as GENAI_GOOGLE_CLOUD_PROJECT.
# GOOGLE_CLOUD_PROJECT remains the native runtime project for non-model services.
genai_project_id="${_GENAI_PROJECT_ID}"
if [[ -z "${genai_project_id}" ]]; then
  genai_project_id="$(python3 -c 'import json,sys; print(json.load(open("consent-protocol/config/managed-ai-runtime.json"))["environments"][sys.argv[1]]["project"])' "${_DEPLOY_ENV}")"
fi

secrets="APP_SIGNING_KEY=$(commerce_secret_name "${_APP_SIGNING_KEY_SECRET}"):latest,VAULT_DATA_KEY=$(commerce_secret_name "${_VAULT_DATA_KEY_SECRET}"):latest,FIREBASE_ADMIN_CREDENTIALS_JSON=$(commerce_secret_name "${_FIREBASE_ADMIN_CREDENTIALS_SECRET}"):latest,APP_FRONTEND_ORIGIN=$(commerce_secret_name "${_APP_FRONTEND_ORIGIN_SECRET}"):latest,BACKEND_RUNTIME_CONFIG_JSON=$(commerce_secret_name "${_BACKEND_RUNTIME_CONFIG_JSON_SECRET}"):latest,DB_USER=$(commerce_secret_name DB_USER):latest,DB_PASSWORD=$(commerce_secret_name DB_PASSWORD):latest"
if [[ -n "${_PLAID_CLIENT_ID_SECRET}" ]]; then
  secrets="${secrets},PLAID_CLIENT_ID=$(commerce_secret_name "${_PLAID_CLIENT_ID_SECRET}"):latest"
fi
# Bind by deploy identity, even when an older submitter requests PLAID_SECRET.
# The shared Dev/UAT lanes must have their own dedicated sandbox credential.
case "${_DEPLOY_ENV}:${PROJECT_ID}" in
  dev:hushh-pda-dev|uat:hushh-pda-uat)
    if [[ -n "${_PLAID_SECRET_SECRET}" && -z "${commerce_preview_prefix:-}" ]]; then
      secrets="${secrets},PLAID_SANDBOX_SECRET=PLAID_SANDBOX_SECRET:latest"
    else
      append_optional_secret PLAID_SANDBOX_SECRET PLAID_SANDBOX_SECRET
    fi
    ;;
  production:hushh-pda)
    if [[ -n "${_PLAID_SECRET_SECRET}" ]]; then
      secrets="${secrets},PLAID_SECRET=$(commerce_secret_name "${_PLAID_SECRET_SECRET}"):latest"
    fi
    append_optional_secret PLAID_SANDBOX_SECRET PLAID_SANDBOX_SECRET
    append_optional_secret PLAID_PRODUCTION_SECRET PLAID_PRODUCTION_SECRET
    ;;
esac
if [[ -n "${_PLAID_ACCESS_TOKEN_KEY_SECRET}" ]]; then
  secrets="${secrets},PLAID_ACCESS_TOKEN_KEY=$(commerce_secret_name "${_PLAID_ACCESS_TOKEN_KEY_SECRET}"):latest"
fi
append_optional_secret "${_FINNHUB_API_KEY_SECRET}" "FINNHUB_API_KEY"
append_optional_secret "${_PMP_API_KEY_SECRET}" "PMP_API_KEY"
append_optional_secret "${_NEWSAPI_KEY_SECRET}" "NEWSAPI_KEY"
# Bind the qualified ciphertext pilot only on the new dev and UAT revisions.
# Changing canonical :latest before rollout could enable an older one-shot
# writer. Production stays off until UAT acceptance. The secrets are optional:
# an environment without them deploys exactly as before.
if [[ "${_DEPLOY_ENV}" == "dev" || "${_DEPLOY_ENV}" == "uat" || "${_DEPLOY_ENV}" == "production" ]]; then
  append_optional_secret "HUSSH_SHARED_FILES_ENABLED" "HUSSH_SHARED_FILES_ENABLED"
  append_optional_secret "HUSSH_SHARED_FILES_BUCKET" "HUSSH_SHARED_FILES_BUCKET"
  append_optional_secret "HUSSH_SHARED_CIPHER_BUCKET" "HUSSH_SHARED_CIPHER_BUCKET"
  append_optional_secret "HUSSH_SHARED_CIPHER_BUCKET_IDENTITY" "HUSSH_SHARED_CIPHER_BUCKET_IDENTITY"
  append_optional_secret "HUSSH_UNIFIED_SHARED_CIPHER_ENABLED" "HUSSH_UNIFIED_SHARED_CIPHER_ENABLED"
  append_optional_secret "HUSSH_LIVE_FILE_GRANTS_ENABLED" "HUSSH_LIVE_FILE_GRANTS_ENABLED"
fi
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${_EXTERNAL_CONNECTOR_CREDENTIAL_KEY_SECRET}" ]]; then
  _EXTERNAL_CONNECTOR_CREDENTIAL_KEY_SECRET="EXTERNAL_CONNECTOR_CREDENTIAL_KEY"
fi
append_optional_secret "${_GMAIL_OAUTH_CLIENT_ID_SECRET}" "GMAIL_OAUTH_CLIENT_ID"
append_optional_secret "${_GMAIL_OAUTH_CLIENT_SECRET_SECRET}" "GMAIL_OAUTH_CLIENT_SECRET"
append_optional_secret "${_GMAIL_OAUTH_REDIRECT_URI_SECRET}" "GMAIL_OAUTH_REDIRECT_URI"
append_optional_secret "${_GMAIL_OAUTH_TOKEN_KEY_SECRET}" "GMAIL_OAUTH_TOKEN_KEY"
append_optional_secret "${_GOOGLE_OAUTH_CLIENT_ID_SECRET}" "GOOGLE_OAUTH_CLIENT_ID"
append_optional_secret "${_GOOGLE_OAUTH_CLIENT_SECRET_SECRET}" "GOOGLE_OAUTH_CLIENT_SECRET"
append_optional_secret "${_GOOGLE_OAUTH_REDIRECT_URI_SECRET}" "GOOGLE_OAUTH_REDIRECT_URI"
append_optional_secret "${_GOOGLE_OAUTH_TOKEN_KEY_SECRET}" "GOOGLE_OAUTH_TOKEN_KEY"
append_optional_secret "${_GOOGLE_DRIVE_OAUTH_CLIENT_ID_SECRET}" "GOOGLE_DRIVE_OAUTH_CLIENT_ID"
append_optional_secret "${_GOOGLE_DRIVE_OAUTH_CLIENT_SECRET_SECRET}" "GOOGLE_DRIVE_OAUTH_CLIENT_SECRET"
# Names are derived from reviewed curated connector manifests by the workflow.
# Refuse malformed substitutions before constructing runtime secret bindings.

for s in $(echo "${_CURATED_CONNECTOR_SECRETS}" | tr '+' ' '); do
  if [[ ! "$s" =~ ^[A-Z][A-Z0-9_]{1,127}$ ]]; then
    echo "Invalid curated connector secret name." >&2; exit 1
  fi
  if [[ "${_DEPLOY_ENV}" != uat ]]; then
    append_optional_secret "$s" "$s"
  fi
done
append_optional_secret "${_GOOGLE_DRIVE_PICKER_API_KEY_SECRET}" "GOOGLE_DRIVE_PICKER_API_KEY"
append_optional_secret "${_EXTERNAL_CONNECTOR_CREDENTIAL_KEY_SECRET}" "EXTERNAL_CONNECTOR_CREDENTIAL_KEY"
append_optional_secret "${_DRIVE_DOCUMENT_KEY_V1_SECRET}" "DRIVE_DOCUMENT_KEY_V1"
append_optional_secret "${_DRIVE_SHARING_KEY_V1_SECRET}" "DRIVE_SHARING_KEY_V1"
# UAT gates ride in the deployed commit (Cloud Build has no spare substitution); enabled needs the sealing key.
calendar_followups_gate="" calendar_followup_drain_gate=""
# Production has no approved follow-up scheduler. Dark and live both stay off.
if [[ "${_DEPLOY_ENV}" == "production" && "$PROJECT_ID" == "hushh-pda" ]]; then
  calendar_followups_gate="false"
  calendar_followup_drain_gate="false"
elif [[ "${_DEPLOY_ENV}" == "uat" && "$PROJECT_ID" == "hushh-pda-uat" && -f deploy/uat-surface-gates.txt ]]; then
  gates="$(python3 deploy/calendar/verify_followup_release.py read-gates deploy/uat-surface-gates.txt --project "$PROJECT_ID")" || exit 1
  read -r calendar_followups_gate calendar_followup_drain_gate <<< "${gates}"
fi
[[ "${calendar_followups_gate}" != "true" ]] || secrets="${secrets},CALENDAR_EMAIL_FOLLOWUP_KEY=CALENDAR_EMAIL_FOLLOWUP_KEY:latest"
# Omnichannel proactive push gates ride in the deployed commit (Cloud Build has no spare substitution, #11810).
# A standard production primary also requires observed serving traffic at runtime.
one_proactive_push_enabled="" one_proactive_daily_slots="" one_proactive_min_spacing_minutes=""
one_proactive_collapse_tray="" one_proactive_quiet_hours="" one_feed_attention_push_enabled=""
hushh_schedule_run_notifications_enabled="" one_background_push_disabled=""
one_push_scheduler_sa="" one_push_scheduler_audience=""
if [[ "${_DEPLOY_ENV}" =~ ^(dev|uat|production)$ && -z "${commerce_preview_prefix:-}" && -f deploy/notifications/proactive-push-gates.json && -f deploy/notifications/read_proactive_push_gates.py ]]; then
  proactive_push_gates="$(python3 deploy/notifications/read_proactive_push_gates.py deploy/notifications/proactive-push-gates.json --env "${_DEPLOY_ENV}")" || exit 1
  read -r one_proactive_push_enabled one_proactive_daily_slots one_proactive_min_spacing_minutes one_proactive_collapse_tray one_proactive_quiet_hours one_feed_attention_push_enabled hushh_schedule_run_notifications_enabled <<< "${proactive_push_gates}"
fi
# No-traffic is a deployment step, not a durable notification policy.
# Cloud Build supplies the backend dark route in _IMAGE_SETTINGS. The
# frontend-only posture substitution is not an input to the Hub deployer.
if [[ -n "${_DARK_EDGE_ROUTE:-}" || "${_CLOUD_RUN_TAG:-}" == *dark* ||
      "${_CLOUD_RUN_TAG:-}" == stage || "${HUSHH_TRAFFIC_POSTURE:-live}" != live ||
      "${_PHONE_DEPLOY_PHASE:-standard}" != standard || "${_CLOUD_RUN_TAG:-}" == *rollback* ||
      ( "$_DEPLOY_ENV" == production && ( "${_DEPLOY_SOURCE:-}" != deploy-production ||
        -z "${proactive_push_gates:-}" || "${_CLOUD_RUN_TAG:-}" != "account-deletion-${_GITHUB_RUN_ID:-}" ) ) ]]; then
  one_background_push_disabled="true"
  one_proactive_push_enabled="false"
  one_feed_attention_push_enabled="false"
  hushh_schedule_run_notifications_enabled="false"
elif [[ "$_DEPLOY_ENV" == production ]]; then
  one_background_push_disabled="false"
fi
# BEGIN DEV OMNICHANNEL PUSH SCHEDULER AUDIENCE
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" && -z "${one_background_push_disabled}" ]]; then
  one_push_scheduler_sa="one-push-lifecycle-sched@${PROJECT_ID}.iam.gserviceaccount.com"
  one_push_scheduler_audience="${_CONSENT_API_PUBLIC_ORIGIN:-}"
  if [[ -z "${one_push_scheduler_audience}" ]]; then
    one_push_scheduler_audience="$(gcloud run services describe "${_BACKEND_SERVICE}" \
      --region="${_REGION}" --project="${PROJECT_ID}" --format='value(status.url)' 2>/dev/null || true)"
  fi
  one_push_scheduler_audience="${one_push_scheduler_audience%/}"
  if [[ -z "${one_push_scheduler_audience}" || ! "${one_push_scheduler_audience}" =~ ^https://[A-Za-z0-9._-]+(:[0-9]+)?$ ]]; then
    echo "Shared Dev omnichannel push scheduler requires a valid https:// ONE_PUSH_LIFECYCLE_SCHEDULER_AUDIENCE." >&2
    exit 1
  fi
fi
# END DEV OMNICHANNEL PUSH SCHEDULER AUDIENCE
# One adoption uses release-pinned UAT settings and stays off without the opt-in file.
metrics_uat_adoption=""
if [[ "${_DEPLOY_ENV}" == "uat" && "$PROJECT_ID" == "hushh-pda-uat" &&
      "${_BACKEND_SERVICE}" == "consent-protocol" && -z "${_SECRET_PREFIX}" &&
      -f deploy/metrics-uat-secret-versions.txt ]]; then
  metrics_versions="$(< deploy/metrics-uat-secret-versions.txt)"
  metrics_versions_pattern='^([1-9][0-9]*) ([1-9][0-9]*) ([1-9][0-9]*)$'
  if [[ ! "$metrics_versions" =~ $metrics_versions_pattern ]]; then
    echo "One UAT adoption requires three positive Secret Manager version numbers." >&2
    exit 1
  fi
  secrets="${secrets},ONE_METRICS_ADOPTION_SECRET=ONE_METRICS_UAT_ADOPTION_SECRET:${BASH_REMATCH[1]}"
  secrets="${secrets},ONE_METRICS_ADOPTION_BINDING_JSON=ONE_METRICS_UAT_ADOPTION_BINDING_JSON:${BASH_REMATCH[2]}"
  secrets="${secrets},ONE_METRICS_REPORTING_POLICY_JSON=ONE_METRICS_UAT_REPORTING_POLICY_JSON:${BASH_REMATCH[3]}"
  metrics_uat_adoption="true"
fi
# Production reuses the canonical PLG population policy and pins its own signing and binding.
metrics_prod_adoption=""
if [[ "${_DEPLOY_ENV}" == "production" && "$PROJECT_ID" == "hushh-pda" &&
      "${_BACKEND_SERVICE}" == "consent-protocol" && -z "${_SECRET_PREFIX}" &&
      -f deploy/metrics-production-secret-versions.txt ]]; then
  metrics_versions="$(< deploy/metrics-production-secret-versions.txt)"
  metrics_versions_pattern='^([1-9][0-9]*) ([1-9][0-9]*)$'
  if [[ ! "$metrics_versions" =~ $metrics_versions_pattern ]]; then
    echo "One Production adoption requires two positive Secret Manager version numbers." >&2
    exit 1
  fi
  secrets="${secrets},ONE_METRICS_ADOPTION_SECRET=ONE_METRICS_ADOPTION_SECRET:${BASH_REMATCH[1]}"
  secrets="${secrets},ONE_METRICS_ADOPTION_BINDING_JSON=ONE_METRICS_ADOPTION_BINDING_JSON:${BASH_REMATCH[2]}"
  metrics_prod_adoption="true"
fi
# Disabling new paid requests must not strand existing Checkout/refund work.
# Bind configured secrets in either mode; enabled rollout requires both.
if [[ "${_DRIVE_REQUEST_PAYMENTS_ENABLED}" == "true" || "${_DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED}" == "true" ||
      "${_DRIVE_ISSUED_MAINTENANCE_ENABLED}" == true ]]; then
  for required_secret in "${_STRIPE_SECRET_KEY_SECRET}" "${_STRIPE_WEBHOOK_SECRET_SECRET}"; do
    if [[ -z "${required_secret}" ]] || ! gcloud secrets describe "${required_secret}" --project="$PROJECT_ID" >/dev/null 2>&1; then
      echo "Enabled Drive request payments require both Stripe secrets." >&2
      exit 1
    fi
  done
fi
if [[ "${_DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED}" == "true" ]]; then
  if [[ -z "${_STRIPE_CONNECT_WEBHOOK_SECRET_SECRET}" ]] || ! gcloud secrets describe "${_STRIPE_CONNECT_WEBHOOK_SECRET_SECRET}" --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "Document owner payouts require the Stripe Connect webhook secret." >&2
    exit 1
  fi
fi
source "$(dirname "${BASH_SOURCE[0]}")/scope-commerce-secrets.sh"
append_payment_provider_secrets
append_optional_secret "${_STRIPE_CONNECT_SECRET_KEY_SECRET}" "STRIPE_CONNECT_SECRET_KEY"
append_optional_secret "${_STRIPE_CONNECT_TEST_WEBHOOK_SECRET_SECRET}" "STRIPE_CONNECT_TEST_WEBHOOK_SECRET"
append_optional_secret "${_PKM_ANSWER_STRIPE_SECRET_KEY_SECRET}" "PKM_ANSWER_STRIPE_SECRET_KEY"
append_optional_secret "${_PKM_ANSWER_STRIPE_WEBHOOK_SECRET_SECRET}" "PKM_ANSWER_STRIPE_WEBHOOK_SECRET"
append_optional_secret "${_PKM_ANSWER_STRIPE_TEST_SECRET_KEY_SECRET}" "PKM_ANSWER_STRIPE_TEST_SECRET_KEY"
append_optional_secret "${_PKM_ANSWER_STRIPE_TEST_WEBHOOK_SECRET_SECRET}" "PKM_ANSWER_STRIPE_TEST_WEBHOOK_SECRET"
append_optional_secret "${_PKM_ANSWER_STRIPE_LIVE_SECRET_KEY_SECRET}" "PKM_ANSWER_STRIPE_LIVE_SECRET_KEY"
append_optional_secret "${_PKM_ANSWER_STRIPE_LIVE_WEBHOOK_SECRET_SECRET}" "PKM_ANSWER_STRIPE_LIVE_WEBHOOK_SECRET"
append_optional_secret "${_OPENAI_API_KEY_SECRET}" "OPENAI_API_KEY"
append_optional_secret "${_GOOGLE_MAPS_API_KEY_SECRET}" "GOOGLE_MAPS_API_KEY"
# Literal secret names, not substitutions -- these two are named identically in
# Secret Manager and in the runtime, so main wires them without a substitution.
append_optional_secret ADVISORS_API_KEY ADVISORS_API_KEY
append_optional_secret INSURANCE_AGENTS_API_KEY INSURANCE_AGENTS_API_KEY
source deploy/email-auth/bind_secrets.sh "${_DEPLOY_ENV}"
source deploy/plg/bind_secrets.sh "${_DEPLOY_ENV}" "$PROJECT_ID"
append_optional_secret NWS_NEARBY_API_KEY NWS_NEARBY_API_KEY
append_optional_secret NWS_NEARBY_V4_API_KEY NWS_NEARBY_V4_API_KEY
append_optional_secret NWS_NEARBY_V4_ACTOR_HMAC_KEY NWS_NEARBY_V4_ACTOR_HMAC_KEY
append_optional_secret OMNIGATEWAY_CLIENT_ID OMNIGATEWAY_CLIENT_ID
append_optional_secret OMNIGATEWAY_CLIENT_SECRET OMNIGATEWAY_CLIENT_SECRET
if [[ ! "${_DEPLOY_ENV}" =~ ^(dev|uat|production)$ ]]; then
  append_optional_secret OMNIGATEWAY_EXT_CRM_CLIENT_ID OMNIGATEWAY_EXT_CRM_CLIENT_ID
  append_optional_secret OMNIGATEWAY_EXT_CRM_CLIENT_SECRET OMNIGATEWAY_EXT_CRM_CLIENT_SECRET
fi
append_optional_secret "${_HUSHH_DEVELOPER_TOKEN_SECRET}" "HUSHH_DEVELOPER_TOKEN"
append_optional_secret "${_DIRECT_MESSAGE_ENCRYPTION_KEY_V1_SECRET}" "DIRECT_MESSAGE_ENCRYPTION_KEY_V1"
append_optional_secret "${_HUSHH_TECH_LAUNCH_PEPPER_SECRET}" "HUSSH_TECH_LAUNCH_PEPPER"
append_optional_secret "${_RATE_LIMIT_STORAGE_URI_SECRET}" "RATE_LIMIT_STORAGE_URI"
# Both production postures and the fallback submitter share the same window.
if [[ "${_DEPLOY_ENV}:${PROJECT_ID}" == uat:hushh-pda-uat ]]; then
  append_optional_secret "${_HUSHH_UAT_PHONE_TEST_NUMBERS_SECRET}" "HUSHH_UAT_PHONE_TEST_NUMBERS"
  append_optional_secret "${_HUSHH_UAT_PHONE_TEST_CODE_SECRET}" "HUSHH_UAT_PHONE_TEST_CODE"
  append_optional_secret "${_HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET_SECRET}" "HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET"
fi
if [[ "${_DEPLOY_ENV}:${PROJECT_ID}" == production:hushh-pda &&
      "${_HUSHH_PROD_PHONE_TEST_ENABLED}" == true &&
      -f deploy/production-phone-test-window.txt &&
      "$(<deploy/production-phone-test-window.txt)" == open ]]; then
  append_optional_secret "${_HUSHH_PROD_PHONE_TEST_NUMBERS_SECRET}" "HUSHH_PROD_PHONE_TEST_NUMBERS"
  append_optional_secret "${_HUSHH_PROD_PHONE_TEST_CODE_SECRET}" "HUSHH_PROD_PHONE_TEST_CODE"
  append_optional_secret "${_HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET_SECRET}" "HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET"
else
  _HUSHH_PROD_PHONE_TEST_ENABLED=false
fi
append_optional_secret "HUSHH_REVIEWER_ONBOARDING_ALLOWLIST_JSON" "HUSHH_REVIEWER_ONBOARDING_ALLOWLIST_JSON"
append_optional_secret "${_REVIEWER_UID_SECRET}" "REVIEWER_UID"
append_optional_secret "${_REVIEWER_VAULT_PASSPHRASE_SECRET}" "REVIEWER_VAULT_PASSPHRASE"
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  # Temporary owner-bound reviewer phone transport. No UAT/production binding;
  # absent or expired configuration fails closed in the application.
  append_optional_secret HUSHH_DEV_REVIEWER_PHONE_TEST_CONFIG_JSON HUSHH_DEV_REVIEWER_PHONE_TEST_CONFIG_JSON
  append_optional_secret HUSHH_DEV_PHONE_TEST_CODE HUSHH_DEV_PHONE_TEST_CODE
  append_optional_secret HUSHH_DEV_PHONE_TEST_CHALLENGE_SECRET HUSHH_DEV_PHONE_TEST_CHALLENGE_SECRET
  _REVIEWER_COUNTERPART_UID_SECRET="${_REVIEWER_COUNTERPART_UID_SECRET:-REVIEWER_COUNTERPART_UID}"
  _REVIEWER_COUNTERPART_VAULT_PASSPHRASE_SECRET="${_REVIEWER_COUNTERPART_VAULT_PASSPHRASE_SECRET:-REVIEWER_COUNTERPART_VAULT_PASSPHRASE}"
fi
append_optional_secret "${_REVIEWER_COUNTERPART_UID_SECRET}" "REVIEWER_COUNTERPART_UID"
append_optional_secret "${_REVIEWER_COUNTERPART_VAULT_PASSPHRASE_SECRET}" "REVIEWER_COUNTERPART_VAULT_PASSPHRASE"
append_optional_secret "${_RIA_INTELLIGENCE_VERIFY_BASE_URL_SECRET}" "RIA_INTELLIGENCE_VERIFY_BASE_URL"
append_optional_secret "${_RIA_IDENTITY_BASE_URL_SECRET}" "RIA_IDENTITY_BASE_URL"
append_optional_secret "${_RIA_IDENTITY_API_KEY_SECRET}" "RIA_IDENTITY_API_KEY"
append_optional_secret "${_RIA_CLAIM_TEST_NUMBERS_SECRET}" "RIA_CLAIM_TEST_NUMBERS"
append_optional_secret "${_RIA_CLAIM_TEST_CODE_SECRET}" "RIA_CLAIM_TEST_CODE"
append_optional_secret "${_WALLET_PASS_CERT_PEM_SECRET}" "WALLET_PASS_CERT_PEM"
append_optional_secret "${_WALLET_PASS_KEY_PEM_SECRET}" "WALLET_PASS_KEY_PEM"
append_optional_secret "${_WALLET_PASS_WWDR_PEM_SECRET}" "WALLET_PASS_WWDR_PEM"
append_optional_secret "${_INTELLIGENCE_API_BASE_URL_SECRET}" "INTELLIGENCE_API_BASE_URL"
append_optional_secret "${_INTELLIGENCE_API_KEY_SECRET}" "INTELLIGENCE_API_KEY"
_SUPPORT_EMAIL_DELEGATED_USER_SECRET=""
_SUPPORT_EMAIL_FROM_SECRET=""
_SUPPORT_EMAIL_MODE_SECRET=""
_SUPPORT_EMAIL_TEST_TO_SECRET=""
IFS=',' read -r -a _support_email_pairs <<< "${_SUPPORT_EMAIL_SETTINGS:?missing support email settings}"
for _pair in "${_support_email_pairs[@]}"; do
  [[ "${_pair}" == *=* ]] || { echo "Invalid support email settings." >&2; exit 1; }
  _key="${_pair%%=*}"; _value="${_pair#*=}"
  case "${_key}" in
    delegated) _SUPPORT_EMAIL_DELEGATED_USER_SECRET="${_value}" ;;
    from) _SUPPORT_EMAIL_FROM_SECRET="${_value}" ;;
    mode) _SUPPORT_EMAIL_MODE_SECRET="${_value}" ;;
    test_to) _SUPPORT_EMAIL_TEST_TO_SECRET="${_value}" ;;
    *) echo "Support email settings carry an unknown key: ${_key}" >&2; exit 1 ;;
  esac
done
append_optional_secret "${_SUPPORT_EMAIL_TEST_TO_SECRET}" "SUPPORT_EMAIL_TEST_TO"
append_optional_secret "${_SUPPORT_EMAIL_MODE_SECRET}" "SUPPORT_EMAIL_MODE"
append_optional_secret "${_SUPPORT_EMAIL_DELEGATED_USER_SECRET}" "SUPPORT_EMAIL_DELEGATED_USER"
append_optional_secret "${_SUPPORT_EMAIL_FROM_SECRET}" "SUPPORT_EMAIL_FROM"
if [[ -z "${commerce_preview_prefix:-}" ]]; then
  append_optional_secret SUPPORT_EMAIL_TO SUPPORT_EMAIL_TO
fi
append_optional_secret "${_GOOGLE_SERVICE_ACCOUNT_EMAIL_SECRET}" "GOOGLE_SERVICE_ACCOUNT_EMAIL"
append_optional_secret "${_GOOGLE_PRIVATE_KEY_SECRET}" "GOOGLE_PRIVATE_KEY"
append_optional_secret "${_RIA_CLAIM_TEST_EMAILS_SECRET}" "RIA_CLAIM_TEST_EMAILS"
append_optional_secret "${_WALLET_API_KEY_SECRET}" "WALLET_API_KEY"

# Runtime identity normally comes from _RUNTIME_ENVIRONMENT, falling back to the
# deploy lane.
runtime_environment="${_RUNTIME_ENVIRONMENT}"
if [[ -z "${runtime_environment}" ]]; then
  runtime_environment="${_DEPLOY_ENV}"
fi

# DEV REPORTS ITS OWN NAME.
#
# deploy-dev.yml used to pass _RUNTIME_ENVIRONMENT=uat so dev's behaviour gates would
# "replicate UAT exactly". The cost was a runtime name that read `uat` on a dev box
# AND `uat` on real UAT, so no code could tell them apart -- which is why
# `dev_simulation_guard` had to read the deploy lane instead, and why dev silently
# resolved UAT's phone-test allowlist and code as though they were its own.
#
# `dev` is the correct value, not `development`: `runtime_providers/factory.py`
# keys `_HOSTED_ENVIRONMENTS` on {"dev","uat","staging","production","prod"}, and
# that set gates the assertions that a hosted runtime must use Vertex ADC and must
# have GOOGLE_CLOUD_PROJECT. `dev` keeps those guards; `development` is absent from
# the set and would quietly relax them.
#
# This override lives HERE as well as in deploy-dev.yml, on purpose. The deploy
# workflow definition always runs from `main`, so the substitution change only takes
# effect once it lands there; this script ships from the deployed SHA, so it is what
# makes a BRANCH deploy report `dev` in the meantime. Keeping both means the two can
# never disagree, and removing this one would silently re-skew branch deploys.
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  runtime_environment="dev"
fi

require_non_negative_int() {
  local name="$1"
  local value="$2"
  if ! [[ "${value}" =~ ^[0-9]+$ ]]; then
    echo "${name} must be a non-negative integer, got '${value}'." >&2
    exit 1
  fi
}
require_positive_int() {
  local name="$1"
  local value="$2"
  require_non_negative_int "${name}" "${value}"
  if [[ "${value}" -lt 1 ]]; then
    echo "${name} must be at least 1, got '${value}'." >&2
    exit 1
  fi
}
require_non_negative_int "_DB_POOL_MIN_SIZE" "${_DB_POOL_MIN_SIZE}"
require_positive_int "_DB_POOL_MAX_SIZE" "${_DB_POOL_MAX_SIZE}"
require_positive_int "_DB_SQLALCHEMY_POOL_SIZE" "${_DB_SQLALCHEMY_POOL_SIZE}"
require_non_negative_int "_DB_SQLALCHEMY_MAX_OVERFLOW" "${_DB_SQLALCHEMY_MAX_OVERFLOW}"
require_non_negative_int "_CLOUD_RUN_MIN_INSTANCES" "${_CLOUD_RUN_MIN_INSTANCES}"
require_positive_int "_CLOUD_RUN_MAX_INSTANCES" "${_CLOUD_RUN_MAX_INSTANCES}"
if [[ "${_DB_POOL_MAX_SIZE}" -lt "${_DB_POOL_MIN_SIZE}" ]]; then
  echo "_DB_POOL_MAX_SIZE must be greater than or equal to _DB_POOL_MIN_SIZE." >&2
  exit 1
fi
if [[ "${_CLOUD_RUN_MAX_INSTANCES}" -lt "${_CLOUD_RUN_MIN_INSTANCES}" ]]; then
  echo "_CLOUD_RUN_MAX_INSTANCES must be greater than or equal to _CLOUD_RUN_MIN_INSTANCES." >&2
  exit 1
fi

if [[ -n "${commerce_preview_prefix}" ]]; then
  runtime_environment="uat"
fi

# The rollback reader always retains the public posture. Only the isolated
# candidate below receives the mixed-writer restrictions.
env_vars=(
  "HUSHH_TRAFFIC_POSTURE=live"
  "DRIVE_REQUEST_SEMANTIC_SEARCH_ENABLED=${_DRIVE_REQUEST_SEMANTIC_SEARCH_ENABLED}"
  "DRIVE_REQUEST_SEMANTIC_MODEL_PROVIDER=${_DRIVE_REQUEST_SEMANTIC_MODEL_PROVIDER}"
  "DRIVE_REQUEST_ACTIVITY_UNION_ENABLED=${_DRIVE_REQUEST_ACTIVITY_UNION_ENABLED}"
  "DRIVE_REQUEST_ACTIVITY_UNION_PAUSED=${_DRIVE_REQUEST_ACTIVITY_UNION_PAUSED}"
  "ENVIRONMENT=${runtime_environment}"
  "HUSHH_DEPLOY_ENV=${_DEPLOY_ENV}"
  "HUSHH_DEPLOY_SOURCE=${_DEPLOY_SOURCE}"
  "HUSHH_DEPLOY_SHA=${_DEPLOY_SHA}"
  "HUSHH_DEPLOY_RUN_ID=${_GITHUB_RUN_ID}"
  "HUSHH_GENAI_AUTH_MODE=vertex_adc"
  "GOOGLE_GENAI_USE_VERTEXAI=true"
  "GOOGLE_CLOUD_PROJECT=${PROJECT_ID}"
  "GENAI_GOOGLE_CLOUD_PROJECT=${genai_project_id}"
  "GOOGLE_CLOUD_LOCATION=global"
  "HUSHH_VERTEX_LOCATIONS=global"
  "CONSENT_API_PUBLIC_ORIGIN=${_CONSENT_API_PUBLIC_ORIGIN}"
  "DB_POOL_MIN_SIZE=${_DB_POOL_MIN_SIZE}"
  "DB_POOL_MAX_SIZE=${_DB_POOL_MAX_SIZE}"
  "DB_SQLALCHEMY_POOL_SIZE=${_DB_SQLALCHEMY_POOL_SIZE}"
  "DB_SQLALCHEMY_MAX_OVERFLOW=${_DB_SQLALCHEMY_MAX_OVERFLOW}"
  "DB_POOL_ACQUIRE_TIMEOUT_SECONDS=${_DB_POOL_ACQUIRE_TIMEOUT_SECONDS}"
  "RIA_INTELLIGENCE_CRD_SCRAPER_TIMEOUT_SECONDS=${_RIA_INTELLIGENCE_CRD_SCRAPER_TIMEOUT_SECONDS}"
  "RIA_ONBOARDING_PROVIDER_TIMEOUT_SECONDS=${_RIA_ONBOARDING_PROVIDER_TIMEOUT_SECONDS}"
)
if [[ "${_DEPLOY_ENV}" == "uat" ]]; then
  # Preserve the image default as revision evidence for cross-release recovery.
  python3 scripts/ops/managed_ai_config.py --environment uat --format validate >/dev/null
  managed_provider="$(python3 scripts/ops/managed_ai_config.py --environment uat --format provider)"
fi
configure_backend_process_bounds
env_vars+=("WEB_CONCURRENCY=${worker_count}")
append_optional_env() {
  local env_name="$1"
  local env_value="$2"
  if [[ -n "${env_value}" ]]; then
    env_vars+=("${env_name}=${env_value}")
  fi
}
append_optional_env "ACCOUNT_DELETION_CLEANUP_AUDIENCE" "${_ACCOUNT_DELETION_CLEANUP_AUDIENCE}"
append_optional_env "ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL" "${_ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL}"
append_optional_env "ONE_EMAIL_ADDRESS" "${_ONE_EMAIL_ADDRESS}"
# Pin intake on this immutable revision; mutable runtime JSON cannot prove OFF.
append_optional_env "PROTECTED_DOCUMENT_DELIVERY_ENABLED" "${_PROTECTED_DOCUMENT_DELIVERY_ENABLED}"
append_optional_env "DRIVE_WORK_DRAIN_ENABLED" "${_DRIVE_WORK_DRAIN_ENABLED}"
append_optional_env "DRIVE_ISSUED_MAINTENANCE_ENABLED" "${_DRIVE_ISSUED_MAINTENANCE_ENABLED}"
if [[ "${_DRIVE_ISSUED_MAINTENANCE_ENABLED}" == true ]]; then
  env_vars+=("DRIVE_WORKER_MODE=false" "DRIVE_WORKER_V1_ONLY=false" "DRIVE_WORKER_REMOVALS_ONLY=false")
fi
append_optional_env "DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED" "${_DRIVE_REQUEST_OWNER_PAYOUTS_ENABLED}"
append_optional_env "STRIPE_MODE" "${_STRIPE_MODE}"
append_optional_env "STRIPE_CONNECT_MODE" "${_STRIPE_CONNECT_MODE}"
append_optional_env "DRIVE_REQUEST_HASHCOINS_ENABLED" "${_DRIVE_REQUEST_HASHCOINS_ENABLED}"
append_optional_env "DRIVE_REQUEST_HASHCOINS_LIVE_ENABLED" "${_DRIVE_REQUEST_HASHCOINS_LIVE_ENABLED}"
append_optional_env "PKM_ANSWER_REQUESTS_ENABLED" "${_PKM_ANSWER_REQUESTS_ENABLED:-}"
append_optional_env "PKM_ANSWER_PAYMENTS_ENABLED" "${_PKM_ANSWER_PAYMENTS_ENABLED}"
append_optional_env "PKM_ANSWER_COMPOSER_ENABLED" "${_PKM_ANSWER_COMPOSER_ENABLED}"
append_optional_env "PKM_ANSWER_LIVE_PROVIDER_REVIEWED" "${_PKM_ANSWER_LIVE_PROVIDER_REVIEWED}"
append_optional_env "PKM_ANSWER_STRIPE_MODE" "${_PKM_ANSWER_STRIPE_MODE}"
append_optional_env "ANSWER_WORK_DRAIN_ENABLED" "${_ANSWER_WORK_DRAIN_ENABLED}"
append_optional_env "ANSWER_WORK_DRAIN_AUDIENCE" "${_ANSWER_WORK_DRAIN_AUDIENCE}"
append_optional_env "DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID" "${_DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID}"
append_optional_env "DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL" "${_DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL}"
append_optional_env "DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE" "${_DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE}"
append_optional_env "DRIVE_REQUEST_PAYMENTS_ENABLED" "${_DRIVE_REQUEST_PAYMENTS_ENABLED}"
if [[ "${_DEPLOY_ENV}" == dev || "${PROJECT_ID}" == hushh-pda-dev ]]; then
  append_optional_env "PLAID_ENV" sandbox
elif [[ "${_DEPLOY_ENV}" == uat ]]; then
  append_optional_env "PLAID_ENV" sandbox
elif [[ "${_DEPLOY_ENV}" == production && "${PROJECT_ID}" == hushh-pda ]]; then
  append_optional_env "PLAID_ENV" production
fi
# Ported from main (2026-09): the Gmail personal-information-request monitor's scheduler identity.
append_optional_env "GMAIL_PERSONAL_INFORMATION_REQUEST_MONITOR_AUTH_ENABLED" "${_GMAIL_PERSONAL_INFORMATION_REQUEST_MONITOR_AUTH_ENABLED}"
append_optional_env "GMAIL_PERSONAL_INFORMATION_REQUEST_MONITOR_AUDIENCE" "${_GMAIL_PERSONAL_INFORMATION_REQUEST_MONITOR_AUDIENCE}"
append_optional_env "GMAIL_PERSONAL_INFORMATION_REQUEST_MONITOR_SERVICE_ACCOUNT_EMAIL" "${_GMAIL_PERSONAL_INFORMATION_REQUEST_MONITOR_SERVICE_ACCOUNT_EMAIL}"
append_optional_env "ONE_WALLET_CARD_ENABLED" "${_ONE_WALLET_CARD_ENABLED}"
append_optional_env "WALLET_CARD_ACCESS_ENABLED" "${_WALLET_CARD_ACCESS_ENABLED}"
append_optional_env "WALLET_PASS_PROVIDER" "${_WALLET_PASS_PROVIDER}"
# Never propagate the local reviewer overlay to a hosted revision.
append_optional_env "AUTH_PHONE_RECOVERY_ENABLED" "${_AUTH_PHONE_RECOVERY_ENABLED}"
append_optional_env "ACCOUNT_GENERATION_ADMISSION_ENABLED" "${_ACCOUNT_GENERATION_ADMISSION_ENABLED}"
append_optional_env "ONE_MAIN_CHAT_LOCATION_ENABLED" "${_ONE_MAIN_CHAT_LOCATION_ENABLED}"
# Omit redundant defaults while preserving explicit emergency shutdowns.
if [[ "$one_mail_enabled" == true ]]; then one_mail_enabled=""; fi
if [[ "$one_calendar_enabled" == true ]]; then one_calendar_enabled=""; fi
if [[ "$_DEPLOY_ENV" == production && "$_ONE_LIFECYCLE_REMINDERS_ENABLED" == false ]]; then
  _ONE_LIFECYCLE_REMINDERS_ENABLED=""
fi
append_optional_env "ONE_MAIL_ENABLED" "${one_mail_enabled}"
append_optional_env "ONE_CALENDAR_ENABLED" "${one_calendar_enabled}"
append_optional_env "ONE_LIFECYCLE_REMINDERS_ENABLED" "${_ONE_LIFECYCLE_REMINDERS_ENABLED}"
append_optional_env "ONE_PROACTIVE_PUSH_ENABLED" "${one_proactive_push_enabled}"
append_optional_env "ONE_PROACTIVE_DAILY_SLOTS" "${one_proactive_daily_slots}"
append_optional_env "ONE_PROACTIVE_MIN_SPACING_MINUTES" "${one_proactive_min_spacing_minutes}"
append_optional_env "ONE_PROACTIVE_COLLAPSE_TRAY" "${one_proactive_collapse_tray}"
append_optional_env "ONE_PROACTIVE_QUIET_HOURS" "${one_proactive_quiet_hours}"
append_optional_env "ONE_FEED_ATTENTION_PUSH_ENABLED" "${one_feed_attention_push_enabled}"
append_optional_env "HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED" "${hushh_schedule_run_notifications_enabled}"
append_optional_env "ONE_BACKGROUND_PUSH_DISABLED" "${one_background_push_disabled}"
append_optional_env "ONE_PUSH_LIFECYCLE_SCHEDULER_SERVICE_ACCOUNT_EMAIL" "${one_push_scheduler_sa}"
append_optional_env "ONE_PUSH_LIFECYCLE_SCHEDULER_AUDIENCE" "${one_push_scheduler_audience}"
# One switch for every text agent (constants.GEMINI_MODEL). Empty keeps the proven
# default. Ported from main 2026-09-02: the workflow passes it, this lane dropped it.
append_optional_env "HUSSH_GEMINI_TEXT_MODEL" "${_HUSSH_GEMINI_TEXT_MODEL}"
append_optional_env "HUSHH_ONE_CHAT_VERTEX_PROJECT" "${_HUSHH_ONE_CHAT_VERTEX_PROJECT}"
append_optional_env "HUSHH_ONE_VOICE_VERTEX_PROJECT" "${_HUSHH_ONE_VOICE_VERTEX_PROJECT}"
append_optional_env "ONE_VOICE_LIVE_ENABLED" "${_ONE_VOICE_LIVE_ENABLED:-}"
append_optional_env "ONE_VOICE_CALENDAR_NARRATION_ENABLED" "${_ONE_VOICE_CALENDAR_NARRATION_ENABLED:-false}"
append_optional_env "CALENDAR_EMAIL_FOLLOWUPS" "${calendar_followups_gate}"
append_optional_env "CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED" "${calendar_followup_drain_gate}"
append_optional_env "ONE_METRICS_ADOPTION_ENABLED" "${metrics_uat_adoption:-${metrics_prod_adoption}}"
append_optional_env "ONE_PLG_ACTIVITY_SURFACE_ADVERTISE" "${metrics_uat_adoption}"
append_optional_env "ONE_METRICS_FEATURE_SURFACE_EXPORT" "${metrics_uat_adoption}"
append_optional_env "ONE_PLG_ACTIVITY_ENABLED" "${metrics_prod_adoption}"
append_optional_env "ONE_PLG_ACTIVITY_ALL_REGISTERED" "${metrics_prod_adoption}"
append_optional_env "VERTEX_LIVE_MODEL_ID" "${_VERTEX_LIVE_MODEL_ID:-}"
append_optional_env "VERTEX_LIVE_LOCATION" "${_VERTEX_LIVE_LOCATION:-}"
append_optional_env "PUPPY_INFERENCE_RELAY_URL" "${_PUPPY_INFERENCE_RELAY_URL}"
append_optional_env "PUPPY_INFERENCE_MODEL" "${_PUPPY_INFERENCE_MODEL}"
append_optional_env "PUPPY_INFERENCE_TIMEOUT_SECONDS" "${_PUPPY_INFERENCE_TIMEOUT_SECONDS}"
append_optional_env "HUSHH_PROD_PHONE_TEST_ENABLED" "${_HUSHH_PROD_PHONE_TEST_ENABLED}"
if [[ "$_KAI_ANALYZE_DURABLE_RUN_STORE" == true ]]; then _KAI_ANALYZE_DURABLE_RUN_STORE=""; fi
# Drop the paired off values only when neither can mask an explicit opt-in.
if [[ "$_DEPLOY_ENV" != dev && "$_CONSENT_WEB_FALLBACK_ENABLED" == false && "$_CONSENT_SSE_ENABLED" == false ]]; then
  _CONSENT_WEB_FALLBACK_ENABLED=""
  _CONSENT_SSE_ENABLED=""
fi
append_optional_env "KAI_ANALYZE_DURABLE_RUN_STORE" "${_KAI_ANALYZE_DURABLE_RUN_STORE}"
append_optional_env "CONSENT_WEB_FALLBACK_ENABLED" "${_CONSENT_WEB_FALLBACK_ENABLED}"
append_optional_env "CONSENT_SSE_ENABLED" "${_CONSENT_SSE_ENABLED}"
# Source from the same reviewed application archive; errors remain blocking.
# Default-off SSO must not mount client credentials. Every default-off
# production revision requires an explicit off marker for direct birth closure.
if [[ "${_DEPLOY_ENV}" != uat && "${_WORKOS_CONFIG:-}" == true\|* ]]; then
  source deploy/sso/bind_workos.sh
elif [[ "${_DEPLOY_ENV}" == production ]]; then
  append_optional_env "WORKOS_SSO_ENABLED" "false"
fi

# Slim pod image reference, dev only. The pod build step resolves the pushed tag
# to a digest and writes it to the shared workspace. The deploy step consumes that
# recorded value; it never offers a mutable tag for owner approval.
pod_image=""
pod_release_b64=""
pod_browser_review_enabled=""
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  source "$(dirname "${BASH_SOURCE[0]}")/pod-release-env.sh"
  read_dev_pod_release "${_BUILD_POD_IMAGE}" "${HUSSH_BUILD_WORKSPACE:-/workspace}" "$PROJECT_ID" "${_REGION}" "${_BACKEND_SERVICE}"
fi
append_optional_env "HUSSH_ONE_POD_IMAGE" "${pod_image}"
append_optional_env "HUSSH_ONE_POD_RELEASE_B64" "${pod_release_b64}"
append_optional_env "HUSSH_POD_BROWSER_ENABLED" "${pod_browser_review_enabled}"
# The pod's own runtime identity. Created in hushh-pda-dev holding NO project
# roles: without it Cloud Run would run each pod as the default compute account,
# which carries project Editor. Empty outside dev, so append_optional_env skips it.
pod_sa=""
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  pod_sa="hussh-one-pod@${PROJECT_ID}.iam.gserviceaccount.com"
fi
append_optional_env "HUSSH_ONE_POD_SERVICE_ACCOUNT" "${pod_sa}"

# The pod -> hub data path (docs/roadmap/personal-agent/pod-hub-data-path.md).
# A pod holds no Postgres credential, so it reads the data plane through the
# hub; render_deploy_config passes HUSSH_HUB_BASE_URL down to every pod it
# renders, which means the HUB has to know its own origin. The URL is derived
# rather than hardcoded, using the same stable
# https://{service}-{project_number}.{region}.run.app form deploy-dev.yml
# already uses for DEV_ONE_EMAIL_WEBHOOK_AUDIENCE.
#
# POD_HUB_IDENTITY_AUTH_ENABLED lets the hub accept a pod's Google ID token on
# the internal prompt route. It is DEV-ONLY and must stay that way: every pod
# shares one service account, so the token proves "a hussh pod", not WHICH
# user's pod, and the agent id comes from the pod's own assertion. Dev carries
# synthetic users only. Enabling it anywhere holding real users' holdings would
# let one compromised pod read another user's prompt -- that needs per-pod
# identity from the attested tier (M5) first.
hub_url=""
pod_identity_auth=""
pod_allowed_sa=""
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  # Ask Cloud Run for the hub's OWN url rather than reconstructing it. A
  # service's url is stable across revisions, so reading it before this
  # deploy yields the same address the new revision will serve on.
  #
  # An earlier version built this url from the PROJECT_NUMBER built-in
  # substitution, and that dev deploy failed inside `gcloud builds submit`
  # in ~5s with no Cloud Build ever created -- i.e. it was rejected before
  # submission. The exact gcloud error was not recoverable from the run
  # logs, so $PROJECT_NUMBER is the SUSPECT (it was the only substitution
  # introduced) rather than a confirmed cause; the Cloud Build REST API
  # accepts it, which narrows it to gcloud's client-side validation if it
  # is the cause at all. Reading status.url sidesteps the question
  # entirely: it needs no substitution, uses only gcloud (which this step
  # already depends on), and returns the real url instead of an assumed shape.
  hub_url="$(gcloud run services describe "${_BACKEND_SERVICE}" \
    --region="${_REGION}" --format='value(status.url)' 2>/dev/null || true)"
  pod_identity_auth="true"
  pod_allowed_sa="hussh-one-pod@${PROJECT_ID}.iam.gserviceaccount.com"
fi
append_optional_env "HUSSH_HUB_BASE_URL" "${hub_url}"
append_optional_env "POD_HUB_IDENTITY_AUTH_ENABLED" "${pod_identity_auth}"
append_optional_env "POD_HUB_ALLOWED_SERVICE_ACCOUNT" "${pod_allowed_sa}"
# POD_HUB_EXPECTED_AUDIENCE is deliberately NOT set here. runtime_settings falls
# back to HUSSH_HUB_BASE_URL above -- the same variable, normalised the same way,
# that a pod uses to mint its audience. A second copy of one address is a silent
# divergence: change the hub URL, forget the audience, and every pod->hub call
# 401s with nothing in either log saying why.

# The personal-agent (per-user pod) env block. DEV ONLY.
#
# Before this, `grep PERSONAL_AGENT deploy/ scripts/deploy/` returned nothing: the
# flags existed in runtime_settings and defaulted OFF, so the whole provisioning
# path was unreachable in every environment. A validated AI key left the registry
# row at `pending` and no code, log line or alert said so.
#
# Each flag is separately revocable, and each is off outside dev by construction
# (empty => append_optional_env skips it => runtime_settings default applies).
personal_agent_enabled=""
personal_agent_backend=""
personal_agent_autoprovision=""
gcp_backend_live=""
pod_signing_key_secret=""
pod_invoker_member=""
pod_turn_enabled=""
pod_directive_transport=""
dev_simulation_enabled=""
substrate_teardown_enabled=""
# BYOC locals, pre-initialised for `set -u`. They are assigned ONLY inside the dev
# block, and every append_optional_env below runs unconditionally -- so without these
# three lines an unset read would abort the deploy on uat and production, the two lanes
# that never set them. That is the failure mode this file's own header warns about.
consent_plane_sa=""
user_gcp_live=""
user_gcp_substrate_apply=""
pod_ingress=""
pod_lifecycle_log=""
personal_agent_reconcile=""
personal_agent_upgrade_sweep=""
personal_agent_upgrade_approval_required=""
personal_agent_reachability=""
dev_phone_test_numbers=""
dev_pod_state_bucket=""
dev_pod_key_master_secret=""
# Ed25519 consent-token issuance (Phase 6), DEV ONLY. Pre-initialised for `set -u`
# like every dev-lane local above; assigned only inside the dev block, and only when
# BOTH secrets already exist, so a deploy before the key mint stays HMAC instead of
# making sign_payload raise on every issuance.
consent_signing_alg=""
consent_ed25519_kid=""
dev_consent_ed25519_private_secret=""
dev_consent_ed25519_public_keys_secret=""
# The audit chain's own key, same `set -u` pre-initialisation rule. Empty
# everywhere but dev, and empty on dev too until both secrets exist.
consent_audit_signing_alg=""
consent_audit_ed25519_kid=""
dev_consent_audit_private_secret=""
dev_consent_audit_public_keys_secret=""
owner_feed_signing_alg=""
owner_feed_ed25519_kid=""
dev_owner_feed_private_secret=""
dev_owner_feed_public_keys_secret=""
# The hosted-pod-tier opt-in, and the two flags that were built, tested, and then
# enabled in no lane at all. Same `set -u` pre-initialisation rule as everything
# above: assigned only inside the dev block.
hosted_pod_tier=""
hosted_pod_project=""
pod_local_pkm=""
pod_durable_identity=""
pod_migration=""
pod_data_door=""
consent_audit_chain=""
trusted_device_enabled=""
pod_files_enabled=""
# Dev Confidential Sandbox (ACE) runtime parity. Pre-initialized for `set -u` and
# assigned ONLY inside the shared-dev block when the Edge Gateway and both
# custody/identity secrets exist, so UAT, production, and commerce preview
# stay byte-identical by construction.
agent_sandbox_cutover_enabled=""
hub_storage_prefix_base_url=""
stage_hub_url=""
stage_hub_storage_prefix_base_url=""
hub_storage_token_provider=""
pod_storage_gateway_gcs_bucket=""
sandbox_edge_public_url=""
source_pod_retirement_sweep_enabled=""
dev_custody_broker_seal_key_secret=""
dev_sandbox_identity_master_key_secret=""
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  # The owner-pilot enrollment screen is a dev-only capability. Keep the
  # trusted-device gate explicit here; it is unrelated to Puppy inference
  # eligibility, which remains owner/device-consent scoped at request time.
  trusted_device_enabled="true"
  # Offers Files setup only; each existing pod still requires exact owner approval.
  pod_files_enabled="true"
  # The simulation opt-in. hussh-managed pods are the SIMULATION tier under
  # docs/product/principles/private-agent-requirements.md, so GcpBackend now
  # calls require_simulation_permitted() before any live create and REFUSES when
  # this is unset. It is a second, independent switch on top of the deploy lane
  # precisely so a container that lost its lane cannot infer permission -- the
  # guard denies on absence rather than defaulting to "development".
  #
  # Without this line the dev pod path stops working entirely, which is the whole
  # reason it is set here in the same change that added the guard.
  dev_simulation_enabled="true"
  # Account deletion now removes what hushh created INSIDE the person's own
  # project (bucket, keys, pod SA, mail plumbing) under their still-standing
  # grant. The teardown module is dark without this flag (its second guard);
  # dev-only for the same reason the whole personal-agent surface is.
  substrate_teardown_enabled="true"
  # The simulation phone allowlist, pinned in git rather than held as a secret:
  # these are reserved fictitious numbers (+1 555 0100-0199), they identify no
  # one, and an auditable allowlist is worth more than a hidden one. The backend
  # REFUSES any entry outside that block, so this cannot quietly grow to include
  # a real person.
  #
  # The CODE is deliberately NOT set here. Until an operator supplies
  # HUSHH_DEV_PHONE_TEST_CODE the lane is dark, because _phone_test_enabled()
  # needs both. Numbers without a code is the correct fail-closed default.
  dev_phone_test_numbers="+12025550100,+12025550101,+12025550102,+12025550103,+12025550104,+12025550105,+12025550106,+12025550107,+12025550108,+12025550109"
  # Durable pod state. Both halves or neither: `gcp_backend._durable_state_env`
  # emits the storage block only when a bucket AND a key master are present,
  # because `resolve_pod_storage` fails LOUD on a partial config -- so half a
  # config would turn a missing setting into a pod that refuses to boot.
  #
  # Without these a pod runs storage=Null with memory off and forgets everything
  # the moment it stops. That is merely lossy on the warm tier and fatal on the
  # economy tier, where going cold and waking again is the design.
  #
  # The bucket is hushh-owned because this is the SIMULATION tier. On BYO GCP the
  # bucket is the user's own CMEK bucket from `render_bootstrap_plan`, and the
  # log key comes from their own KMS key rather than from any hushh master.
  dev_pod_state_bucket="${PROJECT_ID}-pod-state"
  dev_pod_key_master_secret="HUSSH_POD_KEY_MASTER"
  personal_agent_enabled="true"
  personal_agent_backend="gcp"
  # Creating a pod is a BILLABLE act, which is why this is a separate switch from
  # the feature flag: turning the surface on and turning on automatic compute
  # creation are different decisions and stay separately revocable.
  personal_agent_autoprovision="true"
  # Without this GcpBackend stays in plan mode -- it returns a rendered config and
  # never calls Cloud Run, which reads as success at every layer above it.
  gcp_backend_live="true"
  # A pod-ONLY signing key. Never the hub's: with HMAC the ability to verify is the
  # ability to forge, so the hub's key in every pod would make each pod a universal
  # forger of consent, grants and audit entries. See gcp_backend.py for the full note.
  pod_signing_key_secret="HUSSH_POD_DEV_SIGNING_KEY"
  # Who may invoke a pod. `set_invoker_binding` reads this; unset, it logs and skips,
  # and the pod is invokable by nobody -- the key pull returns None and the registry
  # row parks in `connecting` forever. The hub's own runtime identity is the only
  # caller: pods are `internal` ingress with no allUsers binding, and non-
  # targetability is the property that makes a zero-role pod uninteresting to reach.
  # Guarded: an empty substitution would render the literal "serviceAccount:",
  # which is non-empty enough to be SET and malformed enough to make every
  # setIamPolicy call fail at provision time -- the one path nobody exercises
  # locally. Unset is the honest state; the client logs and skips.
  if [[ -n "${_RUNTIME_SERVICE_ACCOUNT}" ]]; then
    pod_invoker_member="serviceAccount:${_RUNTIME_SERVICE_ACCOUNT}"
  fi
  # The pod actually runs Agent One. Off => POST /api/one/pod/turn 404s.
  pod_turn_enabled="true"
  # Action frames from pod turns. Off, `pod_relay` strips `frames` from every
  # pod answer unconditionally and never re-adds them -- the in-pod agent can
  # talk but not drive the app. On, frames pass ONLY through
  # `_authorize_and_frame_directives`: the hub re-validates each action, issues
  # a single-use ledger entry with trusted activation forced on, and caps one
  # action per turn. The pod still only ever PROPOSES.
  pod_directive_transport="true"

  # -- BYOC: the production path, exercised in dev against a real second project --
  #
  # Until now these were emitted NOWHERE, in any lane, so the BYO-GCP path could not
  # be reached from a deployed hub at all: `resolve_substrate_ensurer` built a
  # substrate in dry-run, `ensure()` returned applied=False, and provisioning raised
  # SubstrateNotReadyError naming a step rather than the real cause. The capability was
  # complete and the configuration for it did not exist.
  #
  # The consent-plane identity a person grants `serviceAccountTokenCreator` to. It is
  # the value `POST /byoc/project/save` hands back as `hushhCaller`, and the
  # authorization script cannot be run without it. Derived from the runtime SA rather
  # than written twice, so the two can never disagree.
  if [[ -n "${_RUNTIME_SERVICE_ACCOUNT}" ]]; then
    consent_plane_sa="${_RUNTIME_SERVICE_ACCOUNT}"
  fi
  # Live provisioning into a project hushh does not own. Still refuses without a
  # bootstrap account it was actually granted -- this flag does not bypass that.
  user_gcp_live="true"
  # Permission to CREATE resources in someone else's cloud. Kept as its own switch,
  # separate from _LIVE, because the dry-run default is what makes "we rendered a plan"
  # and "we built infrastructure in a customer project" different acts.
  user_gcp_substrate_apply="true"
  # Where a pod may be CONNECTED TO from. `GcpBackend` defaults to "internal", which is
  # right wherever the hub and the pod share a project. BYOC does not: the pod lives in
  # the customer's project and the hub is a Cloud Run service in ours, with no VPC
  # connector, so the hub's call leaves over public egress and arrives as external. An
  # internal BYOC pod is unreachable by the ONE principal permitted to invoke it, and
  # the relay reports the front end's non-JSON 404 as "pod returned a non-JSON body" --
  # a healthy pod that reads as a broken one, in a project we cannot see.
  #
  # This widens WHERE a caller may connect from, never WHO may invoke: no allUsers
  # binding is ever written (`set_invoker_binding` refuses one), so Cloud Run still
  # demands a signed Google identity token and an anonymous request gets 403. The
  # invoker binding remains the actual control, which is why this stays dev-only --
  # `append_optional_env` drops empties, so uat and production keep "internal" by
  # construction rather than by anyone remembering.
  pod_ingress="all"
  # The provisioning narrative log (migration 907, parked dev-only). On in dev
  # because the table exists only where the dev migration lane runs; UAT and
  # production carry neither the table nor the flag, and the writer is fail-safe
  # regardless -- this only decides whether it tries.
  pod_lifecycle_log="true"
  # The reconcile sweep, which became LOAD-BEARING when the status GET went
  # pure: it is now the only fallback that advances a `connecting` row whose
  # pod never heartbeated, and the only writer of provisioning retries. It was
  # documented as the recovery path while enabled NOWHERE -- the promise
  # "we'll retry automatically" was false in every environment.
  personal_agent_reconcile="true"
  # The image-upgrade sweep inside that worker: with it off, a hub deploy leaves
  # every running pod on the image it was born with, so a fix shipped here never
  # reaches a person's pod (seen 2026-09-02: a BYOC pod five commits behind its
  # hub). Bounded per pass by PERSONAL_AGENT_UPGRADE_BATCH (default 3).
  personal_agent_upgrade_sweep="true"
  # Every automated replacement is owner-approved through Feed. The reconciler
  # remains enabled for approved operations only; unapproved pods are skipped.
  personal_agent_upgrade_approval_required="true"
  # Let the wake path DISTINGUISH a gone pod (service deleted) from a cold one.
  # Off, a deleted host reports "waking" forever and the returning user hangs; on,
  # a confirmed-gone verdict flips the row to needs_reinit and the app offers the
  # recovery affordance. The check is bounded and fails toward "waking", never
  # toward a spurious fresh setup that would change the person's agent identity.
  personal_agent_reachability="true"
  # Permission to stand up a pod hussh operates. Its own flag as of 2026-08-25:
  # this used to ride HUSHH_DEV_SIMULATION_ENABLED, which ALSO gates the reviewer
  # phone-verification bypass, so shipping the hosted tier to a lane would have
  # silently disabled phone verification there. `hosted_tier_guard` additionally
  # requires HUSSH_POD_PROJECT to be set, so a lane that opts in without aiming
  # its fleet refuses to provision rather than materialising pods in whatever
  # project the hub happens to hold.
  hosted_pod_tier="true"
  # WHERE that fleet lives, stated rather than inferred. Until now nothing set
  # this in any lane, so the project was resolved from the hub's own credentials
  # -- which happens to be right on dev and is right by luck, not by statement.
  # The resolver's first rule exists for exactly this, and it records the source
  # on the handle, so a pod's registry row can now answer "who decided this
  # project" with "an operator did" instead of "whatever we were holding".
  #
  # Dev pods live in the dev project today. When the dedicated hosting project
  # lands, this line is the one value that moves the fleet -- which is the
  # deployment-agnostic test the north star applies: setting a value, not
  # editing code.
  hosted_pod_project="${PROJECT_ID}"
  # The pod grounds itself from its own commit-log-derived SQLite index when no
  # browser pushed context in. `pkmContext` originates in the BROWSER and the hub
  # only forwards it, so every background tick has arrived ungrounded -- which is
  # part of why the tick body is still inert. Consulted second, never first: a
  # browser-supplied projection is the fresher of the two.
  pod_local_pkm="true"
  # The pod recovers a DURABLE identity key from its own sealed storage instead
  # of minting a fresh keypair on every boot. `HUSSH_POD_PRIVATE_KEY` has been
  # read since it was written and set by nothing, so the whole fleet has reported
  # `podKeyDurable: false` -- the north star's Identity requirement failing in
  # public, confirmed live on the founder's pod 2026-08-25. Needs no new IAM: the
  # key lands beside the log's wrapped key, in the pod's own prefix, sealed under
  # a key derived from the pod's own DEK.
  pod_durable_identity="true"
  # The in-pod export/import routes that the one-click migration drives. Shipped
  # this workstream, and shipped BROKEN: the hub renders HUSSH_POD_MIGRATION_ENABLED
  # into every pod by reading this variable, but no lane set it -- so it rendered
  # "false" on every pod forever and the migration routes 404'd everywhere while
  # looking enabled. Caught by test_pod_capability_wiring_is_closed_loop, which is
  # the whole reason that guard exists. On in dev so the migration rehearsal (the
  # verification harness's first live job) can reach the routes; guarded further by
  # the hub-caller identity check, and inert until the sequencer drives it.
  pod_migration="true"
  # The consent-gated read doors that let an in-pod specialist see owner state
  # without the pod ever holding a database credential. Built with fail-closed
  # egress at two levels, five regression guards, and a projection allowlist --
  # and set in NO lane, so the one door that exists (location) has been off
  # everywhere since it shipped. Dev-only while managed-tier pod identity is
  # asserted rather than verified; that is what the per-pod key binding closes.
  pod_data_door="true"
  # The per-subject consent audit hash chain (migration 904, parked dev-only).
  # Same story: service complete, wired into the consent writes, enabled nowhere.
  # A tamper-evident ledger nobody turned on is a ledger that proves nothing.
  consent_audit_chain="true"
  # Ed25519 consent-token signing: non-repudiation staged on dev (Phase 6). The
  # flip is EXISTENCE-GATED on both secrets so the mint's timing can never break a
  # deploy, and deleting the two secrets + redeploying is the whole rollback (the
  # existence gate reverts issuance to HMAC byte-identically). The kid literal
  # must match the mint script's default -- the rollout contract test pins both.
  if gcloud secrets describe CONSENT_ED25519_PRIVATE_KEY --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud secrets describe CONSENT_ED25519_PUBLIC_KEYS --project="$PROJECT_ID" >/dev/null 2>&1; then
    consent_signing_alg="ed25519"
    consent_ed25519_kid="hushh-consent-dev-1"
    dev_consent_ed25519_private_secret="CONSENT_ED25519_PRIVATE_KEY"
    dev_consent_ed25519_public_keys_secret="CONSENT_ED25519_PUBLIC_KEYS"
  else
    # stderr: advisory diagnostics never ride stdout (the simulation-lane tests
    # execute this block and parse stdout as KEY=value pairs).
    echo "Ed25519 consent signing: secrets absent; issuance stays HMAC." >&2
  fi
  # The AUDIT chain's own Ed25519 key. Deliberately a SECOND, unrelated key: the
  # chain used to be signed with APP_SIGNING_KEY -- the key that mints consent
  # tokens -- which made the ledger self-attesting rather than non-repudiable, and
  # reusing CONSENT_ED25519_PRIVATE_KEY here would reproduce that with a better
  # algorithm. Same existence gate, same one-step rollback.
  #
  # Without these the chain writes NOTHING and logs `consent_audit_chain_unsigned`
  # per event. That is deliberate: it refuses to borrow a key it can find, because
  # a silent borrow is what created the defect.
  if gcloud secrets describe CONSENT_AUDIT_ED25519_PRIVATE_KEY --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud secrets describe CONSENT_AUDIT_ED25519_PUBLIC_KEYS --project="$PROJECT_ID" >/dev/null 2>&1; then
    consent_audit_signing_alg="ed25519"
    consent_audit_ed25519_kid="hushh-audit-dev-1"
    dev_consent_audit_private_secret="CONSENT_AUDIT_ED25519_PRIVATE_KEY"
    dev_consent_audit_public_keys_secret="CONSENT_AUDIT_ED25519_PUBLIC_KEYS"
  else
    echo "Consent audit chain: signing secrets absent; receipts will NOT be written." >&2
  fi
  if gcloud secrets describe OWNER_FEED_ED25519_PRIVATE_KEY --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud secrets describe OWNER_FEED_ED25519_PUBLIC_KEYS --project="$PROJECT_ID" >/dev/null 2>&1; then
    owner_feed_signing_alg="ed25519"
    owner_feed_ed25519_kid="hushh-owner-feed-dev-1"
    dev_owner_feed_private_secret="OWNER_FEED_ED25519_PRIVATE_KEY"
    dev_owner_feed_public_keys_secret="OWNER_FEED_ED25519_PUBLIC_KEYS"
  else
    echo "Owner feeds: independent signing secrets absent; feeds remain unavailable." >&2
  fi
  # BEGIN DEV ACE SANDBOX PARITY
  # Preserve Dev Confidential Sandbox (ACE) custody, storage-gateway, and edge-routing
  # bindings across every Dev backend deploy. Existence-gated on the Edge Gateway
  # URL and both Secret Manager keys so bootstrap deploys and non-dev lanes never
  # fail or inherit Dev bindings.
  _dev_ace_edge_url="$(gcloud run services describe "sandbox-edge-gateway" \
    --project="$PROJECT_ID" --region="${_REGION}" --format='value(status.url)' 2>/dev/null || true)"
  if [[ -n "${_dev_ace_edge_url}" ]] \
    && gcloud secrets describe "hussh-custody-broker-seal-key" --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud secrets describe "sandbox-edge-identity-master-key" --project="$PROJECT_ID" >/dev/null 2>&1; then
    agent_sandbox_cutover_enabled="1"
    hub_storage_prefix_base_url="${hub_url:+${hub_url}/api/one/pod/storage-gateway}"
    hub_storage_token_provider="ace_prefix_bearer"
    pod_storage_gateway_gcs_bucket="hussh-hosted-pods-dev"
    sandbox_edge_public_url="${_dev_ace_edge_url}"
    source_pod_retirement_sweep_enabled="true"
    dev_custody_broker_seal_key_secret="hussh-custody-broker-seal-key"
    dev_sandbox_identity_master_key_secret="sandbox-edge-identity-master-key"
  else
    echo "Dev ACE sandbox parity: edge gateway or custody secrets absent; skipping ACE bindings." >&2
  fi
  # END DEV ACE SANDBOX PARITY
fi
# BEGIN UAT ACE SANDBOX PARITY
# Enable UAT Confidential Sandbox (ACE) runtime parity on shared UAT when the
# Edge Gateway and custody/identity Secret Manager keys exist in hushh-pda-uat.
# BYOC live provisioning (HUSSH_USER_GCP_LIVE / HUSSH_USER_GCP_SUBSTRATE_APPLY /
# HUSSH_CONSENT_PLANE_SA / HUSSH_POD_INGRESS) stays OFF on UAT to match Production
# while BYOC stabilizes in Dev. Production, commerce preview, and bootstrap
# projects stay byte-identical by construction, and HUSHH_DEV_SIMULATION_ENABLED
# stays unset.
if [[ "${_DEPLOY_ENV}" == "uat" && "${PROJECT_ID}" == "hushh-pda-uat" && -z "${commerce_preview_prefix:-}" ]]; then
  # Keep audit chaining off on UAT until both Ed25519 audit secrets exist in hushh-pda-uat.
  consent_audit_chain="false"
  _uat_ace_edge_json="$(gcloud run services describe "sandbox-edge-gateway" \
    --project="$PROJECT_ID" --region="${_REGION}" --format=json 2>/dev/null || true)"
  _uat_ace_edge_url="$(printf '%s' "${_uat_ace_edge_json}" | python3 -c 'import json,sys
try:
    doc = json.load(sys.stdin)
    print((doc.get("status") or {}).get("url") or "")
except Exception:
    print("")
')"
  if [[ -n "${_uat_ace_edge_url}" ]] \
    && gcloud secrets describe "hussh-custody-broker-seal-key" --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud secrets describe "sandbox-edge-identity-master-key" --project="$PROJECT_ID" >/dev/null 2>&1; then
    for _required_uat_ed25519 in \
      CONSENT_ED25519_PRIVATE_KEY \
      CONSENT_ED25519_PUBLIC_KEYS \
      OWNER_FEED_ED25519_PRIVATE_KEY \
      OWNER_FEED_ED25519_PUBLIC_KEYS; do
      if ! gcloud secrets describe "${_required_uat_ed25519}" --project="$PROJECT_ID" >/dev/null 2>&1; then
        echo "UAT ACE capability closure failed: missing required Secret Manager secret ${_required_uat_ed25519} in ${PROJECT_ID}." >&2
        exit 1
      fi
    done
    if ! printf '%s' "${_uat_ace_edge_json}" | python3 -c 'import json,sys
doc = json.load(sys.stdin)
containers = (((doc.get("spec") or {}).get("template") or {}).get("spec") or {}).get("containers") or [{}]
names = {str(item.get("name") or "") for item in (containers[0].get("env") or [])}
required = {"CONSENT_ED25519_PUBLIC_KEYS", "OWNER_FEED_ED25519_PUBLIC_KEYS"}
sys.exit(0 if required.issubset(names) else 1)
'; then
      echo "UAT ACE capability closure failed: sandbox-edge-gateway is missing CONSENT_ED25519_PUBLIC_KEYS or OWNER_FEED_ED25519_PUBLIC_KEYS." >&2
      exit 1
    fi
    hub_url="$(gcloud run services describe "${_BACKEND_SERVICE}" \
      --region="${_REGION}" --format='value(status.url)' 2>/dev/null || true)"
    append_optional_env "HUSSH_HUB_BASE_URL" "${hub_url}"
    # Admit owner-bound Ed25519 pod request signatures at the Hub custody and
    # owner-feed doors while keeping POD_HUB_ALLOWED_SERVICE_ACCOUNT unset on UAT.
    append_optional_env "POD_HUB_IDENTITY_AUTH_ENABLED" "true"
    personal_agent_enabled="true"
    personal_agent_backend="gcp"
    personal_agent_autoprovision="true"
    gcp_backend_live="true"
    if [[ -n "${_RUNTIME_SERVICE_ACCOUNT:-}" ]]; then
      pod_invoker_member="serviceAccount:${_RUNTIME_SERVICE_ACCOUNT}"
    fi
    personal_agent_reconcile="true"
    personal_agent_reachability="true"
    hosted_pod_tier="true"
    hosted_pod_project="${PROJECT_ID}"
    pod_turn_enabled="true"
    pod_directive_transport="true"
    pod_data_door="true"
    pod_local_pkm="true"
    pod_durable_identity="true"
    pod_migration="true"
    pod_files_enabled="true"
    trusted_device_enabled="true"
    agent_sandbox_cutover_enabled="1"
    hub_storage_prefix_base_url="${hub_url:+${hub_url}/api/one/pod/storage-gateway}"
    hub_storage_token_provider="ace_prefix_bearer"
    pod_storage_gateway_gcs_bucket="hussh-hosted-pods-uat"
    sandbox_edge_public_url="${_uat_ace_edge_url}"
    source_pod_retirement_sweep_enabled="true"
    dev_custody_broker_seal_key_secret="hussh-custody-broker-seal-key"
    dev_sandbox_identity_master_key_secret="sandbox-edge-identity-master-key"
    consent_signing_alg="ed25519"
    consent_ed25519_kid="hushh-consent-uat-1"
    dev_consent_ed25519_private_secret="CONSENT_ED25519_PRIVATE_KEY"
    dev_consent_ed25519_public_keys_secret="CONSENT_ED25519_PUBLIC_KEYS"
    owner_feed_signing_alg="ed25519"
    owner_feed_ed25519_kid="hushh-owner-feed-uat-1"
    dev_owner_feed_private_secret="OWNER_FEED_ED25519_PRIVATE_KEY"
    dev_owner_feed_public_keys_secret="OWNER_FEED_ED25519_PUBLIC_KEYS"
    if gcloud secrets describe CONSENT_AUDIT_ED25519_PRIVATE_KEY --project="$PROJECT_ID" >/dev/null 2>&1 \
      && gcloud secrets describe CONSENT_AUDIT_ED25519_PUBLIC_KEYS --project="$PROJECT_ID" >/dev/null 2>&1; then
      consent_audit_chain="true"
      consent_audit_signing_alg="ed25519"
      consent_audit_ed25519_kid="hushh-audit-uat-1"
      dev_consent_audit_private_secret="CONSENT_AUDIT_ED25519_PRIVATE_KEY"
      dev_consent_audit_public_keys_secret="CONSENT_AUDIT_ED25519_PUBLIC_KEYS"
    fi
  else
    echo "UAT ACE sandbox parity: edge gateway or custody secrets absent; skipping ACE bindings." >&2
  fi
fi
# END UAT ACE SANDBOX PARITY
# BEGIN PROD ACE SANDBOX PARITY
# Enable Production Confidential Sandbox (ACE) runtime parity in hushh-pda when
# the Edge Gateway and isolated Production custody/identity secrets exist.
# BYOC live provisioning and HUSHH_DEV_SIMULATION_ENABLED remain strictly unset.
if [[ "${_DEPLOY_ENV}" == "production" && "${PROJECT_ID}" == "hushh-pda" && -z "${commerce_preview_prefix:-}" ]]; then
  _prod_ace_edge_json="$(gcloud run services describe "sandbox-edge-gateway" \
    --project="$PROJECT_ID" --region="${_REGION}" --format=json 2>/dev/null || true)"
  _prod_ace_edge_url="$(printf '%s' "${_prod_ace_edge_json}" | python3 -c 'import json,sys
try:
    doc = json.load(sys.stdin)
    print((doc.get("status") or {}).get("url") or "")
except Exception:
    print("")
')"
  if [[ -n "${_prod_ace_edge_url}" ]] \
    && gcloud secrets describe "hussh-custody-broker-seal-key" --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud secrets describe "sandbox-edge-identity-master-key" --project="$PROJECT_ID" >/dev/null 2>&1; then
    for _required_prod_ed25519 in \
      CONSENT_ED25519_PRIVATE_KEY \
      CONSENT_ED25519_PUBLIC_KEYS \
      OWNER_FEED_ED25519_PRIVATE_KEY \
      OWNER_FEED_ED25519_PUBLIC_KEYS; do
      if ! gcloud secrets describe "${_required_prod_ed25519}" --project="$PROJECT_ID" >/dev/null 2>&1; then
        echo "Production ACE capability closure failed: missing required Secret Manager secret ${_required_prod_ed25519} in ${PROJECT_ID}." >&2
        exit 1
      fi
    done
    if ! printf '%s' "${_prod_ace_edge_json}" | python3 -c 'import json,sys
doc = json.load(sys.stdin)
containers = (((doc.get("spec") or {}).get("template") or {}).get("spec") or {}).get("containers") or [{}]
names = {str(item.get("name") or "") for item in (containers[0].get("env") or [])}
required = {"CONSENT_ED25519_PUBLIC_KEYS", "OWNER_FEED_ED25519_PUBLIC_KEYS"}
sys.exit(0 if required.issubset(names) else 1)
'; then
      echo "Production ACE capability closure failed: sandbox-edge-gateway is missing CONSENT_ED25519_PUBLIC_KEYS or OWNER_FEED_ED25519_PUBLIC_KEYS." >&2
      exit 1
    fi
    live_hub_url="$(gcloud run services describe "${_BACKEND_SERVICE}" \
      --region="${_REGION}" --format='value(status.url)' 2>/dev/null || true)"
    hub_url="${live_hub_url}"
    if [[ -n "${live_hub_url}" && ( -n "${_DARK_EDGE_ROUTE:-}" ||
          ( "${_CLOUD_RUN_NO_TRAFFIC:-false}" == true && "${_CLOUD_RUN_TAG:-}" == stage ) ) ]]; then
      stage_hub_url="https://stage---${live_hub_url#https://}"
      stage_hub_storage_prefix_base_url="${stage_hub_url}/api/one/pod/storage-gateway"
    fi
    if [[ "${_CLOUD_RUN_NO_TRAFFIC:-false}" == "true" && "${_CLOUD_RUN_TAG:-}" == "stage" && -n "${hub_url}" ]]; then
      hub_url="${stage_hub_url}"
      append_optional_env "HUSSH_STAGE_HUB_BASE_URL" "${stage_hub_url}"
      append_optional_env "HUSSH_STAGE_HUB_STORAGE_PREFIX_BASE_URL" "${stage_hub_storage_prefix_base_url}"
    fi
    append_optional_env "HUSSH_HUB_BASE_URL" "${hub_url}"
    append_optional_env "POD_HUB_IDENTITY_AUTH_ENABLED" "true"
    personal_agent_enabled="true"
    personal_agent_backend="gcp"
    personal_agent_autoprovision="true"
    gcp_backend_live="true"
    if [[ -n "${_RUNTIME_SERVICE_ACCOUNT:-}" ]]; then
      pod_invoker_member="serviceAccount:${_RUNTIME_SERVICE_ACCOUNT}"
    fi
    personal_agent_reconcile="true"
    personal_agent_reachability="true"
    hosted_pod_tier="true"
    hosted_pod_project="${PROJECT_ID}"
    pod_turn_enabled="true"
    pod_directive_transport="true"
    pod_data_door="true"
    pod_local_pkm="true"
    pod_durable_identity="true"
    pod_migration="true"
    pod_files_enabled="true"
    trusted_device_enabled="true"
    agent_sandbox_cutover_enabled="1"
    hub_storage_prefix_base_url="${hub_url:+${hub_url}/api/one/pod/storage-gateway}"
    hub_storage_token_provider="ace_prefix_bearer"
    pod_storage_gateway_gcs_bucket="hussh-hosted-pods-prod"
    sandbox_edge_public_url="${_prod_ace_edge_url}"
    source_pod_retirement_sweep_enabled="true"
    dev_custody_broker_seal_key_secret="hussh-custody-broker-seal-key"
    dev_sandbox_identity_master_key_secret="sandbox-edge-identity-master-key"
    consent_signing_alg="ed25519"
    consent_ed25519_kid="hushh-consent-prod-1"
    dev_consent_ed25519_private_secret="CONSENT_ED25519_PRIVATE_KEY"
    dev_consent_ed25519_public_keys_secret="CONSENT_ED25519_PUBLIC_KEYS"
    owner_feed_signing_alg="ed25519"
    owner_feed_ed25519_kid="hushh-owner-feed-prod-1"
    dev_owner_feed_private_secret="OWNER_FEED_ED25519_PRIVATE_KEY"
    dev_owner_feed_public_keys_secret="OWNER_FEED_ED25519_PUBLIC_KEYS"
    if gcloud secrets describe CONSENT_AUDIT_ED25519_PRIVATE_KEY --project="$PROJECT_ID" >/dev/null 2>&1 \
      && gcloud secrets describe CONSENT_AUDIT_ED25519_PUBLIC_KEYS --project="$PROJECT_ID" >/dev/null 2>&1; then
      consent_audit_chain="true"
      consent_audit_signing_alg="ed25519"
      consent_audit_ed25519_kid="hushh-audit-prod-1"
      dev_consent_audit_private_secret="CONSENT_AUDIT_ED25519_PRIVATE_KEY"
      dev_consent_audit_public_keys_secret="CONSENT_AUDIT_ED25519_PUBLIC_KEYS"
    fi
  else
    echo "Production ACE sandbox parity: edge gateway or custody secrets absent; skipping ACE bindings." >&2
  fi
fi
# END PROD ACE SANDBOX PARITY
if [[ "${agent_sandbox_cutover_enabled:-}" == "1" && -z "${commerce_preview_prefix:-}" ]]; then
  _sandbox_schedule_queue="projects/${PROJECT_ID}/locations/${_REGION}/queues/hussh-sandbox-schedules"
  _sandbox_task_worker="hussh-sandbox-task-worker@${PROJECT_ID}.iam.gserviceaccount.com"
  if gcloud tasks queues describe "hussh-sandbox-schedules" --location="${_REGION}" --project="$PROJECT_ID" >/dev/null 2>&1 \
    && gcloud iam service-accounts describe "${_sandbox_task_worker}" --project="$PROJECT_ID" >/dev/null 2>&1; then
    append_optional_env "HUSSH_SANDBOX_TASK_QUEUE" "${_sandbox_schedule_queue}"
    append_optional_env "HUSSH_SANDBOX_TASK_WORKER_EMAIL" "${_sandbox_task_worker}"
  fi
fi
append_optional_env "PERSONAL_AGENT_ENABLED" "${personal_agent_enabled}"
append_optional_env "PERSONAL_AGENT_BACKEND" "${personal_agent_backend}"
append_optional_env "PERSONAL_AGENT_AUTOPROVISION_ENABLED" "${personal_agent_autoprovision}"
append_optional_env "HUSSH_GCP_BACKEND_LIVE" "${gcp_backend_live}"
append_optional_env "HUSSH_POD_SIGNING_KEY_SECRET" "${pod_signing_key_secret}"
append_optional_env "HUSSH_POD_INVOKER_MEMBER" "${pod_invoker_member}"
append_optional_env "HUSSH_POD_TURN_ENABLED" "${pod_turn_enabled}"
append_optional_env "POD_DIRECTIVE_TRANSPORT_ENABLED" "${pod_directive_transport}"
append_optional_env "HUSHH_DEV_SIMULATION_ENABLED" "${dev_simulation_enabled}"
append_optional_env "PERSONAL_AGENT_SUBSTRATE_TEARDOWN_ENABLED" "${substrate_teardown_enabled}"
append_optional_env "HUSHH_DEV_PHONE_TEST_NUMBERS" "${dev_phone_test_numbers}"
append_optional_env "POD_STORAGE_GCS_BUCKET" "${dev_pod_state_bucket}"
# BYOC. Every one is empty outside dev, and append_optional_env drops empties, so the
# production lane carries none of this by construction rather than by remembering.
append_optional_env "HUSSH_CONSENT_PLANE_SA" "${consent_plane_sa}"
append_optional_env "HUSSH_USER_GCP_LIVE" "${user_gcp_live}"
append_optional_env "HUSSH_USER_GCP_SUBSTRATE_APPLY" "${user_gcp_substrate_apply}"
append_optional_env "HUSSH_POD_INGRESS" "${pod_ingress}"
append_optional_env "POD_LIFECYCLE_LOG_ENABLED" "${pod_lifecycle_log}"
append_optional_env "PERSONAL_AGENT_RECONCILE_ENABLED" "${personal_agent_reconcile}"
append_optional_env "PERSONAL_AGENT_UPGRADE_SWEEP_ENABLED" "${personal_agent_upgrade_sweep}"
append_optional_env "PERSONAL_AGENT_UPGRADE_APPROVAL_REQUIRED" "${personal_agent_upgrade_approval_required}"
append_optional_env "PERSONAL_AGENT_REACHABILITY_GATE" "${personal_agent_reachability}"
append_optional_env "HUSSH_HOSTED_POD_TIER_ENABLED" "${hosted_pod_tier}"
append_optional_env "HUSSH_POD_PROJECT" "${hosted_pod_project}"
append_optional_env "POD_DATA_DOOR_ENABLED" "${pod_data_door}"
append_optional_env "POD_LOCAL_PKM_ENABLED" "${pod_local_pkm}"
append_optional_env "POD_DURABLE_IDENTITY_ENABLED" "${pod_durable_identity}"
append_optional_env "HUSSH_POD_MIGRATION_ENABLED" "${pod_migration}"
append_optional_env "CONSENT_AUDIT_CHAIN_ENABLED" "${consent_audit_chain}"
append_optional_env "HUSSH_TRUSTED_DEVICE_ENABLED" "${trusted_device_enabled}"
append_optional_env "HUSSH_POD_FILES_ENABLED" "${pod_files_enabled}"
# Dev Confidential Sandbox (ACE) runtime bindings (dev-only; empty elsewhere).
append_optional_env "HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED" "${agent_sandbox_cutover_enabled}"
case "${_DEPLOY_ENV}:${_PUPPY_ONE_ENABLED:-}" in
  dev:0) append_optional_env "HUSSH_PUPPY_SANDBOX_RELAY_ENABLED" "0" ;;
  dev:1|dev:) append_optional_env "HUSSH_PUPPY_SANDBOX_RELAY_ENABLED" "1" ;;
  uat:1|production:1) append_optional_env "HUSSH_PUPPY_SANDBOX_RELAY_ENABLED" "${_DEPLOY_ENV}" ;;
  uat:*|production:*) append_optional_env "HUSSH_PUPPY_SANDBOX_RELAY_ENABLED" "0" ;;
esac
# BEGIN HUB CUSTODY CLOUD KMS
# All shared Hubs bind the key for reads. The envelope selects its own decoder.
# Phase 1 (26.12.12): keep production and dark writes readable by 00461-cat.
# Switch writes only once every eligible rollback also has KMS read access.
hub_custody_kms_backend=""
hub_custody_kms_key=""
if [[ -z "${commerce_preview_prefix:-}" ]]; then
  case "${_DEPLOY_ENV}:${PROJECT_ID}" in
    dev:hushh-pda-dev|uat:hushh-pda-uat|production:hushh-pda)
      hub_custody_kms_key="projects/${PROJECT_ID}/locations/us-central1/keyRings/hussh-hub-custody/cryptoKeys/pod-dek-wrap"
      if ! gcloud kms keys describe "${hub_custody_kms_key}" --project="$PROJECT_ID" >/dev/null 2>&1; then
        echo "Hub custody KMS: key pod-dek-wrap is missing or unreadable on ${_DEPLOY_ENV}; refusing to deploy." >&2
        exit 1
      fi
      if [[ "${_DEPLOY_ENV}" == production ]]; then
        hub_custody_kms_backend="hub_aead"
      else
        hub_custody_kms_backend="gcp_kms"
      fi
      ;;
  esac
fi
append_optional_env "HUSSH_HUB_CUSTODY_KMS_BACKEND" "${hub_custody_kms_backend}"
append_optional_env "HUSSH_HUB_GCP_KMS_KEY" "${hub_custody_kms_key}"
# END HUB CUSTODY CLOUD KMS
append_optional_env "HUSSH_HUB_STORAGE_PREFIX_BASE_URL" "${hub_storage_prefix_base_url}"
append_optional_env "HUSSH_HUB_STORAGE_TOKEN_PROVIDER" "${hub_storage_token_provider}"
append_optional_env "HUSSH_POD_STORAGE_GATEWAY_GCS_BUCKET" "${pod_storage_gateway_gcs_bucket}"
append_optional_env "HUSSH_SANDBOX_EDGE_PUBLIC_URL" "${sandbox_edge_public_url}"
append_optional_env "HUSSH_SOURCE_POD_RETIREMENT_SWEEP_ENABLED" "${source_pod_retirement_sweep_enabled}"
append_optional_secret "${dev_custody_broker_seal_key_secret}" "HUSSH_CUSTODY_BROKER_SEAL_KEY"
append_optional_secret "${dev_sandbox_identity_master_key_secret}" "HUSSH_SANDBOX_IDENTITY_MASTER_KEY"
# Ed25519 consent signing (dev only; every value is empty elsewhere). The PRIVATE
# key rides Secret Manager only -- never an env literal -- and the PUBLIC map is
# mounted as hub env, which is exactly what gcp_backend's pod render reads to hand
# verification keys to every pod rendered after the flip.
append_optional_env "CONSENT_TOKEN_SIGNING_ALG" "${consent_signing_alg}"
append_optional_env "CONSENT_ED25519_KID" "${consent_ed25519_kid}"
append_optional_secret "${dev_consent_ed25519_private_secret}" "CONSENT_ED25519_PRIVATE_KEY"
append_optional_secret "${dev_consent_ed25519_public_keys_secret}" "CONSENT_ED25519_PUBLIC_KEYS"
# The audit chain's SEPARATE signing key. Same shape, different key, on purpose:
# whoever can mint a permission must not thereby be able to rewrite the record of
# having minted it.
append_optional_env "CONSENT_AUDIT_SIGNING_ALG" "${consent_audit_signing_alg}"
append_optional_env "CONSENT_AUDIT_ED25519_KID" "${consent_audit_ed25519_kid}"
append_optional_secret "${dev_consent_audit_private_secret}" "CONSENT_AUDIT_ED25519_PRIVATE_KEY"
append_optional_secret "${dev_consent_audit_public_keys_secret}" "CONSENT_AUDIT_ED25519_PUBLIC_KEYS"
# Independent hub metadata authority. Only the public map is projected to pods.
append_optional_env "OWNER_FEED_SIGNING_ALG" "${owner_feed_signing_alg}"
append_optional_env "OWNER_FEED_ED25519_KID" "${owner_feed_ed25519_kid}"
append_optional_secret "${dev_owner_feed_private_secret}" "OWNER_FEED_ED25519_PRIVATE_KEY"
if [[ "${_DEPLOY_ENV}" == "uat" && -z "${commerce_preview_prefix:-}" ]]; then
  append_optional_secret "GOOGLE_UAT_MAIL_WEB_CLIENT_ID" "GOOGLE_UAT_MAIL_WEB_CLIENT_ID"
fi
append_optional_secret "${dev_owner_feed_public_keys_secret}" "OWNER_FEED_ED25519_PUBLIC_KEYS"
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  for connector_pin in GOOGLE_IOS_CONNECTOR_CLIENT_ID GOOGLE_WEB_OAUTH_CLIENT_ID GOOGLE_ANDROID_CONNECTOR_CLIENT_ID \
    GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED GOOGLE_CONNECTOR_OAUTH_PROJECT; do
    append_optional_secret "${connector_pin}" "${connector_pin}"
  done
fi
if [[ ( "${_DEPLOY_ENV}" == "uat" || "${_DEPLOY_ENV}" == "production" ) && -z "${commerce_preview_prefix:-}" ]]; then
  append_optional_secret "GOOGLE_IOS_CONNECTOR_CLIENT_ID" "GOOGLE_IOS_CONNECTOR_CLIENT_ID"
  append_optional_secret "GOOGLE_ANDROID_CONNECTOR_CLIENT_ID" "GOOGLE_ANDROID_CONNECTOR_CLIENT_ID"
  append_optional_secret "GOOGLE_CONNECTOR_OAUTH_PROJECT" "GOOGLE_CONNECTOR_OAUTH_PROJECT"
  append_optional_secret "GOOGLE_WEB_OAUTH_CLIENT_ID" "GOOGLE_WEB_OAUTH_CLIENT_ID"
fi
# The other half of durable state. A SECRET, not an env literal: it derives every
# managed pod's sealing keys, so it is the one value that must never appear in a
# deploy log or a service description. append_optional_secret probes Secret Manager
# and, when the secret is absent, logs "Skipping optional secret" and moves on --
# which pairs with `custody_configured()` returning False, so the hub renders pods
# without durability rather than failing the deploy. Read that line in the build log
# before concluding durability is on.
append_optional_secret "${dev_pod_key_master_secret}" "HUSSH_POD_KEY_MASTER"

# BEGIN CAPABILITY DEPENDENCY CLOSURE GATE
# Fail closed in <1s before creating or promoting a backend revision when any
# enabled runtime capability lacks its asymmetric signing, custody, or safety
# boundaries, or when Dev-only flags leak into UAT or Production.
if [[ "${_DEPLOY_ENV}" == "uat" || "${_DEPLOY_ENV}" == "production" || "${_DEPLOY_ENV}" == "prod" ]]; then
  if [[ -n "${dev_simulation_enabled:-}" && "${dev_simulation_enabled}" != "false" && "${dev_simulation_enabled}" != "0" ]]; then
    echo "Capability closure failed: HUSHH_DEV_SIMULATION_ENABLED is forbidden on ${_DEPLOY_ENV}." >&2
    exit 1
  fi
  if [[ -n "${user_gcp_live:-}" || -n "${user_gcp_substrate_apply:-}" || -n "${consent_plane_sa:-}" || -n "${pod_ingress:-}" ]]; then
    echo "Capability closure failed: BYOC live provisioning flags must stay unset on ${_DEPLOY_ENV}." >&2
    exit 1
  fi
fi
if [[ "${agent_sandbox_cutover_enabled:-}" == "1" || "${agent_sandbox_cutover_enabled:-}" == "true" ]]; then
  for _closure_pair in \
    "HUSSH_SANDBOX_EDGE_PUBLIC_URL:${sandbox_edge_public_url:-}" \
    "PERSONAL_AGENT_ENABLED:${personal_agent_enabled:-}" \
    "HUSSH_TRUSTED_DEVICE_ENABLED:${trusted_device_enabled:-}" \
    "HUSSH_CUSTODY_BROKER_SEAL_KEY:${dev_custody_broker_seal_key_secret:-}" \
    "HUSSH_SANDBOX_IDENTITY_MASTER_KEY:${dev_sandbox_identity_master_key_secret:-}" \
    "CONSENT_TOKEN_SIGNING_ALG:${consent_signing_alg:-}" \
    "CONSENT_ED25519_KID:${consent_ed25519_kid:-}" \
    "CONSENT_ED25519_PRIVATE_KEY:${dev_consent_ed25519_private_secret:-}" \
    "CONSENT_ED25519_PUBLIC_KEYS:${dev_consent_ed25519_public_keys_secret:-}" \
    "OWNER_FEED_SIGNING_ALG:${owner_feed_signing_alg:-}" \
    "OWNER_FEED_ED25519_KID:${owner_feed_ed25519_kid:-}" \
    "OWNER_FEED_ED25519_PRIVATE_KEY:${dev_owner_feed_private_secret:-}" \
    "OWNER_FEED_ED25519_PUBLIC_KEYS:${dev_owner_feed_public_keys_secret:-}"; do
    _closure_name="${_closure_pair%%:*}"
    _closure_val="${_closure_pair#*:}"
    if [[ -z "${_closure_val}" ]]; then
      echo "Capability closure failed: Confidential Sandbox cutover requires ${_closure_name} on ${_DEPLOY_ENV}." >&2
      exit 1
    fi
  done
  if [[ "${_DEPLOY_ENV}" != "dev" ]]; then
    _has_hub_identity_auth="false"
    for _ev in "${env_vars[@]}"; do
      if [[ "${_ev}" == "POD_HUB_IDENTITY_AUTH_ENABLED=true" ]]; then
        _has_hub_identity_auth="true"
        break
      fi
    done
    if [[ "${_has_hub_identity_auth}" != "true" ]]; then
      echo "Capability closure failed: non-dev Confidential Sandbox cutover requires POD_HUB_IDENTITY_AUTH_ENABLED=true." >&2
      exit 1
    fi
  fi
elif [[ -n "${sandbox_edge_public_url:-}" ]]; then
  echo "Capability closure failed: HUSSH_SANDBOX_EDGE_PUBLIC_URL is set without HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED." >&2
  exit 1
fi
# END CAPABILITY DEPENDENCY CLOSURE GATE

# Join with '|' (not ',') so env VALUES may themselves contain commas.
# Paired with gcloud's alternate-delimiter syntax on --set-env-vars below.
# The eligible rollback retains the live route. Only the primary gets stage bindings.
dark_candidate_env=""
if [[ -n "$_DARK_EDGE_ROUTE" ]]; then
  [[ -n "$sandbox_edge_public_url" && -n "$stage_hub_url" ]] || exit 1
  dark_url="$(python3 scripts/deploy/dark_sandbox_route.py \
    --tag "${_DARK_EDGE_ROUTE%%:*}" --public "${_DARK_EDGE_ROUTE#*:}")"
  dark_vars=()
  for entry in "${env_vars[@]}"; do
    case "$entry" in
      HUSHH_TRAFFIC_POSTURE=*)
        # Override drains otherwise inherited via BACKEND_RUNTIME_CONFIG_JSON.
        dark_vars+=("REFERRAL_SCORING_DRAIN_ENABLED=false" "MAIL_SCHEDULED_DRAIN_ENABLED=false")
        entry="HUSHH_TRAFFIC_POSTURE=stage_dark" ;;
      # Paid Answer workers also admit work via the payments flag alone.
      DRIVE_WORK_DRAIN_ENABLED=*|DRIVE_ISSUED_MAINTENANCE_ENABLED=*|ANSWER_WORK_DRAIN_ENABLED=*|CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED=*|PKM_ANSWER_PAYMENTS_ENABLED=*)
        entry="${entry%%=*}=false" ;;
      HUSSH_HUB_BASE_URL=*)
        dark_vars+=("HUSSH_STAGE_HUB_BASE_URL=$stage_hub_url")
        entry="HUSSH_HUB_BASE_URL=$stage_hub_url" ;;
      HUSSH_HUB_STORAGE_PREFIX_BASE_URL=*)
        dark_vars+=("HUSSH_STAGE_HUB_STORAGE_PREFIX_BASE_URL=$stage_hub_storage_prefix_base_url")
        entry="HUSSH_HUB_STORAGE_PREFIX_BASE_URL=$stage_hub_storage_prefix_base_url" ;;
      HUSSH_SANDBOX_EDGE_PUBLIC_URL=*) entry="HUSSH_SANDBOX_EDGE_PUBLIC_URL=$dark_url" ;;
    esac
    dark_vars+=("$entry")
  done
  dark_candidate_env="$(IFS='|'; echo "${dark_vars[*]}")"
fi
env_var_string="$(IFS='|'; echo "${env_vars[*]}")"
deploy_labels="managed-by=hushh-github-actions,deploy-env=${_DEPLOY_ENV},deploy-source=${_DEPLOY_SOURCE},deploy-sha=${_DEPLOY_SHA},github-run-id=${_GITHUB_RUN_ID},account-deletion-contract=v201"
if [[ "${_DEPLOY_ENV}" == uat ]]; then
  deploy_labels+=",managed-default=${managed_provider}"
fi
if [[ -n "${_HUSHH_ONE_VOICE_VERTEX_PROJECT}" ]]; then
  deploy_labels="${deploy_labels},one-voice-vertex-project=${_HUSHH_ONE_VOICE_VERTEX_PROJECT}"
  if [[ -n "${_VERTEX_LIVE_MODEL_ID}" ]]; then
    live_model_label="$(printf '%s' "${_VERTEX_LIVE_MODEL_ID}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_-' '-' | cut -c1-63)"
    deploy_labels="${deploy_labels},one-voice-live-model=${live_model_label}"
  fi
fi

# Dev hub uses UAT-sized resources; owner pods retain their own limits.
# Max instances stays at the lane's declared value. The 2026-09-30 raise from 3 to
# 5 meant a rollout ran 10 instances side by side, and dev Cloud SQL reached 99 of
# its 100 connections on 2026-10-01 and 2026-10-02. See
# consent-protocol/tests/test_database_connection_ceiling.py.
# Only legacy template defaults change; explicit overrides stay authoritative.
# BEGIN DEV HUB CAPACITY DEFAULTS
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  [[ "${_CLOUD_RUN_MEMORY}" != "1Gi" ]] || _CLOUD_RUN_MEMORY="4Gi"
  [[ "${_CLOUD_RUN_CPU}" != "1" ]] || _CLOUD_RUN_CPU="2"
  [[ "${_CLOUD_RUN_CONCURRENCY}" != "80" ]] || _CLOUD_RUN_CONCURRENCY="40"
fi
# END DEV HUB CAPACITY DEFAULTS

image_reference="${_IMAGE_REFERENCE}"
if [[ -z "${image_reference}" ]]; then
  image_reference="gcr.io/$PROJECT_ID/consent-protocol:${_IMAGE_TAG}"
fi
if [[ "${_SKIP_IMAGE_BUILD}" == "true" && "${image_reference}" != *"@sha256:"* ]]; then
  echo "Prebuilt backend deploy requires an immutable sha256 image digest." >&2
  exit 1
fi

cmd=(
  gcloud run deploy "${_BACKEND_SERVICE}"
  "--image=${image_reference}"
  # Restore the image launcher; retained capacity/rollback revisions may have
  # an explicit one-worker command that overrides WEB_CONCURRENCY on redeploy.
  "--command="
  "--args="
  "--region=${_REGION}"
  "--platform=managed"
  "--service-account=${_RUNTIME_SERVICE_ACCOUNT}"
  "--port=8080"
  "--memory=${_CLOUD_RUN_MEMORY}"
  "--cpu=${_CLOUD_RUN_CPU}"
  # Preserve main's shared-runtime warmup/background CPU contract plus startup boost.
  "--no-cpu-throttling"
  "--cpu-boost"
  "--concurrency=${_CLOUD_RUN_CONCURRENCY}"
  "--timeout=3600"
  "--session-affinity"
  "--labels=${deploy_labels}"
  # An EXPLICIT HTTP startup probe, on every lane.
  #
  # Cloud Run's default startup probe is a TCP connect, and gunicorn's master
  # binds :8080 before forking. A revision whose workers die on import therefore
  # passes the probe and is reported Ready + ContainerHealthy while returning 503
  # to every request -- observed on a hub revision in hushh-pda-dev on 2026-08-04,
  # and previously on a pod, which is why render_deploy_config already sets one.
  # Anything reading the Ready condition (deploy gates, uptime checks, the
  # reconcile loop) inherits that lie, so the probe is fixed at the source.
  #
  # 10s x 24 = 240s, which is the same window Cloud Run already allowed for the
  # default probe -- so a revision that starts as fast as it does today cannot
  # newly fail a deploy. What changes is that "started" now means "served /health"
  # rather than "opened a socket".
  "--startup-probe=httpGet.path=/health,periodSeconds=10,failureThreshold=24,timeoutSeconds=5"
  "--set-env-vars=^|^${env_var_string}"
  "--set-secrets=${secrets}"
)

if [[ -n "$_DARK_EDGE_ROUTE" ]]; then
  # Match the two-revision reservation. Never resize the public service.
  [[ "$worker_count:${_DB_POOL_MAX_SIZE}:${_DB_SQLALCHEMY_POOL_SIZE}:${_DB_SQLALCHEMY_MAX_OVERFLOW}" == 1:4:3:0 ]] || {
    echo "Unreviewed dark API worker or pool sizing." >&2
    exit 1
  }
  cmd+=("--max-instances=2")
else
  cmd+=("--max=${_CLOUD_RUN_MAX_INSTANCES}" "--min=${_CLOUD_RUN_MIN_INSTANCES}" "--max-instances=${_CLOUD_RUN_MAX_INSTANCES}")
fi

# The dark stage keeps one warm copy until its tag moves to a newer proven stage.
if [[ -n "$_DARK_EDGE_ROUTE" || "${backend_revision_min_instances:-0}" == "1" ]]; then
  cmd+=("--min-instances=1")
else
  cmd+=("--min-instances=0")
fi

if [[ -n "${_CLOUD_RUN_SCALING_CONCURRENCY_TARGET:-}" ]]; then
  cmd+=("--scaling-concurrency-target=${_CLOUD_RUN_SCALING_CONCURRENCY_TARGET}")
fi

# Preview IAM admission belongs to the workflow after authenticated candidate
# health and application traffic promotion. Leave existing service IAM unchanged.
if [[ -z "${commerce_preview_prefix:-}" && -z "$_DARK_EDGE_ROUTE" ]]; then
  cmd+=("--allow-unauthenticated")
fi

# Preserve the dev-only liveness rehearsal. Owner pods retain their independently
# selected CPU/scaling policy; this script deploys the shared backend only.
if [[ "${_DEPLOY_ENV}" == "dev" && -z "${commerce_preview_prefix:-}" ]]; then
  cmd+=("--liveness-probe=httpGet.path=/health,periodSeconds=30,failureThreshold=3,timeoutSeconds=5,initialDelaySeconds=60")
fi

if [[ "${_CLOUD_RUN_NO_TRAFFIC}" == "true" ]]; then
  cmd+=("--no-traffic")
  if [[ -n "${_CLOUD_RUN_TAG}" ]]; then
    cmd+=("--tag=${_CLOUD_RUN_TAG}")
  fi
fi

if [[ -n "${_CLOUDSQL_INSTANCES}" ]]; then
  cmd+=("--add-cloudsql-instances=${_CLOUDSQL_INSTANCES}")
fi

if [[ -n "${_VPC_CONNECTOR}" ]]; then
  cmd+=("--vpc-connector=${_VPC_CONNECTOR}" "--vpc-egress=private-ranges-only")
else
  cmd+=("--clear-vpc-connector")
fi

deploy_phone_phase "${_PHONE_DEPLOY_PHASE}" "${_PHONE_ROLLBACK_SHA}" "${_PHONE_ROLLBACK_IMAGE_REFERENCE}" "${_DEPLOY_ENV}" "${PROJECT_ID}" "${_CLOUD_RUN_NO_TRAFFIC}" "${cmd[@]}"
