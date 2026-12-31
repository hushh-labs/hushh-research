/** Saved with a cancellation when the owner gives no reason. A private agent will not cancel without one. */
export const NO_CANCEL_REASON = "No reason given";

/**
 * Both hosts ask Google to notify every guest and send no text of their own, so the reason stays with the owner.
 * `guests` counts everyone but the owner. Leave it out while the list is still unknown.
 */
export function cancelGuestNote(guests?: number): string {
  if (guests === 0) return "Only you will see the reason.";
  return `Google will email ${guests === undefined ? "any guests" : guests === 1 ? "your guest" : "all your guests"}. They won't see your reason.`;
}
