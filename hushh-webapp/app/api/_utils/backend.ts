// hushh-webapp/app/api/_utils/backend.ts
//
// Single source of truth for where Next.js route handlers proxy backend traffic.
//
// Contract:
// - Local development may default to 127.0.0.1:8000 when no explicit backend origin is set.
// - Hosted runtimes must receive an explicit backend origin via runtime env.
// - Server-side route handlers must fail fast instead of silently falling back to production.
// - Dark production hosts (stage.one.hussh.ai / stage.one.hussh.si / stage---hushh-webapp-*.run.app)
//   resolve strictly from Cloud Run's preserved Host header to the paired dark-stage backend origin
//   so the exact same immutable container revision can be cut over from 0% stage to 100% live
//   without rebuilding or mutating BACKEND_URL.

type CanonicalEnvironment = "development" | "uat" | "production";

export type BackendRequestContext =
  | Request
  | {
      headers?: Headers | Record<string, string | string[] | undefined> | null;
      url?: string;
    }
  | string
  | null
  | undefined;

const LOCAL_DEFAULT = "http://127.0.0.1:8000";
const DEFAULT_STAGE_BACKEND_ORIGIN = "https://stage.api.hussh.ai";
const DARK_STAGE_HOSTS = new Set([
  "stage.one.hussh.ai",
  "stage.one.hussh.si",
  "stage.one.hushh.ai",
  "stage.one.hushh.si",
]);
const DARK_STAGE_CLOUD_RUN_HOST_RE = /^stage---hushh-webapp-[a-z0-9-]+\.a\.run\.app$/;

function normalizeUrl(value: string | undefined): string | null {
  const text = String(value || "").trim();
  if (!text) {
    return null;
  }

  try {
    return new URL(text).origin;
  } catch {
    return null;
  }
}

function normalizeHostname(rawHost: string | undefined | null): string | null {
  const text = String(rawHost || "").trim().toLowerCase();
  if (!text) {
    return null;
  }
  const candidate = text.includes("://") ? text : `https://${text}`;
  try {
    return new URL(candidate).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function readHeaderValue(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
  name: string
): string | null {
  if (!headers) {
    return null;
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) {
        return value[0] ?? null;
      }
      return value ?? null;
    }
  }
  return null;
}

/**
 * Extract the incoming request host from Cloud Run's preserved Host header only.
 * Never trusts x-forwarded-host, matching our WebAuthn / passkey origin boundary.
 */
function extractTrustedRequestHostname(context?: BackendRequestContext): string | null {
  if (!context) {
    return null;
  }
  if (typeof context === "string") {
    return normalizeHostname(context);
  }
  const hostHeader = readHeaderValue(context.headers, "host");
  if (hostHeader) {
    return normalizeHostname(hostHeader);
  }
  if (typeof context.url === "string" && context.url.trim()) {
    return normalizeHostname(context.url);
  }
  return null;
}

export function isDarkStageHost(host: string | undefined | null): boolean {
  const hostname = normalizeHostname(host);
  if (!hostname) {
    return false;
  }
  return DARK_STAGE_HOSTS.has(hostname) || DARK_STAGE_CLOUD_RUN_HOST_RE.test(hostname);
}

function resolveStageOrigin(params: {
  environment: CanonicalEnvironment;
  hosted: boolean;
  stageKeys: string[];
}): string {
  const configured = resolveConfiguredOrigin(params.stageKeys);
  if (configured) {
    if (params.hosted && isLocalhostUrl(configured)) {
      throw new Error(
        `[backend] Hosted ${params.environment} runtime resolved dark-stage backend origin to localhost. ` +
          `Set ${params.stageKeys.join(" or ")} explicitly for this deployment.`
      );
    }
    return params.hosted ? configured : canonicalizeLocalOrigin(configured);
  }
  return DEFAULT_STAGE_BACKEND_ORIGIN;
}

