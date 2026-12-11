#!/usr/bin/env bash
# Fails when a required NEXT_PUBLIC_* credential is missing from a build lane.
#
# Usage:  .agents/skills/client-env-parity/check.sh
# Exit:   0 = every required var is written by every lane that needs it
#         1 = at least one gap (printed)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
MANIFEST="${ROOT}/.agents/skills/client-env-parity/required-client-env.tsv"

WEB_LANE="${ROOT}/deploy/frontend.cloudbuild.yaml"
TF_LANE="${ROOT}/.github/workflows/ship-ios-testflight.yml"
AS_LANE="${ROOT}/.github/workflows/release-ios-appstore.yml"
ANDROID_LANE="${ROOT}/.github/workflows/ship-android-playstore-v1.yml"
# The TestFlight lane no longer writes its credentials inline. They moved into a
# script it calls, shared with the physical-iPhone lane so both build from the
# same inputs. A checker that only reads the workflow reports thirteen gaps that
# are not real, which is worse than no checker: the next real gap is dismissed
# as "that one always shouts". Read both, and require a write in one of them.
TF_SCRIPT="${ROOT}/scripts/ci/materialize-ios-uat-build-contract.sh"

for f in "$MANIFEST" "$WEB_LANE" "$TF_LANE" "$AS_LANE" "$ANDROID_LANE" "$TF_SCRIPT"; do
  [ -f "$f" ] || { echo "MISSING FILE: $f" >&2; exit 1; }
done

# A lane "provides" a var when it passes it as a Docker build argument (web) or
# writes it unconditionally into the build env with `put` / `put_env` (native).
# Anchor to line start so fail-open `[ -n "$VAR" ] && put ...` is rejected.
web_provides()     { grep -qE "build-arg[[:space:]]+$1=" "$WEB_LANE"; }
tf_provides()      {
  grep -qE "^[[:space:]]*put[[:space:]]+$1[[:space:]]" "$TF_LANE" ||
    grep -qE "^[[:space:]]*put_env[[:space:]]+$1[[:space:]]" "$TF_SCRIPT"
}
as_provides()      { grep -qE "^[[:space:]]*put[[:space:]]+$1[[:space:]]" "$AS_LANE"; }
android_provides() { grep -qE "^[[:space:]]*put[[:space:]]+$1[[:space:]]" "$ANDROID_LANE"; }

fail=0
checked=0

while IFS=$'\t' read -r var lanes why; do
  case "$var" in ''|\#*) continue ;; esac
  [ -n "${lanes:-}" ] || continue
  checked=$((checked + 1))
  [ "$lanes" = "all" ] && lanes="web,ios-testflight,ios-appstore,android-playstore"

  IFS=',' read -ra want <<< "$lanes"
  for lane in "${want[@]}"; do
    case "$lane" in
      web)               web_provides "$var"     || { echo "GAP  web                $var"; echo "       why: $why"; fail=1; } ;;
      ios-testflight)    tf_provides  "$var"     || { echo "GAP  ios-testflight     $var"; echo "       why: $why"; fail=1; } ;;
      ios-appstore)      as_provides  "$var"     || { echo "GAP  ios-appstore       $var"; echo "       why: $why"; fail=1; } ;;
      android-playstore) android_provides "$var" || { echo "GAP  android-playstore  $var"; echo "       why: $why"; fail=1; } ;;
      *)                 echo "UNKNOWN LANE '$lane' for $var (manifest error)"; fail=1 ;;
    esac
  done
done < "$MANIFEST"

echo
if [ "$fail" -eq 0 ]; then
  echo "OK — $checked required client credentials reach every lane that needs them."
else
  echo "FAIL — a required credential is missing from a build lane."
  echo "A gap here ships a build where the feature is silently dead, not broken."
fi
exit "$fail"
