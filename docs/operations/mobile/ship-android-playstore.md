# Ship Android to Google Play

[Mobile](README.md)

Release authority, exact-SHA proof, branch restoration, and terminal monitoring follow the
[canonical Admin release SOP](../../../.agents/skills/repo-operations/references/admin-release-sop.md).
This guide adds Android Play Store-specific build and verification detail only.

## Visual Context

Canonical visual owner: [Mobile Guide](../../development/guides/mobile.md).

## What this is

One manual dispatch cuts a Hussh One Android App Bundle (`.aab`) from an explicitly selected green
`main` SHA, builds the Capacitor app against the selected **backend target** (`stage_dark` Dark
Production by default, `uat`, or `production`) and its matching Firebase authority, signs it with
the **existing Android Release Upload Keystore**, and uploads it directly to the **Google Play
internal testing track** by default. Live `production` track uploads are blocked unless
`backend_target=production`; selecting `production` track on `stage_dark` or `uat` is supported
only for a dry run.

- **Workflow:** `.github/workflows/ship-android-playstore-v1.yml` (`workflow_dispatch`).
- **CLI Dispatcher:** `node scripts/release/dispatch-android-playstore.mjs` (or `npm run android:release:playstore`).
- **Runner:** GitHub-hosted `ubuntu-latest`.
- **Target:** package `com.hussh.app` (Android only; iOS remains `com.hushh.app`), selected backend target (`stage_dark`, `uat`, or `production`), and selected Google Play track.
- **Secret custody:** for `stage_dark` and `production`, routing, backend provenance, Maps keys, and native Firebase (`ANDROID_GOOGLE_SERVICES_JSON_B64`) are read from `hushh-pda` under production workload identity. Signing keystore, Google Play service account, UAT routing (`backend_target=uat`), and private AAB retention live in `hushh-pda-uat`. The native `google-services.json` is cross-checked against the web Firebase project and sender under the same Android env overlay used by Capacitor.
- **Cadence:** operator-initiated when a release is warranted. There is no cron trigger; `stage_dark` + `internal` is the default. Live `production` track uploads require `backend_target=production`.

This is the Android equivalent of `.github/workflows/release-ios-appstore.yml` (`stage_dark`,
`uat`, and `production` targets). In-place upgrades that cross environment boundaries (for example
`hushh-pda-uat` to `hushh-pda`) are cleared automatically at launch by
`AndroidRuntimeEnvironmentGuard`, while `stage_dark` and `production` share the `hushh-pda`
production boundary so upgrades preserve user sessions.
The job runs in the `production` GitHub environment with `deployment: false` so it can read
production workload identity without polluting hosted deployment history, while inheriting the
repo-level UAT signing identity (`GCP_SA_KEY_UAT`); dispatch authority stays on the stricter
`production.manual_dispatch_users` list for all targets and tracks.

## Version Cadence & Monotonic versionCode

1. **Monotonic Version Code:** Google Play Console requires every uploaded `.aab` to have a `versionCode` strictly greater than any previously uploaded build.
2. **Automated Version Resolution:** The resolver `scripts/ci/resolve-android-build-number.py` queries Google Play's current bundles, APKs, and every active track release, finds the highest existing `versionCode`, and increments it automatically (`max(play_latest, gradle_current) + 1`). Both dry runs and live releases require that query; authorization/package lookup failures stop the run instead of pretending Play has no history.
3. **Marketing VersionName:** Set `versionName "1.x.y"` in `hushh-webapp/android/app/build.gradle` to match the current marketing release.

## How it works (what the workflow runs)

```bash
cd hushh-webapp
npm ci
node ./scripts/native/with-android-native-env.mjs node ./scripts/native/sync-native-firebase-configs.mjs --platform android
# UAT env is supplied by the workflow; the Android wrapper isolates the export.
node ./scripts/native/with-android-native-env.mjs ... next build
node ./scripts/native/with-android-native-env.mjs ... cap sync android
cd android && ./gradlew bundleRelease
```

Before compilation, the workflow verifies that every generated Capacitor plugin backend URL and
the bundled native runtime contract point to the selected backend target (matching host class,
`app_env=production` for `stage_dark`/`production` or `app_env=uat` for `uat`, and valid
attestation). After compilation, it runs
`jarsigner` verification and refuses to retain or upload a missing/unsigned AAB.

Signing reads from `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` supplied by Secret Manager / GitHub secrets.
The signed AAB is retained for 14 live days in the dedicated `hushh-native-uat`
project's private `hushh-native-uat-artifacts` bucket after bucket-policy and upload-integrity
checks. GitHub Actions keeps only a redacted receipt, not the AAB. The bucket
has a separate 7-day private soft-delete recovery window after lifecycle
deletion. The project-attached deny policy blocks inherited organization-level
object reads and developer-group mutations; the workflow checks it before and
after upload. A dry run does not upload to Google Play.

