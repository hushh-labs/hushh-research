#!/usr/bin/env bash
set -euo pipefail

MANIFEST_PATH="${1:-scripts/test-ci.manifest.txt}"
PROTOCOL_TEST_PARTITION="${PROTOCOL_TEST_PARTITION:-all}"
case "$PROTOCOL_TEST_PARTITION" in
  all|parallel|database) ;;
  *) echo "Unknown backend test partition: $PROTOCOL_TEST_PARTITION" >&2; exit 2 ;;
esac

PYTHON_BIN="${PYTHON_BIN:-}"
if [ -z "$PYTHON_BIN" ]; then
  if [ -x .venv/bin/python ]; then
    PYTHON_BIN=".venv/bin/python"
  elif command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="python3"
  else
    PYTHON_BIN="python"
  fi
fi

if [ -n "${ONE_COMMAND_TEST_DATABASE_URL:-}" ]; then
  # All database fixture families must see the same disposable service before
  # any test can create schemas, databases or migration objects.
  PYTHONPATH=. "$PYTHON_BIN" -m tests.helpers.isolated_postgres
fi

if [ ! -f "$MANIFEST_PATH" ]; then
  echo "Missing backend CI test manifest: $MANIFEST_PATH" >&2
  exit 1
fi

TESTS=()
while IFS= read -r test_file; do
  TESTS+=("$test_file")
done <<EOF
$(grep -vE '^[[:space:]]*(#|$)' "$MANIFEST_PATH")
EOF

if [ "${#TESTS[@]}" -eq 0 ]; then
  echo "Backend CI test manifest is empty: $MANIFEST_PATH" >&2
  exit 1
fi

missing=0
for test_file in "${TESTS[@]}"; do
  if [ ! -f "$test_file" ]; then
    echo "Missing backend CI test file referenced in manifest: $test_file" >&2
    missing=1
  fi
done

if [ "$missing" -ne 0 ]; then
  exit 1
fi

# A pull request to dev may run only the tests its changes can affect. ci.yml
# names them after scripts/ci/backend_test_selection.py; the merge queue always
# runs the whole manifest. An unknown scope or file fails rather than shrinks.
case "${PROTOCOL_TEST_SCOPE:-all}" in
  all) ;;
  affected)
    SELECTED=" ${PROTOCOL_SELECTED_TESTS:-} "
    AFFECTED_TESTS=()
    for test_file in "${TESTS[@]}"; do
      if [[ "$SELECTED" == *" $test_file "* ]]; then AFFECTED_TESTS+=("$test_file"); fi
    done
    read -r -a REQUESTED <<<"${PROTOCOL_SELECTED_TESTS:-}" || true
    if [ "${#AFFECTED_TESTS[@]}" -ne "${#REQUESTED[@]}" ]; then
      echo "Affected backend tests do not match the manifest." >&2
      exit 2
    fi
    if [ "${PROTOCOL_PARALLEL_SHARD_INDEX:-1}" != 1 ] || [ "${PROTOCOL_DATABASE_SHARD_INDEX:-1}" != 1 ]; then
      echo "Affected backend tests run in the first shard only." >&2
      exit 2
    fi
    unset PROTOCOL_PARALLEL_SHARD_COUNT PROTOCOL_PARALLEL_SHARD_INDEX
    unset PROTOCOL_DATABASE_SHARD_COUNT PROTOCOL_DATABASE_SHARD_INDEX
    echo "Running ${#AFFECTED_TESTS[@]} affected of ${#TESTS[@]} backend test files; the merge queue runs all."
    TESTS=(${AFFECTED_TESTS[@]+"${AFFECTED_TESTS[@]}"})
    ;;
  *) echo "Unknown backend test scope: $PROTOCOL_TEST_SCOPE" >&2; exit 2 ;;
esac

