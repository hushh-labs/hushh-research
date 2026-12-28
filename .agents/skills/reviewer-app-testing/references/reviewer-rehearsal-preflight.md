# Reviewer Rehearsal Preflight

Run before Chromium: resolve the canonical reviewer and prevent unauthorized shared-fixture mutations.

## Required conditions

1. Classify the run as `read_only` or `mutation_authorized`; routine review is read-only.
2. Resolve the canonical reviewer through `reviewer-test-identity.mjs`. For a
   local UAT-backed rehearsal, set `REVIEWER_SECRET_PROJECT=hushh-pda-uat`.
   The preflight reads the approved Secret Manager values into its process only;
   it never writes them to a profile, output, trace, or artifact. When a project
   is explicitly selected, its current pair takes precedence over ignored local
   env files, which may contain a rotated UID. A complete process-level
   `REVIEWER_UID` and `REVIEWER_VAULT_PASSPHRASE` pair remains authoritative
   for an intentionally selected counterpart run.
3. For localhost, run `REVIEWER_SECRET_PROJECT=hushh-pda-uat bash
   scripts/env/reviewer_mode.sh enable`, restart the backend, and prove review
   mode is enabled. This places only the stable reviewer subject in the ignored
   backend overlay. The passphrase remains memory-only. The preflight performs
   this proof and fails with the exact missing condition.
4. In read-only mode, the browser harness blocks unapproved state-changing
   requests. A blocked request is a failure: fix the app's test posture or use
   an isolated mutation fixture with explicit authority.
5. After any local rehearsal, run `bash scripts/env/reviewer_mode.sh disable`
   and restart the backend.
6. A repeated `vault_error` is an identity/wrapper parity failure. Never work
   around it by writing the passphrase to a local env file. Use the reconciliation
   audit below; it can repoint only the canonical UID, only when the existing
   Secret Manager passphrase already authenticates the selected account wrapper.

## Commands

```bash
REVIEWER_SECRET_PROJECT=hushh-pda-uat \
REVIEWER_APP_ORIGIN=http://localhost:3000 \
node .agents/skills/reviewer-app-testing/scripts/reviewer-rehearsal-preflight.mjs

REVIEWER_SECRET_PROJECT=hushh-pda-uat \
REVIEWER_APP_ORIGIN=http://localhost:3000 \
REVIEWER_APP_ROUTES=/,/one/consent \
node .agents/skills/reviewer-app-testing/scripts/verify-reviewer-byok-navigation.mjs

consent-protocol/.venv/bin/python \
  .agents/skills/reviewer-app-testing/scripts/reconcile-reviewer-identity.py \
  --email reviewer@example.com

# Explicit operator authority is required for this recoverable Secret Manager mutation.
consent-protocol/.venv/bin/python \
  .agents/skills/reviewer-app-testing/scripts/reconcile-reviewer-identity.py \
  --email reviewer@example.com \
  --execute \
  --confirm-email reviewer@example.com
```

## Two-account local rehearsal setup

For two-account information-exchange rehearsals on localhost:

1. **Isolated browser contexts:** Launch one headless Chromium instance (`--disable-gpu`) behind `/usr/bin/lockf -k /tmp/hushh-browser-test.lock` (`--workers=1` on macOS) and open two separate `BrowserContext`s via `createReviewerSessionHarness` (one per identity). Never share cookies, storage, or vault keys between accounts.
2. **Backend dual-slot env (memory-only):** Supply both `REVIEWER_UID` + `REVIEWER_VAULT_PASSPHRASE` and `REVIEWER_COUNTERPART_UID` + `REVIEWER_COUNTERPART_VAULT_PASSPHRASE` solely in the backend and runner process environments. Never write passphrases to tracked files, logs, or screenshots, and never commit personal emails or UIDs. `POST /api/app-config/review-mode/session` filters by `requested_uid` first, so identical test passphrases across both slots still mint only the requested subject.
3. **Localhost Dev alignment and proxy order:** Because `consent-protocol/.env` sets `HUSHH_DEPLOY_ENV=dev` and `GET /api/app-config/review-mode` hides review mode when `HUSHH_DEPLOY_ENV` is set, launch the local backend with `HUSHH_DEPLOY_ENV=""` and `APP_REVIEW_MODE=true`. Align `REVIEWER_SECRET_PROJECT` with the checkout's Firebase Admin project (`hushh-pda-dev` for Dev, `hushh-pda-uat` for UAT). Start `cloud-sql-proxy` on `127.0.0.1:6543` (`hushh-pda-dev:us-central1:hushh-dev-pg` for Dev) before booting the backend, and stop frontend and backend before stopping the proxy during teardown.
4. **Ephemeral worktree dependencies:** For Next.js Turbopack in a detached QA worktree, clone `hushh-webapp/node_modules` with APFS copy-on-write (`cp -c -R`) rather than symlinking outside the worktree root. Unlink `.venv` and `.env*` symlinks safely before deleting the worktree.
5. **Minimum two-account assertions:** Prove a visible vault challenge on both accounts, distinct `bootstrapUserId` values, `vaultKeyHash` continuity across in-app navigation, counterpart visibility on `/api/one/connections`, clean `/api/consent/center/summary` reads, zero 5xx/hydration/chunk/plaintext leaks, and clean `leave /one/feed` transitions with zero blocked read-only mutations (watch specifically for stray `POST /api/one/feed/read` writes).

