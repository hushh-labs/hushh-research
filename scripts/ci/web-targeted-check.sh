#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
WEB_DIR="$REPO_ROOT/hushh-webapp"

# shellcheck source=scripts/ci/web-common.sh
source "$REPO_ROOT/scripts/ci/web-common.sh"
# shellcheck source=scripts/ci/web-targeted-plan.sh
source "$REPO_ROOT/scripts/ci/web-targeted-plan.sh"

# Which half of the matched packs this invocation runs.
#
#   all      every matched pack (the default, and what a local run does)
#   node     only packs that never start a browser
#   browser  only packs whose npm script reaches `playwright`
#
# Required CI runs the Node leg. The browser/all modes remain explicit local
# diagnostics and recovery compatibility. Each pack has one owner, so the two
# diagnostic legs together partition what `all` runs.
# Guarded by scripts/ci/test_web_ci_lane_partition.py.
WEB_TARGETED_PART="${WEB_TARGETED_PART:-all}"
WEB_TARGETED_ALL_PACKS="${WEB_TARGETED_ALL_PACKS:-0}"
case "$WEB_TARGETED_ALL_PACKS" in
  0|1) ;;
  *) echo "Invalid full targeted-pack selection." >&2; exit 2 ;;
esac
case "$WEB_TARGETED_PART" in
  all|node|browser) ;;
  *)
    echo "Unknown WEB_TARGETED_PART '$WEB_TARGETED_PART' (expected all, node or browser)." >&2
    exit 2
    ;;
esac
web_targeted_prepare

# Bounded concurrency for independent Node Vitest packs on multi-core CI
# runners. Browser, all-leg, plan-only, and default local runs remain serial.
WEB_TARGETED_WORKERS="${WEB_TARGETED_WORKERS:-}"
if [ -z "$WEB_TARGETED_WORKERS" ]; then
  if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ "$WEB_TARGETED_PART" = "node" ] && [ "$WEB_TARGETED_PLAN_ONLY" = "0" ]; then
    WEB_TARGETED_WORKERS=2
  else
    WEB_TARGETED_WORKERS=1
  fi
fi
case "$WEB_TARGETED_WORKERS" in
  ''|*[!0-9]*|0*)
    echo "Invalid WEB_TARGETED_WORKERS '$WEB_TARGETED_WORKERS' (expected positive integer)." >&2
    exit 2
    ;;
esac
if [ "$WEB_TARGETED_PART" != "node" ] || [ "$WEB_TARGETED_PLAN_ONLY" = "1" ]; then
  WEB_TARGETED_WORKERS=1
fi
TARGETED_QUEUE_FILE=""
if [ "$WEB_TARGETED_WORKERS" -gt 1 ]; then
  TARGETED_QUEUE_FILE="$(mktemp "${TMPDIR:-/tmp}/web-targeted-queue.XXXXXX")"
  trap 'rm -f "$TARGETED_QUEUE_FILE"' EXIT
fi

# Prints "browser" when the command is `npm run <script>` and that script, or
# any script it reaches through `npm run`, invokes playwright; "node" otherwise.
check_part() {
  if [ "${1:-}" != "npm" ] || [ "${2:-}" != "run" ] || [ -z "${3:-}" ]; then
    echo node
    return 0
  fi
  node -e '
    const scripts = require(process.argv[1]).scripts || {};
    const seen = new Set();
    const reaches = (name) => {
      if (seen.has(name) || !scripts[name]) return false;
      seen.add(name);
      const body = scripts[name];
      if (/\bplaywright\b/.test(body)) return true;
      return [...body.matchAll(/npm run ([\w:.-]+)/g)].some((m) => reaches(m[1]));
    };
    process.stdout.write(reaches(process.argv[2]) ? "browser\n" : "node\n");
  ' "$WEB_DIR/package.json" "$3"
}

CHANGED_FILE_LIST="$(web_ci_changed_files)"

if [ -z "$CHANGED_FILE_LIST" ] && [ "$WEB_TARGETED_ALL_PACKS" != "1" ] && [ "${CI_VALIDATION_LEVEL:-diagnostic}" != release ]; then
  if [ "$WEB_TARGETED_PLAN_ONLY" = "1" ]; then
    web_targeted_plan_write
    exit 0
  fi
  echo "No changed files resolved for targeted web checks."
  exit 0
fi

changed_count="$(printf '%s\n' "$CHANGED_FILE_LIST" | sed '/^[[:space:]]*$/d' | wc -l | tr -d ' ')"
printf 'Resolved %s changed file(s) for targeted web checks.\n' "$changed_count"

has_match() {
  local pattern="$1"
  if [ "$WEB_TARGETED_ALL_PACKS" = "1" ]; then
    return 0
  fi
  if [ "$WEB_TARGETED_PLAN_ONLY" = "1" ]; then
    web_targeted_plan_match "$pattern"
    return $?
  fi
  # With pipefail, grep may close the pipe immediately after a match and turn
  # printf's SIGPIPE into a false negative for a long changed-file list.
  grep -Eq "$pattern" <<<"$CHANGED_FILE_LIST"
}

