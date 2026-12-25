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

function declaredEnvironment(): AppEnvironment | null {
  const explicit = normalizeEnvironment(process.env.NEXT_PUBLIC_APP_ENV);
  if (explicit) return explicit;

  const observabilityFallback = normalizeEnvironment(process.env.NEXT_PUBLIC_OBSERVABILITY_ENV);
  if (observabilityFallback) return observabilityFallback;

  return normalizeEnvironment(process.env.NEXT_PUBLIC_ENVIRONMENT_MODE);
}

export function resolveAppEnvironment(): AppEnvironment {
  return declaredEnvironment() ?? (process.env.NODE_ENV === "production" ? "production" : "development");
}

/** Display only. Local dev uses the UAT app identity to keep auth gates closed. */
export function browserTitlePrefix(): string {
  const profile = process.env.APP_RUNTIME_PROFILE?.trim().toLowerCase();
  const app = process.env.NEXT_PUBLIC_APP_ENV?.trim().toLowerCase();
  if (app === "production" || profile === "prod") return "";
  if (profile === "local") return "[LOCAL]";
  if (profile === "dev") return "[DEV]";
  if (profile === "uat") return "[UAT]";
  if (app === "local") return "[LOCAL]";

  // NODE_ENV indicates optimization, not a deployment identity.
  switch (declaredEnvironment()) {
    case "production": return "";
    case "uat": return "[UAT]";
    case "development": return "[DEV]";
    default: return "[LOCAL]";
  }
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

