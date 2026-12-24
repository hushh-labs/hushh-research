#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR/../.." rev-parse --show-toplevel)"
source "$SCRIPT_DIR/runtime_profile_lib.sh"

usage() {
  cat <<'USAGE'
Usage:
  scripts/env/bootstrap_profiles.sh [options]

Options:
  --region <region>                  Cloud Run region (default: us-central1)
  --backend-service <name>           Backend service name (default: consent-protocol)
  --frontend-service <name>          Frontend service name (default: hushh-webapp)
  --uat-project <project-id>         UAT project id (default: hushh-pda-uat)
  --dev-project <project-id>         Dev project id (default: hushh-pda-dev)
  --prod-project <project-id>        Prod project id (default: hushh-pda)
  --local-project <project-id>       Project backing local mode (default: preserved or hushh-pda-uat)
  --force                            Re-copy templates before hydration
  --strict                           Exit non-zero if required cloud values are missing
  -h, --help                         Show this help

Description:
  Creates and hydrates the supported local runtime files:
    consent-protocol/.env
    hushh-webapp/.env.local.local
    hushh-webapp/.env.uat.local
    hushh-webapp/.env.dev.local
    hushh-webapp/.env.prod.local

  Runtime mode model:
  - local : local frontend + local backend, backed by UAT resources
  - uat   : local frontend only, pointed at deployed UAT backend
  - dev   : local frontend only, pointed at deployed dev backend (UAT replica)
  - prod  : local frontend only, pointed at deployed production backend

  Notes:
  - No secret values are printed.
  - Generated local profiles are chmod 600.
  - local uses a localhost-compatible backend profile and, when UAT uses
    Cloud SQL sockets, writes CLOUDSQL_INSTANCE_CONNECTION_NAME + CLOUDSQL_PROXY_PORT
    so the launcher can open a local Cloud SQL proxy automatically.
USAGE
}

REGION="${REGION:-us-central1}"
BACKEND_SERVICE="${BACKEND_SERVICE:-consent-protocol}"
FRONTEND_SERVICE="${FRONTEND_SERVICE:-hushh-webapp}"
UAT_PROJECT_ID="${UAT_PROJECT_ID:-hushh-pda-uat}"
UAT_GENAI_PROJECT_ID="$(python3 "$REPO_ROOT/scripts/ops/managed_ai_config.py" --environment uat --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["project"])')"
DEV_PROJECT_ID="${DEV_PROJECT_ID:-hushh-pda-dev}"
PROD_PROJECT_ID="${PROD_PROJECT_ID:-hushh-pda}"
LOCAL_PROJECT_ID="${LOCAL_PROJECT_ID:-}"
FORCE=false
STRICT=false
LOCAL_UATDB_PROXY_PORT="${LOCAL_UATDB_PROXY_PORT:-6543}"
DEFAULT_LOCAL_CLOUDSQL_INSTANCE="${DEFAULT_LOCAL_CLOUDSQL_INSTANCE:-hushh-pda-uat:us-central1:hushh-uat-pg}"
GCLOUD_TIMEOUT_SECONDS="${GCLOUD_TIMEOUT_SECONDS:-5}"
LEGACY_CACHE_FIRST="${LEGACY_CACHE_FIRST:-false}"
FOCUS_PROFILE="${BOOTSTRAP_FOCUS_PROFILE:-}"

while [ "$#" -gt 0 ]; do
  case "${1:-}" in
    --region)
      REGION="${2:-}"
      shift 2
      ;;
    --backend-service)
      BACKEND_SERVICE="${2:-}"
      shift 2
      ;;
    --frontend-service)
      FRONTEND_SERVICE="${2:-}"
      shift 2
      ;;
    --uat-project)
      UAT_PROJECT_ID="${2:-}"
      shift 2
      ;;
    --uat-genai-project)
      echo "Change consent-protocol/config/managed-ai-runtime.json to select the managed project." >&2
      exit 1
      ;;
    --dev-project)
      DEV_PROJECT_ID="${2:-}"
      shift 2
      ;;
    --prod-project)
      PROD_PROJECT_ID="${2:-}"
      shift 2
      ;;
    --local-project)
      LOCAL_PROJECT_ID="${2:-}"
      shift 2
      ;;
    --force)
      FORCE=true
      shift
      ;;
    --strict)
      STRICT=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required command: $cmd" >&2
    exit 1
  fi
}

require_cmd jq
require_cmd python3

declare -a SUMMARY=()
declare -a WARNINGS=()
declare -a MISSING_REQUIRED=()
declare -a HYDRATED_FILES=()

GCLOUD_AVAILABLE=false
ADC_AVAILABLE=false
CLOUD_READ_AVAILABLE=false
GCLOUD_ACCOUNT=""
ADC_ACCESS_TOKEN=""

BACKEND_DIR="$REPO_ROOT/consent-protocol"
FRONTEND_DIR="$REPO_ROOT/hushh-webapp"
CACHE_DIR="$(mktemp -d)"
trap 'rm -rf "$CACHE_DIR"' EXIT

normalize_env_json_values() {
  local file="$1"
  [ -f "$file" ] || return 0
  python3 "$SCRIPT_DIR/local_runtime_parity.py" normalize-json "$file"
}

run_with_timeout() {
  local timeout_seconds="$1"
  shift
  python3 - "$timeout_seconds" "$@" <<'PY'
import shutil
import subprocess
import sys

timeout_seconds = float(sys.argv[1])
cmd = sys.argv[2:]
if cmd:
    resolved = shutil.which(cmd[0])
    if resolved:
        cmd[0] = resolved

try:
    completed = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout_seconds,
        check=True,
    )
except subprocess.TimeoutExpired as exc:
    if exc.stdout:
        sys.stdout.write(exc.stdout)
    if exc.stderr:
        sys.stderr.write(exc.stderr)
    raise SystemExit(124)
except subprocess.CalledProcessError as exc:
    if exc.stdout:
        sys.stdout.write(exc.stdout)
    if exc.stderr:
        sys.stderr.write(exc.stderr)
    raise SystemExit(exc.returncode)

if completed.stdout:
    sys.stdout.write(completed.stdout)
if completed.stderr:
    sys.stderr.write(completed.stderr)
PY
}

detect_cloud_credential_sources() {
  if ! command -v gcloud >/dev/null 2>&1; then
    WARNINGS+=("gcloud is not installed; using templates and cached profile values where possible")
    return
  fi

  if run_with_timeout "$GCLOUD_TIMEOUT_SECONDS" gcloud auth print-access-token >/dev/null 2>&1; then
    GCLOUD_AVAILABLE=true
    GCLOUD_ACCOUNT="$(gcloud config get-value account 2>/dev/null | tr -d '\r\n')"
  fi

  if command -v curl >/dev/null 2>&1 && \
    ADC_ACCESS_TOKEN="$(run_with_timeout "$GCLOUD_TIMEOUT_SECONDS" gcloud auth application-default print-access-token 2>/dev/null)" && \
    [ -n "$ADC_ACCESS_TOKEN" ]; then
    ADC_AVAILABLE=true
  fi

  if [ "$GCLOUD_AVAILABLE" = "true" ] || [ "$ADC_AVAILABLE" = "true" ]; then
    CLOUD_READ_AVAILABLE=true
  fi

  if [ "$GCLOUD_AVAILABLE" != "true" ] && [ "$ADC_AVAILABLE" = "true" ]; then
    WARNINGS+=("gcloud user credentials could not refresh; using Application Default Credentials for read-only profile hydration")
  elif [ "$CLOUD_READ_AVAILABLE" != "true" ]; then
    WARNINGS+=("no refreshable Google Cloud credential source was available; using templates and cached profile values where possible")
  fi
}