# Every matched pack runs and every failure is reported: stopping at the first
# failure hid later broken packs behind it, one fix-and-rerun cycle at a time.
failed_checks=()
run_check() {
  local name="$1"
  shift
  if [ "$WEB_TARGETED_PLAN_ONLY" = "1" ]; then
    web_targeted_plan_check "$name" "$@"
    return 0
  fi
  if [ "$WEB_TARGETED_PART" != "all" ]; then
    local part
    part="$(check_part "$@")"
    if [ "$part" != "$WEB_TARGETED_PART" ]; then
      echo "-- Targeted web check: $name runs in the $part leg"
      return 0
    fi
  fi
  if [ "$WEB_TARGETED_WORKERS" -gt 1 ]; then
    python3 - "$TARGETED_QUEUE_FILE" "$name" "$@" <<'PY'
import json, sys
queue_path, check_name, *argv = sys.argv[1:]
with open(queue_path, "a", encoding="utf-8") as handle:
    handle.write(json.dumps({"name": check_name, "argv": argv}) + "\n")
PY
    return 0
  fi
  echo "== Targeted web check: $name =="
  local result=0
  if [ "${CI_VALIDATION_LEVEL:-diagnostic}" != "diagnostic" ] && [ "$(check_part "$@")" = "browser" ]; then
    python3 "$REPO_ROOT/scripts/ci/web-browser-core.py" "$3" || result=$?
  else
    (cd "$WEB_DIR" && "$@") || result=$?
  fi
  if [ "$result" -ge 124 ]; then
    echo "Targeted check interrupted: $name (exit $result)" >&2
    exit "$result"
  fi
  if [ "$result" -ne 0 ]; then
    echo "!! Targeted web check failed: $name (exit $result)"
    failed_checks+=("$name")
  fi
}

# Only the owning workflow may assert coverage in its required unit job. Ordinary
# affected units own these exact static commands, not arbitrary Vitest packs.
# Historical full-suite callers retain `1`; local/unknown callers run every check.
run_full_suite_check() {
  case "${WEB_TARGETED_FULL_SUITE_OWNED:-0}" in
    1)
      echo "Required Web Full Suite owns: $1"
      return
      ;;
    static)
      if [ "$#" -eq 4 ] && [ "$2" = npm ] && [ "$3" = run ]; then
        case "$4" in
          verify:voice-gateway|verify:capability-graph|verify:surface-map|verify:capacitor:plugins)
            echo "Required unit static verifiers own: $1"
            return
            ;;
        esac
      fi
      ;;
  esac
  run_check "$@"
}

ran=0

# Trusted Back/Forward needs a real browser; jsdom cannot synthesize trusted popstate.
if has_match '^hushh-webapp/(lib/navigation/(web-history-back|profile-pane|back-navigation-graph)\.ts|e2e/navigation\.spec\.ts|__tests__/lib/web-history-back\.test\.ts)'; then
  run_check "Native browser Back/Forward" npm run test:web-history-boundary
  ran=1
fi

# Resolve the existing broad layout pack once. It already includes the agent
# surface spec in both required browser engines; do not invoke that spec twice.
layout_contracts_required=0
if has_match '^hushh-webapp/(e2e/(.*\.layout\.spec\.ts|fixtures/one-location-people-rows\.html|fixtures/one-location-contact-scroll\.tsx|fixtures/guest-preview\.tsx|fixtures/direct-chat|fixtures/answer-profile-photo)|packages/morphy/src/ui/task-surfaces\.(tsx|module\.css)|packages/morphy/src/ui/hooks/use-page-enter\.ts|lib/(one-location/contact-picker-controls|answers/answer-profile-photo|one-marketplace/encryption|services/answer-request-service|vault/session-epoch|pkm/identity-memory-facts)\.ts|scripts/testing/capture-one-location-people-fixture\.mjs|playwright\.config\.ts|app/globals\.css|components/onboarding/(guest-preview|IntroStep)|components/app-ui/|components/one-location/|components/feed/|components/connect/|components/direct-messages/|components/secrets/|components/consent/answer-request-card\.tsx|components/ui/avatar\.tsx|components/agent/agent-markdown\.tsx)'; then
  layout_contracts_required=1
fi


