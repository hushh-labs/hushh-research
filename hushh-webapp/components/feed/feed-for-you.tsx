"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";

import { FeedForYouView, type ForYouCalendar } from "@/components/feed/feed-for-you-view";
import { useAuth } from "@/hooks/use-auth";
import { queuePendingChatLaunch } from "@/lib/agent/pending-chat-launch";
import { calendarConnectionChanges, feedCalendarCacheKey, forgetCalendarCopies } from "@/lib/calendar/calendar-schedule-resource";
import { subscribeCalendarConnectionChanged, useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { useCalendarUpcomingEvents, type RedactedCalendarEvent } from "@/lib/calendar/use-calendar-upcoming-events";
import { forYouMemoryState, todayCalendarCards, type ForYouMemory } from "@/lib/feed/for-you";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import { ROUTES } from "@/lib/navigation/routes";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { CACHE_KEYS, CACHE_TTL, CacheService } from "@/lib/services/cache-service";
import { useVault } from "@/lib/vault/vault-context";

/**
 * Cards hidden with "×", per owner and local day, kept in memory only: a
 * provider event id is not written to storage, and a new day starts clean.
 */
const noHiddenCards = new Set<string>();
const hiddenCards = new Map<string, ReadonlySet<string>>();

// Provider IDs and Meet links belong only to this running session.
const liveEvents = new WeakMap<RedactedCalendarEvent[], RedactedCalendarEvent[]>();

if (typeof window !== "undefined") {
  subscribeCalendarConnectionChanged(owner => forgetCalendarCopies(owner ?? ""));
}

function useLastCopy<T>(key: string | null) {
  const cache = CacheService.getInstance();
  const subscribe = useCallback((notify: () => void) => {
    if (!key) return () => {};
    return cache.subscribe(event => {
      if (event.type !== "set" || event.key === key) notify();
    });
  }, [cache, key]);
  return useSyncExternalStore(subscribe,
    () => key ? cache.peek<T>(key)?.data ?? null : null,
    () => null);
}

function localDay(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** For you, read from the owner's own memory and Calendar. */
export function FeedForYou({ active }: { active: boolean }) {
  const router = useRouter();
  const { user, userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const owner = userId ?? null;
  const unlocked = Boolean(owner && vaultKey && vaultOwnerToken);

  const format = useMemoryFormat(owner, active && unlocked);
  const memoryPages = useMemoryPages({
    userId: owner, vaultKey, vaultOwnerToken, enabled: active && unlocked && format === "v2",
  });
  const memory = forYouMemoryState({
    format, pages: memoryPages.pages, loading: memoryPages.loading, failed: memoryPages.failed,
  });

  const idTokenProvider = useCallback(() => user?.getIdToken() ?? Promise.resolve(""), [user]);
  const calendarStatus = useCalendarConnectionStatus({
    userId: active ? owner : null,
    idTokenProvider: active && owner ? idTokenProvider : null,
  });
  const upcoming = useCalendarUpcomingEvents({
    userId: owner, vaultOwnerToken, isConnected: active && unlocked && !calendarStatus.loading && calendarStatus.connected, windowHours: 24,
  });

  // One shared minute clock for the app: ticks after a frame and never while hidden.
  const now = useCoarseClock(60_000, { enabled: active });
  const hiddenKey = `${owner ?? ""}:${localDay(now)}`;
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => hiddenCards.get(hiddenKey) ?? noHiddenCards);
  useEffect(() => setHidden(hiddenCards.get(hiddenKey) ?? noHiddenCards), [hiddenKey]);
  const hide = useCallback((cardId: string) => {
    const next = new Set(hiddenCards.get(hiddenKey) ?? []).add(cardId);
    hiddenCards.set(hiddenKey, next);
    setHidden(next);
  }, [hiddenKey]);

  const cache = CacheService.getInstance();
  const memoryKey = owner && unlocked ? CACHE_KEYS.FEED_FOR_YOU(owner) : null;
  const calendarKey = owner && unlocked ? feedCalendarCacheKey(owner) : null;
  const readingMemory = !active || (unlocked && format === null) || memoryPages.loading;
  const last = useLastCopy<{ memory: ForYouMemory }>(readingMemory ? memoryKey : null);
  useEffect(() => {
    if (!memoryKey) return;
    // Older copies bundled events with memory. Keep only the memory field when one arrives.
    if (!readingMemory) cache.set(memoryKey, { memory }, CACHE_TTL.SHORT);
    else if (last && "events" in last) cache.set(memoryKey, { memory: last.memory }, CACHE_TTL.SHORT);
  }, [cache, memoryKey, readingMemory, memory, last]);

  const revision = calendarConnectionChanges();
  const known = calendarStatus.loaded && !calendarStatus.loading && !calendarStatus.error;
  const disconnected = (known && !calendarStatus.connected)
    || Boolean(upcoming.recovery && upcoming.recovery !== "retry");
  const current = active && unlocked && known && calendarStatus.connected && upcoming.loaded && !upcoming.error;
  const savedEvents = useLastCopy<RedactedCalendarEvent[]>(!disconnected && !current ? calendarKey : null);
  useEffect(() => {
    if (!calendarKey || revision !== calendarConnectionChanges()) return;
    if (disconnected) cache.invalidate(calendarKey);
    else if (current) {
      const preview = upcoming.events.map(({ title, start, end, status }) => ({ id: null, title, start, end, status }));
      liveEvents.set(preview, upcoming.events);
      cache.set(calendarKey, preview, CACHE_TTL.SHORT);
    }
  }, [cache, calendarKey, revision, disconnected, current, upcoming.events]);
  const events = savedEvents ? liveEvents.get(savedEvents) ?? savedEvents : current ? upcoming.events : null;
  const calendar: ForYouCalendar = disconnected ? "not-connected"
    : savedEvents || (known && calendarStatus.connected) ? "connected" : "unknown";
  const reading = readingMemory || (unlocked && !disconnected && !current && !calendarStatus.error && !upcoming.error);
  const cards = useMemo(
    () => !events ? [] : todayCalendarCards(events, now).filter((card) => !hidden.has(card.id)),
    [events, now, hidden],
  );

  const ask = useCallback((prompt: string) => {
    queuePendingChatLaunch({ prompt });
    router.push(ROUTES.HOME);
  }, [router]);

  return (
    <FeedForYouView
      memory={last?.memory ?? memory}
      loading={reading && !last && !savedEvents}
      cards={cards}
      calendar={calendar}
      now={now}
      onAsk={ask}
      onHide={hide}
      onOpenCalendar={() => router.push(ROUTES.CALENDAR)}
      onConnectCalendar={() => router.push(ROUTES.ONE_SETUP_CALENDAR)}
    />
  );
}