# The manifest runs in parallel, one pytest-xdist worker per CPU. This script is
# the switch: CI (protocol-check) and the local `orchestrate.sh core` stage both
# reach it through backend-check.sh, so there is no flag to forget or to turn
# off. `--dist loadfile` keeps each file within a shard on one worker, in file
# order, so module-scoped fixtures and in-file ordering behave exactly as they
# do serially; isolation ACROSS files is what parallelism tests, and
# tests/conftest.py gives each worker its own offline database for that.
#
# Measured 2026-09-26 on the full manifest (see docs/operations/releases/ci.md):
# serial vs parallel, same pass count, three clean parallel runs.
#
# The *_postgres.py files and the legacy-named Drive sharing, trusted-auto, owner
# scenario and Feed suites are the exception and run serially afterwards. They
# share ONE real database (ONE_COMMAND_TEST_DATABASE_URL), and although each
# test gets its own schema, Postgres catalog work is database-wide: two workers
# raced on `CREATE EXTENSION pgcrypto` (UniqueViolation on
# pg_extension_name_index, first parallel CI run), and a migration reading
# pg_constraint hit "could not open relation" while another worker dropped its
# test schema. Neither is a product defect; both are shared-database artefacts,
# so those files keep the serial run they had before.
# Bound local xdist even when the caller exports CI=true.
if [ "${GITHUB_ACTIONS:-}" != true ]; then
  case "${PYTEST_XDIST_AUTO_NUM_WORKERS:-}" in
    1|2) ;;
    *) export PYTEST_XDIST_AUTO_NUM_WORKERS=2 ;;
  esac
fi
PYTEST_PARALLEL_ARGS=(-n auto --dist loadfile)

PARALLEL_TESTS=()
POSTGRES_TESTS=()
for test_file in ${TESTS[@]+"${TESTS[@]}"}; do
  case "$test_file" in
    *_postgres.py|tests/test_floci_umbrella_cell_and_hosted_azure.py|tests/services/test_document_delivery*.py|tests/test_hashcoin_wallet.py|tests/services/test_drive_sharing_store.py|tests/services/test_drive_trusted_auto.py|tests/services/test_drive_owner_meeting_notes_scenario.py|tests/services/test_drive_feed_projection.py|tests/services/test_drive_request_payment_v1_lane.py) POSTGRES_TESTS+=("$test_file") ;;
    *) PARALLEL_TESTS+=("$test_file") ;;
  esac
done

