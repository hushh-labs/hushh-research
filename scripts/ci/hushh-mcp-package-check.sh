#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
PACKAGE_DIR="$REPO_ROOT/packages/hushh-mcp"
PROTOCOL_PYTHON="$REPO_ROOT/consent-protocol/.venv/bin/python"

if [ -x "$PROTOCOL_PYTHON" ]; then
  export HUSHH_MCP_PYTHON="$PROTOCOL_PYTHON"
fi

# shellcheck source=scripts/ci/web-common.sh
source "$REPO_ROOT/scripts/ci/web-common.sh"
cd "$PACKAGE_DIR"
local_npm_ci
npm run verify:package
