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

export function resolveAppEnvironment(): AppEnvironment {
  const explicit = normalizeEnvironment(process.env.NEXT_PUBLIC_APP_ENV);
  if (explicit) return explicit;

  const observabilityFallback = normalizeEnvironment(process.env.NEXT_PUBLIC_OBSERVABILITY_ENV);
  if (observabilityFallback) return observabilityFallback;

  const legacyFallback = normalizeEnvironment(process.env.NEXT_PUBLIC_ENVIRONMENT_MODE);
  if (legacyFallback) return legacyFallback;

  return process.env.NODE_ENV === "production" ? "production" : "development";
}

export type DisplayEnvironment = AppEnvironment | "unknown";

/**
 * The environment a person is told they are using. Production requires the
 * exact deploy declaration that also permits indexing; a missing
 * or unrecognised declaration is "unknown", never production. Feature gates
 * keep using resolveAppEnvironment().
 */
export function resolveDisplayEnvironment(): DisplayEnvironment {
  const declared = process.env.NEXT_PUBLIC_APP_ENV;
  if (declared === "production") return "production";
  const environment = declared?.trim()
    ? normalizeEnvironment(declared)
    : normalizeEnvironment(process.env.NEXT_PUBLIC_OBSERVABILITY_ENV) ??
      normalizeEnvironment(process.env.NEXT_PUBLIC_ENVIRONMENT_MODE);
  return environment === "uat" || environment === "development" ? environment : "unknown";
}

export type EnvironmentNotice = {
  environment: Exclude<DisplayEnvironment, "production">;
  titlePrefix: string;
  message: string;
};

const ENVIRONMENT_NOTICES: Record<EnvironmentNotice["environment"], EnvironmentNotice> = {
  uat: { environment: "uat", titlePrefix: "[UAT]", message: "UAT test environment. Not production." },
  development: { environment: "development", titlePrefix: "[Dev]", message: "Dev environment. Not production." },
  unknown: { environment: "unknown", titlePrefix: "[Unknown env]", message: "Unknown environment. Not production." },
};

/** Every build except an explicit production build carries a visible notice. */
export function resolveEnvironmentNotice(
  environment: DisplayEnvironment = resolveDisplayEnvironment(),
): EnvironmentNotice | null {
  return environment === "production" ? null : ENVIRONMENT_NOTICES[environment];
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