# GitHub may split the shared-database files across independent runners, each
# with its own PostgreSQL service, and split the parallel suite across shards.
# Files remain serial within each database runner. Validate the complete
# manifest before filtering so a missing file cannot be hidden by assigning it
# to another shard. Local runs remain unsharded.
if [ -n "${PROTOCOL_PARALLEL_SHARD_COUNT:-}" ] || [ -n "${PROTOCOL_PARALLEL_SHARD_INDEX:-}" ]; then
  if [ "$PROTOCOL_TEST_PARTITION" != "parallel" ] || [ "${PROTOCOL_PARALLEL_SHARD_COUNT:-}" != "3" ]; then
    echo "Parallel sharding requires the parallel partition and reviewed 3-shard count" >&2
    exit 2
  fi
  if ! [[ "${PROTOCOL_PARALLEL_SHARD_INDEX:-}" =~ ^[1-9][0-9]*$ ]] \
    || [ "$PROTOCOL_PARALLEL_SHARD_INDEX" -gt "$PROTOCOL_PARALLEL_SHARD_COUNT" ]; then
    echo "Parallel shard index must be between 1 and $PROTOCOL_PARALLEL_SHARD_COUNT" >&2
    exit 2
  fi
  SHARDED_PARALLEL_TESTS=()
  # xdist starts the files with the most tests first, not the slowest. These took
  # 29 to 116 s each on hosted runners (27 December 2026); starting them late
  # left the other workers idle. Start them first. Only the order changes.
  SLOW_PARALLEL_TESTS=()
  PYTEST_PARALLEL_ARGS+=(--no-loadscope-reorder)
  position=0
  for test_file in "${PARALLEL_TESTS[@]}"; do
    target_shard=$((position % PROTOCOL_PARALLEL_SHARD_COUNT + 1))
    # Keep the three long, independently provisioned PostgreSQL runs apart.
    # Count both files in the rotation so unrelated assignments stay stable.
    case "$test_file" in
      tests/test_migrations_are_replay_safe.py)
        # Move just one parameter. Shard 1 retains canonical-417 and future cases.
        moved_case="${test_file}::test_private_agent_graduation_preserves_owners_and_refuses_drift[accepted-dev-972]"
        target_shard=1
        if [ "$PROTOCOL_PARALLEL_SHARD_INDEX" = 1 ]; then
          PYTEST_PARALLEL_ARGS+=("--deselect=$moved_case")
        elif [ "$PROTOCOL_PARALLEL_SHARD_INDEX" = 2 ]; then
          SLOW_PARALLEL_TESTS+=("$moved_case")
        fi
        ;;
      tests/test_endpoint_version_across_homes.py) target_shard=3 ;;
    esac
    if [ "$target_shard" -eq "$PROTOCOL_PARALLEL_SHARD_INDEX" ]; then
      case "$test_file" in
        tests/test_migrations_are_replay_safe.py|tests/services/test_drive_search_performance_proof.py|tests/test_azure_vm_lifecycle.py|tests/test_pod_history_checkpoint.py|tests/test_personal_agent_notification_checkpoint.py|tests/test_data_model_audit_script.py|tests/test_personal_agent_notification_account_limit.py|tests/test_personal_agent_renewal_authority.py)
          SLOW_PARALLEL_TESTS+=("$test_file") ;;
        *) SHARDED_PARALLEL_TESTS+=("$test_file") ;;
      esac
    fi
    position=$((position + 1))
  done
  SHARDED_PARALLEL_TESTS=(
    ${SLOW_PARALLEL_TESTS[@]+"${SLOW_PARALLEL_TESTS[@]}"}
    ${SHARDED_PARALLEL_TESTS[@]+"${SHARDED_PARALLEL_TESTS[@]}"}
  )
  if [ "${#SHARDED_PARALLEL_TESTS[@]}" -eq 0 ]; then
    echo "Parallel shard contains no tests" >&2
    exit 2
  fi
  PARALLEL_TESTS=("${SHARDED_PARALLEL_TESTS[@]}")
fi

