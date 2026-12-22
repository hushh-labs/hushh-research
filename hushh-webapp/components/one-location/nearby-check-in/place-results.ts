export const NEARBY_EMPTY_MESSAGE =
  "No matching places found within 500 m. Check-in is limited to nearby venues.";

// Provider IDs distinguish branches, including venues sharing a building.
// Keep the first ranked result so selection, ratings and map focus agree.
export function uniquePlaces<T extends { placeId: string }>(places: readonly T[]): T[] {
  const seen = new Set<string>();
  return places.filter(({ placeId }) => {
    if (seen.has(placeId)) return false;
    seen.add(placeId);
    return true;
  });
}
