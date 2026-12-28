# Two-account local rehearsal setup

Start with the [reviewer preflight](reviewer-rehearsal-preflight.md). Keep both accounts
read-only unless the exact exchange is authorized. Choose the authorized journey with
`verify-reviewer-consent-profile.mjs`, `verify-reviewer-consent-readback.mjs` or
`verify-reviewer-scope-commerce.mjs`.

1. **Prepare the local backend.** Match the database to the Firebase Admin
   environment. Do not mix Dev and UAT. When using the local Cloud SQL proxy, start
   `cloud-sql-proxy` on `127.0.0.1:6543` before the backend. For a local reviewer overlay only,
   confirm `ENVIRONMENT` is development, local or test, `APP_REVIEW_MODE=true` and
   `HUSHH_DEPLOY_ENV` is empty. Run preflight before opening Chromium. Leave hosted settings intact.
2. **Load your own two accounts.** Each developer uses two test accounts they own and fills these four
   names in their ignored `consent-protocol/.env.local` (mode `0600`):
   `REVIEWER_UID`, `REVIEWER_VAULT_PASSPHRASE`, `REVIEWER_COUNTERPART_UID` and
   `REVIEWER_COUNTERPART_VAULT_PASSPHRASE`. There is no shared pair, and two-account runs never read these
   values from Secret Manager. Use accounts without personal information where you can. Then run:

   ```bash
   REVIEWER_COUNTERPART_REQUIRED=true REVIEWER_APP_ORIGIN=http://localhost:3000 \
   node .agents/skills/reviewer-app-testing/scripts/reviewer-rehearsal-preflight.mjs
   ```

   Expect `accounts=2`. Start the backend from a shell with the same accounts. Do not run
   `reviewer_mode.sh enable` with its default source here, because it replaces your account with the UAT one.
   Set `APP_REVIEW_MODE=true` in the same ignored file, and remove it when you finish.
   Never put identifiers, emails, passphrases or vault hashes in committed files, screenshots, logs, pull
   requests or chat. On the dark stage, which uses Production accounts, the account owner signs in and
   unlocks by hand.
3. **Separate sessions.** Hold the shared browser lock (`/tmp/hushh-browser-test.lock`) and use one
   headless Chromium instance with `--disable-gpu` and `--workers=1`. Create two isolated
   `BrowserContext` instances, each with its own `createReviewerSessionHarness`. Never share cookies,
   storage or keys. Send the intended `requested_uid` to the review session endpoint. Stop unless
   each `bootstrapUserId` matches its requested account and the two subjects are distinct.
4. **Check both journeys.** Require a visible vault challenge and `vaultKeyHash` continuity across
   navigation for each account. Verify counterpart visibility on `/api/one/connections` and a
   clean `/api/consent/center/summary` read. Fail on API 5xx, hydration or chunk errors, plaintext
   exposure or blocked mutations, including an unexpected `POST /api/one/feed/read` on leaving Feed.
5. **Manage worktree dependencies.** For an authorized Turbopack rehearsal that requires dependencies
   inside a detached worktree, an APFS copy-on-write clone (`cp -c -R`) can keep the web app's
   installed dependencies within its root. Stop the frontend and backend before stopping the proxy.
   Unlink only verified task-owned dependency and environment links before removing the worktree.
