function normalizeText(value: string | undefined | null): string {
  return String(value || "").trim();
}

function normalizeUrl(value: string | undefined | null): string {
  return normalizeText(value).replace(/\/+$/, "");
}

export const FIREBASE_ADMIN_CREDENTIALS_JSON_ENV =
  "FIREBASE_ADMIN_CREDENTIALS_JSON";

export function resolveServerFirebaseAdminCredentialsJson(): string {
  return normalizeText(process.env[FIREBASE_ADMIN_CREDENTIALS_JSON_ENV]);
}

const BROWSER_DARK_STAGE_HOSTS = new Set([
  "stage.one.hussh.ai",
  "stage.one.hussh.si",
  "stage.one.hushh.ai",
  "stage.one.hushh.si",
]);
const BROWSER_DARK_STAGE_CLOUD_RUN_HOST_RE =
  /^stage---hushh-webapp-[a-z0-9-]+\.a\.run\.app$/;
const BROWSER_DARK_STAGE_API_ORIGIN = "https://stage.api.hussh.ai";

function resolveBrowserDarkStageBackendOrigin(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const hostname = String(window.location?.hostname || "")
    .trim()
    .toLowerCase();
  if (
    BROWSER_DARK_STAGE_HOSTS.has(hostname) ||
    BROWSER_DARK_STAGE_CLOUD_RUN_HOST_RE.test(hostname)
  ) {
    return BROWSER_DARK_STAGE_API_ORIGIN;
  }
  return null;
}

export function resolveRuntimeBackendUrl(): string {
  const stageOrigin = resolveBrowserDarkStageBackendOrigin();
  if (stageOrigin) {
    return stageOrigin;
  }
  return (
    normalizeUrl(process.env.BACKEND_URL) ||
    normalizeUrl(process.env.NEXT_PUBLIC_BACKEND_URL)
  );
}

export function resolveRuntimeFrontendUrl(): string {
  return normalizeUrl(process.env.NEXT_PUBLIC_APP_URL);
}

/**
 * `hushh-mail-api` binding. Both values are server-only: the key authorises
 * sending under Hushh's SPF and DKIM, so neither is ever exposed with a
 * `NEXT_PUBLIC_` prefix.
 */
export function resolveMailApiEndpoint(): string {
  return normalizeUrl(process.env.MAIL_API_ENDPOINT);
}

export function resolveMailApiKey(): string {
  return normalizeText(process.env.MAIL_API_KEY);
}

/** Exact server-side application origin; callers enforce their own origin contract. */
export function resolveServerAppFrontendOrigin(): string {
  return normalizeText(process.env.APP_FRONTEND_ORIGIN);
}