# Functional subsets of the existing layout pack. Shared shell/style sources
# retain the core layout set; unknown application paths remain conservative.
WEB_TARGETED_LAYOUT_SPECS=""
layout_owner() {
  local pattern="$1"
  shift
  if has_match "$pattern"; then
    WEB_TARGETED_LAYOUT_SPECS+=" $*"
    layout_contracts_required=1
    printf 'Layout owner: %s\n' "$*"
  fi
}
if [ "${CI_VALIDATION_LEVEL:-diagnostic}" != diagnostic ]; then
  layout_owner '^hushh-webapp/(components/(onboarding|vault|auth)/|lib/(vault|firebase|auth)/|lib/services/pre-vault-sensitive-draft-service\.ts|e2e/(setup-v10-vault|lost-vault-delete))' e2e/setup-v10-vault.layout.spec.ts e2e/lost-vault-delete.layout.spec.ts
  layout_owner '^hushh-webapp/(components/(direct-messages|messages)/|e2e/(direct-chat|circle-chat))' e2e/direct-chat.layout.spec.ts e2e/circle-chat.layout.spec.ts
  layout_owner '^hushh-webapp/(components/(files|agent-files)/|e2e/files-explorer)' e2e/files-explorer.layout.spec.ts
  layout_owner '^hushh-webapp/(components/consent/|e2e/(requester-consent-card|consent-center-row|shared-with-you-card))' e2e/requester-consent-card.layout.spec.ts e2e/consent-center-row.layout.spec.ts e2e/shared-with-you-card.layout.spec.ts
  layout_owner '^hushh-webapp/(components/wallet/|e2e/wallet-)' e2e/wallet-workspace.layout.spec.ts e2e/wallet-card-scan.layout.spec.ts e2e/wallet-intelligent-card-add.layout.spec.ts
  layout_owner '^hushh-webapp/(components/(connect|connections)/|e2e/(connect-page|circle-discovery))' e2e/connect-page-grid.layout.spec.ts e2e/circle-discovery.layout.spec.ts
  layout_owner '^hushh-webapp/(e2e/(fixtures/connect-page(-boundaries)?\.tsx|helpers/mutual-list-layout\.ts)|lib/connections/person-profile-preview\.ts)$' e2e/connect-page-grid.layout.spec.ts
  layout_owner '^hushh-webapp/(components/feed/|e2e/feed-needs-you)' e2e/feed-needs-you-row.layout.spec.ts
  layout_owner '^hushh-webapp/(components/secrets/|e2e/secrets-card)' e2e/secrets-card.layout.spec.ts
  layout_owner '^hushh-webapp/(components/(finance|kai)/|lib/(finance|kai|finance-sharing|portfolio-share|advisor-review)/|lib/utils/portfolio-normalize\.ts|e2e/(finance-interactions|fixtures/(finance-|advisor-review)))' e2e/finance-interactions.layout.spec.ts
  location_specs="$(node -e 'const body=require(process.argv[1]).scripts["test:layout-contracts"]; console.log([...new Set(body.match(/e2e\/(?:one-location-[\w-]+|save-location-sheet|active-share-actions|location-[\w-]+)\.layout\.spec\.ts/g)||[])].join(" "))' "$WEB_DIR/package.json")"
  # Word splitting expands only the checked-in, whitespace-free spec paths.
  # shellcheck disable=SC2086
  layout_owner '^hushh-webapp/(components/one-location/|e2e/one-location-)' $location_specs
  layout_owner '^hushh-webapp/(components/app-ui/|app/globals\.css|packages/morphy/)' e2e/app-shell-bottom-clearance.layout.spec.ts e2e/mobile-overlay-safe-area.layout.spec.ts
  if [ "${CI_VALIDATION_LEVEL}" = release ]; then
    WEB_TARGETED_LAYOUT_SPECS+=" e2e/setup-v10-vault.layout.spec.ts e2e/lost-vault-delete.layout.spec.ts e2e/requester-consent-card.layout.spec.ts e2e/direct-chat.layout.spec.ts"
    layout_contracts_required=1
  fi
  while IFS= read -r changed; do
    case "$changed" in
      hushh-webapp/e2e/*.layout.spec.ts) WEB_TARGETED_LAYOUT_SPECS+=" ${changed#hushh-webapp/}" ;;
    esac
  done <<<"$CHANGED_FILE_LIST"
  export WEB_TARGETED_LAYOUT_SPECS
fi


# Explicit browser diagnostics render maintained Mermaid blocks; required Node
# CI does not install Chromium or claim browser-rendering proof.
if [ "${CI_VALIDATION_LEVEL:-diagnostic}" = diagnostic ] && has_match '(^|/)(README\.md|[^/]+\.md)$|^scripts/(render-doc-mermaid\.mjs|verify-doc-diagrams.*\.cjs)$'; then
  # The node leg intentionally has no browser install. The browser leg owns
  # rendering; an unsplit local run still renders every diagram.
  if [ "$WEB_TARGETED_PLAN_ONLY" = "1" ]; then
    PLAN_BROWSER_REQUIRED=1
  elif [ "$WEB_TARGETED_PART" != "node" ] && [ "$browser_primary" = "1" ]; then
    (cd "$REPO_ROOT" && node scripts/verify-doc-diagrams.cjs && node scripts/render-doc-mermaid.mjs)
  fi
  ran=1
fi

# These shared helpers have direct executable owners; they are not unknown
# visual surfaces. Keep timeout/cancellation and generated-card behavior checked
# without expanding unrelated browser packs.
if has_match '^hushh-webapp/(lib/utils/request-timeouts\.ts|__tests__/utils/request-timeouts\.test\.ts)$'; then
  run_check "request timeout policy" npm run test:ci -- __tests__/utils/request-timeouts.test.ts --maxWorkers=2
  ran=1
fi
if has_match '^hushh-webapp/(lib/generated/one-location-workflow-card-catalog\.v1\.ts|__tests__/components/location-command-workflow\.test\.tsx)$'; then
  run_full_suite_check "workflow catalog compiler" npm run verify:capability-graph
  run_check "workflow card behavior" npm run test:ci -- __tests__/components/location-command-workflow.test.tsx --maxWorkers=2
  ran=1
fi

# Account deletion is an auth/session boundary on every client. Keep the
# production-code regressions and rendered recovery notice in the PR gate.
if [ "${CI_VALIDATION_LEVEL:-diagnostic}" = release ] || has_match '^(hushh-webapp/(lib/(auth/|firebase/auth-context|flows/delete-account|services/(account-service|api-service|auth-service|vault-(service|bootstrap-service|method-service))|vault/|capacitor/(session-privacy|plugins/(keychain-web|vault-web)))|components/(auth/|vault/|onboarding/)|app/(login/|page\.tsx|api/consent/vault-owner-token/)|e2e/account-session-recovery|__tests__/.*(account|session|vault))|consent-protocol/(api/(routes/(account|consent)|utils/firebase_auth)|hushh_mcp/(services/(account|consent_db)|consent/token)|db/migrations/201_))'; then
  # Standalone `verify:account-session` and `verify:vault-unlock` both include
  # `vault-flow-create-validation.test.tsx`. Run their deduplicated union in a
  # single Vitest invocation here while keeping both standalone scripts intact.
  run_full_suite_check "account session recovery" npm run verify:account-session -- \
    __tests__/components/vault-unlock-dialog.test.tsx \
    __tests__/services/vault-biometric-enrollment.test.ts \
    __tests__/services/vault-bootstrap-service-unlock.test.ts \
    __tests__/services/vault-method-service.test.ts \
    __tests__/services/vault-method-enrollment-verification.test.ts \
    __tests__/vault/prf-auth-concurrency.test.ts
  NEXT_PUBLIC_APP_ENV="${NEXT_PUBLIC_APP_ENV:-development}" \
  NEXT_PUBLIC_BACKEND_URL="${NEXT_PUBLIC_BACKEND_URL:-http://127.0.0.1:9}" \
  NEXT_PUBLIC_FIREBASE_API_KEY="${NEXT_PUBLIC_FIREBASE_API_KEY:-test-api-key}" \
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN="${NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN:-dummy-project.firebaseapp.com}" \
  NEXT_PUBLIC_FIREBASE_PROJECT_ID="${NEXT_PUBLIC_FIREBASE_PROJECT_ID:-dummy-project}" \
  NEXT_PUBLIC_FIREBASE_APP_ID="${NEXT_PUBLIC_FIREBASE_APP_ID:-1:123456789:web:abcdef123456}" \
  run_check "account session browser recovery" npm run test:account-session:browser
  ran=1
fi

# Consent surfaces and the Memory route they are supposed to match.
#
# The founder's benchmark for how information should read is the Memory tab --
# one domain, then attributes, one level at a time. Its tests already assert
# every property that makes it good: immediate children only, a back control
# named for its parent, ancestors-only breadcrumbs, descendant counts that
# exclude hidden keys, human labels for opaque segments. NONE of it gated a pull
# request, because no pack named components/profile or lib/pkm, so the reference
# surface was free to drift away from its own contract.
#
# The consent side is here for the same reason and a sharper one: it is where a
# person decides what another person may see. It shipped offering 24 rows of
# which roughly five were information about anybody -- the rest onboarding
# checkpoints and routing telemetry -- and no test in the repository could have
# said so.
if has_match '^hushh-webapp/(components/(consent/|profile/|secrets/)|lib/(consent/|pkm/|personal-knowledge-model/)|components/connections/person-profile-page\.tsx|__tests__/.*(consent|pkm|person-profile))'; then
  run_full_suite_check "consent + memory parity" npm run test:consent-memory-parity
  ran=1
fi

drive_layout_required=0
if [ "${CI_VALIDATION_LEVEL:-diagnostic}" = release ] || has_match '^hushh-webapp/(components/consent/|components/agent/(drive-background-search|drive-read-memory-action|first-connect-insights-card)\.tsx|lib/agent/(connector-memory-review|drive-sharing-card-preferences|first-connect-insights)\.ts|lib/(consent/document-share-consent|services/drive-sharing-service|feed/use-feed-actionables)\.ts|e2e/(document-share-review\.layout\.spec\.ts|drive-sharing-card\.layout\.spec\.ts|fixtures/(document-share-|drive-sharing-card|drive-memory-boundaries))|__tests__/.*(document-share|drive-sharing|consent-center-page-deeplink))'; then
  drive_layout_required=1
  run_full_suite_check "Drive exact-file review boundary" npm run test:drive-sharing-web
  run_check "Drive mounted review layout" npm run test:drive-sharing-layout
  ran=1
fi

if has_match '^hushh-webapp/(lib/connections/(google-connect-in-place|person-profile-preview)\.ts|components/agent/(agent-connections-drawer|connectors-panel|agent-chat-workspace|agent-history-sidebar|connector-read-receipt|agent-structured-experience|agent-turn-stream-panel)\.tsx|components/agent/__tests__/agent-(chat-selection|turn-stream-panel)\.test\.tsx|lib/(profile/drive-oauth-popup|agent/(connector-read-receipt|agui-structured-experiences)|services/(external-connector-service|google-drive-picker-service|agent-chat-client))\.ts|app/one/(one-auth-gate\.tsx|profile/connectors/)|components/(app-ui/illustrated-request-dialog\.(tsx|module\.css)|consent/((document-file-request|document-request-button|request-scope-button|drive-packet-catalog)\.tsx|packets/)|wallet/request-cards-button\.tsx|connections/person-profile-(page\.tsx|page\.module\.css|hero\.tsx|packets\.tsx)|profile/profile-workspace-page\.tsx|ui/(alert-dialog|sheet)\.tsx|icons/ui/shortcut-(action-icons\.tsx|icon-motion\.module\.css))|lib/navigation/(web-history-back|profile-pane)\.ts|packages/morphy/src/ui/hooks/use-shortcut-icon-motion\.ts|app/globals\.css|e2e/(helpers/drawer-geometry\.ts|connections-drawer\.layout\.spec\.ts|person-profile-(actions|preview)\.layout\.spec\.ts|financial-packets\.layout\.spec\.ts|profile-confirmation-back\.spec\.ts|shortcut-icons\.motion\.spec\.ts|fixtures/(connections-|person-profile(-requests|-request-ports|-preview|-preview-ports)?\.tsx|person-profile-browser\.ts|profile-confirmation-back\.tsx|shortcut-icon-motion\.tsx))|__tests__/.*(connections-panel|one-auth-gate|drive-popup|drive-oauth|google-drive-picker|connector-read-receipt|agent-chat-client))'; then
  run_full_suite_check "Connections web boundary" npm run test:connections-web
  # Drive runs the full first-connect spec without a grep filter in both browser
  # projects. Its selected cases therefore include Connections' filtered cases.
  # The governance contract checks those assumptions before this can land.
  if [ "$drive_layout_required" -eq 1 ]; then
    run_check "Connections mounted browser layout" npm run test:connections-layout:without-covered
  else
    run_check "Connections mounted browser layout" npm run test:connections-layout
  fi
  ran=1
fi

if has_match '^hushh-webapp/(lib/voice/|lib/one-voice/|components/one-voice/|components/agent/|components/one-location/onboarding/(location-command-device-bridge|location-onboarding-interaction-surface)\.tsx|lib/services/(gemini-live-client|one-location-onboarding-device-orchestrator|one-location-onboarding-run-client)\.ts|scripts/voice/|e2e/one-voice-(panel|mail-open)\.layout\.spec\.ts|e2e/fixtures/one-voice-mail-open|__tests__/.*(voice|agent)|app/api/(kai|one)/.*(voice|realtime)|\.voice-action-contract\.json)'; then
  run_full_suite_check "voice gateway" npm run verify:voice-gateway
  run_full_suite_check "One Voice runtime evaluations" npm run verify:one-voice
  if has_match '^hushh-webapp/(components/one-voice/|e2e/one-voice-panel\.layout\.spec\.ts)'; then
    # This fixture is source-coupled and file:// based: it needs neither a
    # reviewer session nor a dev server, so keep the visual gate proportional.
    run_check "One Voice panel layout" npm run test:one-voice-panel-layout
  fi
  # Reading mail by voice is a separate mounted surface from the panel chrome,
  # and its own trigger set: the open client and the offer fixtures live outside
  # components/one-voice/, so the panel condition above would not fire for a
  # change that only touches them. Registered explicitly because
  # `test:layout-contracts` names its specs -- an unregistered layout spec
  # triggers this job and is then silently skipped, which reads as a pass.
  if has_match '^hushh-webapp/(components/one-voice/|lib/one-voice/(mail-open|directives|session-reducer)\.ts|e2e/one-voice-mail-open\.layout\.spec\.ts|e2e/fixtures/one-voice-mail-open)'; then
    run_check "One Voice mail open layout" npm run test:one-voice-mail-open-layout
  fi
  ran=1
fi

# Calendar owns a transport-backed fixture for connected Schedule. Keep this
# explicitly registered; the general layout script enumerates its own specs.
if has_match '^hushh-webapp/(components/calendar/|components/agent/agent-calendar-proposal-card\.tsx|lib/calendar/|lib/agent/(calendar-directive-runtime|calendar-proposal-review)\.ts|lib/services/google-calendar-service\.ts|lib/services/calendar-insights-service\.ts|e2e/calendar-connected-workspace\.layout\.spec\.ts|e2e/fixtures/calendar-connected)'; then
  run_full_suite_check "Calendar HUSSH person photos" npm run test:calendar-hussh-photos
  run_check "Calendar workspace layout" npm run test:calendar-workspace-layout
  ran=1
fi

# Agent Chat is a two-agent window: One in the cloud and Puppy One on the
# owner's own Mac. The invariants that matter are COMPOSITION properties (which
# of One's controls survive the switch, whether a command capture or an
# in-flight turn does), and none of the eleven Puppy suites gated a pull
# request before this lane existed, which is how a cloud model picker shipped
# sitting over the on-device transcript. Kept separate from the voice-gateway
# lane above: that one is the Kai action-gateway generator check, and folding
# them together would hide which contract failed.
if has_match '^hushh-webapp/(components/agent/|lib/hermes/|lib/services/(puppy-one-service|puppy-pod-stream|pod-app-access)\.ts|lib/agent/(puppy-|use-puppy-|use-pod-memory-consent-word)|lib/agent/agent-voice-settings\.ts|packages/morphy/src/ui/segmented-control\.tsx|app/api/hermes/|app/one/puppy/|__tests__/agent/)'; then
  run_full_suite_check "agent surface" npm run verify:agent-surface
  # And the same question asked of a real browser. JSDOM cannot report that a
  # cloud model picker is SITTING on the on-device screen, or that the mode
  # toggle slides sideways under the thumb that pressed it, which is exactly
  # the shape the reported defect took. This spec needs no dev server: it
  # compiles its fixture from the shipped source and loads it over file://.
  if [ "$layout_contracts_required" -eq 1 ]; then
    echo "Required layout contracts own: agent surface layout (Chromium + WebKit)"
  else
    run_check "agent surface layout" npm run test:agent-surface-layout
  fi
  ran=1
fi

if has_match '^hushh-webapp/(lib/services/.*(cache|pkm|sync)|__tests__/services/.*(cache|pkm|stale-resource)|scripts/architecture/audit-cache-coherence\.mjs)'; then
  run_full_suite_check "cache contract" npm run verify:cache
  ran=1
fi

# Feed is the notification inbox across web and native. Its contract spans the
# page, live providers, FCM/SW bridges, navigation handoff, unread/cache state,
# and the generated browser fixture. Keep that cross-surface pack together so a
# focused PR cannot update one half while only exercising an unrelated lane.
if has_match '^(hushh-webapp/(app/one/feed/|app/providers\.tsx|components/(app-ui/settings-ui\.tsx|consent/notification-provider\.tsx|feed/|navbar\.tsx)|lib/(cache/(cache-sync-service|use-stale-resource)\.ts|feed/|notifications/|services/feed-service\.ts|utils/browser-navigation\.ts)|public/firebase-messaging-sw\.js|capacitor\.config\.ts|ios/App/App/AppDelegate\.swift|scripts/(architecture/audit-cache-coherence\.mjs|testing/(capture-feed-needs-you-fixture|verify-signed-in-routes)\.mjs)|e2e/(feed-needs-you-row\.layout\.spec\.ts|fixtures/feed-needs-you-rows\.html)|__tests__/.*(feed|notification-provider|firebase-messaging|fcm-|browser-navigation-pending|navbar-bottom-nav|cache-sync-mutation-cascade|use-stale-resource-lifecycle))|consent-protocol/(api/(routes/one/feed\.py|utils/fcm_messages\.py)|hushh_mcp/services/(account_service|broker_funding_service|feed_service|one_location_agent_service|one_location_circle_service|push_notifications)\.py|db/.*(feed_notification_projection_coverage|circle_feed_durability)|tests/.*(feed|fcm|push_notifications|broker_funding_transfer_notification_task_ref|one_location_list_state_resilience)))'; then
  if [ "${WEB_TARGETED_FULL_SUITE_OWNED:-0}" = "1" ]; then
    run_check "Feed fixture generation" node ./scripts/testing/capture-feed-needs-you-fixture.mjs
    run_check "Feed fixture parity" git diff --exit-code -- e2e/fixtures/feed-needs-you-rows.html
  else
    run_check "Feed notifications" npm run verify:feed
  fi
  ran=1
fi

if has_match '^hushh-webapp/(lib/(analytics|observability)|__tests__/services/observability-|scripts/testing/run-observability|scripts/testing/run-uat-analytics|components/.*/.*analytics)'; then
  if [ "${WEB_TARGETED_FULL_SUITE_OWNED:-0}" = "1" ]; then
    # Vitest owns the unit cases, but does not collect these Node verifiers.
    run_check "Android analytics scope" node scripts/observability/verify-android-scope.mjs
    run_check "Analytics failure handling" node --test scripts/testing/analytics-smoke-failure.test.mjs
  else
    run_check "analytics contract" npm run verify:analytics
  fi
  ran=1