## Failure modes, by symptom

Check these known harness failures before attributing the symptom to the application.

| Symptom | Cause | Fix |
| --- | --- | --- |
| The page sits on `Restoring reviewer session…` and never settles | `expectedUserId` was pinned to a value that disagrees with the reviewer the deployed app actually restores. The bootstrap refuses to settle rather than proceed as the wrong subject. | Let `createReviewerSessionHarness` supply the identity. Never hand-inject `expectedUserId` from a value you resolved yourself. |
| `That passphrase did not match` against a deployed environment | Reviewer wrapper drift: the Secret Manager passphrase no longer authenticates that account's wrapper. `REVIEWER_VAULT_PASSPHRASE` rotates often, so "latest" is not automatically the live one. | Run the reconciliation audit above. Do NOT write a passphrase into an env file, and do NOT re-key a shared fixture without explicit operator authority. |
| The harness never signs in, or asserts against a signed-out shell | Wrong origin variable. These scripts read `REVIEWER_APP_ORIGIN`. `HUSHH_APP_ORIGIN` belongs to the separate `hushh-webapp/scripts/testing/verify-signed-in-routes.mjs` harness. | Set `REVIEWER_APP_ORIGIN`. |
| Review mode looks enabled but the session never mints | The backend was not restarted after `reviewer_mode.sh enable`, so it is still serving the pre-toggle configuration. | Restart the backend, then re-run the preflight. |
| A live run loses the vault mid-flow, or a chat chip such as `Consent approved` is never found | A source edit in the served worktree made Next dev fully reload (dropping the memory-only key); chips render as `data-testid="selection-chip"`, not `data-message-role` bubbles. | Never edit `hushh-webapp/` during a live run; select chips by test id in document order with `[data-message-role]`. |
| A selector that works locally finds nothing on a deployed origin | The rehearsal was hand-rolled with raw Playwright and coupled to one element id (for example `#unlock-passphrase`). | Use the shared harness. It owns unlock, continuity, and navigation; hand-rolled scripts silently drift from it. |
| A synthetic recorded-voice rehearsal produces only a few milliseconds of silence | Check audio-context time against wall time before blaming transcription. A macOS headless Chromium output stream can stall while its context reports `running`. | For the synthetic-microphone rehearsal only, launch Chromium with `--disable-audio-output` alongside the existing fake-input flags, then verify capture duration and nonzero samples. This substitutes Chromium's test output stream; it does not bypass app capture or prove a real microphone. Never store real recordings in evidence. |

Compose `createReviewerSessionHarness` from `.agents/skills/reviewer-app-testing/scripts/reviewer-session-harness.mjs`; do not hand-roll reviewer Playwright.
It owns identity resolution, the visible vault challenge, `vaultKeyHash` continuity, in-app navigation and owner-token reads.

## Evidence standard

Report canonical identity, visible unlock, same-session continuity and separate cold re-unlock.
Health or static checks do not prove browser acceptance. Report the first failed boundary and mutation policy; never expose secrets, tokens, plaintext or screenshots containing them.

## Trusted Devices with an existing pod