PRIVATE_SERVER_TESTS=()
if [ -n "${PROTOCOL_DATABASE_SHARD_COUNT:-}" ] || [ -n "${PROTOCOL_DATABASE_SHARD_INDEX:-}" ]; then
  case "${PROTOCOL_TEST_PARTITION}:${PROTOCOL_DATABASE_SHARD_COUNT:-}" in
    database:2|database:4|database:8) ;;
    *)
      echo "Database sharding requires the database partition and reviewed 2, 4 or 8 shards" >&2
      exit 2
      ;;
  esac
  if ! [[ "${PROTOCOL_DATABASE_SHARD_INDEX:-}" =~ ^[1-9][0-9]*$ ]] \
    || [ "$PROTOCOL_DATABASE_SHARD_INDEX" -gt "$PROTOCOL_DATABASE_SHARD_COUNT" ]; then
    echo "Database shard index must be between 1 and $PROTOCOL_DATABASE_SHARD_COUNT" >&2
    exit 2
  fi
  SHARDED_POSTGRES_TESTS=()
  position=0
  # The slowest files (27 December 2026) have a fixed shard. Test counts do not
  # predict time. All other files, new ones included, rotate. The modulo also
  # keeps these valid for two shards.
  #
  # Files listed here only use their own disposable server, never the shared
  # database, so each shard runs them in a second serial line beside it.
  # tests/helpers/postgres_budget.py still admits one such server at a time.
  # An unlisted file runs on the shared line: always correct, only slower.
  PRIVATE_SERVER_FILES="
    tests/test_account_deletion_with_setup_intent_postgres.py
    tests/test_account_erasure_lock_timeout_postgres.py
    tests/test_azure_model_maintenance_postgres.py
    tests/test_azure_partial_setup_erasure_postgres.py
    tests/test_azure_resource_teardown_postgres.py
    tests/test_azure_setup_authority_postgres.py
    tests/test_azure_vm_upgrade_postgres.py
    tests/test_byoc_setup_job_azure_admission_postgres.py
    tests/test_circle_origin_replay_postgres.py
    tests/test_consumer_consent_replay_postgres.py
    tests/test_data_model_audit_postgres.py
    tests/test_fleet_sweep_lock_postgres.py
    tests/test_floci_umbrella_cell_and_hosted_azure.py
    tests/test_gcp_notification_upgrade_recovery_postgres.py
    tests/test_gcp_runtime_quota_grant_postgres.py
    tests/test_google_recorded_setup_is_ready_postgres.py
    tests/test_hosted_bootstrap_reconciliation_postgres.py
    tests/test_hosted_files_admission_postgres.py
    tests/test_hosted_files_erasure_postgres.py
    tests/test_hosted_pilot_admission_postgres.py
    tests/test_hosted_pod_bootstrap_postgres.py
    tests/test_hosted_pod_direct_postgres.py
    tests/test_hosted_pod_preparation_postgres.py
    tests/test_hosting_choice_backfill_postgres.py
    tests/test_legacy_cloud_removal_postgres.py
    tests/test_migration_ledger_atomicity_postgres.py
    tests/test_owner_direct_widen_postgres.py
    tests/test_personal_agent_cloud_removal_postgres.py
    tests/test_personal_agent_never_hosted_erasure_postgres.py
    tests/test_personal_agent_placement_detach_postgres.py
    tests/test_personal_agent_provision_after_detach_postgres.py
    tests/test_personal_agent_standby_store_postgres.py
    tests/test_personal_agent_standby_swap_postgres.py
    tests/test_phone_linked_deletion_postgres.py
    tests/test_phone_transfer_postgres.py
    tests/test_pkm_engine_conformance_postgres.py
    tests/test_pod_external_ingress_admission_postgres.py
    tests/test_pod_files_selection_postgres.py
    tests/test_pod_key_pull_during_attach_postgres.py
    tests/test_pod_request_signing_postgres.py
    tests/test_pod_scheduled_continuation_postgres.py
    tests/test_pod_signing_key_rotation_postgres.py
    tests/test_pod_standby_sync_postgres.py
    tests/test_pod_upgrade_lease_against_postgres.py
    tests/test_private_agent_adoption_postgres.py
    tests/test_source_pod_retirement_postgres.py
  "
  private_position=0
  for test_file in "${POSTGRES_TESTS[@]}"; do
    private=0
    case "$PRIVATE_SERVER_FILES" in *" $test_file"$'\n'*) private=1 ;; esac
    case "$test_file" in
      tests/test_private_agent_adoption_postgres.py|tests/services/test_drive_pay_stream_acceptance_postgres.py) slot=0 ;;
      tests/test_account_erasure_lock_timeout_postgres.py|tests/services/test_drive_autoshare_pay_then_stream_postgres.py) slot=1 ;;
      tests/test_hosted_pilot_admission_postgres.py|tests/services/test_drive_request_bulk_postgres.py) slot=2 ;;
      # Needs both servers; pair with short private files on 8 shards.
      tests/test_hosted_pod_preparation_postgres.py|tests/services/test_drive_packet_public_preferences_postgres.py) slot=3 ;;
      tests/test_legacy_cloud_removal_postgres.py|tests/services/test_drive_reusable_packets_postgres.py) slot=4 ;;
      tests/test_azure_resource_teardown_postgres.py|tests/services/test_drive_owner_search_postgres.py) slot=5 ;;
      tests/test_pod_files_selection_postgres.py|tests/test_azure_vm_upgrade_postgres.py|tests/test_azure_setup_authority_postgres.py|tests/services/test_product_activity_postgres.py) slot=6 ;;
      tests/test_byoc_setup_job_azure_admission_postgres.py|tests/test_floci_umbrella_cell_and_hosted_azure.py) slot=7 ;;
      *)
        if [ "$private" = 1 ]; then
          # The first shard's private line is already full with its slowest file.
          slot=$((private_position % (PROTOCOL_DATABASE_SHARD_COUNT - 1) + 1)); private_position=$((private_position + 1))
        else
          slot=$position; position=$((position + 1))
        fi
        ;;
    esac
    if [ "$((slot % PROTOCOL_DATABASE_SHARD_COUNT + 1))" -eq "$PROTOCOL_DATABASE_SHARD_INDEX" ]; then
      if [ "$private" = 1 ]; then
        PRIVATE_SERVER_TESTS+=("$test_file")
      else
        SHARDED_POSTGRES_TESTS+=("$test_file")
      fi
    fi
  done
  if [ "${#SHARDED_POSTGRES_TESTS[@]}" -eq 0 ]; then
    # Nothing to run beside: the private files are this shard's only line.
    SHARDED_POSTGRES_TESTS=(${PRIVATE_SERVER_TESTS[@]+"${PRIVATE_SERVER_TESTS[@]}"})
    PRIVATE_SERVER_TESTS=()
  fi
  if [ "${#SHARDED_POSTGRES_TESTS[@]}" -eq 0 ]; then
    echo "Database shard contains no tests" >&2
    exit 2
  fi
  POSTGRES_TESTS=("${SHARDED_POSTGRES_TESTS[@]}")
