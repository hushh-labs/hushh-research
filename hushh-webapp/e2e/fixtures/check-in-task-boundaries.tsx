const noop = () => undefined;
const presence = () => ({
  presence: {
    status: "active", audience: "all_opted_in", radiusMeters: 500,
    allowConnectionRequests: false, consentVersion: "one-location-nearby-presence-v3",
    checkedInAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    placeLabel: "A long test venue name, Building Nine, Riverside Business Centre",
    placeLat: 37.4275, placeLng: -122.1697,
  }, attendees: [],
});
export const OneLocationService = {
  getNearbyPresence: async () => document.body.dataset.scene === "setup" ? { presence: null, attendees: [] } : presence(),
  getPermissionState: async () => ({ state: "granted", precise: true, locationServicesEnabled: true }),
  nearbyPlaces: async () => [{
    placeId: "fixture-cafe", name: "Riverside Cafe", text: "Riverside Cafe", category: "Cafe",
    distanceMeters: 24, latitude: 37.4276, longitude: -122.1697,
  }],
  listPlaceRatingSummaries: async () => [],
  extendNearbyPresence: async ({ incrementMinutes }: { incrementMinutes: number }) => {
    document.body.dataset.extended = String(incrementMinutes);
    return presence();
  },
  checkoutNearby: async () => ({ presence: null, attendees: [], checkedOut: true }),
};
export const useRouter = () => ({ push: noop });
export const useLocalOnboardingActionHandler = noop;
export const usePathname = () => "/one/location";
export const recordVisitNote = noop;
export const trackOneLocationJourneyAction = noop;
export const trackReviewHandoffOpened = noop;
export const trackVisitRated = noop;
export const readLastKnownFix = async () => null;
export const readLocationGrant = () => null;
export const LAST_KNOWN_FIX_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const rememberLastKnownFix = noop;
export const rememberLocationGrant = noop;
export const forgetLocationMemory = noop;
export function defaultLabelForCategory(category: "home" | "work" | "other"): string {
  if (category === "home") return "Home";
  if (category === "work") return "Work";
  return "Other";
}
export const loadSavedLocations = async () => [];
export const addSavedLocation = noop;
export const findDuplicateSavedLocation = () => null;
export class DuplicateSavedLocationError extends Error {}
