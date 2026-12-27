import { CacheService } from "@/lib/services/cache-service";
import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { FollowupList, FollowupStatus } from "@/lib/services/calendar-followups-service";

const PREFIX = "calendar_followups_all_";
const ACTIONS_PREFIX = "calendar_followups_actions_";
const ACTIONS_TTL_MS = 60_000;
/** A private agent says so when a Google login or a mailbox grant changes. */
const CONNECTOR_EVENTS = ["one:private-google-connector-changed", "one:private-mail-grants-changed"];
/** Counts locks, sign-ins and connector changes: nothing read before one is used or kept after it. */
let boundaryChanges = 0;
/** Counts the owner's own changes, so a read that was already on its way cannot put the old answer back. */
let actionChanges = 0;
let subscribed = false;
type Snapshot = { status: FollowupStatus; list: FollowupList };

function forgetAll() {
  boundaryChanges += 1;
  CacheService.getInstance().invalidatePattern(PREFIX);
  CacheService.getInstance().invalidatePattern(ACTIONS_PREFIX);
}

/** Session-scoped presentation only; never persisted or used as action authority. */
function watchSession() {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  subscribeAuthSessionGeneration(forgetAll);
  subscribeVaultSessionEpoch(forgetAll);
  for (const name of CONNECTOR_EVENTS) window.addEventListener(name, forgetAll);
}
export function followupResourceKey(owner: string, account: string, revision: number, providerBinding: string) {
  watchSession();
  const session = snapshotValidatedAuthSessionOwner();
  return session?.userId === owner ? `${PREFIX}${owner}_${JSON.stringify([session.generation, account, revision, providerBinding])}` : "";
}
export function followupSnapshot(key: string) {
  return key ? CacheService.getInstance().peek<Snapshot>(key)?.data ?? null : null;
}
/** Take this before a read. It answers false once a lock, sign-in or connector change overtook the read. */
export function followupReadFence(): () => boolean {
  watchSession();
  const startedAt = boundaryChanges, epoch = snapshotVaultSessionEpoch();
  return () => startedAt === boundaryChanges && isVaultSessionEpochCurrent(epoch);
}
/** Part of every shared read's key, so one asked for after a change never joins an older one. */
export function followupReadGeneration(): string {
  watchSession();
  return `${boundaryChanges}.${actionChanges}`;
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
 * One account's email requests, kept for a minute in this session's memory under the exact
 * connected login (`grant`), so a reconnected account never sees what the old one left behind.
 * `current` is false, and `store` does nothing, once anything changed after the read began.
 */
export function mailActionsSlot<T>(owner: string, account: string, grant: string, day: string) {
  const unchangedBoundary = followupReadFence();
  const session = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  const key = session?.userId === owner ? `${ACTIONS_PREFIX}${owner}_${JSON.stringify([session.generation, epoch, account, grant, day])}` : "";
  const startedAt = actionChanges;
  const kept = key ? CacheService.getInstance().peek<T>(key) : null;
  const current = () => startedAt === actionChanges && unchangedBoundary();
  return {
    fresh: kept?.isFresh ? kept.data : null,
    current,
    store(value: T) {
      if (key && current()) CacheService.getInstance().set(key, value, ACTIONS_TTL_MS);
    },
  };
}