fi

# The front door. `onboarding-journey-guard.test.tsx` has nineteen cases naming
# exactly how a first-run person is admitted, and NO npm script referenced it and
# no CI lane had ever executed it -- so the file that guards the one screen every
# person must pass through was decoration. Same defect as the code it guards: it
# existed, was correct, and was reached by nothing.
#
# The chrome-quiescence case is the one that would have caught the measured
# defect: chrome that is hidden must not still be fetching, because on a pool of
# four connections a nav badge nobody can see is a nav badge that delays setup.
if has_match '^hushh-webapp/(components/onboarding/|components/navbar\.tsx|components/app-ui/top-app-bar\.tsx|lib/(auth/use-session-chrome-suppression|consent/use-consent-pending-summary-count|feed/use-feed-unread-count|persona/persona-context)|hooks/use-effective-avatar-url|app/providers\.tsx|__tests__/components/onboarding-journey-guard)'; then
  run_full_suite_check "first-run admission" npm run verify:first-run-admission
  ran=1
fi

if has_match '^hushh-webapp/(components/.*/.*phone|__tests__/components/phone-verification|lib/services/.*phone|app/.*/.*phone)'; then
  run_full_suite_check "phone verification" npm run verify:phone-verification
  ran=1
fi

if has_match '^hushh-webapp/(app/|components/app-ui/|lib/(navigation|routes|surface|screen)|scripts/architecture/generate-surface-map\.mjs|scripts/testing/verify-signed-in-routes\.mjs)'; then
  run_full_suite_check "surface map" npm run verify:surface-map
  ran=1
