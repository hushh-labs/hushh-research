#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

set -euo pipefail

if ! command -v uv >/dev/null 2>&1; then
  echo "❌ uv is required for backend checks."
  exit 1
fi

uv sync --frozen --group dev
export UV_NO_SYNC=1
source "$(dirname "${BASH_SOURCE[0]}")/../../../scripts/ci/validation-results.sh"

if [ ! -f scripts/run-test-ci.sh ]; then
  echo "❌ scripts/run-test-ci.sh not found."
  exit 1
fi

if [ "${PROTOCOL_PARALLEL_SHARD_INDEX:-1}" = "1" ]; then
  BACKEND_CHECK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/hushh-backend-check.XXXXXX")"
  bg_pids=()

  cleanup_backend_check_tmp() {
    if [ -n "${BACKEND_CHECK_TMP:-}" ] && [ -d "$BACKEND_CHECK_TMP" ]; then
      rm -rf "$BACKEND_CHECK_TMP"
    fi
  }

  cancel_backend_checks() {
    local sig_exit="$1" pid
    trap '' HUP INT TERM
    for pid in "${bg_pids[@]}"; do
      kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    done
    wait 2>/dev/null || true
    cleanup_backend_check_tmp
    exit "$sig_exit"
  }

  trap cleanup_backend_check_tmp EXIT
  trap 'cancel_backend_checks 129' HUP
  trap 'cancel_backend_checks 130' INT
  trap 'cancel_backend_checks 143' TERM

  run_bg_check() {
    local slug="$1" label="$2"
    shift 2
    local log_file="$BACKEND_CHECK_TMP/${slug}.log"
    local status_file="$BACKEND_CHECK_TMP/${slug}.status"
    (
      local rc=0
      printf '\n== %s ==\n' "$label"
      "$@" || rc=$?
      printf '%s\t%s\n' "$label" "$rc" > "$status_file"
      exit 0
    ) >"$log_file" 2>&1 &
    bg_pids+=("$!")
  }

  run_bg_generators() {
    local log_file="$BACKEND_CHECK_TMP/generators.log"
    local status_file="$BACKEND_CHECK_TMP/generators.status"
    (
      : > "$status_file"
      run_one_gen() {
        local label="$1" rc=0
        shift
        printf '\n== %s ==\n' "$label"
        "$@" || rc=$?
        printf '%s\t%s\n' "$label" "$rc" >> "$status_file"
        if [ "$rc" -ge 124 ]; then
          exit "$rc"
        fi
      }
      run_one_gen "Runtime dependency export" bash scripts/sync_runtime_requirements.sh --check
      run_one_gen "Capability graph" uv run python scripts/generate_capability_graph.py --check
      run_one_gen "PLG observations" uv run python scripts/generate_plg_observation_contract.py --check
      run_one_gen "Capability schemas" uv run python scripts/generate_capability_run_schema_contracts.py --check
      run_one_gen "Location schemas" uv run python scripts/generate_location_onboarding_runtime_schema_contracts.py --check
      run_one_gen "Scope commerce schemas" uv run python scripts/generate_scope_commerce_schema_contracts.py --check
      run_one_gen "Emoji contract" uv run python scripts/generate_emoji_reactions.py --check
      run_one_gen "Voice instruction budget" uv run python ../scripts/one_voice_instruction_budget.py --check
      run_one_gen "Location action catalog" node ../hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs --check
    ) >"$log_file" 2>&1 &
    bg_pids+=("$!")
  }

  set -m
  run_bg_generators
  run_bg_check "ruff" "Python lint" uv run ruff check .
  run_bg_check "mypy" "Python types" uv run mypy --config-file pyproject.toml --ignore-missing-imports

  run_bandit=1
  if [ "${PROTOCOL_TEST_SCOPE:-all}" = "affected" ]; then
    run_bandit=0
    printf '\n== Python security ==\n'
    printf 'Skipping full-tree bandit on affected dev PR scope (ruff enforces S-rules; merge queue and release runs execute full bandit).\n'
  else
    run_bg_check "bandit" "Python security" uv run bandit -r hushh_mcp/ api/ server.py mcp_server.py mcp_remote.py server_a2a.py -c pyproject.toml -ll
  fi

  skip_import_collection=0
  if [ "${PROTOCOL_TEST_PARTITION:-all}" != "database" ] && [ -d tests ]; then
    skip_import_collection=1
    run_bg_check "collect" "Backend import collection" env PYTHONPATH=. uv run python -m pytest --collect-only -q tests/
  fi

  # Run pytest in the foreground so test progress streams live while static
  # checks and import collection finish concurrently in the background.
  tests_result=0
  printf '\n== Backend tests ==\n'
  PROTOCOL_SKIP_IMPORT_COLLECTION="$skip_import_collection" bash scripts/run-test-ci.sh || tests_result=$?

  if [ "$tests_result" -ge 124 ]; then
    cancel_backend_checks "$tests_result"
  fi

  for pid in "${bg_pids[@]}"; do
    wait "$pid" || true
  done
  trap - HUP INT TERM
  set +m

  ordered_slugs=(generators ruff mypy)
  if [ "$run_bandit" -eq 1 ]; then
    ordered_slugs+=(bandit)
  fi
  if [ "$skip_import_collection" -eq 1 ]; then
    ordered_slugs+=(collect)
  fi

  for slug in "${ordered_slugs[@]}"; do
    if [ -f "$BACKEND_CHECK_TMP/${slug}.log" ]; then
      cat "$BACKEND_CHECK_TMP/${slug}.log"
    fi
    if [ -f "$BACKEND_CHECK_TMP/${slug}.status" ]; then
      while IFS=$'\t' read -r label rc; do
        [ -n "$label" ] && validation_record "$label" "$rc"
      done < "$BACKEND_CHECK_TMP/${slug}.status"
    else
      validation_record "$slug" 1
    fi
  done

  validation_record "Backend tests" "$tests_result"
else
  validation_check "Backend tests" bash scripts/run-test-ci.sh
fi
validation_finish