## Release gates

Every run must prove all of the following before a live upload:

1. The workflow was manually dispatched from `main` by an authorized production actor.
2. The selected full SHA is on `main` and has a successful `Main Post-Merge Smoke Gate`.
3. The serving backend revision for the selected `backend_target` matches the exact release SHA:
   - `stage_dark`: `consent-protocol` `stage` tag revision in `hushh-pda` matches the release SHA or git tree and `https://stage.api.hussh.ai/health` returns HTTP 200 across 3 probes.
   - `uat`: `verify-cloudrun-revision-provenance.py --expected-env uat --expected-source deploy-uat`.
   - `production`: `verify-cloudrun-revision-provenance.py --expected-env production --expected-source deploy-production`.
4. Target routing is HTTPS and matches the selected lane; cross-environment, localhost, or emulator
   URLs are refused before the web build starts.
5. The native `google-services.json` project and sender match the selected web Firebase identity and contain `com.hussh.app`.
6. Play is reachable with the existing release service account and supplies the authoritative version floor.
7. The generated runtime contract, Capacitor plugin routes, release signing, and AAB signature all verify.

Play Console policy declarations, production availability, store listing, Information safety answers, and
any Console-side blocking warnings remain human-owned preconditions. A green dry run does not prove
those Console forms are complete.

## One-time setup (secret-touching; the operator does this)

All signing + Google Play Developer API material lives in **GCP Secret Manager**, project **`hushh-pda-uat`** (or GitHub secrets).

### 1. Android Release Upload Keystore (.jks)

Generate or locate the release upload keystore for `com.hussh.app` (the same keystore/alias is reused across the package rename; a keystore is not tied to a package name):

```bash
# Generate upload keystore if not already created:
keytool -genkeypair -v -keystore release-upload-key.jks -alias hushh-upload-key \
  -keyalg RSA -keysize 2048 -validity 10000

# Base64 encode and upload to GCP Secret Manager:
base64 -i release-upload-key.jks \
  | gcloud secrets create ANDROID_RELEASE_KEYSTORE_B64 --data-file=- --project=hushh-pda-uat
printf '%s' '<keystore_password>' \
  | gcloud secrets create ANDROID_KEYSTORE_PASSWORD --data-file=- --project=hushh-pda-uat
printf '%s' 'hushh-upload-key' \
  | gcloud secrets create ANDROID_KEY_ALIAS --data-file=- --project=hushh-pda-uat
printf '%s' '<key_password>' \
  | gcloud secrets create ANDROID_KEY_PASSWORD --data-file=- --project=hushh-pda-uat
```

### 2. Google Play Developer API Service Account

