#!/usr/bin/env bash
set -euo pipefail

# Runs Vitest coverage and the contract verifiers not owned by web-core.
# CI supplies an exact changed-file plan and a focused/release level; local
# callers default to the historical full suite. Diagnostic shards retain the
# prior full-suite interface for explicit use.

REPO_ROOT="$(git rev-parse --show-toplevel)"
WEB_DIR="$REPO_ROOT/hushh-webapp"

# shellcheck source=scripts/ci/web-common.sh
source "$REPO_ROOT/scripts/ci/web-common.sh"

# WEB_FULL_SUITE_SHARD=<index>/<count> is retained for the historical full
# diagnostic suite. Focused/release selection runs only on shard 1; other
# selected shards exit before package preflight and install. Contract verifiers
# are non-Vitest checks and run once on shard 1. With no validation level, local
# callers run the full suite and every verifier.
# Guarded by hushh-webapp/scripts/testing/affected-tests.test.mjs.
SHARD="${WEB_FULL_SUITE_SHARD:-}"
RUN_VERIFIERS=1
SHARD_INDEX=""
if [ -n "$SHARD" ]; then
  if ! [[ "$SHARD" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] \
    || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    echo "WEB_FULL_SUITE_SHARD must be <index>/<count> with 1 <= index <= count, got '$SHARD'." >&2
    exit 2
  fi
  if [ "${BASH_REMATCH[1]}" != "1" ]; then
    RUN_VERIFIERS=0
  fi
  SHARD_INDEX="${BASH_REMATCH[1]}"
fi

# Resolve the exact test selection before dependency setup so non-owning matrix
# shards can exit without installing packages. If selection cannot be trusted,
# the helper emits diagnostic mode and every historical shard still runs.
ensure_ui_contract_parser() {
  if (cd "$WEB_DIR" && node -e "import('./scripts/architecture/ui-source-index.mjs')" >/dev/null 2>&1); then
    return 0
  fi

  echo "Installing the locked UI contract parser before resolving affected tests."
  (
    cd "$WEB_DIR/scripts/architecture/ui-contract-tools"
    npm ci --ignore-scripts --no-audit --progress=false
  )
}

ensure_ui_contract_parser

PLAN_FILE="$(mktemp "${TMPDIR:-/tmp}/hushh-web-vitest-plan.XXXXXX")"
trap 'rm -f "$PLAN_FILE"' EXIT
node "$WEB_DIR/scripts/testing/affected-tests.mjs" plan >"$PLAN_FILE"
EFFECTIVE_LEVEL="$(node -e 'try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(p.sharded === true && ["focused", "release"].includes(p.effectiveLevel) ? "sharded" : ["focused", "release", "diagnostic"].includes(p.effectiveLevel) ? p.effectiveLevel : "diagnostic"); } catch { process.stdout.write("diagnostic"); }' "$PLAN_FILE")"
if [ -n "$SHARD_INDEX" ] && [ "$EFFECTIVE_LEVEL" != "diagnostic" ] && [ "$EFFECTIVE_LEVEL" != "sharded" ] && [ "$SHARD_INDEX" != "1" ]; then
  echo "Vitest selection is $EFFECTIVE_LEVEL; shard $SHARD is not scheduled for affected tests."
  exit 0
fi

web_ci_preflight
web_ci_install
source "$REPO_ROOT/scripts/ci/validation-results.sh"

cd "$WEB_DIR"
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

HOST_CPUS="$(detect_host_cpus)"
HOST_MEM_GIB="$(detect_host_mem_gib)"
if [ "$HOST_MEM_GIB" -le 10 ] && [ -z "${NODE_OPTIONS:-}" ]; then
  export NODE_OPTIONS="--max-old-space-size=4096"
fi

# Size Vitest workers to host CPU and RAM while honoring explicit overrides.
if [ -n "${HUSHH_WEB_TEST_MAX_WORKERS:-}" ]; then
  WEB_TEST_MAX_WORKERS="$HUSHH_WEB_TEST_MAX_WORKERS"
elif [ "$HOST_MEM_GIB" -le 10 ] || [ "$HOST_CPUS" -le 4 ]; then
  WEB_TEST_MAX_WORKERS=2
elif [ "$HOST_CPUS" -ge 16 ] && [ "$HOST_MEM_GIB" -ge 40 ]; then
  WEB_TEST_MAX_WORKERS=$((HOST_CPUS - 2))
  if [ "$WEB_TEST_MAX_WORKERS" -gt 10 ]; then
    WEB_TEST_MAX_WORKERS=10
  fi
elif [ "$HOST_CPUS" -ge 8 ] && [ "$HOST_MEM_GIB" -ge 20 ]; then
  WEB_TEST_MAX_WORKERS=6
else
  WEB_TEST_MAX_WORKERS=2
fi
[[ "$WEB_TEST_MAX_WORKERS" =~ ^[1-9][0-9]*$ ]] || {
  echo "HUSHH_WEB_TEST_MAX_WORKERS must be a positive integer" >&2
  exit 2
}
export HUSHH_WEB_TEST_MAX_WORKERS="$WEB_TEST_MAX_WORKERS"
if [ "$RUN_VERIFIERS" -eq 1 ]; then
  validation_check "Voice gateway" npm run verify:voice-gateway
  validation_check "Capability graph" npm run verify:capability-graph
  validation_check "Surface map" npm run verify:surface-map
  # verify:voice-gateway already owns Siri. Preserve the standalone combined
  # capacitor command while running its remaining parity verifier exactly once.
  validation_check "Native static parity" node ./scripts/native/verify-native-static-parity.mjs
  # The tri-flow signature check: TypeScript registerPlugin interfaces against
  # iOS CAPPluginMethod and Android @PluginMethod declarations, plus both
  # registration sites. It is the only gate that actually catches a method
  # implemented on one platform and not the other.
  validation_check "Native plugin contracts" npm run verify:capacitor:plugins
fi

# Report independent static drift and unit failures in the same attempt.
# Its 41 One Voice files already run here (522 tests in run 36379443842);
# keep verify:one-voice available for focused local use.
RUN_ARGS=("--max-workers=$WEB_TEST_MAX_WORKERS")
if [ -n "$SHARD" ]; then RUN_ARGS+=("--shard=$SHARD"); fi
validation_check "Affected unit contracts" node ./scripts/testing/affected-tests.mjs run "$PLAN_FILE" "${RUN_ARGS[@]}"
validation_finish
