"use client";

import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { resolveRuntimeBackendUrl } from "@/lib/runtime/settings";

export const RUNTIME_ENVIRONMENT_BOUNDARY_KEY = "hushh.runtime_env_boundary.v1";

export const ENVIRONMENT_BOUNDARY_INDEXED_DBS = [
  "hushh_vault",
  "hushh-secure-resource-cache",
  "hushh-device-resource-cache",
  "hushh-owner-ui-cache",
  "hushh-owner-pod",
  "hushh-one-location-keys",
  "hushh-one-marketplace-keys",
  "hussh-chat-preview-v1",
  "hussh-location-presentation-v1",
  "hussh-chat-presentation-v1",
  "firebaseLocalStorageDb",
] as const;

const PRODUCTION_BACKEND_HOSTS = new Set([
  "api.hushh.ai",
  "api.hussh.ai",
  "api.hussh.si",
  "stage.api.hussh.ai",
  "stage.api.hussh.si",
  "consent-protocol-rpphvsc3tq-uc.a.run.app",
  "stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
  "one.hushh.ai",
  "one.hussh.ai",
  "one.hussh.si",
  "stage.one.hussh.ai",
  "stage.one.hussh.si",
  "stage.one.hushh.ai",
  "stage.one.hushh.si",
]);

let hasReconciledBootBoundary = false;

function extractHost(rawUrl: string | null | undefined): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    if (trimmed.includes("://")) {
      return new URL(trimmed).hostname.trim().toLowerCase();
    }
  } catch {
    // Fall through to host-like parsing.
  }
  return (trimmed.split("/")[0] ?? "").split(":")[0]?.trim().toLowerCase() ?? "";
}

export function classifyRuntimeBackendLane(
  backendUrl: string | null | undefined,
): string {
  const host = extractHost(backendUrl);
  if (!host) return "unknown";
  if (PRODUCTION_BACKEND_HOSTS.has(host)) return "production";
  if (host.includes("uat") || host.includes("f2gsa4kfsq")) return "uat";
  if (host.includes("dev") || host === "localhost" || host === "127.0.0.1") {
    return "dev";
  }
  return host;
}

export function nativeServerLabel(): string | null {
  if (!Capacitor.isNativePlatform()) return null;
  const backend = resolveRuntimeBackendUrl();
  switch (classifyRuntimeBackendLane(backend)) {
    case "production": return /^stage(?:[.]|---)/.test(extractHost(backend))
      ? "Production preview" : "Production";
    case "uat": return "UAT";
    case "dev": return "Development";
    default: return backend ? "Custom" : "Not configured";
  }
}

export function resolveRuntimeEnvironmentBoundary(options?: {
  firebaseProjectId?: string | null;
  backendUrl?: string | null;
}): string | null {
  const projectId = String(
    options?.firebaseProjectId ?? process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "",
  )
    .trim()
    .toLowerCase();
  const backendUrl =
    options?.backendUrl ??
    (resolveRuntimeBackendUrl() ||
      (typeof window !== "undefined" ? window.location?.origin : ""));
  const lane = classifyRuntimeBackendLane(backendUrl);
  if (!projectId || projectId === "dummy-project-id") {
    return null;
  }
  return `${projectId}|${lane}`;
}

function expireOnboardingCookies(): void {
  if (typeof document === "undefined") return;
  for (const name of ["hushh_setup_flow_active", "hushh_setup_required"]) {
    try {
      document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax`;
    } catch {
      // ignore cookie write errors in restricted environments
    }
  }
}

function purgeIndexedDatabases(): void {
  if (typeof indexedDB === "undefined" || typeof indexedDB.deleteDatabase !== "function") {
    return;
  }
  for (const dbName of ENVIRONMENT_BOUNDARY_INDEXED_DBS) {
    try {
      indexedDB.deleteDatabase(dbName);
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Best-effort bounded wipe of all app and Firebase IndexedDB databases on logout
 * (CASA AL2 6.6.1). Never blocks sign-out beyond the timeout budget.
 */
export async function purgeLogoutIndexedDatabases(timeoutMs = 1_500): Promise<void> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.deleteDatabase !== "function") {
    return;
  }
  const names = new Set<string>(ENVIRONMENT_BOUNDARY_INDEXED_DBS);
  try {
    if (typeof indexedDB.databases === "function") {
      const existing = await indexedDB.databases();
      for (const entry of existing) {
        if (entry?.name) names.add(entry.name);
      }
    }
  } catch {
    // Fallback to static DB list in browsers without indexedDB.databases()
  }
  const deletions = Array.from(names).map(
    (dbName) =>
      new Promise<void>((resolve) => {
        try {
          const req = indexedDB.deleteDatabase(dbName);
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        } catch {
          resolve();
        }
      }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(deletions),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface EnvironmentBoundaryReconcileResult {
  reset: boolean;
  previous: string | null;
  current: string | null;
}

/**
 * Synchronous boot-time boundary guard that prevents UAT/Dev/Prod storage bleed
 * when the same WebView origin (such as iOS `app://localhost`) switches
 * Firebase project or backend lane across an in-place upgrade.
 */
export function reconcileRuntimeEnvironmentBoundary(options?: {
  firebaseProjectId?: string | null;
  backendUrl?: string | null;
  force?: boolean;
}): EnvironmentBoundaryReconcileResult {
  if (typeof window === "undefined") {
    return { reset: false, previous: null, current: null };
  }
  if (hasReconciledBootBoundary && !options?.force) {
    return {
      reset: false,
      previous: null,
      current: resolveRuntimeEnvironmentBoundary(options),
    };
  }
  hasReconciledBootBoundary = true;

  const current = resolveRuntimeEnvironmentBoundary(options);
  if (!current) {
    return { reset: false, previous: null, current: null };
  }

  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(RUNTIME_ENVIRONMENT_BOUNDARY_KEY);
  } catch {
    return { reset: false, previous: null, current };
  }

  if (stored && stored !== current) {
    try {
      window.localStorage.clear();
    } catch {
      // ignore
    }
    try {
      window.sessionStorage.clear();
    } catch {
      // ignore
    }
    expireOnboardingCookies();
    purgeIndexedDatabases();
    if (Capacitor.isNativePlatform()) {
      void Preferences.clear().catch(() => undefined);
    }
    try {
      window.localStorage.setItem(RUNTIME_ENVIRONMENT_BOUNDARY_KEY, current);
    } catch {
      // ignore
    }
    return { reset: true, previous: stored, current };
  }

  if (!stored) {
    try {
      window.localStorage.setItem(RUNTIME_ENVIRONMENT_BOUNDARY_KEY, current);
    } catch {
      // ignore
    }
  }

  return { reset: false, previous: stored, current };
}

export function resetRuntimeEnvironmentBoundaryGuardForTests(): void {
  hasReconciledBootBoundary = false;
}
