#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

set -euo pipefail

if ! command -v uv >/dev/null 2>&1; then
  echo "❌ uv is required for backend checks."
  exit 1
fi

uv sync --frozen --group dev
source "$(dirname "${BASH_SOURCE[0]}")/../../../scripts/ci/validation-results.sh"

# A Production recovery run starts only the first Python job, so that one job
# must run everything rather than one shard of it.
case "${GITHUB_WORKFLOW_REF:-}" in
  */.github/workflows/validate-production-recovery-source.yml@*)
    unset PROTOCOL_PARALLEL_SHARD_COUNT PROTOCOL_PARALLEL_SHARD_INDEX ;;
esac

# Shard 1 owns the contract checks, lint and types (the mypy cache lives there).
# On a full three-shard run the security scan belongs to shard 2, and
# run-test-ci.sh gives the import check to the last shard, so the three jobs end
# together. An affected-only run starts just the first job, which then runs it all.
CHECK_SHARD="${PROTOCOL_PARALLEL_SHARD_INDEX:-1}"
SECURITY_SHARD=1
if [ "${PROTOCOL_PARALLEL_SHARD_COUNT:-1}" = 3 ] && [ "${PROTOCOL_TEST_SCOPE:-all}" = all ]; then
  SECURITY_SHARD=2
fi

# These checks only read the tree and do not depend on each other, so they run
# together: one per CPU on GitHub, two at a time on a person's computer. Each
# keeps its own log. Results are reported in the order started, and any failure
# still fails the job after every check has had its turn.
STATIC_LANES=2
if [ "${GITHUB_ACTIONS:-}" = true ]; then STATIC_LANES=4; fi
static_labels=()
static_pids=()
static_logs="$(mktemp -d "${TMPDIR:-/tmp}/hushh-static-checks.XXXXXX")"
stop_static_checks() {
  local running
  running="$(jobs -rp)"
  # Word splitting is wanted: one process id per line.
  # shellcheck disable=SC2086
  if [ -n "$running" ]; then kill $running 2>/dev/null || true; fi
  rm -rf "$static_logs"
}
trap stop_static_checks EXIT

static_check() {
  local label="$1"
  shift
  while [ "$(jobs -rp | wc -l)" -ge "$STATIC_LANES" ]; do sleep 0.1; done
  command "$@" >"$static_logs/${#static_labels[@]}" 2>&1 </dev/null &
  static_pids+=("$!")
  static_labels+=("$label")
}

finish_static_checks() {
  local index result
  for ((index = 0; index < ${#static_labels[@]}; index++)); do
    result=0
    wait "${static_pids[$index]}" || result=$?
    printf '\n== %s ==\n' "${static_labels[$index]}"
    cat "$static_logs/$index"
    validation_record "${static_labels[$index]}" "$result"
  done
}

if [ "$CHECK_SHARD" = "$SECURITY_SHARD" ]; then
  # Two halves of one scan. The second takes everything the first leaves out, so
  # a new folder is always scanned.
  static_check "Python security (services)" uv run bandit -r hushh_mcp/services/ -c pyproject.toml -ll
  static_check "Python security (everything else)" uv run bandit -r hushh_mcp/ api/ server.py mcp_server.py mcp_remote.py server_a2a.py -x hushh_mcp/services/ -c pyproject.toml -ll
fi
if [ "$CHECK_SHARD" = 1 ]; then
  static_check "Python types" uv run mypy --config-file pyproject.toml --ignore-missing-imports
  static_check "Capability graph" uv run python scripts/generate_capability_graph.py --check
  static_check "Voice instruction budget" uv run python ../scripts/one_voice_instruction_budget.py --check
  static_check "Python lint" uv run ruff check .
  static_check "Runtime dependency export" bash scripts/sync_runtime_requirements.sh --check
  static_check "PLG observations" uv run python scripts/generate_plg_observation_contract.py --check
  static_check "Capability schemas" uv run python scripts/generate_capability_run_schema_contracts.py --check
  static_check "Location schemas" uv run python scripts/generate_location_onboarding_runtime_schema_contracts.py --check
  static_check "Scope commerce schemas" uv run python scripts/generate_scope_commerce_schema_contracts.py --check
  static_check "Emoji contract" uv run python scripts/generate_emoji_reactions.py --check
  static_check "Location action catalog" node ../hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs --check
fi
finish_static_checks

if [ -f scripts/run-test-ci.sh ]; then
  validation_check "Backend tests" bash scripts/run-test-ci.sh
else
  echo "❌ scripts/run-test-ci.sh not found."
  exit 1
fi
validation_finish