The default rehearsal is read-only. For an authorized wake, set both
`REVIEWER_ALLOW_SHARED_MUTATIONS=true` and `REVIEWER_ALLOW_POD_WAKE=true`.
`verify-reviewer-trusted-devices.mjs` admits only same-origin `POST /api/one/pod/wake`.
Fresh bounded contexts refuse new enrollment; existing subjects may be reused.
The server still refuses review-minted device approvals. Headless Settings checks
do not prove normal owner sign-in, pod admission or installation.

## Wallet rehearsal

`verify-reviewer-wallet.mjs` requires explicit
`REVIEWER_ALLOW_SHARED_MUTATIONS=true`: it adds, reveals, and removes audit cards
on the shared reviewer fixture and deletes the conversations it creates. It
proves, in order: the visible vault challenge on cold entry to `/one/wallet`; a
`POST /api/pkm/store-domain` 200 for a valid card; client-side refusal of a
region-locked brand outside its market and of a checksum failure, each with no
network call; on-device reveal and hide; ciphertext-only owner reads of the
domain; the Agent Chat permutations (list returns last4 and never the PAN, add
through the secure widget, reveal by last4 and by nickname renders the widget
while assistant text never carries a secret, an unknown card fails closed
without a widget, a pasted PAN is blocked before any `/api/one/agent-chat`
call); no internal error text leaks; then cold-session re-unlock readback and
cleanup. Non-2xx first-party response bodies are captured in
`tmp/reviewer-wallet-report.json` (mode 0600) so a refusal names its
validator code instead of a bare status. The first run of this rehearsal
caught a real defect: manifest scope handles must be opaque `s_…` values, or
the mutation plan built from them is rejected with 422 on every first write.

### Same-session Memory proof (added 2026-09-02)

The rehearsal's Memory step proves that a domain written on `/one/wallet` is
visible on `/one/pkm` without a manual refresh, and that "Recently learned"
opens `/one/pkm/recent`. It must travel with `reviewer.navigateInApp`: a
`page.goto` is a document load, which drops the memory-only vault key (the
vault challenge renders instead of categories) and resets the in-memory PKM
invalidation epoch, so it would prove nothing about same-session freshness.
The reveal flow retries the prompt once when the model answers in words
without offering the action; a second silent turn is a real failure.

## Read-only guard exemptions

Explicit preparation uses `allowMemoryPreparation: true` for
`POST /api/pkm/memory/proposals` at the exact application origin. Private owners
may add `admitOwnerPodMemoryPreparation` under the signed endpoint/current-lease
[BYOK contract](byok-reviewer-browser-contract.md). Other cross-origin writes,
saves, consent mutations and Chat history remain blocked. Install the guard before
navigation. Submitted text follows the configured provider-processing boundary;
preparation is not on-device-only. Retain counts and sanitized outcome codes only.

The guard exempts `identitytoolkit.googleapis.com` and
`securetoken.googleapis.com` (the reviewer login handshake: custom-token sign-in,
account lookup, token refresh) and the Next dev `__nextjs_original-stack-frames`
endpoint. Authentication is never a fixture mutation; blocking it made every
localhost read-only rehearsal fail at the first boundary.

## Confirm-required actions in Agent Chat

One handles a `confirm_required` action in two phases: it first asks in words
("Reveal your card ending in 4444 on your screen?") and only calls
`run_app_action` after a verbal yes; the browser then stages the confirmation
card for a tap. A rehearsal that sends the request and waits for the widget
will time out. Send the request, let the assistant settle, answer "Yes" once if
no widget appeared, then confirm the staged card (`specialist-directive-confirm`)
and wait for the widget. `verify-reviewer-wallet.mjs` encodes this as
`revealFlow`. Actions that owe no confirmation (`allow_direct`) run on their
own once the parked directive reaches the browser, so `directive_clicks=0` is
the expected evidence for them.

## Consent lifecycle from chat rehearsal

`verify-reviewer-consent-chat.mjs` is a mutation-authorized discovery/send/withdrawal
rehearsal, not full approval or encrypted-readback acceptance. Supply the intended
counterpart's canonical public reference in `REVIEWER_COUNTERPART_PERSON_REF` and
an explicitly selected synthetic field in `REVIEWER_CONSENT_SCOPE_REF`, in process
memory. Never fall back to the first connection or ambiguity candidate.