fi

if has_match '^(hushh-webapp/(ios/|android/|capacitor\.config|lib/capacitor/one-system-action-invocation\.ts|scripts/native/|public/manifest|public/.*icon|app/manifest)|GoogleService-Info\.plist)'; then
  run_full_suite_check "Capacitor static parity" npm run verify:capacitor:static
  # Signature parity across the three flows. Static parity checks the route
  # inventory; this checks that a plugin method declared in TypeScript is
  # actually implemented AND registered on both iOS and Android. A change under
  # ios/ or android/ is exactly when that can drift.
  run_full_suite_check "Capacitor plugin contracts" npm run verify:capacitor:plugins
  ran=1
fi

# Connect People search is an alphabetical index, not a filtered page (fixed in
# 2afe801be). The behaviour lives in two halves that can disagree: the server
# matches, ranks and orders ahead of LIMIT, and the client renders that page
# unchanged. Re-introducing a client-side filter or sort on top of a paged
# server result IS the original bug, and it is one merge-conflict resolution
# away at all times -- branches cut before the fix still carry the old
# `sortedPeople` filter verbatim, and a merge that resolves the wrong way puts
# it straight back with nothing to notice.
#
# These tests already existed and already named the behaviour. They simply
# originally did not run on pull requests. The required full-suite lane now
# owns them in hosted CI; this selector preserves focused local verification.
# Run them wherever the behaviour can be touched, including from the backend
# half, because the client contract is "render the page you were handed".
#
# `lib/services/connections-service.ts` is in this list because the payload
# shape is half the contract: the RIAs tab filters its connections on a row
# flag that has to survive the service type on its way from the Python half to
# the screen, and a change confined to that file used to match no pack at all.
# `lib/contacts/` and `contact-matching.ts` are in here because contact sync is
# shared code with two front doors: the One Location agent and, now, Connect's
# People section. A change to the region resolver or the matcher is a change to
# both screens, so both packs have to re-run -- and until this was added, a
# change confined to `lib/contacts/` matched no pack in the repo at all.
if has_match '^(hushh-webapp/(app/connect/|__tests__/app/connect/|__tests__/services/api-service-fetch\.test\.ts|lib/services/(connections-service|api-service)\.ts|lib/capacitor/plugins/(contacts-web\.ts|__tests__/contacts-web\.test\.ts)|lib/contacts/|lib/marketplace/contact-matching\.ts)|consent-protocol/(hushh_mcp/services/(connections_service|one_location_agent_service)\.py|api/routes/one/connections\.py))'; then
  run_full_suite_check "Connect people search" npm run verify:connect-search
  ran=1
