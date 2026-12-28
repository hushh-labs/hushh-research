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
  bg_slugs=()

  EXPECTED_GENERATOR_LABELS=(
    "Runtime dependency export"
    "Capability graph"
    "PLG observations"
    "Capability schemas"
    "Location schemas"
    "Scope commerce schemas"
    "Emoji contract"
    "Voice instruction budget"
    "Location action catalog"
  )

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

  detect_bandit_workers() {
    local cpus=""
    if [ -n "${HUSHH_HOST_CPUS:-}" ] && [[ "${HUSHH_HOST_CPUS}" =~ ^[1-9][0-9]*$ ]]; then
      cpus="$HUSHH_HOST_CPUS"
    elif command -v nproc >/dev/null 2>&1; then
      cpus="$(nproc 2>/dev/null || true)"
    elif command -v sysctl >/dev/null 2>&1; then
      cpus="$(sysctl -n hw.ncpu 2>/dev/null || true)"
    elif command -v getconf >/dev/null 2>&1; then
      cpus="$(getconf _NPROCESSORS_ONLN 2>/dev/null || true)"
    fi
    if ! [[ "$cpus" =~ ^[1-9][0-9]*$ ]]; then
      cpus=2
    fi
    if [ "$cpus" -gt 8 ]; then
      cpus=8
    fi
    printf '%s\n' "$cpus"
  }

  run_parallel_bandit() {
    local workers target_file rc=0
    workers="$(detect_bandit_workers)"
    if [ ! -d hushh_mcp ] && [ ! -d api ]; then
      uv run bandit -r hushh_mcp/ api/ server.py mcp_server.py mcp_remote.py server_a2a.py -c pyproject.toml -ll
      return $?
    fi
    target_file="$BACKEND_CHECK_TMP/bandit-targets.nul"
    : > "$target_file"
    local f top child sub
    for f in server.py mcp_server.py mcp_remote.py server_a2a.py; do
      [ -f "$f" ] && printf '%s\0' "$f" >> "$target_file"
    done
    for top in api hushh_mcp; do
      [ -d "$top" ] || continue
      for child in "$top"/*; do
        [ -e "$child" ] || continue
        case "$(basename "$child")" in
          __pycache__|tests) continue ;;
        esac
        if [ "$child" = "hushh_mcp/services" ] && [ -d "$child" ]; then
          for sub in "$child"/*; do
            [ -e "$sub" ] || continue
            case "$(basename "$sub")" in
              __pycache__|tests) continue ;;
            esac
            if [ -d "$sub" ] || [[ "$sub" == *.py ]]; then
              printf '%s\0' "$sub" >> "$target_file"
            fi
          done
        elif [ -d "$child" ] || [[ "$child" == *.py ]]; then
          printf '%s\0' "$child" >> "$target_file"
        fi
      done
    done
    if [ ! -s "$target_file" ]; then
      uv run bandit -r hushh_mcp/ api/ server.py mcp_server.py mcp_remote.py server_a2a.py -c pyproject.toml -ll
      return $?
    fi
    xargs -0 -P "$workers" -n 64 uv run bandit -r -c pyproject.toml -ll -q < "$target_file" || rc=$?
    return "$rc"
  }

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
      if [ "$rc" -ge 124 ]; then
        exit "$rc"
      fi
      exit 0
    ) >"$log_file" 2>&1 &
    bg_pids+=("$!")
    bg_slugs+=("$slug")
  }

  run_bg_generators() {
    local log_file="$BACKEND_CHECK_TMP/generators.log"
    local status_file="$BACKEND_CHECK_TMP/generators.status"
    (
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
    bg_slugs+=("generators")
  }

  set -m
  run_bg_generators
  run_bg_check "ruff" "Python lint" uv run ruff check .
  run_bg_check "mypy" "Python types" uv run mypy --config-file pyproject.toml --ignore-missing-imports
  run_bg_check "bandit" "Python security" run_parallel_bandit

  skip_import_collection=0
  if [ "${PROTOCOL_TEST_PARTITION:-all}" != "database" ] && [ -d tests ]; then
    skip_import_collection=1
    run_bg_check "collect" "Backend manifest syntax check" uv run python -c "import pathlib, py_compile, sys; files = [l.strip() for l in pathlib.Path(sys.argv[1]).read_text().splitlines() if l.strip() and not l.strip().startswith('#')]; [py_compile.compile(f, doraise=True) for f in files]; print(f'Compiled {len(files)} manifest test files cleanly.')" scripts/test-ci.manifest.txt
  fi

  # Run pytest in the foreground so test progress streams live while static
  # checks and import collection finish concurrently in the background.
  tests_result=0
  printf '\n== Backend tests ==\n'
  PROTOCOL_SKIP_IMPORT_COLLECTION="$skip_import_collection" bash scripts/run-test-ci.sh || tests_result=$?

  if [ "$tests_result" -ge 124 ]; then
    cancel_backend_checks "$tests_result"
  fi

  bg_wrapper_rcs=()
  for pid in "${bg_pids[@]}"; do
    wrc=0
    wait "$pid" || wrc=$?
    bg_wrapper_rcs+=("$wrc")
  done
  trap - HUP INT TERM
  set +m

  for idx in "${!bg_slugs[@]}"; do
    slug="${bg_slugs[$idx]}"
    wrc="${bg_wrapper_rcs[$idx]}"
    log_file="$BACKEND_CHECK_TMP/${slug}.log"
    status_file="$BACKEND_CHECK_TMP/${slug}.status"
    if [ -f "$log_file" ]; then
      if [ "$slug" = "collect" ]; then
        collect_passed=0
        if [ "$wrc" -eq 0 ] && [ -f "$status_file" ]; then
          collect_rows=0
          collect_ok=1
          while IFS=$'\t' read -r _label _rc _extra; do
            [ -n "$_label" ] || continue
            collect_rows=$((collect_rows + 1))
            if [ -n "${_extra:-}" ] || [ "$_rc" != "0" ]; then
              collect_ok=0
            fi
          done < "$status_file"
          if [ "$collect_rows" -eq 1 ] && [ "$collect_ok" -eq 1 ]; then
            collect_passed=1
          fi
        fi
        if [ "$collect_passed" -eq 1 ]; then
          printf '\n== Backend manifest syntax check ==\n'
          tail -n 5 "$log_file" | grep -v '^== Backend manifest syntax check ==$' || true
        else
          collect_lines="$(wc -l < "$log_file" | tr -d '[:space:]')"
          if [ "${collect_lines:-0}" -le 500 ]; then
            cat "$log_file"
          else
            printf '\n== Backend manifest syntax check ==\n'
            printf '(omitted earlier collection lines from %s-line log; showing failure output)\n' "$collect_lines"
            errors_line="$(grep -n -m 1 '^=* ERRORS =*$' "$log_file" | cut -d: -f1 || true)"
            if [ -n "${errors_line:-}" ]; then
              tail -n "+$errors_line" "$log_file" | tail -n 400
            else
              tail -n 200 "$log_file"
            fi
          fi
        fi
      else
        cat "$log_file"
      fi
    fi
    if [ "$slug" = "generators" ]; then
      seen_labels=()
      row_count=0
      if [ -f "$status_file" ]; then
        while IFS=$'\t' read -r label rc extra_col; do
          row_count=$((row_count + 1))
          if [ -z "$label" ] || [ -n "${extra_col:-}" ] || ! [[ "$rc" =~ ^[0-9]+$ ]]; then
            validation_record "Static generators malformed status row $row_count" 1
            continue
          fi
          expected_match=0
          for expected_label in "${EXPECTED_GENERATOR_LABELS[@]}"; do
            if [ "$label" = "$expected_label" ]; then
              expected_match=1
              break
            fi
          done
          if [ "$expected_match" -ne 1 ]; then
            validation_record "Static generators unexpected label: $label" 1
            continue
          fi
          duplicate=0
          for seen in ${seen_labels[@]+"${seen_labels[@]}"}; do
            if [ "$seen" = "$label" ]; then
              duplicate=1
              break
            fi
          done
          if [ "$duplicate" -eq 1 ]; then
            validation_record "$label (duplicate status)" 1
          else
            seen_labels+=("$label")
          fi
          validation_record "$label" "$rc"
        done < "$status_file"
      fi
      if [ "$wrc" -ne 0 ]; then
        validation_record "Static generators wrapper" "$wrc"
      fi
      if [ "$row_count" -ne "${#EXPECTED_GENERATOR_LABELS[@]}" ]; then
        validation_record "Static generators row count ($row_count != ${#EXPECTED_GENERATOR_LABELS[@]})" 1
      fi
      for expected_label in "${EXPECTED_GENERATOR_LABELS[@]}"; do
        found=0
        for seen in ${seen_labels[@]+"${seen_labels[@]}"}; do
          if [ "$seen" = "$expected_label" ]; then
            found=1
            break
          fi
        done
        if [ "$found" -ne 1 ]; then
          validation_record "$expected_label (missing status)" 1
        fi
      done
    else
      if [ "$wrc" -ne 0 ]; then
        validation_record "$slug wrapper" "$wrc"
      fi
      if [ -f "$status_file" ]; then
        row_count=0
        while IFS=$'\t' read -r label rc; do
          [ -n "$label" ] || continue
          row_count=$((row_count + 1))
          if ! [[ "$rc" =~ ^[0-9]+$ ]]; then
            rc=1
          fi
          validation_record "$label" "$rc"
        done < "$status_file"
        if [ "$row_count" -eq 0 ]; then
          validation_record "$slug (empty status)" 1
        fi
      else
        validation_record "$slug (missing status)" 1
      fi
    fi
  done

  validation_record "Backend tests" "$tests_result"
else
  validation_check "Backend tests" bash scripts/run-test-ci.sh
fi
validation_finish
