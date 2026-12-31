#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
# Unified declarative reconciler for Dev, UAT, and Production Confidential Sandbox
# GKE Autopilot clusters (Sentinel HA, SandboxTemplate, non-evicting WarmPool)
# and Cloud Run sandbox-edge-gateway. Runs identically under GitHub Actions WIF
# and local ADC without printing or persisting secret payloads.

set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:-${PROJECT_ID:-}}"
REGION="${GCP_REGION:-us-central1}"
BACKEND_SERVICE="${BACKEND_SERVICE:-consent-protocol}"
FRONTEND_SERVICE="${FRONTEND_SERVICE:-hushh-webapp}"
EDGE_SERVICE="${SANDBOX_EDGE_SERVICE:-sandbox-edge-gateway}"
SANDBOX_HUB_TAG="${SANDBOX_HUB_TAG:-}"
DARK_EDGE_TAG="${DARK_EDGE_TAG:-}"
if [[ -n "$SANDBOX_HUB_TAG$DARK_EDGE_TAG" ]]; then
  [[ "$PROJECT_ID:$REGION:$SANDBOX_HUB_TAG" == hushh-pda:us-central1:stage &&
     "$EDGE_SERVICE:$BACKEND_SERVICE" == sandbox-edge-gateway:consent-protocol &&
     ( "${HUSSH_SANDBOX_WARM_REPLICAS:-}" == 0 || "${HUSSH_SANDBOX_WARM_REPLICAS:-}" == 1 ) &&
     -z "${HUSSH_SANDBOX_EDGE_IMAGE:-}" &&
     "${HUSSH_EXPECTED_POD_TAG:-}" =~ ^prod-([a-f0-9]{40})-([1-9][0-9]*)-([1-9][0-9]*)$ &&
     "$DARK_EDGE_TAG" == "dark-${BASH_REMATCH[2]}-${BASH_REMATCH[3]}" &&
     -n "${PUBLIC_EDGE_REVISION:-}" ]] || {
    echo "Invalid production dark sandbox identity." >&2
    exit 1
  }
  public="$(python3 scripts/deploy/dark_sandbox_route.py --tag "$DARK_EDGE_TAG")"
  [[ "$public" == "$PUBLIC_EDGE_REVISION" ]] || exit 1
fi

case "${PROJECT_ID}" in
  hushh-pda-dev)
    DEPLOY_ENV="dev"
    DEFAULT_SANDBOX_MEMORY="6Gi"
    DEFAULT_SANDBOX_SPOT="false"
    DEFAULT_CLUSTER="hussh-one-sandbox-dev"
    DEFAULT_EDGE_SA="hussh-sandbox-edge-dev@${PROJECT_ID}.iam.gserviceaccount.com"
    DEFAULT_WARM_REPLICAS="1"
    DEFAULT_CORS="https://dev.one.hussh.si,https://dev.one.hushh.si,https://dev.one.hussh.ai,https://dev.one.hushh.ai,http://localhost:3000,http://127.0.0.1:3000,http://localhost,https://localhost,capacitor://localhost,ionic://localhost"
    DEFAULT_PLAID_ENV="sandbox"
    ;;
  hushh-pda-uat)
    DEPLOY_ENV="uat"
    DEFAULT_SANDBOX_MEMORY="6Gi"
    DEFAULT_SANDBOX_SPOT="false"
    DEFAULT_CLUSTER="hussh-one-sandbox-uat"
    DEFAULT_EDGE_SA="hussh-sandbox-edge-uat@${PROJECT_ID}.iam.gserviceaccount.com"
    DEFAULT_WARM_REPLICAS="2"
    DEFAULT_CORS="https://uat.one.hussh.si,https://uat.one.hushh.si,https://uat.one.hussh.ai,https://uat.one.hushh.ai,http://localhost:3000,http://127.0.0.1:3000,http://localhost,https://localhost,capacitor://localhost,ionic://localhost"
    DEFAULT_PLAID_ENV="sandbox"
    ;;
  hushh-pda)
    DEPLOY_ENV="production"
    DEFAULT_SANDBOX_MEMORY="6Gi"
    DEFAULT_SANDBOX_SPOT="false"
    DEFAULT_CLUSTER="hussh-one-sandbox-prod"
    DEFAULT_EDGE_SA="hussh-sandbox-edge-prod@${PROJECT_ID}.iam.gserviceaccount.com"
    DEFAULT_WARM_REPLICAS="2"
    DEFAULT_CORS="https://one.hussh.si,https://stage.one.hussh.si,https://one.hushh.si,https://one.hussh.ai,https://stage.one.hussh.ai,https://one.hushh.ai,https://localhost,capacitor://localhost,ionic://localhost"
    DEFAULT_PLAID_ENV="production"
    ;;
  *)
    echo "Sandbox cluster reconcile: skipping unsupported project (${PROJECT_ID:-unset})." >&2
    exit 0
    ;;
esac
# Agent sandbox memory is scoped per environment. Dev, UAT, and Production all
# run 6Gi (UAT agents peaked at 4.48 GB over 72 h on 2026-12-18, above the old
# 4Gi limit, so Production matches 6Gi to avoid mid-turn OOM kills).
# Owner agents hold a live chat stream, so a reclaimed Spot machine drops the
# answer mid-turn (UAT, 2026-12-18: two preemptions in three minutes, both
# turns lost). Every environment runs on standard capacity; SANDBOX_SPOT=true
# remains an explicit opt-in for throwaway clusters.
SANDBOX_SPOT="${SANDBOX_SPOT:-${DEFAULT_SANDBOX_SPOT}}"
case "${SANDBOX_SPOT}" in
  true)
    SANDBOX_NODE_SELECTOR=$'\n      nodeSelector:\n        cloud.google.com/gke-spot: "true"'
    ;;
  false)
    SANDBOX_NODE_SELECTOR=""
    ;;
  *)
    echo "Sandbox cluster reconcile (${DEPLOY_ENV}): invalid SANDBOX_SPOT (${SANDBOX_SPOT})." >&2
    exit 1
    ;;