adc_rest_get() {
  local url="$1"
  if [ "$ADC_AVAILABLE" != "true" ]; then
    return 1
  fi
  if [ -z "$ADC_ACCESS_TOKEN" ]; then
    return 1
  fi

  # Keep the bearer credential out of process arguments and output. curl reads
  # it only from its short-lived stdin configuration.
  printf 'url = "%s"\nheader = "Authorization: Bearer %s"\n' "$url" "$ADC_ACCESS_TOKEN" | \
    curl --config - --silent --fail --max-time "$GCLOUD_TIMEOUT_SECONDS"
}

decode_secret_manager_payload() {
  python3 -c '
import base64
import json
import sys

try:
    payload = json.load(sys.stdin)
    encoded = str((payload.get("payload") or {}).get("data") or "")
    if not encoded:
        raise ValueError("missing payload")
    sys.stdout.buffer.write(base64.b64decode(encoded, validate=True))
except (ValueError, json.JSONDecodeError):
    raise SystemExit(1)
'
}

detect_cloud_credential_sources

read_env_value() {
  local file="$1"
  local key="$2"
  if [ ! -f "$file" ]; then
    echo ""
    return 0
  fi
  python3 - "$file" "$key" <<'PY'
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
key = sys.argv[2]
needle = f"{key}="

for line in path.read_text(encoding="utf-8").splitlines():
    if line.startswith(needle):
        print(line.split("=", 1)[1])
        break
else:
    print("")
PY
}

upsert_env_value() {
  local file="$1"
  local key="$2"
  local value="$3"
  VALUE="$value" python3 - "$file" "$key" <<'PY'
import os
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
key = sys.argv[2]
value = os.environ.get("VALUE", "")
needle = f"{key}="

if path.exists():
    lines = path.read_text(encoding="utf-8").splitlines()
else:
    lines = []

for idx, line in enumerate(lines):
    if line.startswith(needle):
        lines[idx] = f"{key}={value}"
        break
else:
    if lines and lines[-1].strip():
        lines.append("")
    lines.append(f"{key}={value}")

path.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY
}

remove_env_keys() {
  local file="$1"
  shift || true
  [ -f "$file" ] || return 0
  python3 - "$file" "$@" <<'PY'
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
keys = set(sys.argv[2:])
if not keys:
    raise SystemExit(0)

lines = path.read_text(encoding="utf-8").splitlines()
filtered = []
for line in lines:
    if "=" in line and line.split("=", 1)[0] in keys:
        continue
    filtered.append(line)

path.write_text("\n".join(filtered) + "\n", encoding="utf-8")
PY
}

delete_env_key() {
  local file="$1"
  local key="$2"
  python3 - "$file" "$key" <<'PY'
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
key = sys.argv[2]
needle = f"{key}="
if not path.exists():
    raise SystemExit(0)
lines = [line for line in path.read_text(encoding="utf-8").splitlines() if not line.startswith(needle)]
path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
PY
}

copy_template_if_needed() {
  local template="$1"
  local target="$2"
  # Retire only the old public rollout key before comparing profile shape, so
  # cached credentials survive migration to ordinary new-user onboarding.
  remove_env_keys "$target" NEXT_PUBLIC_INITIAL_CONTACTS_ONBOARDING_ENABLED
  if [ ! -f "$template" ]; then
    echo "Missing template: $template" >&2
    exit 1
  fi
  local needs_refresh=false
  if [ -f "$target" ] && [ "$FORCE" != "true" ]; then
    if ! python3 - "$template" "$target" <<'PY'
import pathlib
import re
import sys

template_path = pathlib.Path(sys.argv[1])
target_path = pathlib.Path(sys.argv[2])
assign_re = re.compile(r"^([A-Z0-9_]+)=")

template_keys = {
    match.group(1)
    for line in template_path.read_text(encoding="utf-8").splitlines()
    if (match := assign_re.match(line))
}
target_keys = {
    match.group(1)
    for line in target_path.read_text(encoding="utf-8").splitlines()
    if (match := assign_re.match(line))
}

raise SystemExit(0 if template_keys == target_keys else 1)
PY
    then
      needs_refresh=true
    fi
  fi

  if [ ! -f "$target" ] || [ "$FORCE" = "true" ] || [ "$needs_refresh" = "true" ]; then
    cp "$template" "$target"
    if [ "$needs_refresh" = "true" ] && [ "$FORCE" != "true" ]; then
      SUMMARY+=("refreshed stale template shape -> ${target#$REPO_ROOT/}")
    else
      SUMMARY+=("copied template -> ${target#$REPO_ROOT/}")
    fi
  fi
}

ensure_shape_from_template() {
  local template="$1"
  local target="$2"
  python3 - "$template" "$target" <<'PY'
import pathlib
import re
import sys

template_path = pathlib.Path(sys.argv[1])
target_path = pathlib.Path(sys.argv[2])
assign_re = re.compile(r"^([A-Z0-9_]+)=")

template_lines = template_path.read_text(encoding="utf-8").splitlines()
target_lines = target_path.read_text(encoding="utf-8").splitlines() if target_path.exists() else []
target_keys = {
    match.group(1)
    for line in target_lines
    if (match := assign_re.match(line))
}

missing_lines: list[str] = []
for line in template_lines:
    match = assign_re.match(line)
    if not match:
      continue
    key = match.group(1)
    if key not in target_keys:
      missing_lines.append(line)

if not missing_lines:
    raise SystemExit(0)

if target_lines and target_lines[-1].strip():
    target_lines.append("")
target_lines.extend(missing_lines)
target_path.write_text("\n".join(target_lines) + "\n", encoding="utf-8")
PY
}

get_secret_value() {
  local project="$1"
  local secret="$2"
  local value=""
  if [ "$GCLOUD_AVAILABLE" = "true" ] && \
    value="$(run_with_timeout "$GCLOUD_TIMEOUT_SECONDS" gcloud secrets versions access latest --secret="$secret" --project="$project" 2>/dev/null)"; then
    printf '%s' "${value%$'\r'}"
    return 0
  fi
  if [ "$ADC_AVAILABLE" = "true" ] && \
    value="$(adc_rest_get "https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secret}/versions/latest:access" | decode_secret_manager_payload)"; then
    printf '%s' "${value%$'\r'}"
    return 0
  fi
  return 1
}

service_json_path() {
  local project="$1"
  local service="$2"
  local out="$CACHE_DIR/${project}_${service}.json"
  if [ ! -f "$out" ]; then
    if [ "$GCLOUD_AVAILABLE" = "true" ] && \
      run_with_timeout "$GCLOUD_TIMEOUT_SECONDS" gcloud run services describe "$service" \
        --project="$project" \
        --region="$REGION" \
        --format=json >"$out" 2>/dev/null; then
      :
    elif [ "$ADC_AVAILABLE" = "true" ] && \
      adc_rest_get "https://run.googleapis.com/v2/projects/${project}/locations/${REGION}/services/${service}" >"$out" 2>/dev/null; then
      :
    else
      echo "{}" >"$out"
      if [ "$CLOUD_READ_AVAILABLE" = "true" ]; then
        WARNINGS+=("cloud run describe failed for ${project}/${service}; using cached profile/template values where possible")
      fi
    fi
  fi
  echo "$out"
}

