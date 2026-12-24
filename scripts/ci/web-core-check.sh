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
if [ "${1:-}" = --recovery ]; then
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
npm run typecheck &
typecheck_pid=$!
npm run lint &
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

# Standalone tsc runs before Next generates the current build's route types.
validation_check "Web build" bash -e -c 'source "$1"; web_ci_build' _ "$REPO_ROOT/scripts/ci/web-common.sh"
validation_finish