fi

# TrustLink delegation, which has a signed field on both sides of the wire.
#
# `scope_str` carries the verbatim delegated authority and is part of the
# link's HMAC, so the backend that signs it and the clients that rebuild it
# field by field have to agree. A client dropping that one key turns a freshly
# signed link into an unverifiable one, and until this was added a change
# confined to `consent-web.ts` matched no pack at all.
#
# This job only runs when the frontend path filter fires, so the
# consent-protocol paths below never trigger it on their own -- they are here
# so a change touching BOTH sides re-runs the client contract. A backend-only
# change is covered by the trust suites in the protocol lane instead.
if has_match '^(hushh-webapp/(lib/capacitor/(types\.ts|plugins/consent-web\.ts)|__tests__/capacitor/trust-link-scope-round-trip\.test\.ts)|consent-protocol/(hushh_mcp/(trust/link|types)\.py|api/routes/trust\.py))'; then
  run_full_suite_check "TrustLink scope round-trip" npm run verify:trust-link
  ran=1
fi

# The share ladder, and the origin a shared link has to carry.
#
# Both were extracted out of lib/one-location so Connect's "Invite them to One"
# could reuse them instead of copying a ladder that had already been debugged
# once. That leaves one module with two live consumers -- the Circle invite
# share and Connect's invite -- and only the Connect half looks like Connect. A
# change to lib/share/ that reads as Connect work can therefore break the
# Circle invite, on a pull request where nothing in components/one-location/ or
# app/connect/ was touched and no pack above fires.
#
# The origin resolver is the one that matters. Capacitor does not serve the
# installed app from a web origin (App://localhost on iOS, https://localhost on
# Android), so a regression there ships a link that is dead for every recipient
# and looks perfectly correct in a browser -- the exact bug the Circle invite
# was fixed for once already.
#
# Both consumers' suites run, not just the new one, because "the extraction did
# not change Circle behaviour" is the claim that needs holding.
if has_match '^hushh-webapp/(lib/share/|lib/connect/|__tests__/share/|__tests__/connect/|lib/one-location/(share-circle-code|circle-join-url)\.ts)'; then
  run_full_suite_check "Share ladder and link origin" npm run verify:share-ladder
  ran=1