run_env_value() {
  local project="$1"
  local service="$2"
  local key="$3"
  local json_file
  json_file="$(service_json_path "$project" "$service")"
  jq -r --arg key "$key" '((.spec.template.spec.containers[0].env? // .template.containers[0].env? // [])[]? | select(.name==$key) | (.value // empty))' "$json_file" | head -n1
}

run_service_url() {
  local project="$1"
  local service="$2"
  local json_file
  json_file="$(service_json_path "$project" "$service")"
  jq -r '.status.url // .uri // empty' "$json_file" | head -n1
}

run_service_annotation() {
  local project="$1"
  local service="$2"
  local key="$3"
  local json_file
  json_file="$(service_json_path "$project" "$service")"
  jq -r --arg key "$key" '(.spec.template.metadata.annotations? // .template.annotations? // {})[$key] // empty' "$json_file" | head -n1
}

set_if_non_empty() {
  local file="$1"
  local key="$2"
  local value="$3"
  if [ -n "$value" ]; then
    upsert_env_value "$file" "$key" "$value"
  fi
}

profile_is_in_focus() {
  local profile="$1"
  [ -z "$FOCUS_PROFILE" ] || [ "$profile" = "$FOCUS_PROFILE" ]
}

append_missing_required() {
  local profile="$1"
  local message="$2"
  if profile_is_in_focus "$profile"; then
    MISSING_REQUIRED+=("${profile}: ${message}")
  fi
}

is_placeholder_value() {
  local value="${1:-}"
  case "$value" in
    "" )
      return 1
      ;;
    __*__)
      return 0
      ;;
    replace_with_*|REPLACE_WITH_*|dummy-*|changeme|CHANGEME)
      return 0
      ;;
    *replace_with_*|*REPLACE_WITH_*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

validate_local_backend_crypto_material() {
  local file="$1"
  python3 - "$file" <<'PY'
import pathlib
import string
import sys

path = pathlib.Path(sys.argv[1])
values: dict[str, str] = {}
for raw_line in path.read_text(encoding="utf-8").splitlines():
    if not raw_line or raw_line.lstrip().startswith("#") or "=" not in raw_line:
        continue
    key, value = raw_line.split("=", 1)
    if key in {"APP_SIGNING_KEY", "VAULT_DATA_KEY"}:
        values[key] = value.strip()

app_signing_key = values.get("APP_SIGNING_KEY", "")
vault_data_key = values.get("VAULT_DATA_KEY", "")
valid_signing_key = len(app_signing_key) >= 32
valid_vault_key = len(vault_data_key) == 64 and all(
    character in string.hexdigits for character in vault_data_key
)
if valid_signing_key and valid_vault_key:
    raise SystemExit(0)

issues: list[str] = []
if not valid_signing_key:
    issues.append("APP_SIGNING_KEY must be present and at least 32 characters")
if not valid_vault_key:
    issues.append("VAULT_DATA_KEY must be a 64-character hexadecimal value")
print("; ".join(issues), file=sys.stderr)
raise SystemExit(1)
PY
}

set_secret_key() {
  local file="$1"
  local profile="$2"
  local project="$3"
  local key="$4"
  local required="$5"
  local value=""
  if value="$(get_secret_value "$project" "$key")"; then
    upsert_env_value "$file" "$key" "$value"
    return 0
  fi
  if [ "$required" = "true" ]; then
    append_missing_required "$profile" "missing secret ${key} in ${project}"
  elif [ -z "$FOCUS_PROFILE" ] || [ "$profile" = "$FOCUS_PROFILE" ]; then
    WARNINGS+=("${profile}: optional secret ${key} missing in ${project}")
  fi
}

resolve_cloud_or_cached_env_value() {
  local project="$1"
  local service="$2"
  local key="$3"
  local cache_file="$4"
  local value=""
  if [ "$LEGACY_CACHE_FIRST" = "true" ] && [ -f "$cache_file" ]; then
    value="$(read_env_value "$cache_file" "$key")"
    if is_placeholder_value "$value"; then
      value=""
    fi
  fi
  if [ -z "$value" ]; then
    value="$(run_env_value "$project" "$service" "$key")"
    if is_placeholder_value "$value"; then
      value=""
    fi
  fi
  if [ -z "$value" ] && [ "$LEGACY_CACHE_FIRST" != "true" ] && [ -f "$cache_file" ]; then
    value="$(read_env_value "$cache_file" "$key")"
    if is_placeholder_value "$value"; then
      value=""
    fi
  fi
  printf '%s' "$value"
}

resolve_cloud_or_cached_secret_value() {
  local project="$1"
  local secret="$2"
  local cache_file="$3"
  local value=""
  if [ "$LEGACY_CACHE_FIRST" = "true" ] && [ -f "$cache_file" ]; then
    value="$(read_env_value "$cache_file" "$secret")"
    if is_placeholder_value "$value"; then
      value=""
    fi
    if [ -n "$value" ]; then
      printf '%s' "$value"
      return 0
    fi
  fi
  if value="$(get_secret_value "$project" "$secret")"; then
    if is_placeholder_value "$value"; then
      value=""
    fi
  fi
  if [ -n "$value" ]; then
    printf '%s' "$value"
    return 0
  fi
  if [ "$LEGACY_CACHE_FIRST" != "true" ] && [ -f "$cache_file" ]; then
    value="$(read_env_value "$cache_file" "$secret")"
    if is_placeholder_value "$value"; then
      value=""
    fi
    if [ -n "$value" ]; then
      printf '%s' "$value"
      return 0
    fi
  fi
  return 1
}

set_secret_key_or_cached() {
  local file="$1"
  local profile="$2"
  local project="$3"
  local key="$4"
  local required="$5"
  local cache_file="$6"
  local value=""
  if value="$(resolve_cloud_or_cached_secret_value "$project" "$key" "$cache_file")"; then
    upsert_env_value "$file" "$key" "$value"
    return 0
  fi
  if [ "$required" = "true" ]; then
    append_missing_required "$profile" "missing secret ${key} in ${project} and no cached fallback in ${cache_file#$REPO_ROOT/}"
  elif [ -z "$FOCUS_PROFILE" ] || [ "$profile" = "$FOCUS_PROFILE" ]; then
    WARNINGS+=("${profile}: optional secret ${key} missing in ${project} and no cached fallback in ${cache_file#$REPO_ROOT/}")
  fi
}

set_mapped_secret_key_or_cached() {
  local file="$1"
  local profile="$2"
  local project="$3"
  local target_key="$4"
  local required="$5"
  local cache_file="$6"
  shift 6
  local source_key=""
  local value=""
  for source_key in "$@"; do
    if value="$(resolve_cloud_or_cached_secret_value "$project" "$source_key" "$cache_file")"; then
      upsert_env_value "$file" "$target_key" "$value"
      return 0
    fi
  done
  if [ "$required" = "true" ]; then
    append_missing_required "$profile" "missing secret ${target_key} in ${project} and no mapped fallback in ${cache_file#$REPO_ROOT/}"
  elif [ -z "$FOCUS_PROFILE" ] || [ "$profile" = "$FOCUS_PROFILE" ]; then
    WARNINGS+=("${profile}: optional secret ${target_key} missing in ${project} and no mapped fallback in ${cache_file#$REPO_ROOT/}")
  fi
}

