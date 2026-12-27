import { ROUTES } from "@/lib/navigation/routes";

export const CHECK_IN_DURATION_MINUTES_PARAM = "durationMinutes";

/**
 * Builds the canonical `/one/location/check-in` href while preserving any
 * explicitly requested or selected duration so neither voice handoffs nor the
 * chat card's "Open check-in" link silently reset the duration to 60 minutes.
 */
export function buildNearbyCheckInHref(options?: {
  durationMinutes?: number | null;
  durationHours?: number | null;
}): string {
  const fromMinutes =
    typeof options?.durationMinutes === "number" &&
    Number.isFinite(options.durationMinutes) &&
    options.durationMinutes > 0
      ? Math.round(options.durationMinutes)
      : null;
  const fromHours =
    fromMinutes === null &&
    typeof options?.durationHours === "number" &&
    Number.isFinite(options.durationHours) &&
    options.durationHours > 0
      ? Math.round(options.durationHours * 60)
      : null;
  const requestedMinutes = fromMinutes ?? fromHours;
  if (requestedMinutes !== null && requestedMinutes >= 1 && requestedMinutes <= 24 * 60) {
    const params = new URLSearchParams({
      [CHECK_IN_DURATION_MINUTES_PARAM]: String(requestedMinutes),
    });
    return `${ROUTES.ONE_LOCATION_CHECK_IN}?${params.toString()}`;
  }
  return ROUTES.ONE_LOCATION_CHECK_IN;
}

/**
 * Reads an explicitly handed-off check-in duration (in minutes) from route
 * query params. Returns `null` when no duration was requested.
 */
export function parseRequestedCheckInDurationMinutes(
  searchParams: { get(key: string): string | null } | null | undefined,
): number | null {
  if (!searchParams) return null;
  const rawMinutes =
    searchParams.get(CHECK_IN_DURATION_MINUTES_PARAM) ??
    searchParams.get("duration_minutes");
  if (rawMinutes !== null && rawMinutes.trim() !== "") {
    const parsed = Number(rawMinutes);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 24 * 60) {
      return Math.round(parsed);
    }
  }
  const rawHours =
    searchParams.get("durationHours") ?? searchParams.get("duration_hours");
  if (rawHours !== null && rawHours.trim() !== "") {
    const parsedHours = Number(rawHours);
    if (Number.isFinite(parsedHours) && parsedHours > 0 && parsedHours <= 24) {
      return Math.max(1, Math.round(parsedHours * 60));
    }
  }
  return null;
}

/**
 * The href Your Map opens nearby check-in with, preserving the map's own query.
 *
 * Your Map could reach check-in through the legacy `?action=check-in` redirect
 * like everyone else, but that costs two navigations for a screen we own -- a
 * push onto the map route followed by a replace off it, which on native shows
 * as a flash and leaves a history entry nobody asked for. Naming the
 * destination directly is one navigation.
 *
 * Takes anything that stringifies to a query so the caller can hand over Next's
 * read-only `useSearchParams()` value directly.
 */
export function buildCheckInHrefFromYourMap(currentQuery: {
  toString(): string;
}): string {
  const params = new URLSearchParams(currentQuery.toString());
  // The redirect exists for callers we do not own -- old links, notifications,
  // breadcrumbs. Carrying its param onto the route it redirects to would leave
  // the new screen wearing the query the redirect exists to retire.
  params.delete("action");
  params.set("from", "map");
  return `${ROUTES.ONE_LOCATION_CHECK_IN}?${params}`;
}

/** Only the two owning Location routes are eligible return destinations. */
export function checkInReturnHref(currentQuery: { toString(): string }): string {
  const params = new URLSearchParams(currentQuery.toString());
  if (params.get("from") !== "map") return ROUTES.ONE_LOCATION;
  params.delete("from");
  params.delete("action");
  return params.size ? `${ROUTES.ONE_LOCATION_MAP}?${params}` : ROUTES.ONE_LOCATION_MAP;
}
