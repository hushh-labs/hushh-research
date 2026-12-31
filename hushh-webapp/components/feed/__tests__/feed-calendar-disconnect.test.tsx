import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { FeedForYou } from "@/components/feed/feed-for-you";
import { forgetCalendarCopies } from "@/lib/calendar/calendar-schedule-resource";
import { CacheService } from "@/lib/services/cache-service";

const state = vi.hoisted(() => ({ pending: false, disconnected: false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "test", vaultOwnerToken: "test" }) }));
vi.mock("@/lib/pkm/use-memory-format", () => ({ useMemoryFormat: () => "v2" }));
vi.mock("@/lib/pkm/use-memory-pages", () => ({ useMemoryPages: () => ({ pages: [], loading: state.pending }) }));
vi.mock("@/lib/agent/pending-chat-launch", () => ({ queuePendingChatLaunch: vi.fn() }));
vi.mock("@/lib/calendar/use-calendar-connection-status", () => ({
  subscribeCalendarConnectionChanged: vi.fn(),
  useCalendarConnectionStatus: () => ({
    loaded: !state.pending || state.disconnected,
    loading: state.pending && !state.disconnected,
    connected: !state.pending && !state.disconnected,
  }),
}));
vi.mock("@/lib/calendar/use-calendar-upcoming-events", () => ({
  useCalendarUpcomingEvents: ({ isConnected }: { isConnected: boolean }) => ({
    loaded: isConnected,
    events: isConnected ? [{ id: "event-1", title: "Sample", conferenceUrl: "https://meet.google.com/sample", start: { dateTime: new Date().toISOString() } }] : [],
  }),
}));
vi.mock("@/components/feed/feed-for-you-view", () => ({
  FeedForYouView: ({ cards, memory, calendar }: { cards: unknown[]; memory: string; calendar: string }) =>
    <span>{[memory, calendar, cards.length].join("|")}</span>,
}));

it("retires saved Calendar events on disconnect even during restore, keeping Feed memory", async () => {
  const cache = CacheService.getInstance();
  const first = render(<FeedForYou active />);
  expect(first.container.textContent).toBe("empty|connected|1");
  first.unmount();
  const copies = new Map(cache.getStats().keys.map(key => [key, cache.peek(key)?.data]));
  cache.clear();
  state.pending = true;

  // The device store receives removals before its sealed index finishes loading.
  const pending = new Map(copies);
  const stop = cache.subscribeRemoval(matches => {
    for (const key of pending.keys()) if (matches(key)) pending.delete(key);
  });
  forgetCalendarCopies("owner");
  stop();

  vi.resetModules();
  const { FeedForYou: AfterRestart } = await import("@/components/feed/feed-for-you");
  const { CacheService: Cold } = await import("@/lib/services/cache-service");
  const cold = render(<AfterRestart active />);
  const restore = (entries: Map<string, unknown>) => act(() => {
    for (const [key, data] of entries) Cold.getInstance().restore(key, data, Date.now() - 5000);
  });
  restore(pending);
  expect(cold.container.textContent).toBe("empty|unknown|0");

  expect(JSON.stringify([...copies.values()])).not.toMatch(/event-1|meet\.google/);
  restore(copies);
  expect(cold.container.textContent).toBe("empty|connected|1");
  state.disconnected = true;
  cold.rerender(<AfterRestart active />);
  expect(cold.container.textContent).toBe("empty|not-connected|0");
  cold.unmount();
});