compose_backend_runtime_config_json() {
  local file="$1"
  python3 - "$file" <<'PY'
import json
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
payload = {}
mapping = {
    "ENVIRONMENT": "environment",
    "HUSHH_GENAI_AUTH_MODE": "hushh_genai_auth_mode",
    "GOOGLE_GENAI_USE_VERTEXAI": "google_genai_use_vertexai",
    "GOOGLE_CLOUD_PROJECT": "google_cloud_project",
    "GOOGLE_CLOUD_LOCATION": "google_cloud_location",
    "DB_HOST": "db_host",
    "DB_PORT": "db_port",
    "DB_NAME": "db_name",
    "DB_UNIX_SOCKET": "db_unix_socket",
    "CLOUDSQL_INSTANCE_CONNECTION_NAME": "cloudsql_instance_connection_name",
    "CLOUDSQL_PROXY_PORT": "cloudsql_proxy_port",
    "CONSENT_SSE_ENABLED": "consent_sse_enabled",
    "SYNC_REMOTE_ENABLED": "sync_remote_enabled",
    "DEVELOPER_API_ENABLED": "developer_api_enabled",
    "REMOTE_MCP_ENABLED": "remote_mcp_enabled",
    "CORS_ALLOWED_ORIGINS": "cors_allowed_origins",
    "OBS_DATA_STALE_RATIO_THRESHOLD": "obs_data_stale_ratio_threshold",
    "PASSKEY_ALLOWED_RP_IDS": "passkey_allowed_rp_ids",
    "PLAID_ENV": "plaid_env",
    "PLAID_CLIENT_NAME": "plaid_client_name",
    "PLAID_COUNTRY_CODES": "plaid_country_codes",
    "PLAID_WEBHOOK_URL": "plaid_webhook_url",
    "PLAID_REDIRECT_PATH": "plaid_redirect_path",
    "PLAID_REDIRECT_URI": "plaid_redirect_uri",
    "PLAID_TX_HISTORY_DAYS": "plaid_tx_history_days",
    "RIA_DEV_BYPASS_ENABLED": "ria_dev_bypass_enabled",
}

values = {}
for line in path.read_text(encoding="utf-8").splitlines():
    if "=" not in line or line.lstrip().startswith("#"):
        continue
    key, value = line.split("=", 1)
    values[key] = value

for source_key, target_key in mapping.items():
    value = str(values.get(source_key, "")).strip()
    if value:
        payload[target_key] = value

needle = "BACKEND_RUNTIME_CONFIG_JSON="
lines = path.read_text(encoding="utf-8").splitlines()
rendered = json.dumps(payload, separators=(",", ":"))
for idx, line in enumerate(lines):
    if line.startswith(needle):
        lines[idx] = needle + rendered
        break
else:
    if lines and lines[-1].strip():
        lines.append("")
    lines.append(needle + rendered)

path.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY
}

