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

if [ "$CHECK_SHARD" = 1 ]; then
  validation_check "Runtime dependency export" bash scripts/sync_runtime_requirements.sh --check
  validation_check "Capability graph" uv run python scripts/generate_capability_graph.py --check
  validation_check "PLG observations" uv run python scripts/generate_plg_observation_contract.py --check
  validation_check "Capability schemas" uv run python scripts/generate_capability_run_schema_contracts.py --check
  validation_check "Location schemas" uv run python scripts/generate_location_onboarding_runtime_schema_contracts.py --check
  validation_check "Scope commerce schemas" uv run python scripts/generate_scope_commerce_schema_contracts.py --check
  validation_check "Emoji contract" uv run python scripts/generate_emoji_reactions.py --check
  validation_check "Voice instruction budget" uv run python ../scripts/one_voice_instruction_budget.py --check
  validation_check "Location action catalog" node ../hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs --check

  validation_check "Python lint" uv run ruff check .
  validation_check "Python types" uv run mypy --config-file pyproject.toml --ignore-missing-imports
fi
if [ "$CHECK_SHARD" = "$SECURITY_SHARD" ]; then
  validation_check "Python security" uv run bandit -r hushh_mcp/ api/ server.py mcp_server.py mcp_remote.py server_a2a.py -c pyproject.toml -ll
fi

if [ -f scripts/run-test-ci.sh ]; then
  validation_check "Backend tests" bash scripts/run-test-ci.sh
else
  echo "❌ scripts/run-test-ci.sh not found."
  exit 1
fi
validation_finish
