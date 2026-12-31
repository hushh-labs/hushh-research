import type { OneLocationCircleSummary } from "@/lib/one-location/types";

/**
 * Resolve the viewer's OWN SMS/Emergency system Circle, never one they were
 * merely added to.
 *
 * A system Circle lists everyone who belongs to it, including on the
 * accounts of people who joined someone else's -- that is how an SMS Circle
 * you were added to shows up in your own Circles list at all. An unfiltered
 * `find` over that list can therefore return a circle you do not own, and
 * the backend orders Circles by recency (`list_circles`), so joining one
 * after your own was provisioned made theirs sort first. Every action that
 * assumed "my system Circle" -- Edit contacts, adding a contact -- then
 * landed on someone else's, where you are not the owner and cannot manage
 * it.
 */
export function resolveOwnSmsSystemCircleId(
  circles: readonly OneLocationCircleSummary[],
): string | null {
  return (
    circles.find((circle) => circle.isSystem && circle.role === "owner")
      ?.id ?? null
  );
}

type SmsCircleIdentity = Pick<
  OneLocationCircleSummary,
  "isSystem" | "role" | "systemKind"
>;

/**
 * Whether this is an SMS/Emergency system Circle on any server generation:
 * `systemKind` where the server sends it, the legacy `isSystem` flag where
 * it does not (Trusted is never flagged, so this cannot match it).
 */
export function isSmsSystemCircle(circle: SmsCircleIdentity): boolean {
  if (circle.systemKind) return circle.systemKind === "sms";
  return circle.isSystem === true;
}

/**
 * Someone else's SMS Circle the viewer was added to. It shows up in the
 * viewer's own Circles list (a system Circle lists everyone on it), but it
 * is not usable on the viewer's side: sharing through it cannot authorize
 * recipients (see `circleCanAuthorizeRecipient`), and managing it lands on a
 * Circle the viewer does not own. Sharing pickers and the People tab hide
 * these; the viewer's own SMS Circle (`role === "owner"`) stays visible and
 * shareable everywhere.
 */
export function isForeignSmsSystemCircle(circle: SmsCircleIdentity): boolean {
  return isSmsSystemCircle(circle) && circle.role !== "owner";
}

/**
 * Circles eligible to authorize Location share/ask actions in One Chat & Hub.
 *
 * Allows ordinary named Circles (owned or joined as member), the viewer's own
 * SMS Circle, and the viewer's own manually curated Trusted Circle (`role === "owner"`
 * expands to direct connection recipients without weakening backend Circle SQL).
 * Excludes foreign SMS Circles and non-owned Trusted Circles.
 */
export function isShareableLocationCircle(circle: SmsCircleIdentity): boolean {
  if (circle.systemKind === "trusted") return circle.role === "owner";
  return !isForeignSmsSystemCircle(circle);
}

/** Membership is owner-inclusive. Only the other people count as emergency contacts. */
export function systemCircleDetails(circle: SmsCircleIdentity, memberCount: number) {
  const sms = isSmsSystemCircle(circle);
  if (!sms && circle.systemKind !== "trusted") return null;
  const owner = circle.role === "owner";
  const count = Math.max(0, memberCount);
  const contacts = Math.max(0, count - 1);
  const members = count === 0 ? "No members yet" : owner && count === 1 ? "Only you" :
    `${count} ${count === 1 ? "member" : "members"} including ${owner ? "you" : "the owner"}`;
  const purpose = sms
    ? (owner ? "Save My Soul emergency alerts" : "Save My Soul emergency contacts for the owner")
    : (owner ? "Trusted account privileges" : "Trusted account privileges for the owner");
  const summary = sms
    ? (owner
        ? "Add emergency contacts here to alert them with your live location during a Save My Soul emergency."
        : "You can receive Save My Soul emergency alerts from the owner here.")
    : (owner
        ? "People in your Trusted Circle receive trusted privileges on your account, including viewing shared Wallet cards without extra identity verification and faster access to shared information. Add members carefully."
        : "You are in the owner's Trusted Circle with trusted sharing privileges on their account.");
  const roster = sms && owner
    ? `${members} · ${contacts} ${contacts === 1 ? "contact" : "contacts"}`
    : !sms && owner && count <= 1
      ? ""
      : members;
  return {
    purpose,
    roster,
    summary,
    description: sms
      ? `${summary} · ${roster}.`
      : (owner
          ? "Trusted account and sharing privileges. Add members carefully."
          : "Trusted sharing privileges for the owner."),
  };
}
