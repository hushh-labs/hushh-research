#!/bin/sh
# consent-protocol/ops/monorepo/pre-push.sh
# Fast push freshness/lint gate. Upstream subtree sync is explicit or opt-in.

CHECK_ONLY=0
if [ "${1:-}" = "--check-only" ]; then
  CHECK_ONLY=1
  shift
fi

# A normal push must not rebuild the full subtree projection. Maintainers can
# opt in for one push, while --check-only and CI remain authoritative explicit
# verification surfaces.
PRE_PUSH_SYNC_CHECK="${CONSENT_PRE_PUSH_SYNC_CHECK:-0}"

REMOTE="${1:-}"
URL="${2:-}"
REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)

UPSTREAM_REMOTE="${CONSENT_UPSTREAM_REMOTE:-consent-upstream}"
UPSTREAM_BRANCH="${CONSENT_UPSTREAM_BRANCH:-main}"
SUBTREE_PREFIX="${CONSENT_SUBTREE_PREFIX:-consent-protocol}"
SYNC_REF="${CONSENT_SYNC_REF:-refs/subtree-sync/consent-protocol}"
MAIN_SYNC_REMOTE="${MAIN_SYNC_REMOTE:-origin}"
MAIN_SYNC_BRANCH="${MAIN_SYNC_BRANCH:-${GITHUB_BASE_REF:-}}"
MAIN_SYNC_SCRIPT="${MAIN_SYNC_SCRIPT:-scripts/git/check-main-sync.sh}"
EXPLICIT_DESTINATION="$MAIN_SYNC_BRANCH"

# A feature branch's push target is not its PR destination. Never infer Main
# merely because its remote branch does not exist yet. Explicit diagnostic
# inputs take precedence; otherwise use the open PR's actual base.
CURRENT_BRANCH_NAME=$(git branch --show-current 2>/dev/null || true)
if [ -z "$MAIN_SYNC_BRANCH" ]; then
  case "$CURRENT_BRANCH_NAME" in
    main|dev|uat|uat-isolated|integration/pr-train)
      MAIN_SYNC_BRANCH="$CURRENT_BRANCH_NAME"
      ;;
    *)
      if [ -n "$CURRENT_BRANCH_NAME" ] && command -v gh >/dev/null 2>&1; then
        MAIN_SYNC_BRANCH=$(gh pr list --head "$CURRENT_BRANCH_NAME" --state open --limit 2 \
          --repo hushh-labs/hushh-research --json baseRefName \
          --jq 'if length == 1 then .[0].baseRefName else empty end' 2>/dev/null || true)
      fi
      ;;
  esac
fi

CP_FILES=""
STRICT_MODE="$CHECK_ONLY"
CURRENT_UPSTREAM=""
BOOKMARK_SYNC=""
HISTORY_SYNC=""
EFFECTIVE_SYNC=""
EFFECTIVE_AHEAD=""
LOCAL_SPLIT=""

latest_subtree_split_from_history() {
  git log --format='%B' --grep="git-subtree-dir: ${SUBTREE_PREFIX}" -n 1 2>/dev/null \
    | sed -n 's/^git-subtree-split: //p' | head -n 1
}

compute_local_split() {
  SPLIT_HASH=$(git subtree split --prefix="$SUBTREE_PREFIX" HEAD 2>/dev/null || true)
  if [ -z "$SPLIT_HASH" ]; then
    # Fallback for histories where old subtree joins reference unavailable split hashes.
    SPLIT_HASH=$(git subtree split --ignore-joins --prefix="$SUBTREE_PREFIX" HEAD 2>/dev/null || true)
  fi
  printf "%s" "$SPLIT_HASH" | tail -n 1
}

choose_effective_sync_anchor() {
  CURRENT="$1"
  EFFECTIVE_SYNC=""
  EFFECTIVE_AHEAD=""

  for CANDIDATE in "$BOOKMARK_SYNC" "$HISTORY_SYNC"; do
    [ -z "$CANDIDATE" ] && continue

    if ! git cat-file -e "$CANDIDATE^{commit}" 2>/dev/null; then
      continue
    fi

    if ! git merge-base --is-ancestor "$CANDIDATE" "$CURRENT" 2>/dev/null; then
      continue
    fi

    AHEAD_COUNT=$(git rev-list "$CANDIDATE".."$CURRENT" --count 2>/dev/null || echo "")
    [ -z "$AHEAD_COUNT" ] && continue

    if [ -z "$EFFECTIVE_SYNC" ] || [ "$AHEAD_COUNT" -lt "$EFFECTIVE_AHEAD" ]; then
      EFFECTIVE_SYNC="$CANDIDATE"
      EFFECTIVE_AHEAD="$AHEAD_COUNT"
    fi
  done
}

