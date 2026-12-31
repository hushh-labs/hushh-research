# Puppy by hussh Desktop Shell (`hushh-webapp/desktop`)

Cross-platform native desktop shell (`.dmg`, `.exe`, `.AppImage`/`.deb`) for **Puppy by hussh** (tracking EPIC `#12448`).

## Architecture Invariants (Phase 0 Foundation)

1. **Zero UI Fork:** Packages `hushh-webapp`'s dedicated static desktop build (`npm run desktop:build`) rather than maintaining a separate frontend codebase.
2. **Hardened Electron Security Boundary:**
   - Renderer runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, and strict Content Security Policy.
   - Electron's global `RunAsNode` fuse stays disabled in production builds.
   - Every `DesktopBridge` IPC handler validates sender origin, main-frame membership, and active owner binding.
   - External navigation inside the privileged window is denied; OAuth (`https://id.hussh.ai`) runs exclusively in the OS system browser via S256 PKCE.
3. **App-Owned TypeScript Supervisor + Native `llama-server`:**
   - Reuses audited TypeScript BYOK vault, SSE, A2UI v1.0, and `puppy_envelope` v1 contracts inside an isolated supervisor process.
   - Supervises a separate checksum-pinned MIT `llama-server` (`llama.cpp` router mode) strictly on `127.0.0.1` ephemeral port with per-launch bearer token and `--models-max 1` initially.
   - Refuses Linux plaintext keyring backends (`basic_text`, `unknown`, `locked`) fail-closed.
4. **Phased Roadmap:**
   - **Phase 0 (This Scaffold):** Security policy, `DesktopBridge`, `LocalInferenceEngine`, Ed25519-signed model manifest verifier, cross-language `puppy_envelope` v1 golden vector verification, and Marketplace auto-rotation guard.
   - **Phase 1:** Unsigned internal dev/UAT shells (`.dmg`, `.exe`, `.AppImage`/`.deb`), embedded `llama-server`, curated R2/HF model downloader, and zero-login offline Local `One` Core runtime.
   - **Phase 2:** Optional `id.hussh.ai` cloud upgrade, previewed zero-loss local-to-cloud migration, OS background relay (`launchd` / Task Scheduler / `systemd --user`), and retirement of Hermes pairing/relay and LM Studio.
   - **Phase 3:** Pluggable native Apple Silicon MLX backend (Swift/MIT, zero Python) and opt-in local machine control behind a separate local-owner PCHP consent grant (default OFF).
   - **Phase 4:** Signed and notarized public installers with rollback-protected auto-updates.

## Run it

```bash
cd hushh-webapp && npm run desktop:build   # One's pages, in out/. Needs the NEXT_PUBLIC_FIREBASE_* values
cd desktop && npm ci && npm start
```

`npm run check` checks types and runs the unit tests. `npm run test:window` opens the real app. `npm run dist` makes an unsigned installer for this system.

## Where things are

```
lib/desktop/          shared by the app and One's pages: contracts, and calls.ts with every call between them
desktop/src/main/     the app's own process
  index.ts            starts the app, and lists its parts
  desktop.ts          `Desktop`, the one object every part gets
  pages.ts            serves One's packaged pages at hussh-app://one.local, with the security policy
  window-rules.ts     links, permissions, and bringing back a crashed or frozen page
  window-place.ts     remembers where the window was
  context-menu.ts     the right-click menu
  security-policy.mjs the security rules, without Electron
  models/             hardware check, model download and the model server
  vault/              the key store and encrypted storage
  agent/              One's own work without the internet: files, tools and cards
desktop/src/preload/  what One's pages can see of the app
```

## Add a call

1. Its name and type, in `DesktopCalls` in `lib/desktop/calls.ts`.
2. The answer, with `desktop.answer("models:list", ...)` in the part's own folder. Arguments arrive as `unknown`, because a page can send anything.
3. One line in `src/preload/one.ts`, and its type in `DesktopBridge` in `lib/desktop/runtime.ts`.

For news without a question, such as progress, use `DesktopEvents` and `desktop.tell`. Stop what you started in `desktop.onQuit`.
