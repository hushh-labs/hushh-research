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

is_fast_dev_pr_boundary_path() {
  local path="$1"
  case "$path" in
    package.json|package-lock.json|*/package.json|*/package-lock.json) return 0 ;;
    *tsconfig*.json|*next.config.*|*next-env.d.ts|*.d.ts) return 0 ;;
    *eslint.config.*|*.eslintrc*|*postcss.config.*|*tailwind.config.*|*components.json) return 0 ;;
    *vitest.config.*|*playwright.config.*) return 0 ;;
    hushh-webapp/middleware.*|hushh-webapp/proxy.*|hushh-webapp/instrumentation*) return 0 ;;
    hushh-webapp/app/globals.css|hushh-webapp/app/api/*|hushh-webapp/app/manifest.*|hushh-webapp/app/robots.*|hushh-webapp/app/sitemap.*) return 0 ;;
    hushh-webapp/app/*layout.*|hushh-webapp/app/*route.*|hushh-webapp/app/*error.*|hushh-webapp/app/*not-found.*|hushh-webapp/app/*loading.*|hushh-webapp/app/*template.*|hushh-webapp/app/*default.*) return 0 ;;
    hushh-webapp/public/*|hushh-webapp/packages/*|hushh-webapp/scripts/*|hushh-webapp/styles/*) return 0 ;;
    scripts/ci/*|.github/*|config/*|deploy/*) return 0 ;;
  esac
  # Deleting an App Router file changes static prerendering and route graphs.
  if [[ "$path" == hushh-webapp/app/* ]] && [ ! -e "$REPO_ROOT/$path" ]; then
    return 0
  fi
  return 1
}

typecheck_cmd=(npm run typecheck)
lint_cmd=(npm run lint)
fast_dev_pr_active=0
fast_dev_pr_skip_lint=0
fast_lint_files=()

if [ "$recovery_mode" -eq 0 ]; then
  lint_workers="${WEB_CORE_ESLINT_CONCURRENCY:-}"
  if [ -z "$lint_workers" ]; then
    if [ "${GITHUB_ACTIONS:-}" = true ]; then
      if [ "$HOST_MEM_GIB" -le 10 ]; then
        lint_workers=2
      elif [ "$HOST_MEM_GIB" -ge 20 ]; then
        lint_workers="$HOST_CPUS"
        if [ "$lint_workers" -gt 8 ]; then
          lint_workers=8
        fi
      else
        lint_workers="$HOST_CPUS"
        if [ "$lint_workers" -gt 3 ]; then
          lint_workers=3
        fi
      fi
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

  if [ "${WEB_CORE_FAST_DEV_PR:-0}" = "1" ]; then
    fast_dev_pr_reason=""
    changed_files=()
    if [ ! -x ./node_modules/.bin/next ] || [ ! -x ./node_modules/.bin/eslint ]; then
      fast_dev_pr_reason="local next or eslint binary unavailable"
    elif [ -n "${WEB_CORE_CHANGED_FILES_FILE:-}" ]; then
      if [ ! -f "$WEB_CORE_CHANGED_FILES_FILE" ] || [ ! -r "$WEB_CORE_CHANGED_FILES_FILE" ]; then
        fast_dev_pr_reason="WEB_CORE_CHANGED_FILES_FILE unreadable"
      else
        first_byte="$(LC_ALL=C tr -d '[:space:]' < "$WEB_CORE_CHANGED_FILES_FILE" | head -c 1 || true)"
        if [ "${WEB_CORE_CHANGED_FILES_NUL:-0}" = "1" ]; then
          while IFS= read -r -d '' entry; do
            [ -n "$entry" ] && changed_files+=("$entry")
          done < "$WEB_CORE_CHANGED_FILES_FILE"
        elif [ "$first_byte" = "[" ] || [ "$first_byte" = '"' ]; then
          if command -v python3 >/dev/null 2>&1; then
            parsed_ok=1
            while IFS= read -r -d '' entry; do
              changed_files+=("$entry")
            done < <(
              python3 - "$WEB_CORE_CHANGED_FILES_FILE" <<'PY' || printf '\0__PARSE_ERROR__\0'
import json, sys
try:
    data = json.loads(open(sys.argv[1], encoding="utf-8").read())
    if isinstance(data, str):
        data = json.loads(data)
    if not isinstance(data, list) or not all(isinstance(x, str) and "\x00" not in x and "\n" not in x and "\r" not in x for x in data):
        sys.exit(1)
    for item in data:
        if item:
            sys.stdout.write(item + "\x00")
except Exception:
    sys.exit(1)
PY
            )
            for entry in "${changed_files[@]}"; do
              if [ "$entry" = "__PARSE_ERROR__" ]; then
                parsed_ok=0
                break
              fi
            done
            if [ "$parsed_ok" -ne 1 ]; then
              changed_files=()
              fast_dev_pr_reason="changed-files JSON inventory invalid"
            fi
          else
            fast_dev_pr_reason="python3 unavailable to parse JSON changed-files inventory"
          fi
        else
          while IFS= read -r entry || [ -n "$entry" ]; do
            entry="${entry%$'\r'}"
            [ -n "$entry" ] && changed_files+=("$entry")
          done < "$WEB_CORE_CHANGED_FILES_FILE"
        fi
      fi
    elif [ -n "${WEB_CORE_BASE_SHA:-}" ]; then
      head_ref="${WEB_CORE_HEAD_SHA:-HEAD}"
      if git -C "$REPO_ROOT" rev-parse --verify "${WEB_CORE_BASE_SHA}^{commit}" >/dev/null 2>&1 \
        && git -C "$REPO_ROOT" rev-parse --verify "${head_ref}^{commit}" >/dev/null 2>&1; then
        diff_tmp="$(mktemp "${TMPDIR:-/tmp}/hushh-web-core-diff.XXXXXX")"
        if git -C "$REPO_ROOT" diff --no-renames --name-only -z "${WEB_CORE_BASE_SHA}...${head_ref}" >"$diff_tmp" 2>/dev/null; then
          while IFS= read -r -d '' entry; do
            [ -n "$entry" ] && changed_files+=("$entry")
          done < "$diff_tmp"
        else
          fast_dev_pr_reason="git diff failed for ${WEB_CORE_BASE_SHA}...${head_ref}"
        fi
        rm -f "$diff_tmp"
      else
        fast_dev_pr_reason="WEB_CORE_BASE_SHA or head commit unavailable"
      fi
    else
      fast_dev_pr_reason="no verified changed-files source supplied"
    fi

    if [ -z "$fast_dev_pr_reason" ]; then
      if [ "${#changed_files[@]}" -eq 0 ]; then
        fast_dev_pr_reason="empty changed-file inventory"
      elif [ "${#changed_files[@]}" -ge 3000 ]; then
        fast_dev_pr_reason="changed-file inventory may be truncated (>= 3000 entries)"
      fi
    fi

    if [ -z "$fast_dev_pr_reason" ]; then
      for entry in "${changed_files[@]}"; do
        if [[ "$entry" == -* ]] || [[ "$entry" == /* ]] || [[ "$entry" == *../* ]] || [[ "$entry" == */..* ]] || [ "$entry" = ".." ]; then
          fast_dev_pr_reason="unsafe path in changed-file inventory: $entry"
          break
        fi
        if is_fast_dev_pr_boundary_path "$entry"; then
          fast_dev_pr_reason="boundary or config file changed: $entry"
          break
        fi
        if [[ "$entry" == hushh-webapp/* ]]; then
          rel="${entry#hushh-webapp/}"
          case "$rel" in
            *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs)
              if [ -f "$WEB_DIR/$rel" ]; then
                fast_lint_files+=("$rel")
              fi
              ;;
          esac
        fi
      done
    fi

    if [ -z "$fast_dev_pr_reason" ]; then
      fast_dev_pr_active=1
      printf '\n== Fast dev PR web-core mode ==\n'
      printf 'Verified complete non-boundary diff (%s changed files; %s lintable web files).\n' \
        "${#changed_files[@]}" "${#fast_lint_files[@]}"
    else
      printf '\n== Fast dev PR web-core fallback ==\n'
      printf 'Running full web-core checks (%s).\n' "$fast_dev_pr_reason"
    fi
  fi

  next_dist_dir="${NEXT_DIST_DIR:-.next}"
  tsbuild_cache_dir="$next_dist_dir/cache"
  tsbuild_info_file="$tsbuild_cache_dir/.tsbuildinfo"
  fast_tsconfig_file="$tsbuild_cache_dir/tsconfig.fast-dev-pr.json"
  mkdir -p "$tsbuild_cache_dir"
  if [ "$fast_dev_pr_active" -eq 1 ]; then
    # Fast dev PR mode requires next typegen to succeed and emit its validator.
    typegen_rc=0
    printf '\n== Next typegen ==\n'
    ./node_modules/.bin/next typegen || typegen_rc=$?
    validation_record "Next typegen" "$typegen_rc"
    validator_file="$next_dist_dir/types/validator.ts"
    if [ "$typegen_rc" -eq 0 ]; then
      if [ ! -f "$validator_file" ]; then
        printf '\n== Fast dev PR web-core fallback ==\n'
        printf 'Running full web-core checks (next typegen did not emit %s).\n' "$validator_file"
        fast_dev_pr_active=0
      elif ! command -v python3 >/dev/null 2>&1 || [ ! -f ./tsconfig.json ]; then
        printf '\n== Fast dev PR web-core fallback ==\n'
        printf 'Running full web-core checks (python3 or tsconfig.json unavailable to verify %s).\n' "$validator_file"
        fast_dev_pr_active=0
      else
        # tsconfig.json excludes ".next", which would cause standalone tsc to
        # skip next typegen's validator.ts. Emit a disposable extending config
        # inside the ignored cache dir that keeps every app input AND validates
        # generated route types without mutating tsconfig.json.
        if ! python3 - "$WEB_DIR" "$next_dist_dir" "$fast_tsconfig_file" <<'PY'
import json, os, sys
from pathlib import Path

web_dir = Path(sys.argv[1]).resolve()
dist_dir = sys.argv[2]
out_path = (web_dir / sys.argv[3]).resolve()
cfg = json.loads((web_dir / "tsconfig.json").read_text(encoding="utf-8"))
rel_root = os.path.relpath(web_dir, out_path.parent).replace("\\", "/")

def rebase(pattern: str) -> str:
    cleaned = pattern.removeprefix("./")
    return f"{rel_root}/{cleaned}" if rel_root != "." else cleaned

raw_include = list(cfg.get("include", []))
for extra in (f"{dist_dir}/types/**/*.ts", f"{dist_dir}/dev/types/**/*.ts"):
    if extra not in raw_include:
        raw_include.append(extra)

dist_norm = dist_dir.rstrip("/")
raw_exclude = [
    item for item in cfg.get("exclude", [])
    if item.rstrip("/") not in {".next", dist_norm}
]

generated = {
    "extends": rebase("tsconfig.json"),
    "include": [rebase(p) for p in raw_include],
    "exclude": [rebase(p) for p in raw_exclude],
}
out_path.parent.mkdir(parents=True, exist_ok=True)
out_path.write_text(json.dumps(generated, indent=2) + "\n", encoding="utf-8")
PY
        then
          printf '\n== Fast dev PR web-core fallback ==\n'
          printf 'Running full web-core checks (could not generate fast tsconfig for %s).\n' "$validator_file"
          fast_dev_pr_active=0
        fi
      fi
    fi
  elif [ -x ./node_modules/.bin/next ]; then
    # Generate current route types before standalone tsc so Next's build pass
    # reuses the same incremental .tsbuildinfo without weakening typechecking.
    ./node_modules/.bin/next typegen || true
  fi
  if [ "$fast_dev_pr_active" -eq 1 ] && [ -f "$fast_tsconfig_file" ]; then
    typecheck_cmd=(
      npm run typecheck --
      -p "$fast_tsconfig_file"
      --declarationMap false
      --emitDeclarationOnly false
      --tsBuildInfoFile "$tsbuild_info_file"
    )
  else
    typecheck_cmd=(
      npm run typecheck --
      --declarationMap false
      --emitDeclarationOnly false
      --tsBuildInfoFile "$tsbuild_info_file"
    )
  fi
  if [ "$fast_dev_pr_active" -eq 1 ]; then
    if [ "${#fast_lint_files[@]}" -eq 0 ]; then
      fast_dev_pr_skip_lint=1
      lint_cmd=(true)
    elif [ "${#fast_lint_files[@]}" -gt 2 ]; then
      lint_cmd=(./node_modules/.bin/eslint --max-warnings=0 --concurrency "$lint_workers" -- "${fast_lint_files[@]}")
    else
      lint_cmd=(./node_modules/.bin/eslint --max-warnings=0 -- "${fast_lint_files[@]}")
    fi
  else
    lint_cmd=(npm run lint -- --concurrency "$lint_workers")
  fi
fi

typecheck_result=0
lint_result=0
if [ "$HOST_MEM_GIB" -le 10 ]; then
  # Serialize tsc and eslint on low-RAM runners to prevent dual-heap OOM.
  printf '\n== typecheck and lint (serialized for <=10 GiB RAM) ==\n'
  "${typecheck_cmd[@]}" || typecheck_result=$?
  if [ "$fast_dev_pr_skip_lint" -eq 1 ]; then
    printf 'Fast dev PR mode: 0 changed lintable web files; skipping eslint.\n'
  else
    "${lint_cmd[@]}" || lint_result=$?
  fi
else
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
  if [ "$fast_dev_pr_skip_lint" -eq 1 ]; then
    printf 'Fast dev PR mode: 0 changed lintable web files; skipping eslint.\n'
    wait "$typecheck_pid" || typecheck_result=$?
  else
    "${lint_cmd[@]}" &
    lint_pid=$!
    # Join both before validation_record can exit on an infrastructure failure.
    wait "$typecheck_pid" || typecheck_result=$?
    wait "$lint_pid" || lint_result=$?
  fi
  trap - HUP INT TERM
  set +m
fi
printf 'typecheck exit %s, lint exit %s\n' "$typecheck_result" "$lint_result"
validation_record "typecheck" "$typecheck_result"
validation_record "lint" "$lint_result"

if [ "$fast_dev_pr_active" -eq 1 ]; then
  printf '\n== Web build ==\n'
  printf 'Fast dev PR mode: verified complete non-boundary diff; deferring full next build to merge queue.\n'
else
  # Standalone tsc writes the shared Next .tsbuildinfo after next typegen so
  # Next's build TypeScript verification runs incrementally on the same head.
  validation_check "Web build" bash -e -c 'source "$1"; web_ci_build' _ "$REPO_ROOT/scripts/ci/web-common.sh"
fi
validation_finish
