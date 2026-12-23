/** Shared display order for the One dashboard and its onboarding preview. */
const ROSTER_DISPLAY_ORDER: readonly string[] = [
  "consent",
  "location",
  "gmail",
  "calendar",
  "finance",
  "ria",
  "wallet",
  "pkm",
  "files",
  "messages",
  "identity-verification",
];

export function compareOneRosterDisplayOrder(
  left: { id: string },
  right: { id: string },
): number {
  const rank = (id: string) => {
    if (id === "goals") return ROSTER_DISPLAY_ORDER.length + 1;
    const index = ROSTER_DISPLAY_ORDER.indexOf(id);
    return index < 0 ? ROSTER_DISPLAY_ORDER.length : index;
  };
  return rank(left.id) - rank(right.id);
}
