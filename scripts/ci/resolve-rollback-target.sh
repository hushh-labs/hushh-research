#!/usr/bin/env bash
# scripts/ci/resolve-rollback-target.sh
#
# Resolves which Cloud Run revision rollback.yml should restore traffic to,
# for one service lane. An explicit revision always wins. Otherwise, falls
# back to the revision recorded in the "last known good" tag written by
# scripts/ci/tag-last-known-good.sh — so an operator dispatching a rollback
# doesn't need to already know the revision name.
#
# Usage:
#   resolve-rollback-target.sh <environment> <backend|frontend> [explicit-revision]
#
# Prints the resolved revision name to stdout. Exits non-zero with a clear
# message if nothing can be resolved (no explicit input AND no
# deployed/<environment>-latest tag exists yet).
set -euo pipefail

validate_revision() {
  local lane="$1" revision="$2" pattern
  case "$lane" in
    backend)
      pattern='^consent-protocol-[a-z0-9-]*[a-z0-9]$'
      if [[ "$revision" == consent-protocol-drive-worker-* ]]; then
        echo "Invalid backend rollback revision." >&2
        return 1
      fi
      ;;
    frontend) pattern='^hushh-webapp-[a-z0-9-]*[a-z0-9]$' ;;
    drive-worker) pattern='^consent-protocol-drive-worker-[0-9]+-[a-z0-9]+$' ;;
    *) echo "Invalid rollback lane." >&2; return 1 ;;
  esac
  if [[ ${#revision} -gt 63 || ! "$revision" =~ $pattern ]]; then
    printf 'Invalid %s rollback revision.\n' "$lane" >&2
    return 1
  fi
}

if [[ "${1:-}" == --validate-inputs ]]; then
  case "${2:-}:${ROLLBACK_SCOPE:-}" in
    uat:drive-worker) validate_revision drive-worker "${WORKER_REVISION:-}" ;;
    uat:backend|uat:frontend|uat:all|production:backend|production:frontend|production:all) ;;
    *) echo "Invalid rollback environment or scope." >&2; exit 1 ;;
  esac
  [[ -z "${BACKEND_REVISION:-}" ]] || validate_revision backend "$BACKEND_REVISION"
  [[ -z "${FRONTEND_REVISION:-}" ]] || validate_revision frontend "$FRONTEND_REVISION"
  [[ -z "${WORKER_REVISION:-}" || "$ROLLBACK_SCOPE" == drive-worker ]] || validate_revision drive-worker "$WORKER_REVISION"
  if [[ ! "${ROLLBACK_REASON:-}" =~ [^[:space:]] ]]; then
    echo "A rollback reason is required." >&2
    exit 1
  fi
  exit 0
fi

ENVIRONMENT="${1:?usage: resolve-rollback-target.sh <environment> <backend|frontend> [explicit-revision]}"
LANE="${2:?usage: resolve-rollback-target.sh <environment> <backend|frontend> [explicit-revision]}"
EXPLICIT="${3:-}"

case "$ENVIRONMENT:$LANE" in
  uat:backend|uat:frontend|production:backend|production:frontend) ;;
  *) echo "Invalid rollback environment or service lane." >&2; exit 1 ;;
esac

verify_rollback_target_posture() {
  local service="$1" region="$2" project="$3" revision="$4"
  local svc_cmd=(gcloud run services describe "$service" "--region=$region" --format=json)
  local rev_cmd=(gcloud run revisions describe "$revision" "--region=$region" --format=json)
  if [ -n "$project" ]; then
    svc_cmd+=("--project=$project")
    rev_cmd+=("--project=$project")
  fi
  local svc_json rev_json
  if ! svc_json="$("${svc_cmd[@]}" 2>/dev/null)"; then
    echo "[resolve-rollback-target] Refusing rollback target '${revision}': unable to inspect Cloud Run service '${service}' traffic posture." >&2
    return 1
  fi
  if ! rev_json="$("${rev_cmd[@]}" 2>/dev/null)"; then
    echo "[resolve-rollback-target] Refusing rollback target '${revision}': unable to inspect Cloud Run revision metadata." >&2
    return 1
  fi
  ROLLBACK_SVC_JSON="$svc_json" ROLLBACK_REV_JSON="$rev_json" python3 - "$revision" <<'PY'
import json
import os
import sys

revision = sys.argv[1]
try:
    svc = json.loads(os.environ["ROLLBACK_SVC_JSON"])
    rev = json.loads(os.environ["ROLLBACK_REV_JSON"])
except (KeyError, json.JSONDecodeError) as exc:
    raise SystemExit(
        f"[resolve-rollback-target] Refusing rollback target '{revision}': invalid Cloud Run metadata."
    ) from exc

if not isinstance(svc, dict) or not isinstance(rev, dict):
    raise SystemExit(
        f"[resolve-rollback-target] Refusing rollback target '{revision}': invalid Cloud Run metadata."
    )

for section in ("status", "spec"):
    traffic = (svc.get(section) or {}).get("traffic") or []
    if not isinstance(traffic, list):
        raise SystemExit(
            f"[resolve-rollback-target] Refusing rollback target '{revision}': unreadable service traffic."
        )
    for row in traffic:
        if not isinstance(row, dict) or row.get("revisionName") != revision:
            continue
        tag = str(row.get("tag") or "").strip()
        if tag == "stage" or tag.startswith("dark-"):
            raise SystemExit(
                f"[resolve-rollback-target] Refusing rollback target '{revision}': revision carries staged tag '{tag}'."
            )

labels = ((rev.get("metadata") or {}).get("labels") or {})
if isinstance(labels, dict) and str(labels.get("traffic-posture") or "").strip().lower() == "stage_dark":
    raise SystemExit(
        f"[resolve-rollback-target] Refusing rollback target '{revision}': revision label indicates stage_dark posture."
    )

containers = ((rev.get("spec") or {}).get("containers") or [])
if not isinstance(containers, list):
    raise SystemExit(
        f"[resolve-rollback-target] Refusing rollback target '{revision}': unreadable revision containers."
    )
for container in containers:
    if not isinstance(container, dict):
        continue
    for entry in container.get("env") or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("name") == "HUSHH_TRAFFIC_POSTURE":
            posture = str(entry.get("value") or "").strip().lower()
            if posture == "stage_dark":
                raise SystemExit(
                    f"[resolve-rollback-target] Refusing rollback target '{revision}': revision was deployed with HUSHH_TRAFFIC_POSTURE=stage_dark."
                )
PY
}