1. Open [Google Cloud Console](https://console.cloud.google.com/) $\rightarrow$ IAM & Admin $\rightarrow$ Service Accounts.
2. Create service account `play-store-releaser@hushh-pda-uat.iam.gserviceaccount.com`.
3. Open [Google Play Console](https://play.google.com/console) $\rightarrow$ **Users and Permissions** $\rightarrow$ **Invite new user** $\rightarrow$ add service account email with **Release manager** permissions.
4. Download service account JSON key, base64-encode it, and upload to Secret Manager:

```bash
base64 -i service-account-key.json \
  | gcloud secrets create GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_B64 --data-file=- --project=hushh-pda-uat
```

## Running a release

### Option A: One-click CLI Dispatcher

```bash
npm run android:release:playstore -- --dry-run                                                        # query Play + build/sign/verify stage_dark; no upload
npm run android:release:playstore                                                                     # live upload of stage_dark to internal testers
npm run android:release:playstore -- --backend stage_dark --track internal --changes-not-sent-for-review  # commit internal track edit while Play Console declarations are pending
npm run android:release:playstore -- --backend stage_dark --track internalsharing                     # publish signed Play Internal App Sharing install link
npm run android:release:playstore -- --backend uat --track internal                                   # live upload of UAT to internal testers
npm run android:release:playstore -- --backend uat --track internal --release-status draft            # stage an internal draft bundle to unlock Play Console permission declarations
```

The dispatcher refreshes `origin/main`, shows the exact SHA/environment/package/track, and requires
typing `dry run` or `release internal` for the selected permitted mode. Live confirmation cannot be bypassed with a non-interactive
flag. It watches and verifies the exact run ID returned by GitHub.

### Option B: GitHub Actions UI

1. Open repository on GitHub $\rightarrow$ **Actions** $\rightarrow$ **Ship Android to Google Play Store**.
2. Select **backend_target** (`stage_dark`, `uat`, or `production`) and **track** (`internal`, `internalsharing`, or `production`), first run with **dry_run** enabled, and inspect every gate.
3. For a live Dark Production internal release, select **backend_target=stage_dark**, **track=internal** (or **release_status=draft** on non-production tracks when staging a bundle with newly declared permissions so Play Console unlocks App Content declaration forms, and **changes_not_sent_for_review=true** when Managed Publishing or review staging requires it), or **track=internalsharing** for a direct Google Play Internal App Sharing install link, and pass the exact green SHA with **dry_run** disabled. Live `production` track uploads are blocked unless **backend_target=production** and **release_status=completed**.

## Contacts: the Information safety declaration, and the April 2026 policy

`READ_CONTACTS` is declared in `hushh-webapp/android/app/src/main/AndroidManifest.xml`
and read by the first-party `HushhContacts` plugin, so this app is in scope for
Google Play's **Contact Permissions policy**, announced 15 April 2026. Nothing in
this repo covered it before, and the declaration is a human, one-time Play Console
action that cannot be automated.

### What the policy requires

Apps targeting **Android 17+ (API 37+)** may request `READ_CONTACTS` only when
*"the Android Contact Picker is not sufficient for your app to provide core
functionality."* It is now a **restricted permission**, gated on a declaration.

**Our use case is on the approved list.** Google names *"friend matching with
server-side processing"* explicitly, and that is exactly what contact sync does:
the device normalizes each number to E.164 and hashes it, the server matches the
digests against the user directory, and the match feeds the One Location People
list and Connect. Read the declaration from that sentence, not from "we sync
contacts".

What does **not** justify it: inviting or referring. That must use the system
picker. Our invite path is picker-driven for exactly this reason: the share
offered after a scan carries no contact information, only the sender's referral link.

### Timeline

| When | What |
|---|---|
| 15 April 2026 | Policy announced |
| **September 2026** | Play Console prompts developers to submit declarations |
| **January 2027** | Mandatory compliance; non-compliant apps are subject to removal |

### The Information safety form must match the code

A mismatch between the declared behaviour and the actual behaviour is a primary
removal trigger, so declare what is true:

- **Collected:** phone numbers, in the form of **unsalted SHA-256 digests plus
  the last four digits**, transmitted to `POST /api/marketplace/contacts/match`.
  Raw phone numbers and contact names **never leave the device** (see
  `hushh-webapp/lib/marketplace/contact-matching.ts`).
- **Stored:** nothing. `RIAIAMService.match_marketplace_contacts` performs zero
  writes; the request body is consumed in memory and discarded, so a contact who
  is not a Hussh user leaves no trace on any server.
- **Shared with third parties:** no.
- **Purpose:** app functionality (finding people you already know).
- **Optional:** yes. The flow works fully for someone who grants nothing, and the
  onboarding step removes itself when contacts are unavailable.

### Prominent disclosure

Play requires an in-app disclosure **before** the permission prompt, inside the
app rather than only in the listing, and not buried in a menu. Two layers
satisfy it:

1. The One Location onboarding contacts screen renders the privacy line
   (`CONTACTS_PRIVACY_DISCLOSURE`) *above* the button that triggers the OS
   prompt, and the prompt fires on tap rather than on mount.
2. On Android, `HushhContactsPlugin` shows the same statement in a dialog
   (`contacts_disclosure_message`) before every `READ_CONTACTS` request, so the
   People tab, Connect, and voice paths are covered too. It is skipped only when
   the permission is already granted (Capacitor's cached DENIED state can go
   stale after a Settings revoke, so it is not trusted to mean "no prompt").

> Phone numbers are standardized on your device and turned into one-way codes.
> Only those codes and the last four digits are checked for matches. One never
> stores your contacts' names or numbers, and nobody is contacted for you.

Anyone moving that line below the button, making the prompt fire on screen
entry, or requesting `READ_CONTACTS` outside the plugin's disclosure gate breaks
the disclosure requirement. `__tests__/app/delete-account-page.test.tsx` pins
the copy parity and the gate.

## Privacy policy and terms URLs

Use `https://one.hushh.ai/privacy` for the Play privacy policy URL and
`https://one.hushh.ai/terms` for terms. Both are public, static pages rendered
from `hushh-webapp/lib/legal/legal-documents.ts`, the same text the sign-in
sheet shows, and `__tests__/app/legal-pages.test.tsx` pins that they stay public
and linked. Keep the Information safety answers consistent with that text.

## Account deletion (Information safety "Delete account URL")

Use `https://one.hushh.ai/delete-account`. The page is public and static: it
gives the in-app steps (Profile → Delete account) and a request path by email to
`support@hushh.ai` that is acted on only after the requester proves ownership
from the email or phone already on the account. It never deletes anything
itself. Support must own that verification step before this URL is submitted.

### iOS counterpart

`PrivacyInfo.xcprivacy` currently declares `PhoneNumber` and `Name` but **not**
`NSPrivacyCollectedDataTypeContacts`. Whether hashes-only egress counts as
"collecting contacts" is the open question; either add the entry or record the
written decision. `release-ios-appstore.md` already lists the privacy-manifest
reconciliation as publish blocker #1, and this is part of it.
