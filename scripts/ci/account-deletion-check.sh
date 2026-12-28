#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
source "$REPO_ROOT/scripts/ci/validation-results.sh"
started=$SECONDS
test_dir="$(mktemp -d "${TMPDIR:-/tmp}/hushh-account-deletion.XXXXXX")"
trap 'rm -rf "$test_dir"' EXIT

run_backend=1
if [ "${CI_PROTOCOL_OWNED_DELETION_BACKEND:-0}" = "1" ]; then
  run_backend=0
fi

if [ "$run_backend" -eq 1 ]; then
  echo '== Account deletion: client completion, proxy outcomes and atomic SQL erasure (parallel) =='
else
  echo '== Account deletion: client completion and proxy outcomes (backend deletion contracts owned by full Protocol lane) =='
fi
client_log="$test_dir/client.log"
backend_log="$test_dir/backend.log"

(
  cd "$REPO_ROOT/hushh-webapp" || exit 126
  ./node_modules/.bin/vitest run \
    __tests__/lib/flows/delete-account.test.ts \
    __tests__/app/api/account-delete-proxy.test.ts \
    __tests__/lib/firebase/auth-context-session-invalidation.test.tsx \
    __tests__/app/providers-profile-admission.test.tsx \
    __tests__/components/account-cloud-cleanup.test.tsx \
    __tests__/lib/services/account-cloud-cleanup.test.ts \
    __tests__/lib/profile-action-outcomes.test.ts \
    __tests__/one-voice/account-lifecycle-step.test.ts --maxWorkers=2
) >"$client_log" 2>&1 &
client_pid=$!

backend_pid=""
if [ "$run_backend" -eq 1 ]; then
  (
    cd "$REPO_ROOT/consent-protocol" || exit 126
    TESTING=true DB_OFFLINE=1 OFFLINE_DB_PATH="$test_dir/protocol.db" \
    GOOGLE_CLOUD_PROJECT=hushh-ci-test REQUIRE_ACCOUNT_DELETION_POSTGRES=1 \
    REQUIRE_CONNECTOR_POSTGRES=1 \
    .venv/bin/python -m pytest -q \
      tests/test_account_delete_error_detail.py \
      tests/services/test_account_erasure_covers_every_user_table.py \
      tests/services/test_account_deletion_provider_cleanup.py \
      tests/services/test_external_connector_credentials_service.py \
      tests/services/test_shared_files_lifecycle_postgres.py \
      tests/services/test_shared_files_upload_receipts_postgres.py \
      tests/test_shared_files_upload_sessions.py \
      tests/test_personal_agent_provisioning_service.py \
      tests/test_personal_agent_routes.py \
      tests/test_account_erasure_lock_timeout_postgres.py \
      tests/one_voice/test_tools_account_lifecycle.py \
      tests/one_voice/test_relay_account_lifecycle.py
  ) >"$backend_log" 2>&1 &
  backend_pid=$!
fi

client_result=0
wait "$client_pid" || client_result=$?
cat "$client_log"
validation_record "Account deletion client" "$client_result"

if [ -n "$backend_pid" ]; then
  backend_result=0
  wait "$backend_pid" || backend_result=$?
  cat "$backend_log"
  if [ "$backend_result" -eq 2 ]; then exit 130; fi
  if [ "$backend_result" -ge 3 ]; then
    echo "Account deletion pytest could not complete (exit $backend_result)." >&2
    exit "$backend_result"
  fi
  validation_record "Account deletion backend" "$backend_result"
fi

validation_finish
echo "Account deletion gate passed in $((SECONDS - started))s."
