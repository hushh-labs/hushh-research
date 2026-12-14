import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent, type AuthSessionOwnerSnapshot } from "@/lib/auth/session-owner";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { subscribeDurableOwnerReset } from "@/lib/services/secure-durable-resource-service";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";

export type ObservationSurface = "chat" | "voice" | "direct_ui";

const OBSERVATION_SURFACES: ReadonlySet<string> = new Set<ObservationSurface>([
  "chat",
  "voice",
  "direct_ui",
]);

export function normalizeObservationSurface(value: unknown): ObservationSurface | undefined {
  return typeof value === "string" && OBSERVATION_SURFACES.has(value)
    ? (value as ObservationSurface)
    : undefined;
}

/**
 * Derive surface synchronously from a browser pathname.
 * Canonical Agent One Chat lives at `/` (`ROUTES.HOME`, or `/index.html` on Capacitor
 * static export before normalization) with `/agent` retained as a compatibility redirect.
 */
export function inferObservationSurfaceFromPathname(pathname: string | null | undefined): ObservationSurface {
  const pathOnly = String(pathname || "").split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly) return "direct_ui";
  const normalized = normalizeStaticExportPathname(pathOnly);
  if (normalized === ROUTES.HOME || normalized === "/agent" || normalized.startsWith("/agent/")) {
    return "chat";
  }
  return "direct_ui";
}

let reset = 0;
if (typeof window !== "undefined") subscribeDurableOwnerReset(() => { reset++; });
export type ProductActivityScope = { owner: AuthSessionOwnerSnapshot; reset: number };
export function snapshotProductActivityScope(): ProductActivityScope | null {
  if (shouldSkipReviewerBackgroundWritesForAutomation()) return null;
  const owner = snapshotValidatedAuthSessionOwner();
  return owner ? { owner, reset } : null;
}
export function isProductActivityScopeCurrent(scope: ProductActivityScope): boolean {
  return !shouldSkipReviewerBackgroundWritesForAutomation() &&
    scope.reset === reset && isValidatedAuthSessionOwnerCurrent(scope.owner);
}
