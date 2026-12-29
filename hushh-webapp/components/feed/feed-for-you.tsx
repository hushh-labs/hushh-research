"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { FeedForYouView, type ForYouCalendar } from "@/components/feed/feed-for-you-view";
import { useAuth } from "@/hooks/use-auth";
import { queuePendingChatLaunch } from "@/lib/agent/pending-chat-launch";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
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
const hiddenCards = new Map<string, ReadonlySet<string>>();

/** What this tab last showed. It stays on screen while the parts are read again. */
type LastView = { memory: ForYouMemory; events: RedactedCalendarEvent[]; calendar: ForYouCalendar };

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

  const format = useMemoryFormat(owner, unlocked);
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
    userId: owner, vaultOwnerToken, isConnected: active && calendarStatus.connected, windowHours: 24,
  });

  // One shared minute clock for the app: ticks after a frame and never while hidden.
  const now = useCoarseClock(60_000, { enabled: active });
  const hiddenKey = `${owner ?? ""}:${localDay(now)}`;
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => hiddenCards.get(hiddenKey) ?? new Set());
  useEffect(() => setHidden(hiddenCards.get(hiddenKey) ?? new Set()), [hiddenKey]);
  const hide = useCallback((cardId: string) => {
    const next = new Set(hiddenCards.get(hiddenKey) ?? []).add(cardId);
    hiddenCards.set(hiddenKey, next);
    setHidden(next);
  }, [hiddenKey]);

  const calendarNow: ForYouCalendar = calendarStatus.loaded
    ? calendarStatus.connected ? "connected" : "not-connected"
    : "unknown";
  const reading = !active ||
    (unlocked && format === null) ||
    memoryPages.loading ||
    (Boolean(owner) && !calendarStatus.loaded && !calendarStatus.error) ||
    (calendarStatus.connected && !upcoming.loaded && !upcoming.error);

  const cacheKey = owner ? CACHE_KEYS.FEED_FOR_YOU(owner) : null;
  useEffect(() => {
    if (!cacheKey || !unlocked || reading) return;
    CacheService.getInstance().set<LastView>(
      cacheKey, { memory, events: [...upcoming.events], calendar: calendarNow }, CACHE_TTL.SHORT);
  }, [cacheKey, unlocked, reading, memory, upcoming.events, calendarNow]);
  const last = cacheKey && unlocked && reading ? CacheService.getInstance().peek<LastView>(cacheKey)?.data ?? null : null;
  const events = last?.events ?? upcoming.events;
  const cards = useMemo(
    () => todayCalendarCards(events, now).filter((card) => !hidden.has(card.id)),
    [events, now, hidden],
  );

  const ask = useCallback((prompt: string) => {
    queuePendingChatLaunch({ prompt });
    router.push(ROUTES.HOME);
  }, [router]);

  return (
    <FeedForYouView
      memory={last?.memory ?? memory}
      loading={reading && !last}
      cards={cards}
      calendar={last?.calendar ?? calendarNow}
      now={now}
      onAsk={ask}
      onHide={hide}
      onOpenCalendar={() => router.push(ROUTES.CALENDAR)}
      onConnectCalendar={() => router.push(ROUTES.ONE_SETUP_CALENDAR)}
    />
  );
}
