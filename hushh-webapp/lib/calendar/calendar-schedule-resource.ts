import { subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarBoardDay, CalendarBoardRange } from "@/lib/services/google-calendar-service";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * The Schedule's last answer, kept in memory for this tab so coming back to Calendar
 * (from Mail, say) shows the day at once and re-checks it quietly, instead of starting
 * from a skeleton every time. This is stale-while-revalidate: the read always runs, and a
 * snapshot only decides what is on screen until it lands.
 *
 * Keys carry the owner, date, time zone, auth generation and every account's grant state,
 * so a different person, day, zone or reconnected account never sees another's answer.
 * Snapshots are dropped when the vault session or the signed-in owner changes, and expire
 * on their own after MAX_STALE_MS. Memory only; nothing is written to disk.
 */
const DAY_PREFIX = "calendar_schedule_day_";
const RANGE_PREFIX = "calendar_schedule_range_";
const TTL_MS = 60_000;
export const SCHEDULE_MAX_STALE_MS = 10 * 60_000;
let subscribed = false;

function ensureSubscribed() {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  const drop = () => {
    const cache = CacheService.getInstance();
    cache.invalidatePattern(DAY_PREFIX);
    cache.invalidatePattern(RANGE_PREFIX);
  };
  subscribeVaultSessionEpoch(drop);
  subscribeAuthSessionGeneration(drop);
}

function peek<T>(prefix: string, key: string): T | null {
  ensureSubscribed();
  const snapshot = CacheService.getInstance().peek<T>(`${prefix}${key}`);
  return snapshot && snapshot.ageMs <= SCHEDULE_MAX_STALE_MS ? snapshot.data : null;
}

function store<T>(prefix: string, key: string, value: T) {
  ensureSubscribed();
  CacheService.getInstance().set(`${prefix}${key}`, value, TTL_MS);
}

function peekFresh<T>(prefix: string, key: string): T | null {
  ensureSubscribed();
  const snapshot = CacheService.getInstance().peek<T>(`${prefix}${key}`);
  return snapshot?.isFresh ? snapshot.data : null;
}

/** Callers store only complete answers: a partial one would hide what is missing. */
export const scheduleDaySnapshot = (key: string) => peek<CalendarBoardDay>(DAY_PREFIX, key);
export const scheduleDayFreshSnapshot = (key: string) => peekFresh<CalendarBoardDay>(DAY_PREFIX, key);
export const storeScheduleDay = (key: string, value: CalendarBoardDay) => store(DAY_PREFIX, key, value);
export const scheduleRangeSnapshot = (key: string) => peek<CalendarBoardRange>(RANGE_PREFIX, key);
export const scheduleRangeFreshSnapshot = (key: string) => peekFresh<CalendarBoardRange>(RANGE_PREFIX, key);
export const storeScheduleRange = (key: string, value: CalendarBoardRange) => store(RANGE_PREFIX, key, value);

/** After a confirmed change, a remembered day or range is out of date; the next visit reads fresh. Keys begin with the owner id. */
export function invalidateScheduleSnapshots(ownerId: string) {
  const cache = CacheService.getInstance();
  cache.invalidatePattern(`${DAY_PREFIX}${ownerId}:`);
  cache.invalidatePattern(`${RANGE_PREFIX}${ownerId}:`);
}
