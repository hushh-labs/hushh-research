# Puppy by hussh Desktop Shell (`hushh-webapp/desktop`)

Cross-platform native desktop shell (`.dmg`, `.exe`, `.AppImage`/`.deb`) for **Puppy by hussh** (tracking EPIC `#12448`).

## Architecture Invariants

1. **Zero UI Fork:** Packages `hushh-webapp`'s dedicated static desktop build (`npm run desktop:build`) rather than maintaining a separate frontend codebase.
2. **Hardened Electron Security Boundary:**
   - Renderer runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, and strict Content Security Policy.
   - Electron's global `RunAsNode` fuse stays disabled in production builds.
   - Every `DesktopBridge` IPC handler validates sender origin, main-frame membership, and active owner binding.
   - External navigation inside the privileged window is denied; OAuth (`https://id.hussh.ai`) runs exclusively in the OS system browser via S256 PKCE.
3. **App-Owned TypeScript Supervisor + Native `llama-server`:**
   - Reuses audited TypeScript BYOK vault, SSE, A2UI v1.0, and `puppy_envelope` v1 contracts inside an isolated supervisor process.
   - Supervises a separate checksum-pinned MIT `llama-server` (`llama.cpp`, one model at a time) strictly on `127.0.0.1` ephemeral port with per-launch bearer token. It ends with the app, even when the app is killed.
   - Refuses Linux plaintext keyring backends (`basic_text`, `unknown`, `locked`) fail-closed.
4. **Phased Roadmap:**
   - **Phase 0 (done):** Security policy, `DesktopBridge`, `LocalInferenceEngine`, model manifest verifier, `puppy_envelope` vectors, and the Marketplace key guard.
   - **Phase 1 (this app):** One without an account on Mac, Windows and Linux: window, `llama-server`, model download, encrypted vault, and offline chat, files, tasks and memory. Unsigned builds. Still open: tests shared with the Python `text_runtime`, a second download source, and a model list signed with Hussh's own key.
   - **Phase 2:** Optional `id.hussh.ai` cloud upgrade, previewed zero-loss local-to-cloud migration, OS background relay (`launchd` / Task Scheduler / `systemd --user`), and retirement of Hermes pairing/relay and LM Studio.
   - **Phase 3:** Pluggable native Apple Silicon MLX backend (Swift/MIT, zero Python) and opt-in local machine control behind a separate local-owner PCHP consent grant (default OFF).
   - **Phase 4 (built, needs accounts and hosting):** Signed and notarized public installers with rollback-protected auto-updates.

## Run it

```bash
cd hushh-webapp && npm run desktop:build   # One's pages, in out/. Needs the NEXT_PUBLIC_FIREBASE_* values
cd desktop && npm ci
npm run engine                             # llama-server, once
npm start
```

`NEXT_PUBLIC_APP_URL` names the One website for signing in and for requests, `https://dev.one.hussh.ai` by default. Set the same one for the pages and for the app.

`npm run check` checks types and runs the unit tests. `npm run test:window` opens the real app, for the window, the vault and signing in. `npm run e2e` uses the app like a person does and measures it, by area: see [e2e/README.md](e2e/README.md). `npm run dist` makes an unsigned installer for this system.

## Where things are

```
lib/desktop/          shared by the app and One's pages: contracts, and calls.ts with every call between them
desktop/src/main/     the app's own process
  index.ts            starts the app, and lists its parts
  desktop.ts          `Desktop`, the one object every part gets
  pages.ts            serves One's packaged pages at hussh-app://one.local, with the security policy
  window-rules.ts     links, and bringing back a crashed or frozen page
  permissions.ts      what One's own page may use, such as your location
  consent.ts          asks the person, and remembers a yes or no
  window-place.ts     remembers where the window was
  context-menu.ts     the right-click menu
  security-policy.mjs the security rules, without Electron
  profile/            who uses One here without an account
  account/            signing in, One's servers, and answers from the browser
  models/             hardware check, model download and the model server
  vault/              the key store and encrypted storage
  agent/              One's own work without the internet: tools, cards, files and folders, the Feed and backups
  bank/               Plaid, in a window of its own that can't reach One or its sign-in
  location/           where the person is: the Mac's own service, or Chromium's on Windows
  voice/              the listening model, and turning speech into text
  notifications/      One's messages and calls, also while the window is hidden
  release/            updates, and the Help menu
desktop/src/preload/  what One's pages can see of the app
```