fi

CI_OFFLINE_DB_DIR=""
PRIVATE_SERVER_PID=""
CI_PYTEST_ARGS_FILE="$(mktemp "${TMPDIR:-/tmp}/hushh-pytest-args.XXXXXX")"
if [ -z "${OFFLINE_DB_PATH:-}" ]; then
  CI_OFFLINE_DB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hushh-protocol-ci.XXXXXX")"
  OFFLINE_DB_PATH="$CI_OFFLINE_DB_DIR/protocol.db"
fi

cleanup_offline_db() {
  if [ -n "$PRIVATE_SERVER_PID" ]; then
    pkill -P "$PRIVATE_SERVER_PID" 2>/dev/null || true
    wait "$PRIVATE_SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$CI_PYTEST_ARGS_FILE" "$CI_PYTEST_ARGS_FILE.private" "$OFFLINE_DB_PATH.private"
  if [ -n "$CI_OFFLINE_DB_DIR" ] && [ -d "$CI_OFFLINE_DB_DIR" ]; then
    rm -rf "$CI_OFFLINE_DB_DIR"
  fi
}
trap cleanup_offline_db EXIT
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/ci/validation-results.sh"

# pytest_exit ARGS_FILE OFFLINE_DB TEST...: run pytest and return its own status.
# Callers test that status, which turns errexit off in here, so check each step.
pytest_exit() {
  local args_file="$1" offline_db="$2"
  shift 2
  # One argument per line preserves the complete manifest without exceeding
  # Windows' native command-line limit. pytest supports @files since 8.2.
  printf '%s\n' "$@" > "$args_file" || return 126
  if command -v cygpath >/dev/null 2>&1; then
    args_file="$(cygpath -m "$args_file")" || return 126
  fi
  TESTING="${TESTING:-true}" \
  GOOGLE_CLOUD_PROJECT="${GOOGLE_CLOUD_PROJECT:-hushh-ci-test}" \
  DB_OFFLINE="${DB_OFFLINE:-1}" \
  OFFLINE_DB_PATH="$offline_db" \
  APP_SIGNING_KEY="${APP_SIGNING_KEY:-test_secret_key_for_ci_only_32chars_min}" \
  VAULT_DATA_KEY="${VAULT_DATA_KEY:-0000000000000000000000000000000000000000000000000000000000000000}" \
  HUSHH_DEVELOPER_TOKEN="${HUSHH_DEVELOPER_TOKEN:-test_hushh_developer_token_for_ci}" \
  PYTHONPATH=. \
  "$PYTHON_BIN" -m pytest -q "@$args_file"
}

