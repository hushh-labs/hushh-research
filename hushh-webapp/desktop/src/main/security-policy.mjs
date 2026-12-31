// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Hardened Electron security policy for Puppy by hussh.
 * Kept pure and dependency-free so every invariant is unit-tested in Node CI
 * before wiring platform-specific Electron binaries in Phase 1.
 */

export const DEFAULT_LOCAL_APP_ORIGIN = "hussh-app://one.local";

export function buildHardenedWebPreferences(preloadScriptPath) {
  if (typeof preloadScriptPath !== "string" || !preloadScriptPath.trim()) {
    throw new Error("A concrete preload script path is required for DesktopBridge.");
  }
  return Object.freeze({
    preload: preloadScriptPath,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    experimentalFeatures: false,
  });
}

export function buildDesktopCsp({ appOrigin = DEFAULT_LOCAL_APP_ORIGIN, connectOrigins = [] } = {}) {
  const connectSources = ["'self'", appOrigin, ...connectOrigins]
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
  const uniqueConnect = [...new Set(connectSources)];
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src ${uniqueConnect.join(" ")}`,
  ].join("; ");
}

export function assertProductionElectronFuses(fuses) {
  if (!fuses || typeof fuses !== "object") {
    throw new Error("Electron fuse configuration is required.");
  }
  if (fuses.runAsNode !== false) {
    throw new Error("Production builds must disable Electron RunAsNode fuse.");
  }
  if (fuses.enableNodeOptionsEnvironmentVariable !== false) {
    throw new Error("Production builds must disable NODE_OPTIONS injection.");
  }
  if (fuses.enableNodeCliInspectArguments !== false) {
    throw new Error("Production builds must disable Node CLI inspect arguments.");
  }
  if (fuses.onlyLoadAppFromAsar !== true) {
    throw new Error("Production builds must load packaged app assets only from signed ASAR.");
  }
  return true;
}

const ALLOWED_ORIGIN_PROTOCOLS = new Set(["hussh-app:", "https:", "http:"]);

function canonicalOrigin(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ""));
  } catch {
    return null;
  }
  if (!ALLOWED_ORIGIN_PROTOCOLS.has(parsed.protocol) || !parsed.host) {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  return `${parsed.protocol}//${parsed.host}`.toLowerCase();
}

export function isAllowedWindowNavigation(targetUrl, allowedOrigins = [DEFAULT_LOCAL_APP_ORIGIN]) {
  const targetOrigin = canonicalOrigin(targetUrl);
  if (!targetOrigin) {
    return false;
  }
  const normalizedAllowed = new Set(
    allowedOrigins.map((origin) => canonicalOrigin(origin)).filter(Boolean),
  );
  return normalizedAllowed.has(targetOrigin);
}

export function validateIpcSender({
  senderUrl,
  isMainFrame,
  ownerMatches,
  allowedOrigins = [DEFAULT_LOCAL_APP_ORIGIN],
}) {
  if (isMainFrame !== true) {
    return { allowed: false, code: "IPC_NON_MAIN_FRAME" };
  }
  if (ownerMatches !== true) {
    return { allowed: false, code: "IPC_OWNER_MISMATCH" };
  }
  if (!isAllowedWindowNavigation(senderUrl, allowedOrigins)) {
    return { allowed: false, code: "IPC_UNTRUSTED_ORIGIN" };
  }
  return { allowed: true, code: "IPC_ALLOWED" };
}
