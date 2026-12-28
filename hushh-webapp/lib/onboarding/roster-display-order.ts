/** Display order for the Dashboard agent roster. */
const ROSTER_DISPLAY_ORDER: readonly string[] = [
  "gmail",
  "calendar",
  "location",
  "messages",
  "pkm",
  "goals",
  "finance",
  "ria",
  "wallet",
  "consent",
  "files",
  "identity-verification",
];

export function compareOneRosterDisplayOrder(
  left: { id: string },
  right: { id: string },
): number {
  const rank = (id: string) => {
    const index = ROSTER_DISPLAY_ORDER.indexOf(id);
    return index < 0 ? ROSTER_DISPLAY_ORDER.length : index;
  };
  return rank(left.id) - rank(right.id);
}
