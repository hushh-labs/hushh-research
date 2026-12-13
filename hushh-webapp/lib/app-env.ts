export type AppEnvironment = "development" | "uat" | "production";

function normalizeEnvironment(raw: string | undefined | null): AppEnvironment | null {
  const normalized = String(raw || "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  if (normalized === "staging") return "uat";
  if (normalized === "dev") return "development";
  if (normalized === "development" || normalized === "uat" || normalized === "production") {
    return normalized;
  }
  return null;
}

/** Set at document start by the shared Dev Debug simulator host. */
export function isSharedDevIosSimulator(): boolean {
  return typeof window !== "undefined" &&
    (window as Window & { __HUSHH_SHARED_DEV_SIMULATOR__?: boolean }).__HUSHH_SHARED_DEV_SIMULATOR__ === true;
}

/** True when the client is targeting the pre-production Dark Staging lane. */
export function isDarkStagingRuntime(): boolean {
  const hostCandidates: string[] = [];
  if (typeof window !== "undefined" && window.location?.hostname) {
    hostCandidates.push(window.location.hostname);
  }
  for (const rawUrl of [
    process.env.NEXT_PUBLIC_BACKEND_URL,
    process.env.NEXT_PUBLIC_API_URL,
    process.env.NEXT_PUBLIC_APP_URL,
  ]) {
    if (!rawUrl) continue;
    try {
      hostCandidates.push(new URL(rawUrl).hostname);
    } catch {
      hostCandidates.push(rawUrl);
    }
  }
  return hostCandidates.some((host) => {
    const normalized = host.trim().toLowerCase();
    return (
      normalized === "stage.one.hussh.ai" ||
      normalized === "stage.one.hussh.si" ||
      normalized === "stage.api.hussh.ai" ||
      normalized === "stage.api.hussh.si" ||
      normalized === "stage-api.hushh.ai" ||
      normalized === "stage-api.hussh.si" ||
      normalized.startsWith("stage---")
    );
  });
}

export function resolveAppEnvironment(): AppEnvironment {
  const explicit = normalizeEnvironment(process.env.NEXT_PUBLIC_APP_ENV);
  if (explicit) return explicit;

  const observabilityFallback = normalizeEnvironment(process.env.NEXT_PUBLIC_OBSERVABILITY_ENV);
  if (observabilityFallback) return observabilityFallback;

  const legacyFallback = normalizeEnvironment(process.env.NEXT_PUBLIC_ENVIRONMENT_MODE);
  if (legacyFallback) return legacyFallback;

  return process.env.NODE_ENV === "production" ? "production" : "development";
}

/** Console diagnostics need an explicit build identity, with no fallback. */
export function resolveDiagnosticEnvironment(): "development" | "uat" | null {
  const environment = normalizeEnvironment(process.env.NEXT_PUBLIC_APP_ENV);
  if (environment !== "development" && environment !== "uat") return null;
  const otherDeclarations = [
    process.env.NEXT_PUBLIC_OBSERVABILITY_ENV,
    process.env.NEXT_PUBLIC_ENVIRONMENT_MODE,
  ];
  return otherDeclarations.every(value => !value?.trim() || normalizeEnvironment(value) === environment)
    ? environment : null;
}