trees_match_upstream() {
  UPSTREAM_TREE=$(git rev-parse "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH^{tree}" 2>/dev/null || echo "")
  LOCAL_TREE=$(git rev-parse "HEAD:${SUBTREE_PREFIX}" 2>/dev/null || echo "")

  [ -n "$UPSTREAM_TREE" ] && [ -n "$LOCAL_TREE" ] && [ "$UPSTREAM_TREE" = "$LOCAL_TREE" ]
}

run_sync_gate() {
  if ! git remote | grep -q "^${UPSTREAM_REMOTE}$"; then
    printf "\033[33m[pre-push]\033[0m WARNING: %s remote not configured.\n" "$UPSTREAM_REMOTE"
    printf "         Run \033[36m./bin/hushh protocol setup\033[0m to configure monorepo sync.\n\n"
    [ "$STRICT_MODE" -eq 1 ] && return 1
    return 0
  fi

  if ! git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH" --quiet 2>/dev/null; then
    printf "\033[33m[pre-push]\033[0m WARNING: Could not fetch %s/%s.\n" "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"
    printf "         Run \033[36m./bin/hushh protocol sync\033[0m manually after push.\n\n"
    [ "$STRICT_MODE" -eq 1 ] && return 1
    return 0
  fi

  CURRENT_UPSTREAM=$(git rev-parse "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" 2>/dev/null || echo "")
  if [ -z "$CURRENT_UPSTREAM" ]; then
    printf "\033[31m[pre-push]\033[0m Could not resolve %s/%s.\n" "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"
    [ "$STRICT_MODE" -eq 1 ] && return 1
    return 0
  fi

  LOCAL_SPLIT=$(compute_local_split)
  if [ -n "$LOCAL_SPLIT" ]; then
    if [ "$LOCAL_SPLIT" = "$CURRENT_UPSTREAM" ]; then
      :
    elif git merge-base --is-ancestor "$CURRENT_UPSTREAM" "$LOCAL_SPLIT" 2>/dev/null; then
      :
    elif git merge-base --is-ancestor "$LOCAL_SPLIT" "$CURRENT_UPSTREAM" 2>/dev/null; then
      BEHIND_COUNT=$(git rev-list "$LOCAL_SPLIT".."$CURRENT_UPSTREAM" --count 2>/dev/null || echo "unknown")
      printf "\n\033[31m[pre-push] BLOCKED\033[0m Local subtree split is behind upstream by %s commit(s).\n" "$BEHIND_COUNT"
      printf "         Local split:     %s\n" "$(echo "$LOCAL_SPLIT" | cut -c1-8)"
      printf "         Current upstream:%s\n\n" " $(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
      printf "  Run:\n"
      printf "    \033[36m./bin/hushh protocol sync\033[0m    # pull upstream + refresh bookmark\n"
      printf "    \033[36mgit push\033[0m              # try again\n\n"
      return 1
    elif trees_match_upstream; then
      printf "\033[32m[pre-push]\033[0m Subtree trees match upstream (history diverged, content equivalent). ✓\n"
      if git update-ref "$SYNC_REF" "$CURRENT_UPSTREAM" 2>/dev/null; then
        printf "         Bookmark healed to %s.\n\n" "$(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
      fi
      return 0
    else
      printf "\n\033[31m[pre-push] BLOCKED\033[0m Local subtree split diverged from upstream.\n"
      printf "         Local split:     %s\n" "$(echo "$LOCAL_SPLIT" | cut -c1-8)"
      printf "         Current upstream:%s\n\n" " $(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
      printf "  Run:\n"
      printf "    \033[36m./bin/hushh protocol sync\033[0m    # reconcile subtree history\n"
      printf "    \033[36m# resolve conflicts if any\033[0m\n"
      printf "    \033[36mgit push\033[0m              # try again\n\n"
      return 1
    fi
  fi

  if git show-ref --verify --quiet "$SYNC_REF" 2>/dev/null; then
    BOOKMARK_SYNC=$(git rev-parse "$SYNC_REF" 2>/dev/null || echo "")
  fi
  HISTORY_SYNC=$(latest_subtree_split_from_history)

  choose_effective_sync_anchor "$CURRENT_UPSTREAM"

  if [ -z "$EFFECTIVE_SYNC" ]; then
    if trees_match_upstream; then
      printf "\033[32m[pre-push]\033[0m Tree-level sync detected (bookmark metadata missing). ✓\n"
      if git update-ref "$SYNC_REF" "$CURRENT_UPSTREAM" 2>/dev/null; then
        printf "         Bookmark healed to %s.\n\n" "$(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
      fi
      return 0
    fi

    printf "\033[31m[pre-push]\033[0m No valid subtree sync baseline found.\n"
    printf "         Bookmark ref: %s\n" "${BOOKMARK_SYNC:-<missing>}"
    printf "         History split: %s\n" "${HISTORY_SYNC:-<missing>}"
    printf "         Run: \033[36m./bin/hushh protocol sync\033[0m\n\n"
    [ "$STRICT_MODE" -eq 1 ] && return 1
    return 0
  fi

  if [ "$EFFECTIVE_AHEAD" -gt 0 ]; then
    # Branch-safe recovery: if content is already synced but local metadata is stale.
    if trees_match_upstream; then
      printf "\033[32m[pre-push]\033[0m Subtree content already matches upstream (metadata was stale). ✓\n"
      if git update-ref "$SYNC_REF" "$CURRENT_UPSTREAM" 2>/dev/null; then
        printf "         Bookmark healed to %s.\n\n" "$(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
      fi
      return 0
    fi

    printf "\n\033[31m[pre-push] BLOCKED\033[0m %s/%s is %s commit(s) ahead of your sync point.\n" \
      "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH" "$EFFECTIVE_AHEAD"
    printf "         Sync baseline:   %s\n" "$(echo "$EFFECTIVE_SYNC" | cut -c1-8)"
    printf "         Current upstream:%s\n\n" " $(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
    printf "  Run:\n"
    printf "    \033[36m./bin/hushh protocol sync\033[0m    # pull upstream + refresh bookmark\n"
    printf "    \033[36m# resolve conflicts if any\033[0m\n"
    printf "    \033[36mgit push\033[0m              # try again\n\n"
    return 1
  fi

  printf "\033[32m[pre-push]\033[0m Upstream is in sync. ✓\n"
  printf "         Sync baseline:   %s\n" "$(echo "$EFFECTIVE_SYNC" | cut -c1-8)"
  printf "         Current upstream:%s\n" " $(echo "$CURRENT_UPSTREAM" | cut -c1-8)"

  # Heal stale local bookmark when branch history proves we're already synced.
  if [ "$BOOKMARK_SYNC" != "$CURRENT_UPSTREAM" ]; then
    if git update-ref "$SYNC_REF" "$CURRENT_UPSTREAM" 2>/dev/null; then
      printf "         Bookmark updated to %s.\n" "$(echo "$CURRENT_UPSTREAM" | cut -c1-8)"
    fi
  fi

  printf "         Remember to run \033[36m./bin/hushh protocol push\033[0m after PR merge.\n\n"
  return 0
}

