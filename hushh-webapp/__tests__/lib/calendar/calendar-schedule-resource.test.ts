import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import {
  SCHEDULE_MAX_STALE_MS, invalidateScheduleSnapshots, scheduleDayCacheKey, scheduleDayFreshSnapshot, scheduleRangeCacheKey, storeScheduleDay, storeScheduleRange,
} from "@/lib/calendar/calendar-schedule-resource";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarBoardDay, CalendarBoardRange } from "@/lib/services/google-calendar-service";

const scheduleDaySnapshot = (key: string) => CacheService.getInstance().peek<CalendarBoardDay>(scheduleDayCacheKey(key))?.data ?? null;
const scheduleRangeSnapshot = (key: string) => CacheService.getInstance().peek<CalendarBoardRange>(scheduleRangeCacheKey(key))?.data ?? null;
const day = (date: string) => ({ date, time_zone: "Asia/Kolkata", complete: true, accounts: [] }) as unknown as CalendarBoardDay;
const range = { start_date: "2026-12-14", end_date: "2026-12-20", time_zone: "Asia/Kolkata", complete: true, accounts: [] } as unknown as CalendarBoardRange;

describe("Calendar Schedule remembered reads", () => {
  afterEach(() => { vi.useRealTimers(); CacheService.getInstance().clear(); });

  it("returns what was last stored for the same owner, day and zone, and nothing for another key", () => {
    storeScheduleDay("owner-a:2026-12-15:Asia/Kolkata", day("2026-12-15"));
    storeScheduleRange("owner-a:2026-12-14:2026-12-20", range);
    expect(scheduleDaySnapshot("owner-a:2026-12-15:Asia/Kolkata")?.date).toBe("2026-12-15");
    expect(scheduleRangeSnapshot("owner-a:2026-12-14:2026-12-20")?.start_date).toBe("2026-12-14");
    expect(scheduleDaySnapshot("owner-a:2026-12-16:Asia/Kolkata")).toBeNull();
    expect(scheduleDaySnapshot("owner-b:2026-12-15:Asia/Kolkata")).toBeNull();
  });

  it("still paints an old answer, but never calls it fresh", () => {
    vi.useFakeTimers();
    storeScheduleDay("owner-a:2026-12-15:Asia/Kolkata", day("2026-12-15"));
    expect(scheduleDayFreshSnapshot("owner-a:2026-12-15:Asia/Kolkata")).not.toBeNull();
    vi.advanceTimersByTime(SCHEDULE_MAX_STALE_MS + 1_000);
    expect(scheduleDaySnapshot("owner-a:2026-12-15:Asia/Kolkata")).not.toBeNull();
    expect(scheduleDayFreshSnapshot("owner-a:2026-12-15:Asia/Kolkata")).toBeNull();
  });

  it("forgets one owner's answers after a confirmed change, and only theirs", () => {
    storeScheduleDay("owner-a:2026-12-15:Asia/Kolkata", day("2026-12-15"));
    storeScheduleRange("owner-a:2026-12-14:2026-12-20", range);
    storeScheduleDay("owner-b:2026-12-15:Asia/Kolkata", day("2026-12-15"));
    notifyCalendarChanged("owner-a");
    expect(scheduleDaySnapshot("owner-a:2026-12-15:Asia/Kolkata")).toBeNull();
    expect(scheduleRangeSnapshot("owner-a:2026-12-14:2026-12-20")).toBeNull();
    expect(scheduleDaySnapshot("owner-b:2026-12-15:Asia/Kolkata")).not.toBeNull();
    invalidateScheduleSnapshots("owner-b");
    expect(scheduleDaySnapshot("owner-b:2026-12-15:Asia/Kolkata")).toBeNull();
  });
});
