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
  position=0
  for test_file in "${PARALLEL_TESTS[@]}"; do
    target_shard=$((position % PROTOCOL_PARALLEL_SHARD_COUNT + 1))
    # Renewal, notification and accepted-dev-972 dominated the same lane.
    # Count each file in the rotation so unrelated assignments stay stable.
    case "$test_file" in
      tests/test_migrations_are_replay_safe.py)
        # Move just one parameter. Shard 1 retains canonical-417 and future cases.
        moved_case="${test_file}::test_private_agent_graduation_preserves_owners_and_refuses_drift[accepted-dev-972]"
        target_shard=1
        if [ "$PROTOCOL_PARALLEL_SHARD_INDEX" = 1 ]; then
          PYTEST_PARALLEL_ARGS+=("--deselect=$moved_case")
        elif [ "$PROTOCOL_PARALLEL_SHARD_INDEX" = 2 ]; then
          SHARDED_PARALLEL_TESTS+=("$moved_case")
        fi
        ;;
      tests/test_personal_agent_notification_checkpoint.py) target_shard=1 ;;
      tests/test_personal_agent_renewal_authority.py|tests/test_endpoint_version_across_homes.py) target_shard=3 ;;
    esac
    if [ "$target_shard" -eq "$PROTOCOL_PARALLEL_SHARD_INDEX" ]; then
      SHARDED_PARALLEL_TESTS+=("$test_file")
    fi
    position=$((position + 1))
  done
  if [ "${#SHARDED_PARALLEL_TESTS[@]}" -eq 0 ]; then
    echo "Parallel shard contains no tests" >&2
    exit 2
  fi
  PARALLEL_TESTS=("${SHARDED_PARALLEL_TESTS[@]}")
fi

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
  db_slots=()
  rotating=()
  # Nine files take over half of the measured time (25 December 2026), so each has
  # a fixed shard. Test counts do not predict time. All other files, new ones
  # included, rotate. Preserve the legacy placement when replaying two or four shards.
  pay_slot=1
  pilot_slot=3
  if [ "$PROTOCOL_DATABASE_SHARD_COUNT" = 8 ]; then
    pay_slot=4
    pilot_slot=5
  fi
  for test_file in "${POSTGRES_TESTS[@]}"; do
    case "$test_file" in
      tests/test_private_agent_adoption_postgres.py) slot=0 ;;
      tests/test_account_erasure_lock_timeout_postgres.py) slot=1 ;;
      tests/services/test_drive_autoshare_pay_then_stream_postgres.py) slot=2 ;;
      tests/test_hosted_pod_preparation_postgres.py) slot=3 ;;
      tests/services/test_drive_pay_stream_acceptance_postgres.py) slot=$pay_slot ;;
      tests/test_hosted_pilot_admission_postgres.py) slot=$pilot_slot ;;
      tests/services/test_drive_request_bulk_postgres.py|tests/services/test_drive_reusable_packets_postgres.py) slot=6 ;;
      tests/test_legacy_cloud_removal_postgres.py) slot=7 ;;
      *)
        slot=${#rotating[@]}
        rotating+=("${#db_slots[@]}")
        ;;
    esac
    db_slots+=("$((slot % PROTOCOL_DATABASE_SHARD_COUNT + 1))")
  done

  # Keep ledger and key pull away from adoption. Swap only rotating slots
  # to preserve fixed pins, lane sizes and the order within each lane.
  if [ "$PROTOCOL_DATABASE_SHARD_COUNT" = 8 ]; then
    for index in ${rotating[@]+"${rotating[@]}"}; do
      case "${POSTGRES_TESTS[index]}" in
        tests/test_migration_ledger_atomicity_postgres.py) wanted=6 ;;
        tests/test_pod_key_pull_during_attach_postgres.py) wanted=4 ;;
        *) continue ;;
      esac
      if [ "${db_slots[index]}" = "$wanted" ]; then continue; fi
      for peer in "${rotating[@]}"; do
        if [ "${db_slots[peer]}" = "$wanted" ]; then
          db_slots[peer]=${db_slots[index]}
          db_slots[index]=$wanted
          break
        fi
      done
    done
  fi
  for index in "${!POSTGRES_TESTS[@]}"; do
    if [ "${db_slots[index]}" = "$PROTOCOL_DATABASE_SHARD_INDEX" ]; then
      SHARDED_POSTGRES_TESTS+=("${POSTGRES_TESTS[index]}")
    fi
  done
  if [ "${#SHARDED_POSTGRES_TESTS[@]}" -eq 0 ]; then
    echo "Database shard contains no tests" >&2
    exit 2
  fi
  POSTGRES_TESTS=("${SHARDED_POSTGRES_TESTS[@]}")
fi