function normalizeEnvironment(
  value: string | undefined | null
): CanonicalEnvironment | null {
  const normalized = String(value || "").trim().toLowerCase();
  switch (normalized) {
    case "development":
    case "uat":
    case "production":
      return normalized;
    case "local":
      return "development";
    case "prod":
      return "production";
    case "local-uatdb":
      return "development";
    case "uat-remote":
      return "uat";
    case "prod-remote":
      return "production";
    default:
      return null;
  }
}

function resolveEnvironment(): CanonicalEnvironment {
  return (
    normalizeEnvironment(process.env.NEXT_PUBLIC_APP_ENV) ||
    normalizeEnvironment(process.env.ENVIRONMENT) ||
    normalizeEnvironment(process.env.APP_RUNTIME_PROFILE) ||
    (process.env.NODE_ENV === "production" ? "production" : "development")
  );
}

function isHostedServerRuntime(): boolean {
  return Boolean(
    process.env.K_SERVICE ||
      process.env.K_REVISION ||
      process.env.GOOGLE_CLOUD_PROJECT
  );
}

function isLocalhostUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function canonicalizeLocalOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname.toLowerCase() !== "localhost") {
      return value;
    }
    url.hostname = "127.0.0.1";
    return url.origin;
  } catch {
    return value;
  }
}

function resolveConfiguredOrigin(keys: string[]): string | null {
  for (const key of keys) {
    const resolved = normalizeUrl(process.env[key]);
    if (resolved) {
      return resolved;
    }
  }
  return null;
}

function requireBackendOrigin(params: {
  label: string;
  runtimeKeys: string[];
  stageKeys: string[];
  localHintKeys: string[];
  request?: BackendRequestContext;
}): string {
  const environment = resolveEnvironment();
  const hosted = isHostedServerRuntime();
  if (environment === "production") {
    const requestHostname = extractTrustedRequestHostname(params.request);
    if (isDarkStageHost(requestHostname)) {
      return resolveStageOrigin({
        environment,
        hosted,
        stageKeys: params.stageKeys,
      });
    }
  }

  const runtimeOrigin = resolveConfiguredOrigin(params.runtimeKeys);

  if (runtimeOrigin) {
    if (hosted && isLocalhostUrl(runtimeOrigin)) {
      throw new Error(
        `[backend] Hosted ${environment} runtime resolved ${params.label} to localhost. ` +
          `Set ${params.runtimeKeys.join(" or ")} explicitly for this deployment.`
      );
    }
    return hosted ? runtimeOrigin : canonicalizeLocalOrigin(runtimeOrigin);
  }

  const localHint = resolveConfiguredOrigin(params.localHintKeys);
  if (!hosted) {
    if (localHint) {
      return canonicalizeLocalOrigin(localHint);
    }
    if (environment === "development") {
      return LOCAL_DEFAULT;
    }
  }

  throw new Error(
    `[backend] Missing ${params.label} for ${environment} route handlers. ` +
      `Set ${params.runtimeKeys.join(" or ")} explicitly; hosted runtimes do not guess a backend origin.`
  );
}

export function getPythonApiUrl(request?: BackendRequestContext): string {
  return requireBackendOrigin({
    label: "backend origin",
    runtimeKeys: ["PYTHON_API_URL", "BACKEND_URL"],
    stageKeys: ["STAGE_PYTHON_API_URL", "STAGE_BACKEND_URL"],
    localHintKeys: ["NEXT_PUBLIC_BACKEND_URL"],
    request,
  });
}

/** Server-only backend fetch for page loaders and route handlers. */
export function fetchPythonApi(
  path: string,
  init?: RequestInit,
  request?: BackendRequestContext
): Promise<Response> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return fetch(`${getPythonApiUrl(request)}${normalizedPath}`, init);
}

export function getDeveloperApiUrl(request?: BackendRequestContext): string {
  return requireBackendOrigin({
    label: "developer backend origin",
    runtimeKeys: ["DEVELOPER_API_URL", "BACKEND_URL"],
    stageKeys: ["STAGE_DEVELOPER_API_URL", "STAGE_BACKEND_URL"],
    localHintKeys: ["NEXT_PUBLIC_DEVELOPER_API_URL", "NEXT_PUBLIC_BACKEND_URL"],
    request,
  });
}