record_pytest() {
  local result="$1"
  # pytest 1 is failed assertions; 2 is interruption/collection, 3-5 are
  # internal/usage/no-collection errors. Only ordinary failures can continue.
  if [ "$result" -eq 2 ]; then exit 130; fi
  if [ "$result" -gt 1 ]; then
    echo "pytest could not complete (exit $result)." >&2
    exit 126
  fi
  validation_record "Backend test partition" "$result"
}

run_pytest() {
  local result=0
  pytest_exit "$CI_PYTEST_ARGS_FILE" "$OFFLINE_DB_PATH" "$@" || result=$?
  record_pytest "$result"
}

if [ "$PROTOCOL_TEST_PARTITION" != "database" ] && [ "${#PARALLEL_TESTS[@]}" -gt 0 ]; then
  run_pytest "${PYTEST_PARALLEL_ARGS[@]}" "${PARALLEL_TESTS[@]}"
fi
if [ "$PROTOCOL_TEST_PARTITION" != "parallel" ] && [ "${#POSTGRES_TESTS[@]}" -gt 0 ]; then
  if [ "${#PRIVATE_SERVER_TESTS[@]}" -eq 0 ]; then
    echo "== Shared-database tests (serial) =="
    run_pytest "${POSTGRES_TESTS[@]}"
  else
    # Two independent serial lines. Both finish before either result counts, so
    # one failure never hides the other. The private line is not given the shared
    # database's address: a file listed by mistake fails there and cannot race.
    echo "== Shared-database tests (serial), private-server tests beside them (serial) =="
    (
      unset ONE_COMMAND_TEST_DATABASE_URL
      pytest_exit "$CI_PYTEST_ARGS_FILE.private" "$OFFLINE_DB_PATH.private" "${PRIVATE_SERVER_TESTS[@]}"
    ) > >(sed -u 's/^/[private server] /') 2>&1 &
    PRIVATE_SERVER_PID=$!
    shared_result=0
    private_result=0
    pytest_exit "$CI_PYTEST_ARGS_FILE" "$OFFLINE_DB_PATH" "${POSTGRES_TESTS[@]}" || shared_result=$?
    wait "$PRIVATE_SERVER_PID" || private_result=$?
    PRIVATE_SERVER_PID=""
    echo "Shared-database tests exited $shared_result; private-server tests exited $private_result."
    record_pytest "$shared_result"
    record_pytest "$private_result"
  fi
fi

# Every test file must at least IMPORT, listed in the manifest or not.
#
# The manifest above names the files CI runs. A file outside it can rot to the
# point of not importing and nothing notices: tests/test_consent_lifecycle_chat.py
# collected ZERO tests for days after `_BackendDirectConfirmationNeeded` was
# removed by an unrelated change, silently dropping twenty functions covering the
# spoken-yes gate on every consent mutation and the fail-closed VAULT_OWNER check.
#
# Collection is cheap -- no test bodies run -- and it is the one check that cannot
# be passed by a file nobody remembered to list. Same defect class as the DCO hook
# that was correct, tracked, and had never run.
#
# It runs once: in the last parallel shard, or in the only job when unsharded.
if [ "$PROTOCOL_TEST_PARTITION" != "database" ] \
  && [ "${PROTOCOL_PARALLEL_SHARD_INDEX:-1}" = "${PROTOCOL_PARALLEL_SHARD_COUNT:-1}" ]; then
  echo "== Verifying every test file still imports =="
  PYTHONPATH=. validation_check "Backend import collection" "$PYTHON_BIN" -m pytest --collect-only -q tests/ >/dev/null
fi

validation_finish
