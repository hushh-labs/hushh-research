# Test Surface Identity

Automation reads which account each test surface is signed into from the
environment and never stops to ask the developer for a user or passphrase.
`resolveTestSurfaceIdentity({ surface, envFiles })` in
`hushh-webapp/scripts/testing/reviewer-test-identity.mjs` reads process env
first, then the same ignored env files as the reviewer resolver
(`defaultReviewerIdentityEnvFiles`).

| Key (`<NAME>` is `IPHONE`, `SIMULATOR`, `ANDROID` or `BROWSER`) | Meaning |
| --- | --- |
| `HUSHH_TEST_SURFACE_<NAME>_UID` | Firebase UID signed in on that surface |
| `HUSHH_TEST_SURFACE_<NAME>_VAULT_PASSPHRASE` | Vault passphrase for that UID |
| `HUSHH_TEST_SURFACE_<NAME>_ENV` | Optional `dev`, `uat` or `prod` backend the surface uses |
| `HUSHH_TEST_SURFACE_<NAME>_DEVICE` | Optional iOS UDID or adb serial |
| `HUSHH_TEST_SURFACE_<NAME>_ORIGIN` | Optional exact origin, such as `http://localhost:3000`; keep the same port so the signed-in session survives |

Resolution order:

1. The surface's own `_UID` and `_VAULT_PASSPHRASE`.
2. Without a surface `_UID`, the canonical reviewer pair (`REVIEWER_UID`,
   `REVIEWER_VAULT_PASSPHRASE`, then its deprecated aliases). The result sets
   `fallbackToReviewer: true`. `_ENV`, `_DEVICE` and `_ORIGIN` still apply.
3. A surface passphrase is never paired with another account. A passphrase
   without its UID, a UID without its passphrase, an unknown surface, or a
   malformed UID, environment, device or origin fails closed. Placeholder
   values (`replace_with_...`) count as absent.

Export a surface into a private shell with
`eval "$(node scripts/testing/export-reviewer-test-env.mjs --surface iphone)"`
from `hushh-webapp/`. It writes the pair under the names the UI tests already
read (`HUSHH_UI_TEST_REVIEWER_UID`, `HUSHH_UI_TEST_REVIEWER_VAULT_PASSPHRASE`
and the `REVIEWER_*` names), plus `HUSHH_UI_TEST_SURFACE`,
`HUSHH_UI_TEST_SURFACE_ENV`, `HUSHH_UI_TEST_SURFACE_DEVICE` and
`HUSHH_UI_TEST_SURFACE_ORIGIN`. Without `--surface` the output is unchanged.

The `HUSHH_TEST_SURFACE_` prefix keeps the input map separate from the
`REVIEWER_*` pairs, so a surface key is never mistaken for a reviewer alias,
and the `_UID` and `_VAULT_PASSPHRASE` suffixes mirror the canonical pair.
Values travel only through process env. Never print, log, commit, screenshot
or paste them into a prompt. Treat the UID as private too. Keep test accounts in
the private file below.

## Add your own two test accounts

Use two distinct accounts you own. Never share a pair or put values in cloud
secrets, chat, commits or screenshots. A person must open dark staging and
Production manually. Never use this file to unlock either.

1. From the repository root, run `bash scripts/env/bootstrap.sh --test-accounts`.
   It creates `~/.config/hushh/operator-test-surfaces.env` with mode `600`
   and refuses to overwrite an existing file.
2. In that private file, fill in `REVIEWER_UID` and `REVIEWER_VAULT_PASSPHRASE`
   for account A, then `REVIEWER_COUNTERPART_UID` and
   `REVIEWER_COUNTERPART_VAULT_PASSPHRASE` for account B. Leave the optional
   `HUSHH_OPERATOR_COUNTERPART_*` and `HUSHH_TEST_SURFACE_*` overrides blank
   unless you need them.
3. Run `bash scripts/env/doctor.sh local` (add `--json` for JSON). Under
   **Test accounts**, check that both accounts are set and distinct. A surface
   without an override uses account A. Missing accounts never block doctor.