CI_OFFLINE_DB_DIR=""
CI_PYTEST_ARGS_FILE="$(mktemp "${TMPDIR:-/tmp}/hushh-pytest-args.XXXXXX")"
CI_WORKER_PG_DBS_FILE=""
if [ -z "${OFFLINE_DB_PATH:-}" ]; then
  CI_OFFLINE_DB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hushh-protocol-ci.XXXXXX")"
  OFFLINE_DB_PATH="$CI_OFFLINE_DB_DIR/protocol.db"
fi

cleanup_worker_postgres_dbs() {
  local rc=0
  if [ -n "${CI_WORKER_PG_DBS_FILE:-}" ] && [ -f "$CI_WORKER_PG_DBS_FILE" ]; then
    if [ -n "${ONE_COMMAND_TEST_DATABASE_URL:-}" ]; then
      PYTHONPATH=. "$PYTHON_BIN" - "$CI_WORKER_PG_DBS_FILE" <<'PY' || rc=$?
import os, re, sys
from pathlib import Path
import psycopg2
from psycopg2 import sql
from sqlalchemy.engine import make_url

dbs_file = Path(sys.argv[1])
names = [line.strip() for line in dbs_file.read_text(encoding="utf-8").splitlines() if line.strip()]
if not names:
    sys.exit(0)
url = make_url(os.environ["ONE_COMMAND_TEST_DATABASE_URL"])
if url.host not in {"127.0.0.1", "localhost"} or url.database != "command_test":
    print(f"Refusing worker PostgreSQL cleanup against non-isolated target: {url.host}/{url.database}", file=sys.stderr)
    sys.exit(1)

remaining = []
errors = []
try:
    conn = psycopg2.connect(
        host=url.host,
        port=url.port or 5432,
        dbname=url.database,
        user=url.username,
        password=url.password,
        connect_timeout=3,
    )
except Exception as exc:
    print(f"ERROR: failed to connect for worker PostgreSQL cleanup (retained {dbs_file}): {exc}", file=sys.stderr)
    sys.exit(1)

try:
    conn.autocommit = True
    with conn.cursor() as cur:
        for name in names:
            if not re.fullmatch(r"command_test_w_[0-9a-f]{8}_gw[0-9]+", name):
                errors.append(f"{name}: invalid worker DB identifier")
                remaining.append(name)
                continue
            try:
                cur.execute(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                    "WHERE datname = %s AND pid <> pg_backend_pid()",
                    (name,),
                )
                cur.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(name)))
            except Exception as exc:
                errors.append(f"{name}: {exc}")
                remaining.append(name)
finally:
    conn.close()

if remaining:
    dbs_file.write_text("\n".join(remaining) + "\n", encoding="utf-8")
    print(
        f"ERROR: failed to drop {len(remaining)} worker PostgreSQL database(s); "
        f"retained manifest at {dbs_file}: {'; '.join(errors)}",
        file=sys.stderr,
    )
    sys.exit(1)
PY
    fi
    if [ "$rc" -eq 0 ]; then
      rm -f "$CI_WORKER_PG_DBS_FILE"
      CI_WORKER_PG_DBS_FILE=""
    fi
  fi
  return "$rc"
}

cleanup_offline_db() {
  local exit_status=$?
  local pg_rc=0
  cleanup_worker_postgres_dbs || pg_rc=$?
  rm -f "$CI_PYTEST_ARGS_FILE"
  if [ -n "$CI_OFFLINE_DB_DIR" ] && [ -d "$CI_OFFLINE_DB_DIR" ]; then
    rm -rf "$CI_OFFLINE_DB_DIR"
  fi
  if [ "$pg_rc" -ne 0 ]; then
    echo "ERROR: worker PostgreSQL database cleanup exited $pg_rc on shell exit." >&2
    if [ "$exit_status" -eq 0 ]; then
      exit "$pg_rc"
    fi
  fi
}
trap cleanup_offline_db EXIT
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/ci/validation-results.sh"