# These generators read the checkout. Only check the matching branch tip
# against its known destination, after the freshness check.
check_product_mirrors() (
  cd "$REPO_ROOT" || exit 1
  export GIT_NO_LAZY_FETCH=1 PYTHONDONTWRITEBYTECODE=1
  base_ref="refs/remotes/$MAIN_SYNC_REMOTE/$MAIN_SYNC_BRANCH"
  if [ -z "$MAIN_SYNC_BRANCH" ] ||
     ! base=$(git rev-parse --verify --quiet "$base_ref^{commit}") ||
     ! fork=$(git merge-base "$base" "$mirror_head"); then
    echo "[pre-push] Product mirrors unchecked: destination unavailable. Set MAIN_SYNC_BRANCH." >&2
    exit 0
  fi

  set -- ':(glob)consent-protocol/hushh_mcp/agents/*/agent.yaml' \
    ':(glob)consent-protocol/hushh_mcp/agents/*/knowledge.yaml' \
    ':(glob)consent-protocol/hushh_mcp/agents/*.md' \
    consent-protocol/hushh_mcp/agents/capability_graph_evolution.v1.json \
    consent-protocol/hushh_mcp/hushh_adk/manifest.py \
    consent-protocol/hushh_mcp/services/app_intelligence_runtime.py \
    consent-protocol/hushh_mcp/services/location_onboarding_runtime.py \
    consent-protocol/api/routes/one/capability_runtime.py \
    consent-protocol/scripts/generate_product_agent_registry.py \
    consent-protocol/scripts/generate_capability_graph.py consent-protocol/scripts/capability_graph_history.py \
    contracts/agents/product-agent-registry.v2.json consent-protocol/contracts/agents/product-agent-registry.v2.json \
    consent-protocol/contracts/kai/kai-action-gateway.vnext.json \
    consent-protocol/contracts/kai/one-route-orchestration-index.v1.json \
    contracts/kai/one-capability-graph.v1.json consent-protocol/contracts/kai/one-capability-graph.v1.json \
    hushh-webapp/contracts/kai/one-capability-graph.v1.json \
    hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs \
    hushh-webapp/lib/generated/one-location-workflow-card-catalog.v1.ts
  if git diff --quiet --no-renames "$fork" "$mirror_head" -- "$@"; then
    exit 0
  else
    [ "$?" -eq 1 ] || exit 1
  fi
  dirty=$(git --no-optional-locks status --porcelain --untracked-files=all -- "$@") || exit 1
  if [ -n "$dirty" ] || [ "$(git rev-parse HEAD)" != "$mirror_head" ]; then
    echo "[pre-push] Product mirrors unchecked: changed checkout or uncommitted inputs. Verify on clean HEAD." >&2
    exit 0
  fi

  python=consent-protocol/.venv/bin/python3
  if [ ! -x "$python" ]; then python=consent-protocol/.venv/bin/python; fi
  if [ ! -x "$python" ]; then python=python3; fi
  "$python" consent-protocol/scripts/generate_product_agent_registry.py --check &&
    "$python" consent-protocol/scripts/generate_capability_graph.py --check --base-ref "$base" &&
    node hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs --check
)

