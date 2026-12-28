# Two-account local rehearsal setup

Start with the [reviewer preflight](reviewer-rehearsal-preflight.md). Keep both accounts
read-only unless the exact exchange is authorized. Choose the authorized journey with
`verify-reviewer-consent-profile.mjs`, `verify-reviewer-consent-readback.mjs` or
`verify-reviewer-scope-commerce.mjs`.

1. **Prepare the local backend.** Match `REVIEWER_SECRET_PROJECT` and the database to the Firebase
   Admin environment. Do not mix Dev and UAT. When using the local Cloud SQL proxy, start
   `cloud-sql-proxy` on `127.0.0.1:6543` before the backend. For a local reviewer overlay only,
   confirm `ENVIRONMENT` is development, local or test, `APP_REVIEW_MODE=true` and
   `HUSHH_DEPLOY_ENV` is empty. Run preflight before opening Chromium. Leave hosted settings intact.
2. **Isolate credentials.** Supply `REVIEWER_UID` and `REVIEWER_VAULT_PASSPHRASE` for the primary
   account and `REVIEWER_COUNTERPART_UID` and `REVIEWER_COUNTERPART_VAULT_PASSPHRASE` for the
   counterpart through the authorized process environments only. Keep identifiers, emails,
   passphrases and vault hashes out of files, screenshots and logs.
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
