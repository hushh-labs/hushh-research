import { CacheService } from "@/lib/services/cache-service";
import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import type { FollowupList, FollowupStatus } from "@/lib/services/calendar-followups-service";

const PREFIX = "calendar_followups_all_";
const ACTIONS_PREFIX = "calendar_followups_actions_";
const ACTIONS_TTL_MS = 60_000;
/** Counts changes, so a read that was already on its way cannot put the old answer back. */
let actionChanges = 0;
let subscribed = false;
type Snapshot = { status: FollowupStatus; list: FollowupList };

/** Session-scoped presentation only; never persisted or used as action authority. */
function watchSession() {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  subscribeAuthSessionGeneration(() => {
    actionChanges += 1;
    CacheService.getInstance().invalidatePattern(PREFIX);
    CacheService.getInstance().invalidatePattern(ACTIONS_PREFIX);
  });
}
export function followupResourceKey(owner: string, account: string, revision: number, providerBinding: string) {
  watchSession();
  const session = snapshotValidatedAuthSessionOwner();
  return session?.userId === owner ? `${PREFIX}${owner}_${JSON.stringify([session.generation, account, revision, providerBinding])}` : "";
}
export function followupSnapshot(key: string) {
  return key ? CacheService.getInstance().peek<Snapshot>(key)?.data ?? null : null;
}
export function saveFollowupSnapshot(key: string, value: Snapshot) {
  if (key) CacheService.getInstance().set(key, value, 60_000);
}
export function clearFollowupSnapshot(key: string) {
  if (key) CacheService.getInstance().invalidate(key);
}

export function invalidateFollowupSnapshots(owner: string) {
  CacheService.getInstance().invalidatePattern(`${PREFIX}${owner}_`);
  invalidateMailActions(owner);
}

export function invalidateMailActions(owner: string) {
  actionChanges += 1;
  CacheService.getInstance().invalidatePattern(`${ACTIONS_PREFIX}${owner}_`);
}

/**
 * One account's email requests, kept for a minute in this session's memory. `store` is a no-op once
 * anything changed after the read began, or when the signed-in session is not the owner's.
 */
export function mailActionsSlot<T>(owner: string, account: string, day: string) {
  watchSession();
  const session = snapshotValidatedAuthSessionOwner();
  const key = session?.userId === owner ? `${ACTIONS_PREFIX}${owner}_${JSON.stringify([session.generation, account, day])}` : "";
  const startedAt = actionChanges;
  const kept = key ? CacheService.getInstance().peek<T>(key) : null;
  return {
    fresh: kept?.isFresh ? kept.data : null,
    store(value: T) {
      if (key && startedAt === actionChanges) CacheService.getInstance().set(key, value, ACTIONS_TTL_MS);
    },
  };
}
