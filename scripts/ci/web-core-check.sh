#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
WEB_DIR="$REPO_ROOT/hushh-webapp"
TOOLING_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=scripts/ci/web-common.sh
source "$REPO_ROOT/scripts/ci/web-common.sh"

web_ci_preflight
web_ci_install
source "$TOOLING_ROOT/scripts/ci/validation-results.sh"

mail_result=0
# The standalone mail API's One sender is an authentication boundary.
(
  cd "$REPO_ROOT/deploy/mail-api" || exit 126
  local_npm_ci --ignore-scripts --no-audit --no-fund || exit 126
  npm test
) || mail_result=$?
validation_record "Mail authentication" "$mail_result"

cd "$WEB_DIR"
recovery_mode=0
if [ "${1:-}" = --recovery ]; then
  recovery_mode=1
  # Keep the snapshot's design and docs checks while using the reviewed UI
  # validator from Main. Its application inputs stay rooted at the sealed tree.
  : "${UI_CONTRACT_BASE_SHA:?Recovery requires its admitted comparison SHA}"
  validation_check "Design-system architecture" npm run verify:design-system
  validation_check "Documentation contracts" npm run verify:docs
  validation_check "verify:ui-contracts" node \
    "$TOOLING_ROOT/hushh-webapp/scripts/architecture/verify-ui-contracts.mjs" --source-root "$WEB_DIR"
else
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    UI_CONTRACT_BASE_SHA="$(python3 "$REPO_ROOT/scripts/ci/resolve-ui-contract-base.py")"
    export UI_CONTRACT_BASE_SHA
  fi
  validation_check "Design-system architecture" node scripts/architecture/verify-design-system.mjs --core
  validation_check "Input and runtime resources" node scripts/architecture/verify-render-performance.mjs --core
  validation_check "verify:ui-contracts" npm run verify:ui-contracts
fi

typecheck_cmd=(npm run typecheck)
lint_cmd=(npm run lint)
if [ "$recovery_mode" -eq 0 ]; then
  lint_workers="${WEB_CORE_ESLINT_CONCURRENCY:-}"
  if [ -z "$lint_workers" ]; then
    if [ "${GITHUB_ACTIONS:-}" = true ]; then
      # Pair 3 ESLint threads with 1 concurrent tsc process on 4-vCPU runners.
      lint_workers=3
    else
      lint_workers=2
    fi
  fi
  case "$lint_workers" in
    off|auto) ;;
    *[!0-9]*|0*)
      echo "Invalid WEB_CORE_ESLINT_CONCURRENCY '$lint_workers' (expected off, auto, or positive integer)." >&2
      exit 2
      ;;
  esac

  tsbuild_cache_dir="${NEXT_DIST_DIR:-.next}/cache"
  tsbuild_info_file="$tsbuild_cache_dir/.tsbuildinfo"
  mkdir -p "$tsbuild_cache_dir"
  if [ -x ./node_modules/.bin/next ]; then
    # Generate current route types before standalone tsc so Next's build pass
    # reuses the same incremental .tsbuildinfo without weakening typechecking.
    ./node_modules/.bin/next typegen || true
  fi
  typecheck_cmd=(
    npm run typecheck --
    --declarationMap false
    --emitDeclarationOnly false
    --tsBuildInfoFile "$tsbuild_info_file"
  )
  lint_cmd=(npm run lint -- --concurrency "$lint_workers")
fi

# Give each npm command its own process group so cancellation reaches its
# compiler/linter too. These are the only background jobs in this runner.
cancel_web_checks() {
  local group
  trap '' HUP INT TERM
  for group in $(jobs -p); do
    kill -TERM -- "-$group" 2>/dev/null || true
  done
  wait
  exit "$1"
}

set -m
trap 'cancel_web_checks 129' HUP
trap 'cancel_web_checks 130' INT
trap 'cancel_web_checks 143' TERM
printf '\n== typecheck and lint ==\n'
"${typecheck_cmd[@]}" &
typecheck_pid=$!
"${lint_cmd[@]}" &
lint_pid=$!

# Join both before validation_record can exit on an infrastructure failure.
typecheck_result=0
lint_result=0
wait "$typecheck_pid" || typecheck_result=$?
wait "$lint_pid" || lint_result=$?
trap - HUP INT TERM
set +m
printf 'typecheck exit %s, lint exit %s\n' "$typecheck_result" "$lint_result"
validation_record "typecheck" "$typecheck_result"
validation_record "lint" "$lint_result"

# Standalone tsc writes the shared Next .tsbuildinfo after next typegen so
# Next's build TypeScript verification runs incrementally on the same head.
validation_check "Web build" bash -e -c 'source "$1"; web_ci_build' _ "$REPO_ROOT/scripts/ci/web-common.sh"
validation_finish