mirror_head=""
should_check_subtree=0
should_check_main=0

if [ "$CHECK_ONLY" -eq 1 ]; then
  should_check_subtree=1
  should_check_main=1
else
  case "$URL" in
    *hushh-research*)
      should_check_main=1
      head_sha=$(git rev-parse --verify HEAD 2>/dev/null || true)
      while read -r local_ref local_sha remote_ref remote_sha; do
        [ -z "$local_sha" ] && continue

        case "$local_sha" in *[!0]*) ;; *) continue ;; esac
        case "$remote_ref" in
          refs/heads/*)
            if [ -z "$EXPLICIT_DESTINATION" ] && [ "$remote_ref" != "refs/heads/$CURRENT_BRANCH_NAME" ]; then
              echo "[pre-push] Product mirrors unchecked for $remote_ref: renamed push needs explicit MAIN_SYNC_BRANCH." >&2
            elif [ "$local_sha" = "$head_sha" ] &&
               { [ "$local_ref" = HEAD ] || [ "$local_ref" = "refs/heads/$CURRENT_BRANCH_NAME" ]; }; then
              mirror_head="$local_sha"
            else
              echo "[pre-push] Product mirrors unchecked for $remote_ref: not the checked-out branch." >&2
            fi
            ;;
        esac

        RANGE=""
        MAIN_BASE_REF="${MAIN_SYNC_REMOTE}/${MAIN_SYNC_BRANCH}"

        if [ "$CURRENT_BRANCH_NAME" != "$MAIN_SYNC_BRANCH" ] && \
          git rev-parse --verify --quiet "$MAIN_BASE_REF" >/dev/null 2>&1; then
          # Use the branch's actual delta from its destination so existing
          # destination commits do not trigger expensive subtree checks.
          RANGE="$MAIN_BASE_REF..$local_sha"
        elif [ "$remote_sha" = "0000000000000000000000000000000000000000" ]; then
          RANGE="$local_sha"
        else
          RANGE="$remote_sha..$local_sha"
        fi

        CHANGED=$(git diff --name-only "$RANGE" 2>/dev/null | grep "^${SUBTREE_PREFIX}/" || true)
        if [ -n "$CHANGED" ]; then
          if [ "$PRE_PUSH_SYNC_CHECK" = "1" ]; then
            should_check_subtree=1
          fi
          CP_FILES="$CP_FILES
$CHANGED"
        fi
      done
      ;;
  esac
fi

if [ "$should_check_main" -eq 1 ] && [ -z "$MAIN_SYNC_BRANCH" ]; then
  case "${MAIN_SYNC_MODE:-warn}" in
    warn) ;;
    *)
      printf '\n[pre-push] Cannot run the requested freshness diagnostic without a destination. Set MAIN_SYNC_BRANCH explicitly.\n' >&2
      exit 1
      ;;
  esac
  printf '\n[pre-push] PR destination unavailable; skipping ancestry guidance. Set MAIN_SYNC_BRANCH for an explicit diagnostic.\n'
elif [ "$should_check_main" -eq 1 ] && [ -f "$REPO_ROOT/$MAIN_SYNC_SCRIPT" ]; then
  CURRENT_BRANCH_NAME=$(git branch --show-current 2>/dev/null || true)
  # Keep contributor pushes advisory by default, but do not discard a
  # maintainer's explicit diagnostic for the selected destination.
  MAIN_SYNC_MODE="${MAIN_SYNC_MODE:-warn}"
  case "$CURRENT_BRANCH_NAME" in
    "$MAIN_SYNC_BRANCH")
      MAIN_SYNC_MODE="block"
      ;;
  esac
  printf "\n\033[33m[pre-push]\033[0m Checking branch freshness against %s/%s...\n" "$MAIN_SYNC_REMOTE" "$MAIN_SYNC_BRANCH"
  if ! MAIN_SYNC_REMOTE="$MAIN_SYNC_REMOTE" \
    MAIN_SYNC_BRANCH="$MAIN_SYNC_BRANCH" \
    MAIN_SYNC_MODE="$MAIN_SYNC_MODE" \
    MAIN_SYNC_CURRENT_BRANCH="$CURRENT_BRANCH_NAME" \
    sh "$REPO_ROOT/$MAIN_SYNC_SCRIPT"; then
    exit 1
  fi
fi

if [ "$should_check_subtree" -eq 1 ]; then
  printf "\n\033[33m[pre-push]\033[0m Checking %s sync status...\n" "$SUBTREE_PREFIX"
  if ! run_sync_gate; then
    if [ "$CHECK_ONLY" -eq 1 ]; then
      exit 1
    fi
    # Subtree freshness is advisory on a normal push: branch freshness against
    # origin/main is the mandatory gate (enforced above when pushing main
    # itself); staying in sync with the consent-protocol upstream split is
    # optional and can be caught up later without blocking this push.
    printf "\033[33m[pre-push]\033[0m %s sync check failed; continuing (non-blocking on regular pushes).\n" "$SUBTREE_PREFIX"
    printf "         Run \033[36m./bin/hushh protocol sync\033[0m when convenient to catch up.\n\n"
  fi
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  exit 0
fi

if [ -n "$mirror_head" ]; then
  check_product_mirrors || exit 1
fi

if [ -n "$CP_FILES" ]; then
  echo "[pre-push] Running quick lint on ${SUBTREE_PREFIX}..."

  if [ -x "${SUBTREE_PREFIX}/.venv/bin/python3" ]; then
    LINT_PYTHON=".venv/bin/python3"
  elif command -v python3 >/dev/null 2>&1; then
    LINT_PYTHON="python3"
  else
    LINT_PYTHON=""
  fi

  if [ -n "$LINT_PYTHON" ]; then
    (
      cd "$SUBTREE_PREFIX" &&
      "$LINT_PYTHON" -m ruff check . &&
      "$LINT_PYTHON" -m ruff format --check .
    ) || {
      echo ""
      echo "[pre-push] Lint failed. Run: ./bin/hushh protocol fix"
      exit 1
    }
  else
    echo "[pre-push] WARNING: python3 not found, skipping lint."
  fi
fi
