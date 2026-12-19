import { beforeEach, describe, expect, it, vi } from "vitest";
import { CacheService } from "@/lib/services/cache-service";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { calendarReadQuery } from "@/lib/services/google-calendar-transport";
import {
  activityPageKey, invitationBoardKey, invitationWindow, readActivityPage, rememberedActivityPage, warmInvitations,
} from "@/lib/calendar/calendar-warm-reads";

const reads = vi.hoisted(() => ({ invitations: vi.fn(), holds: vi.fn(), activity: vi.fn() }));
vi.mock("@/lib/calendar/calendar-invitation-reads", () => ({ readInvitations: reads.invitations, readInvitationHolds: reads.holds }));
vi.mock("@/lib/services/calendar-insights-activity-service", () => ({ readCalendarActivity: reads.activity }));

const zone = "UTC", today = "2026-12-18";
const base = (userId: string) => ({ userId, accountId: "acct-1", accountEmail: "a@example.com", zone, today, getIdToken: async () => "token", signal: new AbortController().signal, isCurrent: () => true });
const key = (userId: string) => invitationBoardKey(userId, { accountId: "acct-1", accountEmail: "a@example.com", zone, window: invitationWindow(today, today, zone) });
const peek = (k: string) => CacheService.getInstance().peek(k);

describe("Calendar warm reads", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
    reads.invitations.mockReset().mockResolvedValue({ invitations: [], custody: "shared" });
    reads.holds.mockReset().mockResolvedValue({ open: new Map(), offersEnabled: true });
    reads.activity.mockReset().mockResolvedValue({ activity: [], history: [] });
  });

  it("drops only the changing owner's remembered Calendar reads and asks the server for a fresh copy", async () => {
    await warmInvitations(base("owner-1"));
    await warmInvitations(base("owner-2"));
    const page = (userId: string) => activityPageKey({ userId, accountId: "acct-1", mode: "activity", today, zone, ownerGeneration: 1, epoch: 1, grant: "g" });
    const request = (userId: string) => ({ key: page(userId), accountId: "acct-1", accountEmail: null, today, zone, mode: "activity" as const, getIdToken: async () => "token", signal: new AbortController().signal });
    await Promise.all([readActivityPage(request("owner-1")), readActivityPage(request("owner-1"))]);
    await readActivityPage(request("owner-2"));
    expect(reads.activity).toHaveBeenCalledTimes(2);
    expect(rememberedActivityPage(page("owner-1"))).not.toBeNull();

    notifyCalendarChanged("owner-1");

    expect(peek(key("owner-1"))).toBeNull();
    expect(rememberedActivityPage(page("owner-1"))).toBeNull();
    // Negative control: another owner's copies survive.
    expect(peek(key("owner-2"))).not.toBeNull();
    expect(rememberedActivityPage(page("owner-2"))).not.toBeNull();
    // Display reads skip the hub's short copy for a minute after a change; writes and other reads never do.
    expect(calendarReadQuery("insights")).toBe("?refresh=1");
    expect(calendarReadQuery("proposals")).toBe("");
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    expect(calendarReadQuery("insights")).toBe("");
    later.mockRestore();
  });

  it("remembers a whole activity page but never a partial one, so a warning is not shown again on reopening", async () => {
    const page = (userId: string) => activityPageKey({ userId, accountId: "acct-1", mode: "history", today, zone, ownerGeneration: 1, epoch: 1, grant: "g" });
    const request = (userId: string) => ({ key: page(userId), accountId: "acct-1", accountEmail: null, today, zone, mode: "history" as const, getIdToken: async () => "token", signal: new AbortController().signal });
    reads.activity.mockResolvedValueOnce({ activity: [], history: [], complete: false });
    await readActivityPage(request("owner-1"));
    expect(rememberedActivityPage(page("owner-1"))).toBeNull();
    reads.activity.mockResolvedValueOnce({ activity: [], history: [], complete: true, memory_complete: false });
    await readActivityPage(request("owner-2"));
    expect(rememberedActivityPage(page("owner-2"))).toBeNull();
    reads.activity.mockResolvedValueOnce({ activity: [], history: [], complete: true, memory_complete: true });
    await readActivityPage(request("owner-3"));
    expect(rememberedActivityPage(page("owner-3"))).not.toBeNull();
  });
});