detect_host_cpus() {
  if [ -n "${HUSHH_HOST_CPUS:-}" ] && [[ "${HUSHH_HOST_CPUS}" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "$HUSHH_HOST_CPUS"
    return
  fi
  local cpus=""
  if command -v nproc >/dev/null 2>&1; then
    cpus="$(nproc 2>/dev/null || true)"
  elif command -v sysctl >/dev/null 2>&1; then
    cpus="$(sysctl -n hw.ncpu 2>/dev/null || true)"
  elif command -v getconf >/dev/null 2>&1; then
    cpus="$(getconf _NPROCESSORS_ONLN 2>/dev/null || true)"
  fi
  if [[ "$cpus" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "$cpus"
  else
    printf '2\n'
  fi
}

detect_host_mem_gib() {
  if [ -n "${HUSHH_HOST_MEM_GIB:-}" ] && [[ "${HUSHH_HOST_MEM_GIB}" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "$HUSHH_HOST_MEM_GIB"
    return
  fi
  local mem_gib=""
  if [ -r /proc/meminfo ]; then
    local mem_kb
    mem_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || true)"
    if [[ "$mem_kb" =~ ^[1-9][0-9]*$ ]]; then
      mem_gib="$((mem_kb / 1048576))"
    fi
  elif command -v sysctl >/dev/null 2>&1; then
    local mem_bytes
    mem_bytes="$(sysctl -n hw.memsize 2>/dev/null || true)"
    if [[ "$mem_bytes" =~ ^[1-9][0-9]*$ ]]; then
      mem_gib="$((mem_bytes / 1073741824))"
    fi
  fi
  if [[ "$mem_gib" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "$mem_gib"
  else
    printf '8\n'
  fi
}

prepare_worker_postgres_dbs() {
  local worker_count="$1"
  local prefix="$2"
  local dbs_file="$3"
  PYTHONPATH=. "$PYTHON_BIN" - "$worker_count" "$prefix" "$dbs_file" <<'PY'
import os, re, sys
from pathlib import Path
import psycopg2
from psycopg2 import sql
from sqlalchemy.engine import make_url

count = int(sys.argv[1])
prefix = sys.argv[2]
dbs_file = Path(sys.argv[3])
if not re.fullmatch(r"command_test_w_[0-9a-f]{8}_", prefix):
    sys.exit(2)
raw_url = os.environ.get("ONE_COMMAND_TEST_DATABASE_URL", "")
if not raw_url:
    sys.exit(1)
url = make_url(raw_url)
if url.host not in {"127.0.0.1", "localhost"} or url.database != "command_test":
    sys.exit(1)

conn = psycopg2.connect(
    host=url.host,
    port=url.port or 5432,
    dbname=url.database,
    user=url.username,
    password=url.password,
    connect_timeout=3,
)
try:
    conn.autocommit = True
    with conn.cursor() as cur, dbs_file.open("a", encoding="utf-8") as manifest:
        for index in range(count):
            name = f"{prefix}gw{index}"
            if not re.fullmatch(r"command_test_w_[0-9a-f]{8}_gw[0-9]+", name):
                sys.exit(2)
            # Create brand-new nonce-scoped databases only; never drop a pre-existing DB.
            cur.execute(sql.SQL("CREATE DATABASE {} ENCODING 'UTF8'").format(sql.Identifier(name)))
            manifest.write(f"{name}\n")
            manifest.flush()
            os.fsync(manifest.fileno())
finally:
    conn.close()
PY
}

run_pytest() {
  # One argument per line preserves the complete manifest without exceeding
  # Windows' native command-line limit. pytest supports @files since 8.2.
  printf '%s\n' "$@" > "$CI_PYTEST_ARGS_FILE"
  local args_file="$CI_PYTEST_ARGS_FILE"
  if command -v cygpath >/dev/null 2>&1; then
    args_file="$(cygpath -m "$args_file")"
  fi
  local result=0
  TESTING="${TESTING:-true}" \
  GOOGLE_CLOUD_PROJECT="${GOOGLE_CLOUD_PROJECT:-hushh-ci-test}" \
  DB_OFFLINE="${DB_OFFLINE:-1}" \
  OFFLINE_DB_PATH="$OFFLINE_DB_PATH" \
  APP_SIGNING_KEY="${APP_SIGNING_KEY:-test_secret_key_for_ci_only_32chars_min}" \
  VAULT_DATA_KEY="${VAULT_DATA_KEY:-0000000000000000000000000000000000000000000000000000000000000000}" \
  HUSHH_DEVELOPER_TOKEN="${HUSHH_DEVELOPER_TOKEN:-test_hushh_developer_token_for_ci}" \
  PYTHONPATH=. \
  "$PYTHON_BIN" -m pytest -q "@$args_file" || result=$?
  # pytest 1 is failed assertions; 2 is interruption/collection, 3-5 are
  # internal/usage/no-collection errors. Only ordinary failures can continue.
  if [ "$result" -eq 2 ]; then exit 130; fi
  if [ "$result" -gt 1 ]; then
    echo "pytest could not complete (exit $result)." >&2
    exit 126
  fi
  validation_record "Backend test partition" "$result"
}

if [ "$PROTOCOL_TEST_PARTITION" != "database" ] && [ "${#PARALLEL_TESTS[@]}" -gt 0 ]; then
  run_pytest "${PYTEST_PARALLEL_ARGS[@]}" "${PARALLEL_TESTS[@]}"
fi
if [ "$PROTOCOL_TEST_PARTITION" != "parallel" ] && [ "${#POSTGRES_TESTS[@]}" -gt 0 ]; then
  DB_HOST_CPUS="$(detect_host_cpus)"
  DB_HOST_MEM_GIB="$(detect_host_mem_gib)"
  if [ -n "${PROTOCOL_DB_PARALLEL_WORKERS:-}" ]; then
    if ! [[ "${PROTOCOL_DB_PARALLEL_WORKERS}" =~ ^[1-9][0-9]*$ ]]; then
      echo "PROTOCOL_DB_PARALLEL_WORKERS must be a positive integer, got '${PROTOCOL_DB_PARALLEL_WORKERS}'." >&2
      exit 2
    fi
    DB_WORKERS="$PROTOCOL_DB_PARALLEL_WORKERS"
  elif [ -n "${ONE_COMMAND_TEST_DATABASE_URL:-}" ] && [ "${#POSTGRES_TESTS[@]}" -ge 2 ]; then
    if [ "$DB_HOST_MEM_GIB" -le 10 ]; then
      DB_WORKERS=$((DB_HOST_CPUS < 2 ? DB_HOST_CPUS : 2))
    elif [ "$DB_HOST_MEM_GIB" -ge 20 ] && [ "$DB_HOST_CPUS" -ge 4 ]; then
      DB_WORKERS=$((DB_HOST_CPUS < 4 ? DB_HOST_CPUS : 4))
    else
      DB_WORKERS=$((DB_HOST_CPUS < 2 ? DB_HOST_CPUS : 2))
    fi
  else
    DB_WORKERS=1
  fi
  # Enforce the host RAM ceiling even when PROTOCOL_DB_PARALLEL_WORKERS is set.
  if [ "$DB_HOST_MEM_GIB" -le 10 ] && [ "$DB_WORKERS" -gt 2 ]; then
    DB_WORKERS=2
  fi
  if [ "$DB_WORKERS" -gt "${#POSTGRES_TESTS[@]}" ]; then
    DB_WORKERS="${#POSTGRES_TESTS[@]}"
  fi

  if [ "$DB_WORKERS" -gt 1 ] && [ -n "${ONE_COMMAND_TEST_DATABASE_URL:-}" ]; then
    WORKER_PG_NONCE="$("$PYTHON_BIN" -c 'import secrets; print(secrets.token_hex(4))' 2>/dev/null || true)"
    if [[ "$WORKER_PG_NONCE" =~ ^[0-9a-f]{8}$ ]]; then
      WORKER_PG_PREFIX="command_test_w_${WORKER_PG_NONCE}_"
      CI_WORKER_PG_DBS_FILE="$(mktemp "${TMPDIR:-/tmp}/hushh-worker-pg-dbs.XXXXXX")"
      if prepare_worker_postgres_dbs "$DB_WORKERS" "$WORKER_PG_PREFIX" "$CI_WORKER_PG_DBS_FILE"; then
        echo "== Shared-database tests (parallel: $DB_WORKERS isolated worker databases) =="
        HUSSH_POSTGRES_WORKER_DB_PREFIX="$WORKER_PG_PREFIX" \
          run_pytest -n "$DB_WORKERS" --dist loadfile "${POSTGRES_TESTS[@]}"
        pg_cleanup_rc=0
        cleanup_worker_postgres_dbs || pg_cleanup_rc=$?
        validation_record "Worker PostgreSQL cleanup" "$pg_cleanup_rc"
      else
        echo "Per-worker PostgreSQL DB setup unavailable; unwinding partial setup and falling back to serial execution." >&2
        unwind_rc=0
        cleanup_worker_postgres_dbs || unwind_rc=$?
        if [ "$unwind_rc" -ne 0 ]; then
          echo "ERROR: failed to unwind partially created worker PostgreSQL databases (exit $unwind_rc)." >&2
          validation_record "Worker PostgreSQL unwind cleanup" "$unwind_rc"
        fi
        echo "== Shared-database tests (serial) =="
        run_pytest "${POSTGRES_TESTS[@]}"
      fi
    else
      echo "Could not generate worker PostgreSQL nonce; falling back to serial execution." >&2
      echo "== Shared-database tests (serial) =="
      run_pytest "${POSTGRES_TESTS[@]}"
    fi
  else
    echo "== Shared-database tests (serial) =="
    run_pytest "${POSTGRES_TESTS[@]}"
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
# When backend-check.sh already runs full import collection concurrently on shard 1,
# it sets PROTOCOL_SKIP_IMPORT_COLLECTION=1 to avoid repeating collection serially.
if [ "${PROTOCOL_SKIP_IMPORT_COLLECTION:-0}" != "1" ] && [ "$PROTOCOL_TEST_PARTITION" != "database" ] && [ "${PROTOCOL_PARALLEL_SHARD_INDEX:-1}" = "1" ]; then
  echo "== Verifying every test file still imports =="
  PYTHONPATH=. validation_check "Backend import collection" "$PYTHON_BIN" -m pytest --collect-only -q tests/ >/dev/null
fi

validation_finish
