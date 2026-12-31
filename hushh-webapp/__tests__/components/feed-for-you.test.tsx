// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  calendarStatus: { loaded: true, loading: false, connected: true, error: null as string | null },
  upcoming: {
    events: [] as Array<{
      id: string | null;
      title: string;
      start: { dateTime?: string; date?: string };
      end: { dateTime?: string; date?: string };
      status: string;
    }>,
    loaded: true,
    loading: false,
    error: null as string | null,
    recovery: null as string | null,
  },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { getIdToken: vi.fn().mockResolvedValue("tok") }, userId: "owner-week-1" }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultKey: "vault-key", vaultOwnerToken: "vault-token" }),
}));
vi.mock("@/lib/pkm/use-memory-format", () => ({ useMemoryFormat: () => "v2" }));
vi.mock("@/lib/pkm/use-memory-pages", () => ({
  useMemoryPages: () => ({ pages: [{ body: "# memory\n\n- Likes coffee" }], loading: false, failed: false }),
}));
vi.mock("@/lib/feed/use-pod-for-you", () => ({
  usePodForYou: () => ({ data: { status: "ready", generatedAt: null, running: false, cards: [] }, loaded: true, preparing: false }),
}));
vi.mock("@/lib/calendar/use-calendar-connection-status", () => ({
  subscribeCalendarConnectionChanged: () => () => {},
  useCalendarConnectionStatus: () => mocks.calendarStatus,
}));
vi.mock("@/lib/calendar/use-calendar-upcoming-events", () => ({
  useCalendarUpcomingEvents: () => mocks.upcoming,
}));
vi.mock("@/lib/profile/gmail-connector-store", () => ({
  useGmailConnectorStatus: () => ({ status: { connected: false, needs_reauth: false } }),
}));
vi.mock("@/lib/gmail/use-gmail-nudges", () => ({
  useGmailNudges: () => ({ nudges: [] }),
}));
vi.mock("@/lib/perf/use-periodic-task", () => ({
  useCoarseClock: () => new Date(2026, 11, 27, 10, 0).getTime(),
}));

import { FeedForYou } from "@/components/feed/feed-for-you";
import { feedCalendarCacheKey } from "@/lib/calendar/calendar-schedule-resource";
import { CACHE_TTL, CacheService } from "@/lib/services/cache-service";

describe("FeedForYou weekClear accuracy", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
    mocks.calendarStatus = { loaded: true, loading: false, connected: true, error: null };
    mocks.upcoming = { events: [], loaded: true, loading: false, error: null, recovery: null };
  });

  it("does not claim the week is clear after hiding the only upcoming event", () => {
    mocks.upcoming.events = [
      {
        id: "ev-tomorrow",
        title: "Board prep",
        start: { dateTime: new Date(2026, 11, 28, 9, 0).toISOString() },
        end: { dateTime: new Date(2026, 11, 28, 10, 0).toISOString() },
        status: "confirmed",
      },
    ];
    render(<FeedForYou active />);
    expect(screen.getByText("Board prep")).toBeInTheDocument();
    expect(screen.queryByTestId("feed-for-you-week-clear")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Hide Board prep" }));
    expect(screen.queryByText("Board prep")).toBeNull();
    expect(screen.queryByTestId("feed-for-you-week-clear")).toBeNull();
  });

  it("does not claim the week is clear from a stale cached empty list before live events load", () => {
    CacheService.getInstance().set(feedCalendarCacheKey("owner-week-1"), [], CACHE_TTL.SHORT);
    mocks.upcoming = { events: [], loaded: false, loading: true, error: null, recovery: null };
    render(<FeedForYou active />);
    expect(screen.queryByTestId("feed-for-you-week-clear")).toBeNull();
  });

  it("shows Nothing on your calendar for 7 days only when a live completed reading is truly empty", () => {
    render(<FeedForYou active />);
    expect(screen.getByTestId("feed-for-you-week-clear")).toBeInTheDocument();
  });
});
