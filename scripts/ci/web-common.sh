#!/usr/bin/env bash

web_ci_repo_root() {
  git rev-parse --show-toplevel
}

web_ci_dir() {
  printf '%s/hushh-webapp\n' "$(web_ci_repo_root)"
}

web_ci_preflight() {
  local web_dir
  web_dir="$(web_ci_dir)"
  local node_version_min="${NODE_VERSION_MIN:-20}"

  cd "$web_dir"

  node --version
  node -e "const v = process.version.match(/^v(\d+)\./); if (!v || parseInt(v[1], 10) < ${node_version_min}) throw new Error('Node.js ${node_version_min}+ required')"

  test -f package-lock.json || (echo "❌ ERROR: package-lock.json not found. Run 'npm install' to generate it." && exit 1)
  node -e "JSON.parse(require('fs').readFileSync('package-lock.json'))" || (echo "❌ ERROR: package-lock.json is not valid JSON" && exit 1)
  test -f next.config.ts || (echo "❌ ERROR: next.config.ts not found" && exit 1)

  npm --version
}

web_ci_install() {
  local web_dir
  web_dir="$(web_ci_dir)"
  cd "$web_dir"

  # npm ci empties the destination of a directory symlink before replacing
  # the link. Only reuse a complete install from a matching local checkout.
  if [ -L node_modules ]; then
    local shared
    if [ "${GITHUB_ACTIONS:-}" = true ] || [ "${WEB_CI_CLEAN_INSTALL:-0}" = 1 ] ||
      ! shared="$(cd -P node_modules && pwd -P)" ||
      [ ! -f "$shared/.package-lock.json" ] ||
      ! cmp -s package.json "$shared/../package.json" ||
      ! cmp -s package-lock.json "$shared/../package-lock.json"; then
      echo "Cannot install through linked node_modules. Use an exact local install or unlink it first." >&2
      return 1
    fi
    echo "web_ci_install: reusing matching linked dependencies."
    return 0
  fi

  if [ "${WEB_CI_CLEAN_INSTALL:-0}" = "1" ]; then
    rm -rf node_modules
  fi

  # A workflow that already ran this same install in an earlier step (the Web
  # Targeted lane does, because the Playwright CLI must exist before browsers
  # can be installed) sets WEB_CI_DEPS_INSTALLED=1 to avoid a second npm ci.
  # The skip needs npm's own completion marker, so a missing or half-written
  # node_modules still falls through to a full install.
  if [ "${WEB_CI_DEPS_INSTALLED:-0}" = "1" ] && [ -f node_modules/.package-lock.json ]; then
    echo "web_ci_install: dependencies already installed by this job; skipping npm ci."
    return 0
  fi

  local_npm_ci --prefer-offline --no-audit --progress=false
}

# Call in the package directory. Never run npm ci through a borrowed tree.
local_npm_ci() {
  # An explicit zero requests the install path, even with a complete local tree.
  if [ "${GITHUB_ACTIONS:-}" != true ] && [ "${WEB_CI_CLEAN_INSTALL:-0}" != 1 ] &&
    [ "${WEB_CI_DEPS_INSTALLED:-auto}" != 0 ]; then
    local common source_dir
    common="$(git rev-parse --path-format=absolute --git-common-dir)"
    source_dir="$(dirname "$common")/$(git rev-parse --show-prefix)"
    if node "$(web_ci_repo_root)/scripts/ci/reuse-local-node-modules.mjs" "$source_dir"; then
      return 0
    fi
  fi
  if [ -L node_modules ]; then
    echo "Refusing to install through shared dependencies." >&2
    return 1
  fi
  npm ci "$@"
}

web_ci_build() {
  local web_dir
  web_dir="$(web_ci_dir)"
  cd "$web_dir"

  # Keep both entrypoints visible to the protected pipeline scanner.
  local -x BACKEND_URL="${BACKEND_URL:-https://api.example.com}" \
  PYTHON_API_URL="${PYTHON_API_URL:-${BACKEND_URL:-https://api.example.com}}" \
  DEVELOPER_API_URL="${DEVELOPER_API_URL:-${BACKEND_URL:-https://api.example.com}}" \
  NEXT_PUBLIC_BACKEND_URL="${NEXT_PUBLIC_BACKEND_URL:-${BACKEND_URL:-https://api.example.com}}" \
  NEXT_PUBLIC_DEVELOPER_API_URL="${NEXT_PUBLIC_DEVELOPER_API_URL:-${DEVELOPER_API_URL:-${BACKEND_URL:-https://api.example.com}}}" \
  NEXT_PUBLIC_APP_ENV="${NEXT_PUBLIC_APP_ENV:-development}" \
  NEXT_PUBLIC_FIREBASE_API_KEY="${NEXT_PUBLIC_FIREBASE_API_KEY:-test-api-key}" \
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN="${NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN:-dummy-project.firebaseapp.com}" \
  NEXT_PUBLIC_FIREBASE_PROJECT_ID="${NEXT_PUBLIC_FIREBASE_PROJECT_ID:-dummy-project}" \
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET="${NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET:-dummy-project.appspot.com}" \
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID="${NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID:-123456789}" \
  NEXT_PUBLIC_FIREBASE_APP_ID="${NEXT_PUBLIC_FIREBASE_APP_ID:-1:123456789:web:abcdef123456}"

  # Turbopack cannot resolve linked dependencies outside the project root.
  if [ -L node_modules ]; then
    npm run build:webpack
  else
    npm run build
  fi
}

web_ci_changed_files() {
  local repo_root base head default_branch
  repo_root="$(web_ci_repo_root)"
  cd "$repo_root"

  if [ -n "${WEB_TARGETED_CHANGED_FILES:-}" ]; then
    printf '%s\n' "$WEB_TARGETED_CHANGED_FILES" | sed '/^[[:space:]]*$/d'
    return
  fi

  if [ "${GITHUB_ACTIONS:-}" = true ] && [ -n "${WEB_TARGETED_BASE_SHA:-}" ] && [ -n "${WEB_TARGETED_HEAD_SHA:-}" ]; then
    git rev-parse --verify "${WEB_TARGETED_BASE_SHA}^{commit}" >/dev/null
    git rev-parse --verify "${WEB_TARGETED_HEAD_SHA}^{commit}" >/dev/null
    git diff --name-only "$WEB_TARGETED_BASE_SHA" "$WEB_TARGETED_HEAD_SHA"
    return
  fi

  local local_changes
  local_changes="$(
    {
      git diff --name-only
      git diff --name-only --cached
    } | sed '/^[[:space:]]*$/d' | sort -u
  )"
  if [ -n "$local_changes" ]; then
    printf '%s\n' "$local_changes"
    return
  fi

  base="${WEB_TARGETED_BASE_SHA:-}"
  head="${WEB_TARGETED_HEAD_SHA:-HEAD}"

  if [ -n "$base" ] && git rev-parse --verify "$base" >/dev/null 2>&1; then
    git diff --name-only "$base" "$head"
    return
  fi

  default_branch="${WEB_TARGETED_BASE_REF:-${GITHUB_BASE_REF:-main}}"
  git fetch origin "$default_branch" --quiet || true
  if git rev-parse --verify "origin/$default_branch" >/dev/null 2>&1; then
    git diff --name-only "origin/$default_branch...HEAD"
    return
  fi

  git diff --name-only HEAD~1..HEAD 2>/dev/null || true
}