The rehearsal requires the requester's existing connector configuration; it does
not create a hidden setup request. Connector reads use `REVIEWER_BACKEND_ORIGIN`
(default `http://localhost:8010`). It uses a unique run purpose, one visible
confirmation per mutation, the exact returned bundle ID, and current per-item
states. Failed status reads are failures, not evidence of cancellation. Request
drafts targeting another person or extra fields are blocked before submission.

Reports contain sanitized outcomes and source identity, never assistant excerpts,
response bodies, or decrypted values. Test requests and conversations are retained;
baseline-difference cleanup is prohibited on shared accounts. A passing run still
does not prove approval, exact encrypted readback, restored cards or cold recovery.

### Exact consent readback

For named multi-account journeys, verify that the resolved primary/counterpart
identities match the task's authorized accounts before opening Chromium. A
successful review-mode preflight proves configuration availability, not that the
default primary is the intended person. Use the existing child-process slot
overrides ([explicit human admission](human-reviewer-authentication.md)) and `REVIEWER_AUTH_MODE=custom_token` when local email/password fixtures
belong to a different identity; never suppress the UID mismatch guard.

`verify-reviewer-consent-readback.mjs` composes the same reviewer harness. It
requires `REVIEWER_COUNTERPART_PERSON_REF`, `REVIEWER_EXPECTED_BUNDLE_ID`,
`REVIEWER_EXPECTED_REQUEST_ID`, `REVIEWER_CONSENT_SCOPE_REF`, and
`REVIEWER_EXPECTED_PAYLOAD_JSON` in process memory from the authorized synthetic
journey. Missing bindings stop before browser startup. It never picks an arbitrary
historical grant or treats substring matching as exact readback. The ordinary
JSON view is compared entirely inside the browser, then returned to formatted
view; exact object equality rejects extra siblings. The same binding is checked
after cold re-unlock. No decrypted values or unrelated grant labels are logged.
`REVIEWER_EXPECTED_PAYLOAD_JSON` must describe the rendered domain projection:
Profile unwraps the selected domain before passing it to its JSON view. Do not
include the enclosing domain key or the export envelope's dynamic timestamp in
that expectation. This check does not independently prove the entire encrypted
envelope's authority or absence of information outside the displayed projection;
those remain separate export-integrity and scope-isolation requirements.
This proves the specified retained grant, not fresh submission or Chat restoration.

### Fresh Profile consent loop

`verify-reviewer-consent-profile.mjs` requires mutation authorization, explicit
primary **information owner** and counterpart **requester** UIDs, the owner's
`REVIEWER_PERSON_REF`, `REVIEWER_CONSENT_SCOPE_REF`, and exact synthetic rendered
domain JSON in `REVIEWER_EXPECTED_PAYLOAD_JSON`. Keep these inputs memory-only.
It verifies the owner UID/public-reference binding through the requester's
authorized connection projection before submitting anything. Missing connections
or connector readiness are blockers, not permission to create relationships or
rewrite connector records.

This runner composes the harness's optional `admitMutation` policy. The policy
is installed before navigation in every context and retry; explicit mutation
authorization remains required. Its `bounded_mutation` browser policy suppresses
ambient unlock writes (key publication, delivery/export sweeps, and pending
profile synchronization) while preserving read warming. Explicit UI actions are
still checked by the network admission callback. Normal sessions and unrestricted
mutation-authorized rehearsals keep their existing background behavior.
Only the reviewed request and its bound approval are admitted. Unrelated writes fail
the run. The runner proves a visible vault challenge, fresh pending/granted
request identity, 24-hour approval and grant duration, exact browser-local domain
readback, and separate cold re-unlock. It retains the request/grant and reports
only sanitized outcomes. It does not by itself prove Chat restoration, complete
export isolation, or the full multi-account acceptance matrix.

`REVIEWER_EXPECTED_PAYLOAD_SHA256` may replace the JSON expectation, never accompany it.
Compute it in the owner's browser before submission from the reviewed synthetic projection: sort object keys; preserve array order/types. Hash the
requester's JSON view in-browser for warm/cold comparison. Never derive the expectation
from the received export, accept substrings, or print source values or digests.
