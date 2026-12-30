import { subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarBoardDay, CalendarBoardRange, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { snapshotVaultSessionEpoch, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * The Schedule's last answers. Coming back to Calendar shows the day at once and re-checks it
 * quietly, instead of starting from a skeleton every time. This is stale-while-revalidate: the
 * read always runs, and a snapshot only decides what is on screen until it lands.
 *
 * Held in CacheService for this tab. While the vault is unlocked, `last-copy-store` also seals
 * these entries on the device, and restores them as old after the next unlock. An old copy only
 * paints: free time, checks and every action wait for a read in this session.
 *
 * Keys carry the owner, date, time zone and every account's grant state, so a different person,
 * day, zone or reconnected account never sees another's answer. They leave out counters that
 * start again with the app, or a restored copy could never be found. Entries are dropped from
 * memory when the vault locks or the signed-in owner changes, and removed for good when a
 * Calendar connection changes.
 */
const DAY_PREFIX = "calendar_schedule_day_";
const RANGE_PREFIX = "calendar_schedule_range_";
const STATUS_PREFIX = "calendar_schedule_status_";
const FEED_PREFIX = "calendar_schedule_feed_";
const TTL_MS = 60_000;
/** Beyond this, an answer from this session still paints but no longer counts as knowledge of the calendar. */
export const SCHEDULE_MAX_STALE_MS = 10 * 60_000;
let subscribed = false;
/** Counts connection changes: nothing read before one is kept after it. */
let connectionChanges = 0;
const changeListeners = new Set<() => void>();

function ensureSubscribed() {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  const drop = () => {
    const cache = CacheService.getInstance();
    for (const prefix of [DAY_PREFIX, RANGE_PREFIX, STATUS_PREFIX, FEED_PREFIX]) cache.invalidatePattern(prefix);
  };
  let unlocked = snapshotVaultUnlockGeneration();
  subscribeVaultSessionEpoch(() => {
    // A token renewal is the same unlocked session. Dropping here would also delete the sealed copies.
    if (unlocked === snapshotVaultUnlockGeneration()) return;
    unlocked = snapshotVaultUnlockGeneration();
    drop();
  });
  subscribeAuthSessionGeneration(drop);
}

/** The full cache keys, for a screen that paints from them and hears a copy that is restored late. */
export const scheduleDayCacheKey = (key: string) => `${DAY_PREFIX}${key}`;
export const scheduleRangeCacheKey = (key: string) => `${RANGE_PREFIX}${key}`;
export const feedCalendarCacheKey = (ownerId: string) => `${FEED_PREFIX}${ownerId}`;
export const calendarStatusCacheKey = (ownerId: string) => `${STATUS_PREFIX}${ownerId}`;

function peekFresh<T>(cacheKey: string): T | null {
  ensureSubscribed();
  const snapshot = CacheService.getInstance().peek<T>(cacheKey);
  return snapshot?.isFresh ? snapshot.data : null;
}

function store<T>(cacheKey: string, value: T) {
  ensureSubscribed();
  CacheService.getInstance().set(cacheKey, value, TTL_MS);
}

/** Callers store only complete answers, and only right after the server gave them: a partial one would hide what is missing. */
export const scheduleDayFreshSnapshot = (key: string) => peekFresh<CalendarBoardDay>(scheduleDayCacheKey(key));
export const storeScheduleDay = (key: string, value: CalendarBoardDay) => store(scheduleDayCacheKey(key), value);
export const scheduleRangeFreshSnapshot = (key: string) => peekFresh<CalendarBoardRange>(scheduleRangeCacheKey(key));
export const storeScheduleRange = (key: string, value: CalendarBoardRange) => store(scheduleRangeCacheKey(key), value);
/** The connection as the Calendar page last saw it. A paint hint for that page only; every other surface reads the live status. */
export const calendarStatusCopy = (ownerId: string) => CacheService.getInstance().peek<GoogleCalendarStatus>(calendarStatusCacheKey(ownerId))?.data ?? null;
export const storeCalendarStatusCopy = (ownerId: string, value: GoogleCalendarStatus) => store(calendarStatusCacheKey(ownerId), value);

/** After a confirmed change, a remembered day or range is out of date; the next visit reads fresh. Keys begin with the owner id. */
export function invalidateScheduleSnapshots(ownerId: string) {
  const cache = CacheService.getInstance();
  cache.invalidatePattern(`${DAY_PREFIX}${ownerId}:`);
  cache.invalidatePattern(`${RANGE_PREFIX}${ownerId}:`);
}

/** Remove everything Calendar remembers for one owner, in memory and on the device; for everyone when no owner is named. */
export function removeCalendarCopies(ownerId = "") {
  const cache = CacheService.getInstance();
  if (!ownerId) return cache.invalidatePattern("calendar_");
  // Announce the Feed key even before its sealed copy has reached memory.
  const keys = cache.getStats().keys.filter(key =>
    key.startsWith("calendar_") && !key.startsWith(FEED_PREFIX) && key.includes(ownerId));
  cache.invalidateMany([...keys, feedCalendarCacheKey(ownerId)]);
}

/** A Calendar login was added, removed or replaced: forget every copy, and let no read already on its way put one back. */
export function forgetCalendarCopies(ownerId = "") {
  connectionChanges += 1;
  removeCalendarCopies(ownerId);
  for (const listener of [...changeListeners]) listener();
}

/** What a read is held to: the credential, the unlock and the connection it started under. */
export const calendarReadSession = () => `${snapshotVaultSessionEpoch()}:${snapshotVaultUnlockGeneration()}:${connectionChanges}`;
export const calendarConnectionChanges = () => connectionChanges;
export function subscribeCalendarReadSession(listener: () => void) {
  changeListeners.add(listener);
  const stop = subscribeVaultSessionEpoch(listener);
  return () => { changeListeners.delete(listener); stop(); };
}

// A private agent's logins can also be removed from Connectors, which says so with this event.
if (typeof window !== "undefined") {
  window.addEventListener("one:private-google-connector-changed", event => {
    const detail = (event as CustomEvent<{ connector?: string; reason?: string } | undefined>).detail;
    if (detail?.reason === "recheck" || (detail?.connector && detail.connector !== "calendar")) return;
    forgetCalendarCopies();
  });
}
