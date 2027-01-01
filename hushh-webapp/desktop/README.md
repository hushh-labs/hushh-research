# Puppy by hussh Desktop Shell (`hushh-webapp/desktop`)

Cross-platform native desktop shell (`.dmg`, `.exe`, `.AppImage`/`.deb`) for **Puppy by hussh** (tracking EPIC `#12448`).

## Architecture Invariants (Phase 0 Foundation)

1. **Zero UI Fork:** Packages `hushh-webapp`'s dedicated static desktop build (`npm run desktop:build` with `DESKTOP_BUILD=true`) rather than maintaining a separate frontend codebase.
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

## Local Verification

```bash
cd hushh-webapp && npm run desktop:test
```
