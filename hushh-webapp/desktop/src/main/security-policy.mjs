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
    // On Windows and Linux, Chromium fetches its dictionary from Google. The Mac has its own.
    spellcheck: process.platform === "darwin",
  });
}

const LOOPBACK_CONNECT_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const CSP_FORBIDDEN_CHARS = /[\s;,'"`<>\\\r\n*]/;

function canonicalPackagedOrigin(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ""));
  } catch {
    return null;
  }
  if (parsed.protocol !== "hussh-app:" || !parsed.host || parsed.username || parsed.password) {
    return null;
  }
  return `${parsed.protocol}//${parsed.host}`.toLowerCase();
}

export function validateConnectOrigin(rawOrigin) {
  const raw = String(rawOrigin || "").trim();
  if (!raw || CSP_FORBIDDEN_CHARS.test(raw)) {
    throw new Error(`Invalid CSP connect origin: ${raw}`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Malformed CSP connect origin: ${raw}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("CSP connect origin must not contain credentials, query, or hash.");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw new Error("CSP connect origin must be an origin without a path.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new Error("CSP connect origin requires a hostname.");
  }
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  }
  if (
    (parsed.protocol === "http:" || parsed.protocol === "ws:") &&
    LOOPBACK_CONNECT_HOSTS.has(host)
  ) {
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  }
  throw new Error(`Refusing unsafe CSP connect origin protocol/host: ${raw}`);
}

const SCRIPT_HASH = /^'sha256-[A-Za-z0-9+/]{43}='$/;
const OPENS_OUTSIDE = new Set(["https:", "http:", "mailto:", "tel:"]);

/** Whether an address may be handed to the system browser, mail app or phone app. */
export function isSafeToOpenOutside(address) {
  if (!URL.canParse(address)) return false;
  const { protocol, username, password } = new URL(address);
  return OPENS_OUTSIDE.has(protocol) && !username && !password;
}

/** Google's sign-in service for One accounts. A page only calls it with a stored session. */
const SIGN_IN_SOURCES = [
  "https://identitytoolkit.googleapis.com",
  "https://securetoken.googleapis.com",
];
/** Where a person's private agent can run, the same places as on One's website. */
const AGENT_SOURCES = [
  "hushh.ai",
  "hussh.ai",
  "hussh.si",
  "hushh.si",
  "run.app",
  "azurecontainerapps.io",
].flatMap((domain) => [`https://*.${domain}`, `wss://*.${domain}`]);

/** Google's maps, in One's pages (script) and as a plain picture of a place (frame). */
const MAPS = "https://maps.googleapis.com";
const MAP_SCRIPTS = [`${MAPS}/maps/api/js`, `${MAPS}/maps/api/js/`, `${MAPS}/maps-api-v3/`];
const MAP_FRAMES = ["https://www.google.com/maps", "https://www.google.com/maps/"];

/** Everything else a page asks the internet for waits until someone is signed in. */
export function mayLeaveWithoutAccount(address) {
  return URL.canParse(address) && SIGN_IN_SOURCES.includes(new URL(address).origin);
}

/**
 * `scriptHashes` names the inline scripts Next.js writes into the page being served.
 * @param {{ connectOrigins?: string[], scriptHashes?: string[] }} [options]
 */
export function buildDesktopCsp({ connectOrigins = [], scriptHashes = [] } = {}) {
  if (!scriptHashes.every((hash) => typeof hash === "string" && SCRIPT_HASH.test(hash))) {
    throw new Error("Inline scripts are only allowed by their sha256 hash.");
  }
  const validatedConnect = connectOrigins.map((origin) => validateConnectOrigin(origin));
  const uniqueConnect = [...new Set(["'self'", DEFAULT_LOCAL_APP_ORIGIN, ...validatedConnect, ...SIGN_IN_SOURCES, ...AGENT_SOURCES, MAPS])];
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    ["script-src 'self'", ...MAP_SCRIPTS, ...new Set(scriptHashes)].join(" "),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "worker-src 'self' blob:",
    ["frame-src 'self' blob:", ...MAP_FRAMES].join(" "),
    "img-src 'self' data: blob: https:",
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

export function isAllowedWindowNavigation(targetUrl) {
  return canonicalPackagedOrigin(targetUrl) === DEFAULT_LOCAL_APP_ORIGIN;
}

export function validateIpcSender({ senderUrl, isMainFrame, ownerMatches }) {
  if (isMainFrame !== true) {
    return { allowed: false, code: "IPC_NON_MAIN_FRAME" };
  }
  if (ownerMatches !== true) {
    return { allowed: false, code: "IPC_OWNER_MISMATCH" };
  }
  if (!isAllowedWindowNavigation(senderUrl)) {
    return { allowed: false, code: "IPC_UNTRUSTED_ORIGIN" };
  }
  return { allowed: true, code: "IPC_ALLOWED" };
}