VERIFY_SERVICE="${ROLLBACK_VERIFY_SERVICE:-}"
VERIFY_REGION="${ROLLBACK_VERIFY_REGION:-}"
VERIFY_PROJECT="${ROLLBACK_VERIFY_PROJECT:-}"

if [ -n "$EXPLICIT" ]; then
  validate_revision "$LANE" "$EXPLICIT"
  if [ -n "$VERIFY_SERVICE" ] && [ -n "$VERIFY_REGION" ] && command -v gcloud >/dev/null 2>&1; then
    verify_rollback_target_posture "$VERIFY_SERVICE" "$VERIFY_REGION" "$VERIFY_PROJECT" "$EXPLICIT"
  fi
  printf '%s\n' "$EXPLICIT"
  exit 0
fi

TAG="deployed/${ENVIRONMENT}-latest"

if [ "$ENVIRONMENT" = production ] && [ "$LANE" = backend ]; then
  REVISION="$(python3 scripts/ci/production_backend_successor_control.py resolve)"
else
if ! git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  echo "[resolve-rollback-target] No explicit ${LANE} revision given and refs/tags/${TAG} does not exist yet (no healthy deploy has been tagged for ${ENVIRONMENT})." >&2
  echo "[resolve-rollback-target] Pass the revision explicitly — read it with:" >&2
  echo "  gcloud run services describe <service> --project=<project> --region=us-central1 --format='value(status.traffic[0].revisionName)'" >&2
  exit 1
fi

REVISION="$(git for-each-ref --format='%(contents)' "refs/tags/${TAG}" | grep -E "^${LANE}_revision:" | head -1 | sed -E "s/^${LANE}_revision:[[:space:]]*//")"
fi

if [ -z "$REVISION" ]; then
  echo "[resolve-rollback-target] refs/tags/${TAG} exists but has no ${LANE}_revision line — pass the revision explicitly." >&2
  exit 1
fi

validate_revision "$LANE" "$REVISION"

# A tag is a record of what WAS live, not a promise it still exists. Cloud Run
# revisions are pruned (scripts/ci/cloudrun-retention.sh), so a tag that has
# stopped moving — because the deploy step that writes it broke, which is
# exactly what happened between 2026-08-19 and this restore — ages into
# naming a revision that has since been deleted. Resolving it anyway hands
# cloudrun-rollback.sh a dead name and produces a gcloud error in the middle
# of an incident, at the one moment nobody has attention to spare for it.
# Check here instead, and say what IS still available.
if [ -n "$VERIFY_SERVICE" ] && [ -n "$VERIFY_REGION" ] && command -v gcloud >/dev/null 2>&1; then
  # --project explicitly rather than leaning on ambient `gcloud config` state:
  # the wrong project answers with an empty list, which this code reads as
  # "lookup failed, stay quiet" — a silent skip of the very check being added.
  set -- --service="$VERIFY_SERVICE" --region="$VERIFY_REGION" \
         --format='value(metadata.name)' --limit=200
  [ -n "$VERIFY_PROJECT" ] && set -- "$@" --project="$VERIFY_PROJECT"

  SURVIVING="$(gcloud run revisions list "$@" 2>/dev/null || true)"

  # An empty list means the lookup itself failed (no credentials, wrong
  # project, API hiccup). That is not evidence the revision is gone, so fall
  # through and let the rollback step surface the real error.
  if [ -n "$SURVIVING" ] && ! printf '%s\n' "$SURVIVING" | grep -qxF "$REVISION"; then
    TAGGED_AT="$(git for-each-ref --format='%(contents)' "refs/tags/${TAG}" | grep -E '^tagged_at:' | sed -E 's/^tagged_at:[[:space:]]*//')"
    {
      echo "[resolve-rollback-target] refs/tags/${TAG} names ${LANE} revision '${REVISION}',"
      echo "but that revision no longer exists on ${VERIFY_SERVICE} in ${VERIFY_REGION}."
      echo ""
      echo "  tag last written: ${TAGGED_AT:-unknown}"
      echo ""
      echo "The tag is stale — it has not been updated since the revision it names was"
      echo "pruned. Re-dispatch with an explicit revision from the ones still available:"
      printf '%s\n' "$SURVIVING" | head -10 | sed 's/^/  /'
    } >&2
    exit 1
  fi
  verify_rollback_target_posture "$VERIFY_SERVICE" "$VERIFY_REGION" "$VERIFY_PROJECT" "$REVISION"
fi

printf '%s\n' "$REVISION"