## Add a call

1. Its name and type, in `DesktopCalls` in `lib/desktop/calls.ts`.
2. The answer, with `desktop.answer("models:list", ...)` in the part's own folder. Arguments arrive as `unknown`, because a page can send anything.
3. One line in `src/preload/one.ts`, and its type in `DesktopBridge` in `lib/desktop/runtime.ts`.

For news without a question, such as progress, use `DesktopEvents` and `desktop.tell`. Stop what you started in `desktop.onQuit`.

## One account

Without an account, nothing about the person leaves this computer: `/api` answers 404 and other sites are blocked. A public build still looks for updates, without an identifier. `useAuth()` alone says who is signed in, and the page reports it with `account.report`.

- **Signing in** (`account.ts`, `ask-browser.ts`): the system browser opens `/desktop/sign-in` on One's website. A person who is already signed in there only authorizes the computer. The browser gives a one-time code to a port on this computer, and the app trades it for a session. The server needs `DESKTOP_SIGN_IN_ENABLED=true`.
- **One's servers** (`cloud.ts`): `/api` goes to One's website as it streams, without cookies. The person's private agent is reached directly.
- **Google and other providers** (`returns.ts`, `waiting-popup.ts`): their page opens in the system browser. It returns to One's website as on the web, and `proxy.ts` hands the answer back to the popup that waits in the app. A provider whose address doesn't carry its own return calls `expectPopupReturn` or `leaveForProvider` first. Use `oneWebOrigin()` instead of `window.location.origin` for an address that a server or a provider sees.
- **Not there yet:** a new account's phone check and Google Drive's file picker need the browser.
- **Health numbers** (`lib/desktop/health.ts`): while someone is signed in, One's page sends One's own server how long the engine, the first word, a model download and an update took, each as a result and a time range. Nothing goes to Google, and nothing is sent without an account.

## The vault's entries

Everything is one sealed entry in `one.db`, with a kind and a parent. Removing an entry removes what belongs to it.

- **Files** (`agent/library.ts`): an `item` is a file or a folder. Its `content` is kept in parts, and its `words` are what One and the search read. Pictures sent in a chat are entries of their own, so the chat stays quick to open.
- **Backups** (`agent/backup.ts`, `vault/store.ts`): a backup is a sealed copy that opens with the password or recovery key of that day. The app's own process asks for the file, so a page never names one. Restoring sets the old vault aside as `one-before-<time>.db` and never deletes it.
- **The Feed** (`agent/feed.ts`): once a day, when nobody waits, the model writes a few ideas from memory. Lines about health, money and similar things are left out before it reads them.

## Local models

`src/main/models/` runs in two processes. The main process owns the hardware check, the list and the download (`index.ts`). The agent's process answers with `createLocalEngine(modelFolders())` (`engine.ts`), which reads the person's choice from disk before each request. Nothing here ever asks a cloud model.