cloudsql_instance_for_backend() {
  local project="$1"
  local annotation
  annotation="$(run_service_annotation "$project" "$BACKEND_SERVICE" 'run.googleapis.com/cloudsql-instances')"
  if [ -n "$annotation" ]; then
    printf '%s' "${annotation%%,*}"
    return 0
  fi

  local socket
  socket="$(run_env_value "$project" "$BACKEND_SERVICE" 'DB_UNIX_SOCKET')"
  if [[ "$socket" == /cloudsql/* ]]; then
    printf '%s' "${socket#/cloudsql/}"
    return 0
  fi
  return 1
}

hydrate_backend_cloud_reference() {
  local file="$1"
  local profile="$2"
  local project="$3"
  local env_name="$4"
  local cache_file="$file"

  upsert_env_value "$file" "APP_RUNTIME_PROFILE" "$profile"
  upsert_env_value "$file" "ENVIRONMENT" "$env_name"
  upsert_env_value "$file" "HUSHH_GENAI_AUTH_MODE" "vertex_adc"
  upsert_env_value "$file" "GOOGLE_GENAI_USE_VERTEXAI" "true"
  upsert_env_value "$file" "GOOGLE_CLOUD_PROJECT" "$project"
  upsert_env_value "$file" "GOOGLE_CLOUD_LOCATION" "global"

  local front_secret=""
  if front_secret="$(resolve_cloud_or_cached_secret_value "$project" "APP_FRONTEND_ORIGIN" "$cache_file")" || \
     front_secret="$(resolve_cloud_or_cached_secret_value "$project" "FRONTEND_URL" "$cache_file")"; then
    upsert_env_value "$file" "APP_FRONTEND_ORIGIN" "$front_secret"
  else
    append_missing_required "$profile" "missing secret APP_FRONTEND_ORIGIN in ${project}"
  fi

  for key in PORT CORS_ALLOWED_ORIGINS HUSHH_GENAI_AUTH_MODE GOOGLE_GENAI_USE_VERTEXAI GOOGLE_CLOUD_PROJECT GOOGLE_CLOUD_LOCATION OTEL_ENABLED DB_HOST DB_PORT DB_NAME DB_UNIX_SOCKET CONSENT_SSE_ENABLED SYNC_REMOTE_ENABLED DEVELOPER_API_ENABLED OBS_DATA_STALE_RATIO_THRESHOLD; do
    set_if_non_empty "$file" "$key" "$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" "$key" "$cache_file")"
  done

  # Bootstrap the same checked-in profile used by hosted clients, preferring the
  # live Cloud Run service's Vertex project when present.
  local managed_vertex_project=""
  managed_vertex_project="$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" "GENAI_GOOGLE_CLOUD_PROJECT" "$cache_file")"
  if [ -z "$managed_vertex_project" ]; then
    if [ "$project" = "$DEV_PROJECT_ID" ]; then
      managed_vertex_project="$DEV_PROJECT_ID"
    else
      managed_vertex_project="$UAT_GENAI_PROJECT_ID"
    fi
  fi
  set_if_non_empty "$file" "GENAI_GOOGLE_CLOUD_PROJECT" "$managed_vertex_project"

  if [ -z "$(read_env_value "$file" "CORS_ALLOWED_ORIGINS")" ] && [ -n "$front_secret" ]; then
    upsert_env_value "$file" "CORS_ALLOWED_ORIGINS" "$front_secret"
  fi

  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "APP_SIGNING_KEY" "true" "$cache_file" APP_SIGNING_KEY SECRET_KEY
  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "VAULT_DATA_KEY" "true" "$cache_file" VAULT_DATA_KEY VAULT_ENCRYPTION_KEY
  set_secret_key_or_cached "$file" "$profile" "$project" "GOOGLE_MAPS_API_KEY" "false" "$cache_file"
  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "FIREBASE_ADMIN_CREDENTIALS_JSON" "true" "$cache_file" FIREBASE_ADMIN_CREDENTIALS_JSON FIREBASE_SERVICE_ACCOUNT_JSON
  set_secret_key_or_cached "$file" "$profile" "$project" "DB_USER" "true" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "DB_PASSWORD" "true" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "HUSHH_DEVELOPER_TOKEN" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "FINNHUB_API_KEY" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "PMP_API_KEY" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "NEWSAPI_KEY" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "PLAID_CLIENT_ID" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "PLAID_SECRET" "false" "$cache_file"
  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "PLAID_ACCESS_TOKEN_KEY" "false" "$cache_file" PLAID_ACCESS_TOKEN_KEY PLAID_TOKEN_ENCRYPTION_KEY
  set_secret_key_or_cached "$file" "$profile" "$project" "GMAIL_OAUTH_CLIENT_ID" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "GMAIL_OAUTH_CLIENT_SECRET" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "GMAIL_OAUTH_REDIRECT_URI" "false" "$cache_file"
  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "GMAIL_OAUTH_TOKEN_KEY" "false" "$cache_file" GMAIL_OAUTH_TOKEN_KEY GMAIL_TOKEN_ENCRYPTION_KEY
  set_secret_key_or_cached "$file" "$profile" "$project" "GOOGLE_OAUTH_CLIENT_ID" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "GOOGLE_OAUTH_CLIENT_SECRET" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "GOOGLE_OAUTH_REDIRECT_URI" "false" "$cache_file"
  for connector_pin in GOOGLE_IOS_CONNECTOR_CLIENT_ID GOOGLE_ANDROID_CONNECTOR_CLIENT_ID \
    GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED GOOGLE_CONNECTOR_OAUTH_PROJECT \
    OWNER_FEED_ED25519_PRIVATE_KEY OWNER_FEED_ED25519_PUBLIC_KEYS \
    CONSENT_ED25519_PRIVATE_KEY CONSENT_ED25519_PUBLIC_KEYS \
    CONSENT_AUDIT_ED25519_PRIVATE_KEY CONSENT_AUDIT_ED25519_PUBLIC_KEYS; do
    set_secret_key_or_cached "$file" "$profile" "$project" "$connector_pin" "false" "$cache_file"
  done
  for parity_key in \
    OWNER_FEED_SIGNING_ALG OWNER_FEED_ED25519_KID \
    CONSENT_TOKEN_SIGNING_ALG CONSENT_ED25519_KID \
    CONSENT_AUDIT_CHAIN_ENABLED CONSENT_AUDIT_SIGNING_ALG CONSENT_AUDIT_ED25519_KID \
    HUSSH_GEMINI_TEXT_MODEL HUSSH_TRUSTED_DEVICE_ENABLED \
    PERSONAL_AGENT_ENABLED PERSONAL_AGENT_BACKEND PERSONAL_AGENT_AUTOPROVISION_ENABLED PERSONAL_AGENT_REACHABILITY_GATE \
    HUSSH_HOSTED_POD_TIER_ENABLED HUSSH_GCP_BACKEND_LIVE HUSSH_POD_PROJECT HUSSH_POD_INGRESS \
    HUSSH_POD_TURN_ENABLED HUSSH_POD_FILES_ENABLED HUSSH_POD_BROWSER_ENABLED HUSSH_POD_MIGRATION_ENABLED HUSSH_POD_SIGNING_KEY_SECRET \
    POD_DATA_DOOR_ENABLED POD_DIRECTIVE_TRANSPORT_ENABLED POD_DURABLE_IDENTITY_ENABLED POD_LOCAL_PKM_ENABLED \
    POD_HUB_IDENTITY_AUTH_ENABLED POD_HUB_ALLOWED_SERVICE_ACCOUNT POD_LIFECYCLE_LOG_ENABLED POD_STORAGE_GCS_BUCKET \
    ONE_VOICE_LIVE_ENABLED DRIVE_REQUEST_ACTIVITY_UNION_ENABLED \
    PKM_ANSWER_COMPOSER_ENABLED PKM_ANSWER_REQUESTS_ENABLED PKM_ANSWER_PAYMENTS_ENABLED; do
    set_if_non_empty "$file" "$parity_key" "$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" "$parity_key" "$cache_file")"
  done
  python3 "$SCRIPT_DIR/local_runtime_parity.py" enforce-ed25519-pairings "$file"
  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "GOOGLE_OAUTH_TOKEN_KEY" "false" "$cache_file" GOOGLE_OAUTH_TOKEN_KEY GMAIL_OAUTH_TOKEN_KEY
  set_secret_key_or_cached "$file" "$profile" "$project" "OPENAI_API_KEY" "false" "$cache_file"
  # Managed Omni Gateway credentials are only materialized into the ignored,
  # mode-600 local backend runtime file. They are never emitted by doctor or
  # copied into frontend profiles.
  set_secret_key_or_cached "$file" "$profile" "$project" "OMNIGATEWAY_CLIENT_ID" "false" "$cache_file"
  set_secret_key_or_cached "$file" "$profile" "$project" "OMNIGATEWAY_CLIENT_SECRET" "false" "$cache_file"
  remove_env_keys "$file" FINRA_VERIFY_BASE_URL FINRA_VERIFY_API_KEY FINRA_VERIFY_TIMEOUT_SECONDS

  for key in PLAID_ENV PLAID_CLIENT_NAME PLAID_COUNTRY_CODES PLAID_WEBHOOK_URL PLAID_REDIRECT_PATH PLAID_REDIRECT_URI PLAID_TX_HISTORY_DAYS; do
    set_if_non_empty "$file" "$key" "$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" "$key" "$cache_file")"
  done

  compose_backend_runtime_config_json "$file"
  remove_env_keys "$file" \
    SECRET_KEY VAULT_ENCRYPTION_KEY FRONTEND_URL FIREBASE_SERVICE_ACCOUNT_JSON FIREBASE_AUTH_SERVICE_ACCOUNT_JSON FIREBASE_AUTH_VERIFIER_CREDENTIALS_JSON VOICE_RUNTIME_CONFIG_JSON \
    GMAIL_TOKEN_ENCRYPTION_KEY PLAID_TOKEN_ENCRYPTION_KEY \
    APCA_API_SECRET_KEY ALPACA_SECRET_KEY ALPACA_API_SECRET_KEY \
    KAI_VOICE_REALTIME_ENABLED KAI_VOICE_V1_ENABLED KAI_VOICE_V1_ALLOWED_USERS KAI_VOICE_V1_CANARY_PERCENT KAI_VOICE_V1_DISABLE_TOOL_EXECUTION \
    FORCE_REALTIME_VOICE FAIL_FAST_VOICE DISABLE_VOICE_FALLBACKS \
    OPENAI_VOICE_REALTIME_MODEL OPENAI_VOICE_STT_MODEL OPENAI_VOICE_STT_MODELS OPENAI_VOICE_INTENT_MODEL OPENAI_VOICE_INTENT_MODELS \
    OPENAI_VOICE_TTS_MODEL OPENAI_VOICE_TTS_MODELS OPENAI_VOICE_TTS_DEFAULT_VOICE OPENAI_VOICE_TTS_FORMAT OPENAI_VOICE_TTS_PREFER_QUALITY
}

# Localhost-only custody broker seal key. Generated on this machine, never pulled
# from a cloud lane (a hosted seal key opens that lane's owner keys). Idempotent:
# an existing value, including one captured before a template refresh, is kept.
ensure_local_custody_seal_key() {
  local file="$1"
  local current="${EXISTING_LOCAL_CUSTODY_SEAL_KEY:-}"
  if [ -z "$current" ]; then
    current="$(read_env_value "$file" "HUSSH_CUSTODY_BROKER_SEAL_KEY")"
  fi
  if [ -n "$current" ] && ! is_placeholder_value "$current"; then
    upsert_env_value "$file" "HUSSH_CUSTODY_BROKER_SEAL_KEY" "$current"
    return 0
  fi
  upsert_env_value "$file" "HUSSH_CUSTODY_BROKER_SEAL_KEY" \
    "$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"
  SUMMARY+=("generated local HUSSH_CUSTODY_BROKER_SEAL_KEY")
}

hydrate_backend_local_uatdb() {
  local file="$1"
  local profile="local"
  local project="$2"
  local existing_local_plaid_webhook="${EXISTING_LOCAL_PLAID_WEBHOOK:-}"
  local existing_local_proxy_creds="${EXISTING_LOCAL_PROXY_CREDS:-}"

  if [ -z "$existing_local_plaid_webhook" ]; then
    existing_local_plaid_webhook="$(read_env_value "$file" "PLAID_WEBHOOK_URL")"
  fi
  if [ -z "$existing_local_proxy_creds" ]; then
    existing_local_proxy_creds="$(read_env_value "$file" "CLOUDSQL_PROXY_CREDENTIALS_FILE")"
  fi

  hydrate_backend_cloud_reference "$file" "$profile" "$project" "development"
  upsert_env_value "$file" "APP_FRONTEND_ORIGIN" "http://localhost:3000"
  upsert_env_value "$file" "CORS_ALLOWED_ORIGINS" "http://localhost:3000"
  upsert_env_value "$file" "GMAIL_OAUTH_REDIRECT_URI" "http://localhost:3000/one/profile/gmail/oauth/return"
  upsert_env_value "$file" "GOOGLE_OAUTH_REDIRECT_URI" "http://localhost:3000/one/profile/google/oauth/return"
  upsert_env_value "$file" "APP_RUNTIME_PROFILE" "local"
  upsert_env_value "$file" "ENVIRONMENT" "development"
  if [ "$project" = "$DEV_PROJECT_ID" ]; then
    upsert_env_value "$file" "HUSHH_DEPLOY_ENV" "dev"
  else
    upsert_env_value "$file" "HUSHH_DEPLOY_ENV" ""
  fi
  upsert_env_value "$file" "PORT" "8000"
  upsert_env_value "$file" "PLAID_WEBHOOK_URL" "$existing_local_plaid_webhook"
  ensure_local_custody_seal_key "$file"
  upsert_env_value "$file" "CLOUDSQL_PROXY_CREDENTIALS_FILE" "$existing_local_proxy_creds"

  # Founder decision 2026-09-26: Drive runs on the Hussh PDA Google projects, not
  # a dedicated Drive project. Localhost uses the dev/localhost OAuth client
  # (project hushh-pda-uat), which registers the connector return for every
  # local and hosted origin, and its Picker key; the Picker app id follows the
  # client id. Encryption keys stay UAT's because localhost uses the UAT DB. The
  # backend admits the loopback return only in development
  # (external_connector_google_oauth.registered_redirect_uris).
  set_mapped_secret_key_or_cached "$file" "$profile" "$DEV_PROJECT_ID" \
    "GOOGLE_DRIVE_OAUTH_CLIENT_ID" "false" "$file" GOOGLE_OAUTH_CLIENT_ID
  set_mapped_secret_key_or_cached "$file" "$profile" "$DEV_PROJECT_ID" \
    "GOOGLE_DRIVE_OAUTH_CLIENT_SECRET" "false" "$file" GOOGLE_OAUTH_CLIENT_SECRET
  set_secret_key_or_cached "$file" "$profile" "$DEV_PROJECT_ID" \
    "GOOGLE_DRIVE_PICKER_API_KEY" "false" "$file"
  local drive_key
  for drive_key in DRIVE_DOCUMENT_KEY_V1 DRIVE_SHARING_KEY_V1 \
    EXTERNAL_CONNECTOR_CREDENTIAL_KEY; do
    set_secret_key_or_cached "$file" "$profile" "$project" "$drive_key" "false" "$file"
  done
  upsert_env_value "$file" "GOOGLE_DRIVE_LIVE" "true"
  upsert_env_value "$file" "DRIVE_DOCUMENT_INDEXING" "true"
  upsert_env_value "$file" "DRIVE_DOCUMENT_SHARING" "true"
  upsert_env_value "$file" "CURATED_MCP_CONNECTORS" "true"

  local runtime_db_host runtime_db_port runtime_socket instance_name
  local cache_file="$file"
  runtime_db_host="$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" 'DB_HOST' "$cache_file")"
  runtime_db_port="$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" 'DB_PORT' "$cache_file")"
  runtime_socket="$(resolve_cloud_or_cached_env_value "$project" "$BACKEND_SERVICE" 'DB_UNIX_SOCKET' "$cache_file")"
  instance_name="$(cloudsql_instance_for_backend "$project" || true)"
  if [ -z "$instance_name" ]; then
    instance_name="$(read_env_value "$cache_file" "CLOUDSQL_INSTANCE_CONNECTION_NAME")"
  fi
  if [ -z "$instance_name" ] && [ "$project" = "$UAT_PROJECT_ID" ]; then
    instance_name="$DEFAULT_LOCAL_CLOUDSQL_INSTANCE"
  fi

  if [[ "$runtime_db_host" == "cloudsql-socket" || "$runtime_socket" == /cloudsql/* || -n "$instance_name" ]]; then
    upsert_env_value "$file" "DB_HOST" "127.0.0.1"
    upsert_env_value "$file" "DB_PORT" "$LOCAL_UATDB_PROXY_PORT"
    upsert_env_value "$file" "DB_UNIX_SOCKET" ""
    if [ -n "$instance_name" ]; then
      upsert_env_value "$file" "CLOUDSQL_INSTANCE_CONNECTION_NAME" "$instance_name"
      upsert_env_value "$file" "CLOUDSQL_PROXY_PORT" "$LOCAL_UATDB_PROXY_PORT"
    else
      append_missing_required "$profile" "UAT backend uses Cloud SQL socket but no instance connection name could be discovered"
    fi
  else
    set_if_non_empty "$file" "DB_HOST" "$runtime_db_host"
    if [ -n "$runtime_db_port" ]; then
      upsert_env_value "$file" "DB_PORT" "$runtime_db_port"
    fi
    upsert_env_value "$file" "DB_UNIX_SOCKET" ""
    upsert_env_value "$file" "CLOUDSQL_INSTANCE_CONNECTION_NAME" ""
    upsert_env_value "$file" "CLOUDSQL_PROXY_PORT" ""
  fi
  compose_backend_runtime_config_json "$file"
}

# Only public analytics IDs treat surrounding whitespace as formatting.
# Opaque credentials must keep their original spaces and tabs.
resolve_analytics_id() {
  local project="$1" profile="$2" cache_file="$3" key="$4"
  local suffix value
  local suffixes=(_UAT _STAGING "")
  if [ "$profile" = "prod" ]; then
    suffixes=(_PRODUCTION "")
  fi
  for suffix in "${suffixes[@]}"; do
    if value="$(resolve_cloud_or_cached_secret_value "$project" "$key$suffix" "$cache_file")"; then
      value="${value#"${value%%[![:space:]]*}"}"
      value="${value%"${value##*[![:space:]]}"}"
      if [ -n "$value" ] && ! is_placeholder_value "$value"; then
        printf '%s' "$value"
        return 0
      fi
    fi
  done
  return 0
}

hydrate_frontend_cloud() {
  local file="$1"
  local profile="$2"
  local project="$3"
  local env_name="$4"
  local cache_file="$file"

  upsert_env_value "$file" "APP_RUNTIME_PROFILE" "$profile"
  upsert_env_value "$file" "NEXT_PUBLIC_APP_ENV" "$env_name"

  local backend_url=""
  local frontend_url=""
  if backend_url="$(resolve_cloud_or_cached_secret_value "$project" "BACKEND_URL" "$cache_file")"; then
    upsert_env_value "$file" "NEXT_PUBLIC_BACKEND_URL" "$backend_url"
  else
    append_missing_required "$profile" "missing secret BACKEND_URL in ${project}"
  fi

  if frontend_url="$(resolve_cloud_or_cached_secret_value "$project" "APP_FRONTEND_ORIGIN" "$cache_file")"; then
    upsert_env_value "$file" "NEXT_PUBLIC_APP_URL" "$frontend_url"
  elif frontend_url="$(resolve_cloud_or_cached_secret_value "$project" "FRONTEND_URL" "$cache_file")"; then
    upsert_env_value "$file" "NEXT_PUBLIC_APP_URL" "$frontend_url"
  else
    local run_url
    run_url="$(run_service_url "$project" "$FRONTEND_SERVICE")"
    if [ -n "$run_url" ]; then
      upsert_env_value "$file" "NEXT_PUBLIC_APP_URL" "$run_url"
      WARNINGS+=("${profile}: APP_FRONTEND_ORIGIN secret missing in ${project}; used Cloud Run URL")
    else
      append_missing_required "$profile" "missing secret APP_FRONTEND_ORIGIN in ${project}"
    fi
  fi

  for key in \
    NEXT_PUBLIC_FIREBASE_API_KEY NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN NEXT_PUBLIC_FIREBASE_PROJECT_ID \
    NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID NEXT_PUBLIC_FIREBASE_APP_ID \
    NEXT_PUBLIC_FIREBASE_VAPID_KEY \
    NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_API_KEY NEXT_PUBLIC_GOOGLE_MAPS_IOS_API_KEY \
    NEXT_PUBLIC_GOOGLE_MAPS_ANDROID_API_KEY
  do
    set_secret_key_or_cached "$file" "$profile" "$project" "$key" "true" "$cache_file"
  done

  # Contacts is an environment-isolated, staged browser capability. Hydrate a
  # configured project without making an intentionally dark project noisy.
  local google_contacts_client_id=""
  for connector_pin in NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID \
    NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED; do
    set_secret_key_or_cached "$file" "$profile" "$project" "$connector_pin" "false" "$cache_file"
  done
  if [ "$profile" = "uat" ] || [ "$profile" = "prod" ]; then
    set_mapped_secret_key_or_cached "$file" "$profile" "$project" "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID" "false" "$cache_file" GOOGLE_IOS_CONNECTOR_CLIENT_ID
    set_mapped_secret_key_or_cached "$file" "$profile" "$project" "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID" "false" "$cache_file" GOOGLE_ANDROID_CONNECTOR_CLIENT_ID
  fi
  if google_contacts_client_id="$(resolve_cloud_or_cached_secret_value "$project" "NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID" "$cache_file")"; then
    upsert_env_value "$file" "NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID" "$google_contacts_client_id"
  else
    upsert_env_value "$file" "NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID" ""
  fi

  set_mapped_secret_key_or_cached "$file" "$profile" "$project" "FIREBASE_ADMIN_CREDENTIALS_JSON" "true" "$cache_file" FIREBASE_ADMIN_CREDENTIALS_JSON FIREBASE_SERVICE_ACCOUNT_JSON

  local measurement_id=""
  local gtm_id=""
  measurement_id="$(resolve_analytics_id "$project" "$profile" "$cache_file" NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID)"
  gtm_id="$(resolve_analytics_id "$project" "$profile" "$cache_file" NEXT_PUBLIC_GTM_ID)"
  set_if_non_empty "$file" "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID" "$measurement_id"
  set_if_non_empty "$file" "NEXT_PUBLIC_GTM_ID" "$gtm_id"

  for key in \
    NEXT_PUBLIC_OBSERVABILITY_ENABLED NEXT_PUBLIC_OBSERVABILITY_DEBUG NEXT_PUBLIC_OBSERVABILITY_SAMPLE_RATE
  do
    set_secret_key_or_cached "$file" "$profile" "$project" "$key" "false" "$cache_file"
  done

  remove_env_keys "$file" \
    FIREBASE_SERVICE_ACCOUNT_JSON NEXT_PUBLIC_FRONTEND_URL \
    FIREBASE_AUTH_VERIFIER_CREDENTIALS_JSON \
    NEXT_PUBLIC_AUTH_FIREBASE_API_KEY NEXT_PUBLIC_AUTH_FIREBASE_AUTH_DOMAIN NEXT_PUBLIC_AUTH_FIREBASE_PROJECT_ID NEXT_PUBLIC_AUTH_FIREBASE_APP_ID \
    NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_STAGING NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_PRODUCTION \
    NEXT_PUBLIC_GTM_ID_UAT NEXT_PUBLIC_GTM_ID_STAGING NEXT_PUBLIC_GTM_ID_PRODUCTION \
    IOS_GOOGLESERVICE_INFO_PLIST_B64 ANDROID_GOOGLE_SERVICES_JSON_B64 \
    APPLE_TEAM_ID IOS_DEV_CERT_P12_B64 IOS_DEV_CERT_PASSWORD IOS_DEV_PROFILE_B64 \
    IOS_DIST_CERT_P12_B64 IOS_DIST_CERT_PASSWORD IOS_APPSTORE_PROFILE_B64 \
    APPSTORE_CONNECT_API_KEY_P8_B64 APPSTORE_CONNECT_KEY_ID APPSTORE_CONNECT_ISSUER_ID \
    ANDROID_RELEASE_KEYSTORE_B64 ANDROID_RELEASE_KEYSTORE_PASSWORD ANDROID_RELEASE_KEY_ALIAS ANDROID_RELEASE_KEY_PASSWORD
}

hydrate_frontend_local_uatdb() {
  local file="$1"
  local project="$2"
  local profile="local"

  hydrate_frontend_cloud "$file" "$profile" "$project" "development"
  upsert_env_value "$file" "NEXT_PUBLIC_BACKEND_URL" "http://localhost:8000"
  upsert_env_value "$file" "NEXT_PUBLIC_APP_URL" "http://localhost:3000"
  upsert_env_value "$file" "NEXT_PUBLIC_APP_ENV" "development"
  upsert_env_value "$file" "APP_RUNTIME_PROFILE" "local"
}

validate_canonical_keys() {
  local profile="$1"
  local backend_file="$2"
  local frontend_file="$3"
  local expected_backend="$4"
  local expected_frontend="$5"

  if ! profile_is_in_focus "$profile"; then
    return 0
  fi

  local backend_env frontend_env
  backend_env="$(read_env_value "$backend_file" "ENVIRONMENT")"
  frontend_env="$(read_env_value "$frontend_file" "NEXT_PUBLIC_APP_ENV")"

  if [ -z "$backend_env" ]; then
    append_missing_required "$profile" "missing ENVIRONMENT in ${backend_file#$REPO_ROOT/}"
  elif [ "$backend_env" != "$expected_backend" ]; then
    WARNINGS+=("${profile}: ENVIRONMENT expected ${expected_backend} but found ${backend_env}")
  fi

  if [ -z "$frontend_env" ]; then
    append_missing_required "$profile" "missing NEXT_PUBLIC_APP_ENV in ${frontend_file#$REPO_ROOT/}"
  elif [ "$frontend_env" != "$expected_frontend" ]; then
    WARNINGS+=("${profile}: NEXT_PUBLIC_APP_ENV expected ${expected_frontend} but found ${frontend_env}")
  fi
}

sync_active_frontend_profile_if_present() {
  local active_file="$FRONTEND_DIR/.env.local"
  [ -f "$active_file" ] || return 0

  local active_profile raw_profile source_file
  raw_profile="$(read_env_value "$active_file" "APP_RUNTIME_PROFILE")"
  if ! active_profile="$(normalize_runtime_profile "$raw_profile")"; then
    WARNINGS+=(".env.local has unsupported APP_RUNTIME_PROFILE=${raw_profile:-\"(unset)\"}; skipped active profile sync")
    return 0
  fi

  source_file="$FRONTEND_DIR/$(runtime_profile_frontend_source "$active_profile")"
  if [ ! -f "$source_file" ]; then
    WARNINGS+=(".env.local expected source ${source_file#$REPO_ROOT/} for profile ${active_profile}, but it was missing")
    return 0
  fi

  cp "$source_file" "$active_file"
  chmod 600 "$active_file"
  normalize_env_json_values "$active_file"
  SUMMARY+=("synced hushh-webapp/.env.local from ${source_file#$REPO_ROOT/}")
}

EXISTING_LOCAL_PLAID_WEBHOOK=""
EXISTING_LOCAL_PROXY_CREDS=""
EXISTING_LOCAL_CUSTODY_SEAL_KEY=""
if [ -f "$BACKEND_DIR/.env" ]; then
  EXISTING_LOCAL_PLAID_WEBHOOK="$(read_env_value "$BACKEND_DIR/.env" "PLAID_WEBHOOK_URL")"
  EXISTING_LOCAL_CUSTODY_SEAL_KEY="$(read_env_value "$BACKEND_DIR/.env" "HUSSH_CUSTODY_BROKER_SEAL_KEY")"
  EXISTING_LOCAL_PROXY_CREDS="$(read_env_value "$BACKEND_DIR/.env" "CLOUDSQL_PROXY_CREDENTIALS_FILE")"
  if [ -z "$LOCAL_PROJECT_ID" ]; then
    existing_backend_project="$(read_env_value "$BACKEND_DIR/.env" "GOOGLE_CLOUD_PROJECT")"
    if [ "$existing_backend_project" = "$DEV_PROJECT_ID" ]; then
      LOCAL_PROJECT_ID="$DEV_PROJECT_ID"
    fi
  fi
fi
LOCAL_PROJECT_ID="${LOCAL_PROJECT_ID:-$UAT_PROJECT_ID}"

profiles=(local uat dev prod)

copy_template_if_needed "$BACKEND_DIR/.env.example" "$BACKEND_DIR/.env"
for profile in "${profiles[@]}"; do
  copy_template_if_needed "$FRONTEND_DIR/$(runtime_profile_frontend_source "$profile").example" "$FRONTEND_DIR/$(runtime_profile_frontend_source "$profile")"
done

if profile_is_in_focus "local"; then
  hydrate_backend_local_uatdb "$BACKEND_DIR/.env" "$LOCAL_PROJECT_ID"
  hydrate_frontend_local_uatdb "$FRONTEND_DIR/.env.local.local" "$LOCAL_PROJECT_ID"
  HYDRATED_FILES+=("$BACKEND_DIR/.env" "$FRONTEND_DIR/.env.local.local")
fi
if profile_is_in_focus "uat"; then
  hydrate_frontend_cloud "$FRONTEND_DIR/.env.uat.local" "uat" "$UAT_PROJECT_ID" "uat"
  HYDRATED_FILES+=("$FRONTEND_DIR/.env.uat.local")
fi
if profile_is_in_focus "dev"; then
  # The LOCAL dev profile still hydrates NEXT_PUBLIC_APP_ENV=uat, deliberately,
  # even though the DEPLOYED dev environment now reports its own name. Local
  # `--mode dev` runs the Next server on the developer's machine with no deploy
  # lane set, so `development` there would satisfy devAuthBypassAllowed() and turn
  # on the vault auth bypasses while talking to the SHARED dev backend. Changing
  # this is a separate decision, not a consequence of the deploy rename.
  hydrate_frontend_cloud "$FRONTEND_DIR/.env.dev.local" "dev" "$DEV_PROJECT_ID" "uat"
  HYDRATED_FILES+=("$FRONTEND_DIR/.env.dev.local")
fi
if profile_is_in_focus "prod"; then
  hydrate_frontend_cloud "$FRONTEND_DIR/.env.prod.local" "prod" "$PROD_PROJECT_ID" "production"
  HYDRATED_FILES+=("$FRONTEND_DIR/.env.prod.local")
fi

ensure_shape_from_template "$BACKEND_DIR/.env.example" "$BACKEND_DIR/.env"
for profile in "${profiles[@]}"; do
  ensure_shape_from_template "$FRONTEND_DIR/$(runtime_profile_frontend_source "$profile").example" "$FRONTEND_DIR/$(runtime_profile_frontend_source "$profile")"
done

if [ -z "$FOCUS_PROFILE" ] || [ "$FOCUS_PROFILE" = "local" ]; then
  if ! validate_local_backend_crypto_material "$BACKEND_DIR/.env"; then
    echo "Local backend profile has invalid core cryptographic material. Refresh a live Google Cloud credential source and rerun bootstrap." >&2
    exit 1
  fi
fi

chmod 600 "$BACKEND_DIR/.env"
for profile in "${profiles[@]}"; do
  chmod 600 "$FRONTEND_DIR/$(runtime_profile_frontend_source "$profile")"
done

for path in \
  "$BACKEND_DIR/.env" \
  "$FRONTEND_DIR/.env.local.local" "$FRONTEND_DIR/.env.uat.local" "$FRONTEND_DIR/.env.prod.local" \
  "$BACKEND_DIR/.env.dev.local" "$BACKEND_DIR/.env.uat.local" "$BACKEND_DIR/.env.prod.local" \
  "$FRONTEND_DIR/.env.dev.local"
do
  normalize_env_json_values "$path"
done

sync_active_frontend_profile_if_present

validate_canonical_keys "local" \
  "$BACKEND_DIR/.env" \
  "$FRONTEND_DIR/.env.local.local" \
  "development" \
  "development"

validate_canonical_keys "uat" \
  "$BACKEND_DIR/.env" \
  "$FRONTEND_DIR/.env.uat.local" \
  "development" \
  "uat"

validate_canonical_keys "dev" \
  "$BACKEND_DIR/.env" \
  "$FRONTEND_DIR/.env.dev.local" \
  "development" \
  "uat"

validate_canonical_keys "prod" \
  "$BACKEND_DIR/.env" \
  "$FRONTEND_DIR/.env.prod.local" \
  "development" \
  "production"

for path in "${HYDRATED_FILES[@]}"; do
  key_count="$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$path" | wc -l | tr -d ' ')"
  SUMMARY+=("hydrated ${path#$REPO_ROOT/} (${key_count} keys)")
done

echo "Bootstrap runtime mode summary:"
for item in "${SUMMARY[@]}"; do
  echo "- $item"
done

if [ "${#WARNINGS[@]}" -gt 0 ]; then
  echo ""
  echo "Warnings:"
  for warning in "${WARNINGS[@]}"; do
    echo "- $warning"
  done
fi

if [ "${#MISSING_REQUIRED[@]}" -gt 0 ]; then
  echo ""
  echo "Missing required values:"
  for missing in "${MISSING_REQUIRED[@]}"; do
    echo "- $missing"
  done
  if [ "$STRICT" = "true" ]; then
    exit 1
  fi
fi

echo ""
if [ "$GCLOUD_AVAILABLE" = "true" ]; then
  echo "Hydrated from refreshable gcloud user credentials: ${GCLOUD_ACCOUNT:-"(unknown)"}"
elif [ "$ADC_AVAILABLE" = "true" ]; then
  echo "Hydrated from refreshable Application Default Credentials"
else
  echo "Hydration source: templates and cached local profile files only"
fi

if [ -f "$REPO_ROOT/scripts/ops/verify-runtime-profile-env-shape.py" ]; then
  python3 "$REPO_ROOT/scripts/ops/verify-runtime-profile-env-shape.py" --include-runtime
fi
echo ""
echo "Done. Use a runtime mode with:"
echo "  bash scripts/env/use_profile.sh local|uat|dev|prod"
