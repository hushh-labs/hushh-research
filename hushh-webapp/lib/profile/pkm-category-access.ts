import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";
import type { PkmDomainAccessPresentation } from "./pkm-profile-presentation";

const LIVE_LOCATION_SOURCE = "one_location_share_grant";

/**
 * Who can read a category right now, counted from active grants: each person
 * or app once, however many grants they hold. Null means unknown, and the row
 * then shows nothing: "Private" is only ever said when it is true.
 */
export function pkmCategoryAccessLabel(params: {
  domainKey: string;
  accessEntries: readonly PkmDomainAccessPresentation[];
  activeGrants: readonly ConsentCenterEntry[];
}): string | null {
  const apps = new Set<string>();
  const people = new Set<string>();
  for (const entry of params.accessEntries) {
    if (entry.counterpartType === "self") continue;
    const holder = entry.counterpartUserId || entry.requesterLabel;
    (entry.counterpartType === "developer" ? apps : people).add(holder);
  }
  const parts: string[] = [];
  if (people.size) parts.push(`${people.size} ${people.size === 1 ? "person" : "people"}`);
  if (apps.size) parts.push(`${apps.size} ${apps.size === 1 ? "app" : "apps"}`);
  if (parts.length) return parts.join(", ");
  // Live location is shared outside Memory. Saved places stay private then, but
  // the word beside "Location" would read as if nobody could see the person.
  if (params.domainKey === "location" && params.activeGrants.some((grant) =>
    grant.metadata?.section === "public_responses" ||
    (grant.metadata?.request_source === LIVE_LOCATION_SOURCE && grant.metadata.section === "people"))) return null;
  return "Private";
}
