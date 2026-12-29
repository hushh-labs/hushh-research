import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { CacheService, CACHE_TTL } from "@/lib/services/cache-service";
import type { PublicPersonProfile, ViewerPersonProfile } from "@/lib/services/person-profile-service";
import { snapshotVaultSessionEpoch, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const prefix = "person_view_";
export type PersonProfileDisplayCopy = PublicPersonProfile &
  Pick<ViewerPersonProfile, "requestableScopes" | "scopeCatalog" | "requestHistory"> & {
    sharedLabels: string[];
    statusLabel: string;
  };

// Retire copies even if the profile has already unmounted. A silent token
// renewal keeps the same unlocked session.
if (typeof window !== "undefined") {
  const clear = () => CacheService.getInstance().invalidatePattern(prefix);
  subscribeAuthSessionGeneration(clear);
  let unlock = snapshotVaultUnlockGeneration();
  subscribeVaultSessionEpoch(() => {
    const next = snapshotVaultUnlockGeneration();
    if (unlock !== next) clear();
    unlock = next;
  });
}

export function personStatusLabel(status: ViewerPersonProfile["relationship"]["status"]) {
  return status === "connected" ? "Connected" : status.startsWith("pending") ? "Request pending" : "Not connected";
}

export function personProfileDisplayKey(owner: string, personRef: string) {
  return `${prefix}${owner}_${encodeURIComponent(personRef).replaceAll("_", "%5F")}`;
}

export function personProfileDisplay(owner: string, personRef: string) {
  const key = personProfileDisplayKey(owner, personRef);
  const cache = CacheService.getInstance();
  return {
    subscribe: (refresh: () => void) => cache.subscribe((event) => {
      if (event.type === "set" ? event.key === key : event.type === "clear" || event.keys.includes(key)) refresh();
    }),
    peek: () => cache.peek<PersonProfileDisplayCopy>(key)?.data,
    forget: () => cache.invalidate(key),
    beginRead() {
      const auth = getAuthSessionGeneration();
      const epoch = snapshotVaultSessionEpoch();
      return (profile: ViewerPersonProfile) => {
        if (profile.personRef !== personRef || auth !== getAuthSessionGeneration() ||
            epoch !== snapshotVaultSessionEpoch()) return;
        // No contact details, grant or relationship objects, or credentials.
        const { displayName, photoUrl, verifiedRole, advisorDetails, requestableScopes, scopeCatalog, requestHistory } = profile;
        cache.set<PersonProfileDisplayCopy>(key, {
          personRef, displayName, photoUrl, verifiedRole, advisorDetails, requestableScopes, scopeCatalog, requestHistory,
          statusLabel: personStatusLabel(profile.relationship.status),
          sharedLabels: profile.grants.map((grant) => grant.label),
        }, CACHE_TTL.MEDIUM);
      };
    },
  };
}