esac
SANDBOX_MEMORY_LIMIT="${SANDBOX_MEMORY_LIMIT:-${DEFAULT_SANDBOX_MEMORY}}"
if [[ ! "${SANDBOX_MEMORY_LIMIT}" =~ ^[0-9]+(Mi|Gi)$ ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): invalid SANDBOX_MEMORY_LIMIT (${SANDBOX_MEMORY_LIMIT})." >&2
  exit 1
fi


CLUSTER_NAME="${HUSSH_GKE_CLUSTER:-${DEFAULT_CLUSTER}}"
EDGE_SA="${HUSSH_SANDBOX_EDGE_SA:-${DEFAULT_EDGE_SA}}"
POD_REPO="${HUSSH_POD_REPO:-us-central1-docker.pkg.dev/${PROJECT_ID}/one-pod-release/consent-protocol-pod}"
WARM_REPLICAS="${HUSSH_SANDBOX_WARM_REPLICAS:-${DEFAULT_WARM_REPLICAS}}"
SENTINEL_MIN_REPLICAS="${HUSSH_SENTINEL_REPLICAS:-3}"
if [[ ! "${SENTINEL_MIN_REPLICAS}" =~ ^([3-9]|1[0-2])$ ]]; then
  echo "HUSSH_SENTINEL_REPLICAS must be between 3 and 12." >&2
  exit 1
fi
if [[ -n "${SENTINEL_AUDIT_BUCKET:-}" && ! "${SENTINEL_AUDIT_BUCKET}" =~ ^[a-z0-9][a-z0-9._-]+[a-z0-9]$ ]]; then
  echo "SENTINEL_AUDIT_BUCKET must be a bucket name." >&2
  exit 1
fi

for secret_name in sandbox-edge-admin-token sandbox-edge-identity-master-key sentinel-control-token; do
  if ! gcloud secrets describe "${secret_name}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    echo "Sandbox cluster reconcile (${DEPLOY_ENV}): secret ${secret_name} absent; skipping." >&2
    [[ -z "$DARK_EDGE_TAG" ]] || exit 1
    exit 0
  fi
done

if ! gcloud iam service-accounts describe "${EDGE_SA}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): service account ${EDGE_SA} absent; skipping." >&2
  [[ -z "$DARK_EDGE_TAG" ]] || exit 1
  exit 0
fi
EDGE_SA_UNIQUE_ID="$(gcloud iam service-accounts describe "${EDGE_SA}" --project="${PROJECT_ID}" --format='value(uniqueId)' 2>/dev/null || true)"

ENDPOINT="$(gcloud container clusters describe "${CLUSTER_NAME}" --region="${REGION}" --project="${PROJECT_ID}" --format='value(endpoint)' 2>/dev/null || true)"
CA_B64="$(gcloud container clusters describe "${CLUSTER_NAME}" --region="${REGION}" --project="${PROJECT_ID}" --format='value(masterAuth.clusterCaCertificate)' 2>/dev/null || true)"
if [[ -z "${ENDPOINT}" || -z "${CA_B64}" ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): cluster ${CLUSTER_NAME} absent; skipping." >&2
  [[ -z "$DARK_EDGE_TAG" ]] || exit 1
  exit 0
fi

IMAGE_REF="${HUSSH_SANDBOX_EDGE_IMAGE:-}"
if [[ -z "${IMAGE_REF}" ]]; then
  EXPECTED_TAG="${HUSSH_EXPECTED_POD_TAG:-}"
  if [[ -n "${EXPECTED_TAG}" ]]; then
    for _attempt in 1 2 3 4 5; do
      TAG_DIGEST="$(gcloud artifacts docker images describe "${POD_REPO}:${EXPECTED_TAG}" \
        --project="${PROJECT_ID}" --format='value(image_summary.digest)' 2>/dev/null || true)"
      if [[ "${TAG_DIGEST}" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
        IMAGE_REF="${POD_REPO}@${TAG_DIGEST}"
        break
      fi
      sleep "${HUSSH_POD_DIGEST_RETRY_SECONDS:-2}"
    done
    # A release names its own image. Falling back to the newest one could install
    # an image from a release that is still running or has already failed.
    if [[ -z "${IMAGE_REF}" ]]; then
      echo "Exact pod image for ${EXPECTED_TAG} is unavailable; refusing another image." >&2
      exit 1
    fi
  fi
fi
if [[ -z "${IMAGE_REF}" ]]; then
  if [[ -n "$DARK_EDGE_TAG" ]]; then
    echo "Exact dark sandbox image digest is unavailable." >&2
    exit 1
  fi
  LATEST_TAG_DIGEST="$(gcloud artifacts docker images describe "${POD_REPO}:latest" \
    --project="${PROJECT_ID}" --format='value(image_summary.digest)' 2>/dev/null || true)"
  if [[ "${LATEST_TAG_DIGEST}" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
    IMAGE_REF="${POD_REPO}@${LATEST_TAG_DIGEST}"
  fi
fi
if [[ -z "${IMAGE_REF}" ]]; then
  LATEST_DIGEST="$(gcloud artifacts docker images list "${POD_REPO}" \
    --project="${PROJECT_ID}" --include-tags --sort-by="~UPDATE_TIME" --limit=15 \
    --format=json 2>/dev/null | python3 -c '
import json, sys
items = json.loads(sys.stdin.read() or "[]")
for it in items:
    tags = [str(t) for t in (it.get("tags") or [])]
    ver = str(it.get("version") or "").strip()
    if ver.startswith("sha256:") and tags and "buildcache" not in tags:
        print(ver)
        break
' || true)"
  if [[ -z "${LATEST_DIGEST}" ]]; then
    echo "Sandbox cluster reconcile (${DEPLOY_ENV}): no signed pod image digest found in ${POD_REPO}; skipping." >&2
    exit 0
  fi
  IMAGE_REF="${POD_REPO}@${LATEST_DIGEST}"
fi

if [[ "${IMAGE_REF}" != *@sha256:* ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): refusing mutable image reference (${IMAGE_REF})." >&2
  exit 1
fi

if ! command -v kubectl >/dev/null 2>&1; then
  gcloud components install kubectl --quiet >/dev/null 2>&1 || true
fi

WORK_DIR="$(mktemp -d /tmp/hussh-sandbox-reconcile.XXXXXX)"
chmod 700 "${WORK_DIR}"
trap 'rm -rf "${WORK_DIR}"' EXIT

# Kubernetes consumes the signed index. Cloud Run records its executable
# manifest, so pin that exact child before deploying Edge in every ring.
if [[ -n "$DARK_EDGE_TAG" ]]; then
  [[ "$POD_REPO" == "us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod" ]] || exit 1
fi
EDGE_PIN_SHA="${GITHUB_SHA:-live-${DEPLOY_ENV}}"
if [[ "${EXPECTED_TAG:-}" =~ ^prod-([a-f0-9]{40}) ]]; then
  EDGE_PIN_SHA="${BASH_REMATCH[1]}"
fi
EDGE_REGISTRY="${IMAGE_REF%%/*}"
gcloud auth configure-docker "${EDGE_REGISTRY}" --quiet
docker buildx imagetools inspect --raw "$IMAGE_REF" > "$WORK_DIR/edge-manifest.json"
EDGE_IMAGE_REF="$(python3 scripts/ci/resolve-cloud-run-image.py \
  --image-reference "$IMAGE_REF" --manifest-json "$WORK_DIR/edge-manifest.json" \
  --sha "${EDGE_PIN_SHA}" --json-output "$WORK_DIR/edge-pin.json")"
[[ "$EDGE_IMAGE_REF" == "${IMAGE_REF%@*}@"* && "${EDGE_IMAGE_REF#*@}" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1

CA_FILE="${WORK_DIR}/ca.crt"
TOKEN_FILE="${WORK_DIR}/token"
touch "${CA_FILE}" "${TOKEN_FILE}"
chmod 600 "${CA_FILE}" "${TOKEN_FILE}"
printf '%s' "${CA_B64}" | base64 -d > "${CA_FILE}"
if [[ -n "${CLOUDSDK_AUTH_ACCESS_TOKEN:-}" ]]; then
  printf '%s' "${CLOUDSDK_AUTH_ACCESS_TOKEN}" > "${TOKEN_FILE}"
elif gcloud auth print-access-token > "${TOKEN_FILE}" 2>/dev/null; then
  :
else
  gcloud auth application-default print-access-token > "${TOKEN_FILE}"
fi

kctl() {
  kubectl --server="https://${ENDPOINT}" --certificate-authority="${CA_FILE}" --token="$(< "${TOKEN_FILE}")" "$@"
}

verify_uat_sandbox_allocator() {
  local role_json="${WORK_DIR}/sandbox-edge-role.json"
  local binding_json="${WORK_DIR}/sandbox-edge-binding.json"
  kctl -n hussh-agents get role sandbox-edge-allocator -o json > "${role_json}"
  kctl -n hussh-agents get rolebinding sandbox-edge-allocator-binding -o json > "${binding_json}"
  python3 - "${role_json}" "${binding_json}" "${EDGE_SA}" "${DEPLOY_ENV}" "${EDGE_SA_UNIQUE_ID:-}" <<'PY'
import json
import sys
from itertools import product
from pathlib import Path

role_path, binding_path, edge_account, deploy_env, edge_unique_id = sys.argv[1:]
role = json.loads(Path(role_path).read_bytes())
binding = json.loads(Path(binding_path).read_bytes())
api_group = "rbac.authorization.k8s.io"
role_ref = {"apiGroup": api_group, "kind": "Role", "name": "sandbox-edge-allocator"}
edge_subject = {"apiGroup": api_group, "kind": "User", "name": edge_account}
subjects = binding.get("subjects", [])
require_unique_id = bool(edge_unique_id) and deploy_env in {"dev", "uat"}
if (
    role.get("metadata", {}).get("namespace") != "hussh-agents"
    or binding.get("metadata", {}).get("namespace") != "hussh-agents"
    or binding.get("roleRef") != role_ref
    or edge_subject not in subjects
    or (require_unique_id and {"apiGroup": api_group, "kind": "User", "name": edge_unique_id} not in subjects)
):
    raise SystemExit(
        f"Sandbox allocator ({deploy_env}) binding must reference its existing Role and Edge identity."
    )

# The Edge allocator creates, reads, extends, and deletes claims, scales the
# warm pool, and reads a pod for IP or termination status.
extensions = "extensions.agents.x-k8s.io"
required = {
    *((extensions, "sandboxclaims", verb) for verb in ("create", "get", "patch", "delete")),
    *((extensions, "sandboxwarmpools", verb) for verb in ("get", "patch")),
    ("", "pods", "get"),
}
allowed = {
    operation
    for rule in role.get("rules", [])
    if not rule.get("resourceNames") and not rule.get("nonResourceURLs")
    for operation in product(rule.get("apiGroups", []), rule.get("resources", []), rule.get("verbs", []))
}
if not required <= allowed:
    raise SystemExit(
        f"Sandbox allocator ({deploy_env}) Role is missing required namespaced permissions."
    )
PY
}

# Cluster owners provision GKE policy-group RBAC in Dev, UAT, and Production.
# Routine deploys verify allocator authorization read-only without mutating RBAC.
verify_uat_sandbox_allocator

HUB_BASE_URL="$(gcloud run services describe "${BACKEND_SERVICE}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(status.url)' 2>/dev/null || true)"
WEBAPP_URL="$(gcloud run services describe "${FRONTEND_SERVICE}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(status.url)' 2>/dev/null || true)"
EXISTING_EDGE_URL="$(gcloud run services describe "${EDGE_SERVICE}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(status.url)' 2>/dev/null || true)"

HUB_URL="${HUB_BASE_URL}"
if [[ -n "${SANDBOX_HUB_TAG}" && -n "${HUB_BASE_URL}" ]]; then
  HUB_URL="https://${SANDBOX_HUB_TAG}---${HUB_BASE_URL#https://}"
fi

HUB_HOST="${HUB_BASE_URL#https://}"
STAGE_HUB_HOST="${HUB_HOST:+stage---${HUB_HOST}}"
ALLOW_HOSTS="dev.api.hussh.si,uat.api.hussh.si,stage.api.hussh.si,api.hussh.si,dev.api.hussh.ai,uat.api.hussh.ai,stage.api.hussh.ai,api.hussh.ai,www.googleapis.com,oauth2.googleapis.com,sandbox.plaid.com,production.plaid.com"
if [[ -n "${HUB_HOST}" ]]; then
  ALLOW_HOSTS="${ALLOW_HOSTS},${HUB_HOST},${STAGE_HUB_HOST}"
fi

read_secret_optional() {
  local sec_name="$1"
  local dest_file="$2"
  if gcloud secrets describe "${sec_name}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    gcloud secrets versions access latest --secret="${sec_name}" --project="${PROJECT_ID}" > "${dest_file}" 2>/dev/null || true
  fi
}

# Discovery falls back to core Endpoints on 404, never on an EndpointSlice 403.
verify_sentinel_discovery() {
  local ns=hussh-sandbox-system role=sandbox-edge-sentinel-discovery
  local policy="$WORK_DIR/discovery-role.json" binding="$WORK_DIR/discovery-binding.json"
  if ! kctl -n "$ns" get role "$role" -o json > "$policy" ||
     ! kctl -n "$ns" get rolebinding "$role-binding" -o json > "$binding"; then
    echo "Cluster owner must provide readable $ns Role $role and RoleBinding $role-binding for $EDGE_SA." >&2
    return 1
  fi
  python3 - "$policy" "$binding" "$ns" "$role" "$EDGE_SA" "$EDGE_SA_UNIQUE_ID" "$DEPLOY_ENV" <<'PY'
import json
import sys
from pathlib import Path

policy, binding, namespace, name, account, uid, ring = sys.argv[1:]
role = json.loads(Path(policy).read_bytes())
binding = json.loads(Path(binding).read_bytes())
group = "rbac.authorization.k8s.io"
users = {s["name"] for s in binding.get("subjects", [])
         if s.get("kind") == "User" and s.get("apiGroup") == group}
if (binding["metadata"]["namespace"] != namespace
        or binding.get("roleRef") != {"kind": "Role", "apiGroup": group, "name": name}
        or account not in users or (uid and ring in {"dev", "uat"} and uid not in users)):
    raise SystemExit(f"Cluster owner must bind {namespace} RoleBinding {name}-binding to Role {name} and Edge {account}.")
verbs = set()
for rule in role.get("rules", []):
    if ("discovery.k8s.io" in rule.get("apiGroups", []) and "endpointslices" in rule.get("resources", [])
            and not rule.get("resourceNames")):
        verbs.update(rule.get("verbs", []))
    if not set(rule.get("verbs", [])) <= {"get", "list", "watch"}:
        raise SystemExit(f"Cluster owner must make {namespace} Role {name} read-only.")
if role["metadata"]["namespace"] != namespace or not {"get", "list"} <= verbs:
    raise SystemExit(f"Cluster owner must grant get/list on endpointslices.discovery.k8s.io in {namespace} Role {name}.")
PY
}

# A dark rollout consumes the existing Sentinel and OAuth configuration read-only.
reconcile_shared_cluster() {
verify_sentinel_discovery
echo "Reconciling GKE namespaces and Sentinel secrets on ${CLUSTER_NAME} (${PROJECT_ID})..."
for ns in hussh-agents hussh-hub-router hussh-sandbox-system; do
  kctl create namespace "${ns}" --dry-run=client -o yaml | kctl apply -f - >/dev/null
  kctl label namespace "${ns}" "kubernetes.io/metadata.name=${ns}" --overwrite >/dev/null 2>&1 || true
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
if [[ -f "${REPO_ROOT}/deploy/agent-sandbox/sandbox-network-policy.yaml" ]]; then
  kctl apply -f "${REPO_ROOT}/deploy/agent-sandbox/sandbox-network-policy.yaml" >/dev/null
fi

EXISTING_AUDIT_HMAC="$(kctl -n hussh-sandbox-system get secret sentinel-proxy-secrets -o jsonpath='{.data.audit-hmac-key}' 2>/dev/null || true)"
AUDIT_HMAC_FILE="${WORK_DIR}/audit-hmac"
CONTROL_TOKEN_FILE="${WORK_DIR}/control-token"
chmod 600 "${AUDIT_HMAC_FILE}" "${CONTROL_TOKEN_FILE}" 2>/dev/null || true
if [[ -n "${EXISTING_AUDIT_HMAC}" ]]; then
  printf '%s' "${EXISTING_AUDIT_HMAC}" | base64 -d > "${AUDIT_HMAC_FILE}"
else
  python3 -c 'import secrets; print(secrets.token_hex(32), end="")' > "${AUDIT_HMAC_FILE}"
fi
gcloud secrets versions access latest --secret="sentinel-control-token" --project="${PROJECT_ID}" > "${CONTROL_TOKEN_FILE}"

WEB_CID_FILE="${WORK_DIR}/web-cid"
WEB_SEC_FILE="${WORK_DIR}/web-sec"
WEB_CID_SOURCE=""
read_secret_optional "GOOGLE_WEB_OAUTH_CLIENT_ID" "${WEB_CID_FILE}"
if [[ -s "${WEB_CID_FILE}" ]]; then
  WEB_CID_SOURCE="web"
  read_secret_optional "GOOGLE_WEB_OAUTH_CLIENT_SECRET" "${WEB_SEC_FILE}"
  if [[ ! -s "${WEB_SEC_FILE}" ]]; then
    read_secret_optional "GOOGLE_OAUTH_CLIENT_SECRET" "${WEB_SEC_FILE}"
  fi
fi
if [[ ! -s "${WEB_CID_FILE}" ]]; then
  read_secret_optional "GOOGLE_OAUTH_CLIENT_ID" "${WEB_CID_FILE}"
  if [[ -s "${WEB_CID_FILE}" ]]; then
    WEB_CID_SOURCE="oauth"
    read_secret_optional "GOOGLE_OAUTH_CLIENT_SECRET" "${WEB_SEC_FILE}"
  fi
fi
if [[ ! -s "${WEB_CID_FILE}" ]]; then
  read_secret_optional "GOOGLE_UAT_MAIL_WEB_CLIENT_ID" "${WEB_CID_FILE}"
  if [[ -s "${WEB_CID_FILE}" ]]; then
    WEB_CID_SOURCE="uat_mail"
  fi
fi
if [[ "${DEPLOY_ENV}" == "uat" && "${WEB_CID_SOURCE}" == "uat_mail" ]]; then
  UAT_MAIL_SEC_B64="$(kctl -n hussh-agents get secret uat-private-mail-oauth -o jsonpath='{.data.client-secret}' 2>/dev/null || true)"
  if [[ -n "${UAT_MAIL_SEC_B64}" ]]; then
    printf '%s' "${UAT_MAIL_SEC_B64}" | base64 -d > "${WEB_SEC_FILE}"
  fi
fi

PLAID_CID_FILE="${WORK_DIR}/plaid-cid"
PLAID_SEC_FILE="${WORK_DIR}/plaid-sec"
PLAID_SANDBOX_SEC_FILE="${WORK_DIR}/plaid-sandbox-sec"
PLAID_PROD_SEC_FILE="${WORK_DIR}/plaid-prod-sec"
read_secret_optional "PLAID_CLIENT_ID" "${PLAID_CID_FILE}"
read_secret_optional "PLAID_SANDBOX_SECRET" "${PLAID_SANDBOX_SEC_FILE}"
if [[ "${DEPLOY_ENV}" == production ]]; then
  read_secret_optional "PLAID_SECRET" "${PLAID_SEC_FILE}"
  read_secret_optional "PLAID_PRODUCTION_SECRET" "${PLAID_PROD_SEC_FILE}"
fi

SECRET_ARGS=(
  "--from-file=audit-hmac-key=${AUDIT_HMAC_FILE}"
  "--from-file=control-token=${CONTROL_TOKEN_FILE}"
)
SENTINEL_EXTRA_ENV=""
if [[ -s "${WEB_CID_FILE}" && -s "${WEB_SEC_FILE}" ]]; then
  SECRET_ARGS+=("--from-file=google-web-oauth-client-id=${WEB_CID_FILE}" "--from-file=google-web-oauth-client-secret=${WEB_SEC_FILE}")
  SENTINEL_EXTRA_ENV="${SENTINEL_EXTRA_ENV}
            - name: GOOGLE_WEB_OAUTH_CLIENT_ID
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: google-web-oauth-client-id
            - name: GOOGLE_WEB_OAUTH_CLIENT_SECRET
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: google-web-oauth-client-secret"
fi
if [[ -s "${PLAID_CID_FILE}" && ( -s "${PLAID_SEC_FILE}" || -s "${PLAID_SANDBOX_SEC_FILE}" || -s "${PLAID_PROD_SEC_FILE}" ) ]]; then
  SECRET_ARGS+=("--from-file=plaid-client-id=${PLAID_CID_FILE}")
  SENTINEL_EXTRA_ENV="${SENTINEL_EXTRA_ENV}
            - name: PLAID_ENV
              value: \"${DEFAULT_PLAID_ENV}\"
            - name: PLAID_CLIENT_ID
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: plaid-client-id"
  if [[ -s "${PLAID_SEC_FILE}" ]]; then
    SECRET_ARGS+=("--from-file=plaid-secret=${PLAID_SEC_FILE}")
    SENTINEL_EXTRA_ENV="${SENTINEL_EXTRA_ENV}
            - name: PLAID_SECRET
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: plaid-secret"
  fi
  if [[ -s "${PLAID_SANDBOX_SEC_FILE}" ]]; then
    SECRET_ARGS+=("--from-file=plaid-sandbox-secret=${PLAID_SANDBOX_SEC_FILE}")
    SENTINEL_EXTRA_ENV="${SENTINEL_EXTRA_ENV}
            - name: PLAID_SANDBOX_SECRET
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: plaid-sandbox-secret"
  fi
  if [[ -s "${PLAID_PROD_SEC_FILE}" ]]; then
    SECRET_ARGS+=("--from-file=plaid-production-secret=${PLAID_PROD_SEC_FILE}")
    SENTINEL_EXTRA_ENV="${SENTINEL_EXTRA_ENV}
            - name: PLAID_PRODUCTION_SECRET
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: plaid-production-secret"
  fi
fi

kctl -n hussh-sandbox-system create secret generic sentinel-proxy-secrets \
  "${SECRET_ARGS[@]}" --dry-run=client -o yaml | kctl apply -f - >/dev/null
SENTINEL_SECRETS_SHA256="$(kctl -n hussh-sandbox-system get secret sentinel-proxy-secrets -o jsonpath='{.data}' 2>/dev/null | python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.read().encode()).hexdigest())')"

if [[ -s "${WEB_CID_FILE}" ]]; then
  kctl -n hussh-agents create secret generic sandbox-public-oauth-config \
    "--from-file=google-web-oauth-client-id=${WEB_CID_FILE}" \
    --dry-run=client -o yaml | kctl apply -f - >/dev/null
fi

SENTINEL_VERTEX_GSA="hussh-sentinel-vertex@${PROJECT_ID}.iam.gserviceaccount.com"
# A normal reconcile must not shrink an active HPA scale-out.
SENTINEL_REPLICAS="$(kctl -n hussh-sandbox-system get deployment sentinel-egress-proxy \
  --ignore-not-found -o jsonpath='{.spec.replicas}')"
if (( ${SENTINEL_REPLICAS:-0} < SENTINEL_MIN_REPLICAS )); then
  SENTINEL_REPLICAS="${SENTINEL_MIN_REPLICAS}"
fi
SENTINEL_MANIFEST="${WORK_DIR}/sentinel.yaml"
cat > "${SENTINEL_MANIFEST}" <<EOF
apiVersion: v1
kind: ServiceAccount
metadata:
  name: sentinel-vertex-sa
  namespace: hussh-sandbox-system
  annotations:
    iam.gke.io/gcp-service-account: "${SENTINEL_VERTEX_GSA}"
  labels:
    app: sentinel-egress-proxy
    app.kubernetes.io/part-of: hussh-one
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: sentinel-egress-proxy
  namespace: hussh-sandbox-system
  labels:
    app: sentinel-egress-proxy
    app.kubernetes.io/part-of: hussh-one
spec:
  replicas: ${SENTINEL_REPLICAS}
  selector:
    matchLabels:
      app: sentinel-egress-proxy
  template:
    metadata:
      annotations:
        hussh.ai/secrets-sha256: "${SENTINEL_SECRETS_SHA256}"
      labels:
        app: sentinel-egress-proxy
    spec:
      serviceAccountName: sentinel-vertex-sa
      terminationGracePeriodSeconds: 60
      automountServiceAccountToken: true
      affinity:
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              podAffinityTerm:
                labelSelector:
                  matchLabels:
                    app: sentinel-egress-proxy
                topologyKey: kubernetes.io/hostname
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: sentinel
          image: ${IMAGE_REF}
          command:
            - /opt/venv/bin/python
            - -m
            - hushh_mcp.services.agent_sandbox.sentinel_proxy_server
          ports:
            - name: proxy
              containerPort: 3128
              protocol: TCP
            - name: control
              containerPort: 8081
              protocol: TCP
            - name: model-gateway
              containerPort: 8082
              protocol: TCP
          env:
            - name: ENVIRONMENT
              value: "${DEPLOY_ENV}"
            - name: HUSHH_DEPLOY_ENV
              value: "${DEPLOY_ENV}"
            - name: SENTINEL_DEFAULT_MODE
              value: deny
            - name: SENTINEL_MODEL_GATEWAY_PORT
              value: "8082"
            - name: SENTINEL_SYSTEM_ALLOW_HOSTS
              value: "${ALLOW_HOSTS}"
            - name: SENTINEL_AUDIT_LOG_PATH
              value: /var/run/hussh-audit/sentinel-audit.jsonl
            - name: SENTINEL_AUDIT_VOLUME_BYTES
              value: "268435456"
            - name: SENTINEL_AUDIT_BUCKET
              value: "${SENTINEL_AUDIT_BUCKET:-}"
            - name: SENTINEL_VERTEX_PROJECT
              value: "${PROJECT_ID}"
            - name: SENTINEL_VERTEX_LOCATION
              value: "global"
            - name: SENTINEL_AUDIT_HMAC_KEY
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: audit-hmac-key
            - name: SENTINEL_CONTROL_TOKEN
              valueFrom:
                secretKeyRef:
                  name: sentinel-proxy-secrets
                  key: control-token${SENTINEL_EXTRA_ENV}
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8081
            initialDelaySeconds: 1
            periodSeconds: 5
          resources:
            requests:
              cpu: 500m
              memory: 1Gi
              ephemeral-storage: 1Gi
            limits:
              cpu: "1"
              memory: 1Gi
              ephemeral-storage: 1Gi
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            runAsUser: 10001
            capabilities:
              drop:
                - ALL
          volumeMounts:
            - name: audit-sink
              mountPath: /var/run/hussh-audit
            - name: sentinel-tmp
              mountPath: /tmp
      volumes:
        - name: audit-sink
          emptyDir:
            sizeLimit: 256Mi
        - name: sentinel-tmp
          emptyDir:
            medium: Memory
            sizeLimit: 64Mi
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: sentinel-egress-proxy
  namespace: hussh-sandbox-system
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: sentinel-egress-proxy
  minReplicas: ${SENTINEL_MIN_REPLICAS}
  maxReplicas: 12
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: sentinel-egress-proxy
  namespace: hussh-sandbox-system
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: sentinel-egress-proxy
EOF

# Only networking is needed to resolve the gateway addresses before first deployment.
kctl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Service
metadata:
  name: sentinel-egress-proxy
  namespace: hussh-sandbox-system
  annotations:
    hussh.ai/sentinel-discovery-replicas: "${SENTINEL_REPLICAS}"
  labels:
    app: sentinel-egress-proxy
spec:
  selector:
    app: sentinel-egress-proxy
  ports:
    - name: proxy
      port: 3128
      targetPort: 3128
      protocol: TCP
    - name: control
      port: 8081
      targetPort: 8081
      protocol: TCP
    - name: model-gateway
      port: 8082
      targetPort: 8082
      protocol: TCP
---
apiVersion: v1
kind: Service
metadata:
  name: sentinel-control-ilb
  namespace: hussh-sandbox-system
  annotations:
    networking.gke.io/load-balancer-type: "Internal"
  labels:
    app: sentinel-egress-proxy
spec:
  type: LoadBalancer
  selector:
    app: sentinel-egress-proxy
  ports:
    - name: control
      port: 8081
      targetPort: 8081
      protocol: TCP
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: sentinel-egress-proxy-policy
  namespace: hussh-sandbox-system
spec:
  podSelector:
    matchLabels:
      app: sentinel-egress-proxy
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: hussh-agents
          podSelector:
            matchLabels:
              app: hussh-one-sandbox
      ports:
        - protocol: TCP
          port: 3128
        - protocol: TCP
          port: 8082
    - ports:
        - protocol: TCP
          port: 8081
EOF
}

if [[ -n "$DARK_EDGE_TAG" ]]; then
  [[ -n "$HUB_BASE_URL" && -n "$EXISTING_EDGE_URL" ]] || exit 1
  EXISTING_EDGE_URL="https://${DARK_EDGE_TAG}---${EXISTING_EDGE_URL#https://}"
  kctl -n hussh-agents get secret sandbox-public-oauth-config -o name >/dev/null
  kctl -n hussh-sandbox-system rollout status deployment/sentinel-egress-proxy --timeout=300s
  # A dark rollout must not require discovery on legacy two-copy clusters.
  SENTINEL_REPLICAS=""
else
  reconcile_shared_cluster
fi

SENTINEL_SERVICE="$(kctl -n hussh-sandbox-system get svc sentinel-egress-proxy \
  -o jsonpath='{.spec.clusterIP}{" "}{.metadata.annotations.hussh\.ai/sentinel-discovery-replicas}')"
read -r SENTINEL_CLUSTER_IP DISCOVERY_REPLICAS <<< "$SENTINEL_SERVICE"
[[ -n "$SENTINEL_CLUSTER_IP" ]] || exit 1
if [[ -n "$DARK_EDGE_TAG" && -n "$DISCOVERY_REPLICAS" ]]; then
  [[ "$DISCOVERY_REPLICAS" =~ ^[1-9][0-9]*$ ]] || exit 1
  verify_sentinel_discovery
  SENTINEL_REPLICAS="$DISCOVERY_REPLICAS"
elif [[ -z "$DARK_EDGE_TAG" && "$DISCOVERY_REPLICAS" != "$SENTINEL_REPLICAS" ]]; then
  echo "Sentinel Service does not advertise the planned discovery replica count. Refusing scale-up." >&2
  exit 1
fi
SENTINEL_ILB_IP=""
for _ in $(seq 1 24); do
  SENTINEL_ILB_IP="$(kctl -n hussh-sandbox-system get svc sentinel-control-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || true)"
  if [[ -n "${SENTINEL_ILB_IP}" ]]; then
    break
  fi
  sleep 5
done
if [[ -z "${SENTINEL_ILB_IP}" ]]; then
  SENTINEL_ILB_IP="$(gcloud compute forwarding-rules list --project="${PROJECT_ID}" --regions="${REGION}" \
    --filter='description~sentinel-control-ilb' --format='value(IPAddress)' 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "${SENTINEL_ILB_IP}" ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): failed to resolve sentinel-control-ilb VIP." >&2
  exit 1
fi

SANDBOX_OAUTH_ENV=""
if [[ -n "$DARK_EDGE_TAG" || -s "${WEB_CID_FILE:-}" ]]; then
  SANDBOX_OAUTH_ENV="
            - name: GOOGLE_WEB_OAUTH_CLIENT_ID
              valueFrom:
                secretKeyRef:
                  name: sandbox-public-oauth-config
                  key: google-web-oauth-client-id"
fi

UAT_MAIL_SIDECAR=""
if [[ "${DEPLOY_ENV}" == "uat" ]] && kctl -n hussh-agents get secret uat-private-mail-oauth >/dev/null 2>&1; then
  SANDBOX_OAUTH_ENV="${SANDBOX_OAUTH_ENV}
            - name: GOOGLE_UAT_MAIL_WEB_CLIENT_ID
              valueFrom:
                secretKeyRef:
                  name: uat-private-mail-oauth
                  key: client-id"
  UAT_MAIL_SIDECAR="
        - name: mail-web-exchange
          image: ${IMAGE_REF}
          command:
            - /opt/venv/bin/python
            - -m
            - uvicorn
            - hushh_mcp.services.agent_sandbox.mail_web_exchange:app
            - --host
            - 127.0.0.1
            - --port
            - \"8764\"
            - --no-access-log
            - --no-proxy-headers
          env:
            - name: GOOGLE_UAT_MAIL_WEB_CLIENT_ID
              valueFrom:
                secretKeyRef:
                  name: uat-private-mail-oauth
                  key: client-id
            - name: GOOGLE_UAT_MAIL_WEB_CLIENT_SECRET
              valueFrom:
                secretKeyRef:
                  name: uat-private-mail-oauth
                  key: client-secret
            - name: HTTPS_PROXY
              value: http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:3128
          resources:
            requests:
              cpu: 50m
              memory: 96Mi
            limits:
              cpu: 250m
              memory: 192Mi
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            runAsUser: 10002
            runAsGroup: 10002
            capabilities:
              drop:
                - ALL"
fi

TEMPLATE_MANIFEST="${WORK_DIR}/sandbox-template-and-pool.yaml"
template_name=hussh-one-sandbox-v1
pool_name=hussh-one-warm-pool
# Only the separately validated dark template may enable tasks in production.
CHAT_TASKS_ENABLED=0
if [[ -n "${DARK_EDGE_TAG:-}" ]]; then
  template_name="pod-$DARK_EDGE_TAG"
  pool_name="one-$DARK_EDGE_TAG"
  CHAT_TASKS_ENABLED=1
elif [[ "$DEPLOY_ENV" == dev || "$DEPLOY_ENV" == uat ]]; then
  CHAT_TASKS_ENABLED=1
fi
# The gateway and the pool must agree before an owner can open a relay.
PUPPY_RELAY=0
case "${DEPLOY_ENV}:${PUPPY_ONE_ENABLED:-}" in
  dev:|dev:1) PUPPY_RELAY=1 ;;
  uat:1|production:1) PUPPY_RELAY="${DEPLOY_ENV}" ;;
esac
# The image carries a source name only. Each release tells its agents the exact
# release name here, so one digest can run in any environment.
POD_IMAGE_TAG_ENV=""
if [[ -n "${EXPECTED_TAG:-}" ]]; then
  if [[ ! "${EXPECTED_TAG}" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]]; then
    echo "Sandbox cluster reconcile (${DEPLOY_ENV}): invalid pod image tag." >&2
    exit 1
  fi
  POD_IMAGE_TAG_ENV="
            - name: HUSSH_POD_IMAGE_TAG
              value: \"${EXPECTED_TAG}\""
fi

SANDBOX_NOTICES_ENV=""
if [[ "${DEPLOY_ENV}" == "dev" && "${HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED:-false}" == "true" ]]; then
  SANDBOX_NOTICES_ENV=$'\n            - name: HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED\n              value: "true"'
fi
SANDBOX_MAIL_ENABLED="${ONE_MAIL_ENABLED:-true}"
SANDBOX_CALENDAR_ENABLED="${ONE_CALENDAR_ENABLED:-true}"
SANDBOX_LOCATION_ENABLED="${ONE_MAIN_CHAT_LOCATION_ENABLED:-true}"
for _connector_pair in \
  "ONE_MAIL_ENABLED=${SANDBOX_MAIL_ENABLED}" \
  "ONE_CALENDAR_ENABLED=${SANDBOX_CALENDAR_ENABLED}" \
  "ONE_MAIN_CHAT_LOCATION_ENABLED=${SANDBOX_LOCATION_ENABLED}"; do
  _connector_key="${_connector_pair%%=*}"
  _connector_val="${_connector_pair#*=}"
  case "${_connector_val}" in
    true|false) ;;
    *)
      echo "Sandbox cluster reconcile (${DEPLOY_ENV}): invalid ${_connector_key} (${_connector_val})." >&2
      exit 1
      ;;
  esac
done
cat > "${TEMPLATE_MANIFEST}" <<EOF
apiVersion: extensions.agents.x-k8s.io/v1beta1
kind: SandboxTemplate
metadata:
  name: ${template_name}
  namespace: hussh-agents
  labels:
    app.kubernetes.io/part-of: hussh-one
    hussh.ai/sanitization-mode: single-use-destroy
    hussh.ai/compliance-profile: fedramp-high-baseline
spec:
  envVarsInjectionPolicy: Disallowed
  volumeClaimTemplatesPolicy: Disallowed
  failedPodPolicy: Retain
  networkPolicyManagement: Unmanaged
  podTemplate:
    metadata:
      labels:
        app: hussh-one-sandbox
        hussh.ai/pool: ${template_name}
        hussh.ai/egress-enforced: sentinel
      annotations:
        # An owner agent holds live chat turns; the cluster must not move it
        # to downsize or upgrade nodes (Autopilot honours this for up to 7 days).
        cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
    spec:
      runtimeClassName: gvisor${SANDBOX_NODE_SELECTOR}
      terminationGracePeriodSeconds: 25
      automountServiceAccountToken: false
      restartPolicy: Never
      hostAliases:
        - ip: "${SENTINEL_CLUSTER_IP}"
          hostnames:
            - sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local
            - sentinel-egress-proxy.hussh-sandbox-system.svc
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: sandbox
          image: ${IMAGE_REF}
          command:
            - /opt/venv/bin/python
            - -m
            - hushh_mcp.services.agent_sandbox.virgin_standby
          ports:
            - name: http
              containerPort: 8080
              protocol: TCP
          env:
            - name: HUSSH_POD_MODE
              value: "1"
            - name: SENTINEL_CONTEXT_CACHE_ENABLED
              value: "${HUSSH_SENTINEL_CONTEXT_CACHE_ENABLED:-0}"
            - name: ONE_CHAT_TASKS_ENABLED
              value: "${CHAT_TASKS_ENABLED}"
            - name: HUSSH_PUPPY_SANDBOX_RELAY_ENABLED
              value: "${PUPPY_RELAY}"
            - name: ONE_MAIL_ENABLED
              value: "${SANDBOX_MAIL_ENABLED}"
            - name: ONE_CALENDAR_ENABLED
              value: "${SANDBOX_CALENDAR_ENABLED}"
            - name: ONE_MAIN_CHAT_LOCATION_ENABLED
              value: "${SANDBOX_LOCATION_ENABLED}"
            - name: HUSSH_SANDBOX_PROFILE
              value: virgin_pool_v1${SANDBOX_NOTICES_ENV}${POD_IMAGE_TAG_ENV}
            - name: TMPDIR
              value: /run/hussh-tmp
            - name: HTTP_PROXY
              value: http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:3128
            - name: HTTPS_PROXY
              value: http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:3128
            - name: http_proxy
              value: http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:3128
            - name: https_proxy
              value: http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:3128
            - name: NO_PROXY
              value: localhost,127.0.0.1,::1,169.254.169.254,metadata.google.internal,metadata.goog,.hussh-sandbox-system.svc.cluster.local,.hussh-sandbox-system.svc
            - name: no_proxy
              value: localhost,127.0.0.1,::1,169.254.169.254,metadata.google.internal,metadata.goog,.hussh-sandbox-system.svc.cluster.local,.hussh-sandbox-system.svc${SANDBOX_OAUTH_ENV}
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 1
            periodSeconds: 5
          resources:
            requests:
              cpu: 2000m
              memory: ${SANDBOX_MEMORY_LIMIT}
            limits:
              cpu: 2000m
              memory: ${SANDBOX_MEMORY_LIMIT}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            runAsUser: 10001
            capabilities:
              drop:
                - ALL
          volumeMounts:
            - name: workspace-nvme
              mountPath: /workspace
            - name: runtime-tmp
              mountPath: /run/hussh-tmp
            - name: gunicorn-runtime
              mountPath: /app/.gunicorn${UAT_MAIL_SIDECAR}
      volumes:
        - name: workspace-nvme
          emptyDir:
            sizeLimit: 4Gi
        - name: runtime-tmp
          emptyDir:
            medium: Memory
            sizeLimit: 256Mi
        - name: gunicorn-runtime
          emptyDir:
            medium: Memory
            sizeLimit: 64Mi
---
apiVersion: extensions.agents.x-k8s.io/v1beta1
kind: SandboxWarmPool
metadata:
  name: ${pool_name}
  namespace: hussh-agents
  labels:
    app.kubernetes.io/part-of: hussh-one
spec:
  replicas: ${WARM_REPLICAS}
  sandboxTemplateRef:
    name: ${template_name}
  updateStrategy:
    type: Recreate
EOF

echo "Applying SandboxTemplate and SandboxWarmPool (replicas=${WARM_REPLICAS})..."
kctl apply -f "${TEMPLATE_MANIFEST}" >/dev/null
# Across Dev, UAT, and Production, the Sandbox controller owns standby pod
# replacement via SandboxWarmPool updateStrategy=Recreate; claims can retain a
# warm-pool name after allocation, so workload rollouts never delete pods directly.

CORS_ORIGINS="${DEFAULT_CORS}"
if [[ -n "${WEBAPP_URL}" ]]; then
  STAGE_WEBAPP_URL="https://stage---${WEBAPP_URL#https://}"
  CORS_ORIGINS="${CORS_ORIGINS},${WEBAPP_URL},${STAGE_WEBAPP_URL}"
fi

validate_task_worker_email() {
  local email="${1:-}"
  local deploy_env="${2:-unknown}"
  if [[ -z "${email}" || ! "${email}" =~ ^hussh-sandbox-task-worker@[a-z0-9][a-z0-9-]*\.iam\.gserviceaccount\.com$ ]]; then
    echo "Sandbox cluster reconcile (${deploy_env}): HUSSH_SANDBOX_TASK_WORKER_EMAIL is empty or invalid (${email:-unset}); refusing to deploy ${EDGE_SERVICE:-sandbox-edge-gateway}." >&2
    return 1
  fi
}

resolve_task_worker_email() {
  local project_id="${1:-}"
  local deploy_env="${2:-unknown}"
  if [[ -z "${project_id}" ]]; then
    echo "Sandbox cluster reconcile (${deploy_env}): PROJECT_ID is empty; refusing to stamp empty HUSSH_SANDBOX_TASK_WORKER_EMAIL." >&2
    return 1
  fi
  local expected_email="hussh-sandbox-task-worker@${project_id}.iam.gserviceaccount.com"
  local describe_err=""
  if ! describe_err="$(gcloud iam service-accounts describe "${expected_email}" --project="${project_id}" 2>&1 >/dev/null)"; then
    echo "Sandbox cluster reconcile (${deploy_env}): failed to resolve required task worker service account ${expected_email} (${describe_err:-gcloud describe failed}); refusing to stamp empty HUSSH_SANDBOX_TASK_WORKER_EMAIL." >&2
    return 1
  fi
  validate_task_worker_email "${expected_email}" "${deploy_env}" || return 1
  printf '%s' "${expected_email}"
}

TASK_WORKER_EMAIL="$(resolve_task_worker_email "${PROJECT_ID}" "${DEPLOY_ENV}")"
validate_task_worker_email "${TASK_WORKER_EMAIL}" "${DEPLOY_ENV}"

# Calendar private meeting files stay off unless the lane explicitly sends the exact value "true".
# Only the gateway reads this: it refuses the file doors per request and forwards "true" to warm-pool pods.
case "${ONE_PRIVATE_MEETING_FILES_ENABLED:-false}" in
  true) PRIVATE_MEETING_FILES_ENABLED="true" ;;
  *) PRIVATE_MEETING_FILES_ENABLED="false" ;;
esac

ENV_FILE="${WORK_DIR}/edge-env.yaml"
cat > "${ENV_FILE}" <<EOF
CORS_ALLOWED_ORIGINS: "${CORS_ORIGINS}"
HUSHH_DEPLOY_ENV: "${DEPLOY_ENV}"
HUSSH_PUPPY_SANDBOX_RELAY_ENABLED: "${PUPPY_RELAY}"
HUSHH_SCHEDULER_CALLER_EMAILS: "consent-protocol-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
HUSSH_HUB_URL: "${HUB_URL}"
HUSSH_K8S_API_SERVER: "https://${ENDPOINT}"
HUSSH_K8S_CA_CERT_B64: "${CA_B64}"
HUSSH_SANDBOX_EDGE_PUBLIC_URL: "${EXISTING_EDGE_URL}"
HUSSH_SANDBOX_HEALTH_POLL_TIMEOUT_SECONDS: "25"
HUSSH_SANDBOX_IDLE_TIMEOUT_SECONDS: "600"
HUSSH_SANDBOX_NAMESPACE: "hussh-agents"
HUSSH_SANDBOX_POOL: "${pool_name}"
HUSSH_SANDBOX_PREFIX_STORAGE_ENABLED: "true"
HUSSH_SANDBOX_TASK_WORKER_EMAIL: "${TASK_WORKER_EMAIL}"
HUSSH_SENTINEL_VERTEX_LOCATION: "global"
HUSSH_SENTINEL_VERTEX_PROJECT: "${PROJECT_ID}"
ONE_PRIVATE_MEETING_FILES_ENABLED: "${PRIVATE_MEETING_FILES_ENABLED}"
SENTINEL_CONTROL_URL: "http://${SENTINEL_ILB_IP}:8081"
SENTINEL_MODEL_GATEWAY_URL: "http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:8082"
EOF

EDGE_SECRETS="HUSSH_EDGE_ADMIN_TOKEN=sandbox-edge-admin-token:latest,HUSSH_SANDBOX_IDENTITY_MASTER_KEY=sandbox-edge-identity-master-key:latest,SENTINEL_CONTROL_TOKEN=sentinel-control-token:latest"
for pub_secret in CONSENT_ED25519_PUBLIC_KEYS OWNER_FEED_ED25519_PUBLIC_KEYS GOOGLE_IOS_CONNECTOR_CLIENT_ID GOOGLE_ANDROID_CONNECTOR_CLIENT_ID; do
  if gcloud secrets describe "${pub_secret}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    EDGE_SECRETS="${EDGE_SECRETS},${pub_secret}=${pub_secret}:latest"
  fi
done

if [[ -n "$SENTINEL_REPLICAS" ]]; then
  cat >> "${ENV_FILE}" <<EOF
HUSSH_SENTINEL_DYNAMIC_DISCOVERY: "1"
HUSSH_SENTINEL_EXPECTED_REPLICAS: "${SENTINEL_REPLICAS}"
EOF
fi

EDGE_CPU="1"
EDGE_MEMORY="1Gi"
EDGE_TIMEOUT=300
if [[ "${DEPLOY_ENV}" == "dev" || "${DEPLOY_ENV}" == "uat" ]]; then
  # Dev and UAT schedule workers receive Cloud Tasks requests with a 1000s deadline.
  EDGE_TIMEOUT=1000
fi
if [[ "${DEPLOY_ENV}" == "production" ]]; then
  EDGE_CPU="2"
  EDGE_MEMORY="2Gi"
  # A Puppy relay socket is one request. Let it outlive the 600s idle lease.
  EDGE_TIMEOUT=1000
fi

echo "Reconciling Cloud Run ${EDGE_SERVICE} in ${PROJECT_ID} (${REGION}) with image ${EDGE_IMAGE_REF}..."
# Keep --max-instances=1 while _leases and _owner_locks remain process-local in edge_gateway_app.py.
edge_flags=(--min-instances=1 --allow-unauthenticated)
if [[ -n "$DARK_EDGE_TAG" ]]; then
  edge_flags=(--no-traffic --min-instances=1 "--tag=$DARK_EDGE_TAG" "--revision-suffix=$DARK_EDGE_TAG")
fi
gcloud run deploy "${EDGE_SERVICE}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --image="${EDGE_IMAGE_REF}" \
  --command="/opt/venv/bin/uvicorn" \
  --args="hushh_mcp.services.agent_sandbox.edge_gateway_app:create_edge_gateway_from_env,--factory,--host,0.0.0.0,--port,8080" \
  --service-account="${EDGE_SA}" \
  --network="default" \
  --subnet="default" \
  --vpc-egress="private-ranges-only" \
  "${edge_flags[@]}" \
  --max-instances=1 \
  --cpu="${EDGE_CPU}" \
  --memory="${EDGE_MEMORY}" \
  --cpu-boost \
  --timeout="${EDGE_TIMEOUT}" \
  --concurrency=80 \
  --port=8080 \
  --env-vars-file="${ENV_FILE}" \
  --set-secrets="${EDGE_SECRETS}" \
  --quiet

if [[ -n "$DARK_EDGE_TAG" ]]; then
  DEPLOYED_EDGE_URL="$(python3 scripts/deploy/dark_sandbox_route.py --tag "$DARK_EDGE_TAG" \
    --public "$PUBLIC_EDGE_REVISION" --image "$EDGE_IMAGE_REF")"
  [[ "$DEPLOYED_EDGE_URL" == "$EXISTING_EDGE_URL" ]] || exit 1
  curl -fsS --max-time 60 "${DEPLOYED_EDGE_URL}/health" >/dev/null
  exit 0
fi

DEPLOYED_EDGE_URL="$(gcloud run services describe "${EDGE_SERVICE}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(status.url)')"
if [[ -z "${DEPLOYED_EDGE_URL}" ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): failed to resolve deployed service URL." >&2
  exit 1
fi
if [[ "${DEPLOYED_EDGE_URL}" != "${EXISTING_EDGE_URL}" ]]; then
  gcloud run services update "${EDGE_SERVICE}" \
    --project="${PROJECT_ID}" \
    --region="${REGION}" \
    --update-env-vars="HUSSH_SANDBOX_EDGE_PUBLIC_URL=${DEPLOYED_EDGE_URL}" \
    --quiet
fi

# Traffic pinned to a named revision stays there until routed explicitly. Cloud Run
# retires a new revision without traffic, so latestReadyRevisionName can still name
# the old one. Route the revision this deploy created, and prove its image first.
PROMOTED_EDGE_REVISION="$(gcloud run services describe "${EDGE_SERVICE}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --format='value(status.latestCreatedRevisionName)')"
if [[ -z "${PROMOTED_EDGE_REVISION}" ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): failed to resolve promoted ${EDGE_SERVICE} revision." >&2
  exit 1
fi
PROMOTED_EDGE_IMAGE="$(gcloud run revisions describe "${PROMOTED_EDGE_REVISION}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --format='value(spec.containers[0].image)')"
if [[ "${PROMOTED_EDGE_IMAGE}" != "${EDGE_IMAGE_REF}" ]]; then
  echo "Sandbox cluster reconcile (${DEPLOY_ENV}): ${PROMOTED_EDGE_REVISION} does not run the image just deployed." >&2
  exit 1
fi
if [[ -n "${SENTINEL_MANIFEST:-}" ]]; then
  gcloud run revisions describe "$PROMOTED_EDGE_REVISION" --project="$PROJECT_ID" --region="$REGION" \
    --format='json(spec.serviceAccountName,spec.containers)' | python3 -c '
import json, sys
spec = json.load(sys.stdin)["spec"]
env = {v["name"]: v.get("value") for v in spec["containers"][0]["env"]}
if (spec["serviceAccountName"] != sys.argv[1]
        or env.get("HUSSH_SENTINEL_DYNAMIC_DISCOVERY") != "1"
        or env.get("HUSSH_SENTINEL_EXPECTED_REPLICAS") != sys.argv[2]):
    raise SystemExit("Refusing to promote Edge without the verified Sentinel discovery identity and settings.")
' "$EDGE_SA" "$SENTINEL_REPLICAS"
fi
echo "Routing 100% traffic on ${EDGE_SERVICE} to promoted revision ${PROMOTED_EDGE_REVISION}..."
gcloud run services update-traffic "${EDGE_SERVICE}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --to-revisions="${PROMOTED_EDGE_REVISION}=100" \
  --quiet

if [[ "${DEPLOY_ENV}" == "production" ]]; then
  echo "Verifying live production ${EDGE_SERVICE} routing invariant..."
  python3 scripts/deploy/dark_sandbox_route.py --live --image "${EDGE_IMAGE_REF}" >/dev/null
fi

echo "Verifying ${DEPLOYED_EDGE_URL}/health..."
EDGE_HEALTH="$(curl -fsS --max-time 20 "${DEPLOYED_EDGE_URL}/health")"
if [[ -n "${SENTINEL_MANIFEST:-}" ]]; then
  # Legacy two-copy gateways also return HTTP 200, but have no instance identity.
  python3 -c '
import json, sys
health = json.load(sys.stdin)
if health.get("status") != "edge_gateway_ready" or not health.get("gateway_instance_id"):
    raise SystemExit("Refusing Sentinel scale-up: deploy the discovery-capable Edge gateway first.")
' <<< "$EDGE_HEALTH"
  gcloud run services describe "$EDGE_SERVICE" --project="$PROJECT_ID" --region="$REGION" \
    --format='json(status.traffic)' | python3 -c '
import json, sys
serving = [t for t in json.load(sys.stdin)["status"]["traffic"] if t.get("percent")]
if len(serving) != 1 or serving[0]["percent"] != 100 or serving[0].get("revisionName") != sys.argv[1]:
    raise SystemExit("Refusing Sentinel scale-up until the verified Edge revision serves 100% of traffic.")
' "$PROMOTED_EDGE_REVISION"
  # The HPA may have scaled out during the gateway rollout.
  CURRENT_REPLICAS="$(kctl -n hussh-sandbox-system get deployment sentinel-egress-proxy \
    --ignore-not-found -o jsonpath='{.spec.replicas}')"
  if (( ${CURRENT_REPLICAS:-0} > SENTINEL_REPLICAS )); then
    echo "Sentinel scaled out while deploying Edge. Retry reconciliation to preserve the active replicas." >&2
    exit 1
  fi
  echo "Applying stateless Sentinel HA (${SENTINEL_REPLICAS} replicas) with image ${IMAGE_REF}..."
  kctl apply -f "${SENTINEL_MANIFEST}" >/dev/null
  kctl -n hussh-sandbox-system rollout status deployment/sentinel-egress-proxy --timeout=300s
fi
echo "Confidential Sandbox cluster (${CLUSTER_NAME}) and ${EDGE_SERVICE} healthy at ${DEPLOYED_EDGE_URL}."
