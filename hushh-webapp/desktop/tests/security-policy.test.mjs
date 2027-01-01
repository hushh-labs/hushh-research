// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import {
  assertProductionElectronFuses,
  buildDesktopCsp,
  buildHardenedWebPreferences,
  DEFAULT_LOCAL_APP_ORIGIN,
  isAllowedWindowNavigation,
  validateConnectOrigin,
  validateIpcSender,
} from "../src/main/security-policy.mjs";

test("hardened BrowserWindow webPreferences enforce sandbox and contextIsolation with Node off", () => {
  const prefs = buildHardenedWebPreferences("/app/preload.cjs");
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInWorker, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal(prefs.allowRunningInsecureContent, false);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.spellcheck, process.platform === "darwin");
  assert.throws(() => buildHardenedWebPreferences("   "));
});

test("production Electron fuses refuse RunAsNode and insecure debug flags", () => {
  assert.equal(
    assertProductionElectronFuses({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
    }),
    true,
  );
  assert.throws(() =>
    assertProductionElectronFuses({
      runAsNode: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
    }),
  );
  assert.throws(() =>
    assertProductionElectronFuses({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: true,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
    }),
  );
  assert.throws(() =>
    assertProductionElectronFuses({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: false,
    }),
  );
});

test("navigation and IPC sender checks fail closed on untrusted origins, subframes, and owner mismatch", () => {
  assert.equal(isAllowedWindowNavigation(`${DEFAULT_LOCAL_APP_ORIGIN}/one`), true);
  assert.equal(isAllowedWindowNavigation("https://evil.example/phish"), false);
  assert.equal(isAllowedWindowNavigation("file:///etc/passwd"), false);

  assert.deepEqual(
    validateIpcSender({
      senderUrl: `${DEFAULT_LOCAL_APP_ORIGIN}/one`,
      isMainFrame: true,
      ownerMatches: true,
    }),
    { allowed: true, code: "IPC_ALLOWED" },
  );
  assert.deepEqual(
    validateIpcSender({
      senderUrl: `${DEFAULT_LOCAL_APP_ORIGIN}/one`,
      isMainFrame: false,
      ownerMatches: true,
    }),
    { allowed: false, code: "IPC_NON_MAIN_FRAME" },
  );
  assert.deepEqual(
    validateIpcSender({
      senderUrl: `${DEFAULT_LOCAL_APP_ORIGIN}/one`,
      isMainFrame: true,
      ownerMatches: false,
    }),
    { allowed: false, code: "IPC_OWNER_MISMATCH" },
  );
  assert.deepEqual(
    validateIpcSender({
      senderUrl: "https://one.hussh.si/one",
      isMainFrame: true,
      ownerMatches: true,
    }),
    { allowed: false, code: "IPC_UNTRUSTED_ORIGIN" },
  );
});

test("desktop CSP locks scripts, objects, frame ancestors, and validates connect origins strictly", () => {
  const csp = buildDesktopCsp({
    connectOrigins: ["https://api.hussh.si", "http://127.0.0.1:49200", "wss://api.hussh.si"],
  });
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(
    csp,
    /connect-src 'self' hussh-app:\/\/one\.local https:\/\/api\.hussh\.si http:\/\/127\.0\.0\.1:49200 wss:\/\/api\.hussh\.si/,
  );

  // Maps are the only outside script, by its own path, and the only outside frame.
  const rule = (name) => csp.split("; ").find((text) => text.startsWith(`${name} `));
  const outside = (name) => rule(name).match(/https:\/\/\S+/g);
  assert.ok(outside("script-src").every((source) => /^https:\/\/maps\.googleapis\.com\/maps/.test(source)));
  assert.ok(outside("frame-src").every((source) => source.startsWith("https://www.google.com/maps")));

  // Refuse CSP injection, wildcards, plaintext non-loopback HTTP, paths, and credentials.
  assert.throws(() => validateConnectOrigin("https://api.hussh.si; script-src 'unsafe-inline'"));
  assert.throws(() => validateConnectOrigin("https://*.hussh.si"));
  assert.throws(() => validateConnectOrigin("http://api.hussh.si"));
  assert.throws(() => validateConnectOrigin("https://api.hussh.si/extra/path"));
  assert.throws(() => validateConnectOrigin("file:///etc/passwd"));
  assert.throws(() => buildDesktopCsp({ connectOrigins: ["http://remote.example"] }));
});