- **Which models:** `models/list.json`, best first. To add one, add an entry, nothing else. `minVramBytes` and `minRamBytes` say what it needs on the graphics card or without one, `activeBytes` what it reads for each token if that isn't all of it, `extraFiles` its other files.
- **Tested or not:** `node scripts/test-model.mjs model.gguf` runs a model through One's real tools, and its result goes in `harness`. It needs 90 of 100. An entry with `suiteVersion` "none" is untested. People can choose it, but it is never recommended. One that failed is left out. `choose.ts` picks the recommendation from memory, disk and expected speed, and `tests/models.test.mjs` holds it against typical computers.
- **Signing:** after a change, run `node scripts/sign-test-list.mjs`. That list is for test builds: a release needs one signed with Hussh's own key.
- **Which engine:** the llama.cpp build and its checksums in `scripts/get-engine.mjs`. To update it, change both and run `npm run check` and a real chat. There is none for Macs with an Intel chip. On Linux it needs `libgomp1`, and `libvulkan1` for the graphics card: the .deb asks for both, the AppImage expects them on the computer.

## Web search

Off until the person picks a service in "Search and voice". The model gets the `web_search` tool only then, and only the search words leave the computer, never the chat. The choice and the keys are in the vault. To add a service, add it to `SERVICES` in `src/main/agent/web-search.ts` and to the sheet.

## Voice

`llama-server` turns speech into text with its own small model, on the processor, and only while someone talks. `lib/desktop/speech-turns.ts` finds the end of a sentence, and `lib/desktop/read-aloud.ts` reads the answer with one of the computer's own voices. Sound is never written to disk or sent.

## Notifications and calls

Web push does not work in Electron. The app registers as platform `desktop` and reads its inbox at `/api/notifications/desktop/inbox` with a credential the page never sees. The server can name a signal address, `DESKTOP_SIGNAL_DATABASE_URL`, that says "look now" without any content. Without one the app looks about every 10 seconds. One's page gets each message first, and a banner or the ring window appears when the page isn't in front. `tests/calls.e2e.mjs` rings the real app from a stand-in server.

## Updates

Only a public build (`ONE_RELEASE=1`) has an update key. Any other build contacts nobody. It looks a minute after the start and then every six hours, and "Check for Updates" in the Help menu looks at once.

- **What is trusted:** `https://one.hussh.ai/desktop/releases/<platform>-<arch>.json` holds a version, size, SHA-512, end date and lowest allowed version, signed with our own Ed25519 key. `signedProvider` in `release/update.ts` gives electron-updater only what that feed says, so its `latest.yml` is never asked for. electron-updater then refuses a file with another hash, also one put together from changed parts. The system's own signature check comes on top.
- **No rollback:** the app remembers the highest version it has seen, twice, in `update-floor` and `update-floor-copy`. Without a readable copy it starts again from the installed version.
- **When it installs:** when the person quits, after the agent and the model servers have ended. Windows checks the waiting file's hash and end date once more right before it runs. A Mac unpacks the file and checks Apple's signature when it arrives, and swaps the app after it ends.
- **Linux:** installing a .deb needs the person's password. One says that there is an update, checks the download and shows it in the Downloads folder.
- **Signing:** a public build refuses to package for a Mac or Windows without the settings that `SIGNING` in `scripts/release.mjs` names. Team builds stay unsigned and need none of them.
- **Making a feed:** `node scripts/update-feed.mjs` after `npm run dist` writes `dist/<platform>-<arch>.payload`. Sign it with the offline key (`openssl pkeyutl -sign -rawin -inkey key.pem -in file.payload -out file.sig`) and run the script again with the signature. Upload the feed, the installer and its `.blockmap`, and keep older `.blockmap` files: they say which parts changed. A feed ends after 30 days, so sign it again before that, also without a new version.
- **Building a release:** start the "Ship desktop" workflow on `main` with the commit to build. It builds and signs the three apps and publishes nothing. Its artifacts last 7 days and hold the payloads, plus the apps in a file that only the owner of the `ONE_RELEASE_CERTIFICATE` key can open, because anyone can download artifacts of a public repository: `openssl cms -decrypt -binary -inform DER -in one-mac.tar.cms -inkey key.pem -recip certificate.pem | tar -xf -`. Unpack into `dist/` on the system the app is for, and make the feed there.