fi

# One Location's share and request flows. Until this pack existed, NOTHING in
# components/one-location/ matched any targeted glob above -- so the duration
# pickers, the share recipient picker and the whole hub could be changed on a
# pull request with no vitest running at all. (app/one/location/ matched the
# surface-map pack, but that verifies routes, not behaviour.) Three of the four
# defects this pack was written for were reported by a tester rather than
# caught here, and one of them -- an open-ended duration offered on the Request
# screen -- emits a non-numeric sentinel into a field the same lane runs
# Number() over.
#
# `google_maps_service.py` is in this glob because the check-in drawer's category
# chips are its output: the backend classifies every nearby place and the client
# only filters what it is handed. A taxonomy change is a backend-only diff that
# nothing on this side would otherwise run -- which is how "Hotels" shipped
# listing a lounge.
if has_match '^(hushh-webapp/(components/one-location/|components/location/|lib/location/|__tests__/components/one-location|app/one/location/|lib/one-location/|lib/contacts/|lib/marketplace/contact-matching\.ts)|consent-protocol/hushh_mcp/services/(google_maps_service|place_taxonomy)\.py)'; then
  run_full_suite_check "One Location flows" npm run verify:one-location
  ran=1
fi

# The referral program.
#
# The Referrals tab renders numbers it must never compute: the qualified count,
# the status of each referral and the qualification bar all arrive decided by
# the server. A change that turns any of them into a client-side calculation --
# counting the rows in the list instead of reading the count, or hardcoding 15
# minutes instead of rendering what the policy returned -- looks harmless in
# review and quietly makes the number meaningless.
#
# The Python half is in the same pack deliberately. The panel's contract is
# "render exactly the summary you were handed", so a field removed from
# one_referral_service.py breaks the screen on a pull request where nothing
# under hushh-webapp/ was touched at all.
if has_match '^(hushh-webapp/(components/profile/referrals-panel\.tsx|lib/services/referral-service\.ts|__tests__/(components/referrals-panel|services/referral-(service|attribution|stream))|lib/referral/|app/r/|app/api/one/referrals/|app/one/profile/referrals/)|consent-protocol/(hushh_mcp/(services/one_referral_service|operons/referral/)|api/(routes/one/referrals\.py|referral_listener\.py)))'; then
  run_full_suite_check "Referral program" npm run verify:referrals
  ran=1
fi

# The accent identity.
#
# `lib/theme/accent.ts` owns the one switchable accent, and now also
# `resolvedAccentHex()` -- the accent as a LITERAL, for a consumer that cannot
# resolve a CSS custom property at all. The static token scan in Web Core
# catches a raw hex in a component; nothing ran the behaviour of the resolver
# those components now depend on, and getting it wrong is silent: an
# unparseable colour reaching @capacitor/google-maps draws Google's own default
# on web and flat blue on iOS, both of which look deliberate.
if has_match '^hushh-webapp/(lib/theme/|__tests__/lib/theme-accent)'; then
  run_full_suite_check "accent identity" npm run verify:accent
  ran=1
fi

# The contract discovers consumers by import, including brand-new surfaces.
# Check only changed sources, on both sides so removing the last import counts.
# Do not classify otherwise unknown files as browser-safe in the browser plan.
shared_sheet_consumer_changed() {
  [ "$WEB_TARGETED_PLAN_ONLY" = 0 ] && [ "$WEB_TARGETED_PART" != browser ] || return 1
  local path revision pattern="[\"']@/components/ui/sheet[\"']"
  local -a sources=()
  while IFS= read -r path; do
    case "$path" in
      hushh-webapp/*.[jt]s|hushh-webapp/*.[jt]sx|hushh-webapp/*.[cm][jt]s) sources+=("$path") ;;
    esac
  done <<<"$CHANGED_FILE_LIST"
  [ "${#sources[@]}" -gt 0 ] || return 1

  # Only a definite no-match (exit 1) may skip the pack. Treat paths like
  # [slug] literally, and include new local files before they are staged.
  for revision in --untracked "${WEB_TARGETED_BASE_SHA:-HEAD}"; do
    git -C "$REPO_ROOT" --literal-pathspecs grep -q -E -e "$pattern" "$revision" -- "${sources[@]}" && return 0
    [ "$?" -eq 1 ] || return 0
  done
  return 1
}

if has_match '^hushh-webapp/(components/ui/sheet|__tests__/components/(bottom-sheet-drag-dismiss|shared-sheet-consumers))' || shared_sheet_consumer_changed; then
  run_full_suite_check "bottom sheet" npm run verify:bottom-sheet
  ran=1
fi

# The browser-measured layout contracts.
#
# Until this pack, `test:layout-contracts` was referenced in exactly one place in
# the repository -- the script that defines it. 227 assertions across 11 spec
# files, every one of them written after a founder or tester reported a pixel
# defect, and none of them had ever run anywhere but on the author's laptop.
# JSDOM cannot prove a pixel, so these are the only tests in the web suite that
# can fail on overlap, clipping, tap-target height or a stretched control.
#
# Runs when a spec, a component a spec measures, the shell geometry, or
# globals.css changes -- which is what those specs are pinned to. The browsers
# are installed in the workflow step, not here, so a local run of this script
# uses whatever is already on the machine.
if [ "$layout_contracts_required" -eq 1 ]; then
  run_check "layout contracts" npm run test:layout-contracts
  ran=1
fi

if [ "$WEB_TARGETED_PLAN_ONLY" = "1" ]; then
  web_targeted_plan_finish
fi

if [ "$WEB_TARGETED_WORKERS" -gt 1 ] && [ -s "$TARGETED_QUEUE_FILE" ]; then
  parallel_status=0
  python3 - "$TARGETED_QUEUE_FILE" "$WEB_DIR" "$WEB_TARGETED_WORKERS" <<'PY' || parallel_status=$?
from concurrent.futures import ThreadPoolExecutor
import json, os, signal, subprocess, sys, tempfile, threading

queue_path, web_dir, raw_workers = sys.argv[1:4]
max_workers = min(4, max(1, int(raw_workers)))
with open(queue_path, encoding="utf-8") as handle:
    items = [json.loads(line) for line in handle if line.strip()]

# Dependent fixture generation + git diff checks stay ordered and serial.
SERIAL_NAMES = {"Feed fixture generation", "Feed fixture parity"}
HEAVY_PRIORITY = {
    "One Location flows": 100,
    "Calendar HUSSH person photos": 95,
    "One Voice runtime evaluations": 90,
    "consent + memory parity": 80,
    "agent surface": 75,
    "Feed notifications": 70,
    "Connections web boundary": 65,
    "account session recovery": 60,
    "Connect people search": 55,
    "Drive exact-file review boundary": 50,
}

indexed = list(enumerate(items))
parallel_items = [(i, item) for i, item in indexed if item["name"] not in SERIAL_NAMES]
serial_items = [(i, item) for i, item in indexed if item["name"] in SERIAL_NAMES]
parallel_items.sort(key=lambda pair: (-HEAVY_PRIORITY.get(pair[1]["name"], 0), pair[0]))

child_env = dict(os.environ)
# Cap each concurrent Vitest pack to 2 workers so 2 packs use 4 vCPUs cleanly.
child_env["VITEST_MAX_WORKERS"] = "2"

state_lock = threading.Lock()
print_lock = threading.Lock()
abort_event = threading.Event()
active_procs: set[subprocess.Popen[bytes]] = set()
interrupted: list[tuple[str, int]] = []
ordered_failures: list[tuple[int, str]] = []

def terminate_group(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
    except OSError:
        pass

def run_item(idx: int, item: dict) -> None:
    if abort_event.is_set():
        return
    name = item["name"]
    argv = item["argv"]
    with tempfile.TemporaryFile() as capture:
        proc: subprocess.Popen[bytes] | None = None
        start_error: str | None = None
        with state_lock:
            if abort_event.is_set():
                return
            try:
                proc = subprocess.Popen(
                    argv,
                    cwd=web_dir,
                    env=child_env,
                    stdout=capture,
                    stderr=subprocess.STDOUT,
                    start_new_session=(os.name == "posix"),
                )
                active_procs.add(proc)
            except OSError as exc:
                status = 127
                start_error = f"Unable to start targeted check {name}: {exc}"
        if proc is not None:
            try:
                status = proc.wait()
            finally:
                with state_lock:
                    active_procs.discard(proc)
        capture.seek(0)
        output = capture.read().decode("utf-8", errors="replace")

    with print_lock:
        print(f"== Targeted web check: {name} ==", flush=True)
        if output:
            sys.stdout.write(output)
            if not output.endswith("\n"):
                sys.stdout.write("\n")
            sys.stdout.flush()
        if start_error:
            print(start_error, file=sys.stderr, flush=True)

    if status < 0 or status >= 124:
        with state_lock:
            if not interrupted:
                interrupted.append((name, status))
            abort_event.set()
            running = list(active_procs)
        for proc_item in running:
            terminate_group(proc_item)
        return

    if status != 0:
        with print_lock:
            print(f"!! Targeted web check failed: {name} (exit {status})", flush=True)
        with state_lock:
            ordered_failures.append((idx, name))

if parallel_items:
    with ThreadPoolExecutor(max_workers=min(max_workers, len(parallel_items))) as pool:
        futures = [pool.submit(run_item, idx, item) for idx, item in parallel_items]
        for future in futures:
            future.result()

if interrupted:
    name, status = interrupted[0]
    exit_code = 128 - status if status < 0 else status
    print(f"Targeted check interrupted: {name} (exit {exit_code})", file=sys.stderr)
    raise SystemExit(exit_code)

for idx, item in serial_items:
    name = item["name"]
    print(f"== Targeted web check: {name} ==", flush=True)
    result = subprocess.run(item["argv"], cwd=web_dir, env=child_env, check=False)
    status = result.returncode
    if status < 0 or status >= 124:
        exit_code = 128 - status if status < 0 else status
        print(f"Targeted check interrupted: {name} (exit {exit_code})", file=sys.stderr)
        raise SystemExit(exit_code)
    if status != 0:
        print(f"!! Targeted web check failed: {name} (exit {status})", flush=True)
        ordered_failures.append((idx, name))

if ordered_failures:
    ordered_failures.sort(key=lambda pair: pair[0])
    print(f"Failed targeted web checks ({len(ordered_failures)}):", flush=True)
    for _, name in ordered_failures:
        print(f"  - {name}", flush=True)
    raise SystemExit(1)
PY
  if [ "$parallel_status" -ne 0 ]; then
    exit "$parallel_status"
  fi
fi

if [ "$ran" -eq 0 ]; then
  echo "No focused web contract pack matched the changed files."
fi

if [ "${#failed_checks[@]}" -gt 0 ]; then
  echo "Failed targeted web checks (${#failed_checks[@]}):"
  printf '  - %s\n' "${failed_checks[@]}"
  exit 1
fi
