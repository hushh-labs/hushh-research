"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";

import { FeedForYouView, type ForYouCalendar } from "@/components/feed/feed-for-you-view";
import { useAuth } from "@/hooks/use-auth";
import { queuePendingChatLaunch } from "@/lib/agent/pending-chat-launch";
import { subscribeCalendarConnectionChanged, useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { useCalendarUpcomingEvents, type RedactedCalendarEvent } from "@/lib/calendar/use-calendar-upcoming-events";
import { forYouMemoryState, todayCalendarCards, type ForYouMemory } from "@/lib/feed/for-you";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import { ROUTES } from "@/lib/navigation/routes";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { CACHE_KEYS, CACHE_TTL, CacheService } from "@/lib/services/cache-service";
import { PRIVATE_GOOGLE_CONNECTOR_CHANGED, type PrivateGoogleConnectorChangedDetail } from "@/lib/services/private-google-connections";
import { useVault } from "@/lib/vault/vault-context";

/**
 * Cards hidden with "×", per owner and local day, kept in memory only: a
 * provider event id is not written to storage, and a new day starts clean.
 */
const noHiddenCards = new Set<string>();
const hiddenCards = new Map<string, ReadonlySet<string>>();

/** What this tab last showed. It stays on screen while the parts are read again. */
type LastView = { calendarRevision?: number; memory: ForYouMemory; events: RedactedCalendarEvent[]; calendar: ForYouCalendar };

// Activity detaches the tab’s subscriptions while it is hidden. Remember only
// the revision so a Calendar disconnect also retires that hidden preview.
let calendarRevision = 0;
function retireCalendarPreview() {
  calendarRevision = Math.max(Date.now(), calendarRevision + 1);
}
if (typeof window !== "undefined") {
  subscribeCalendarConnectionChanged(retireCalendarPreview);
  window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, event => {
    const { detail } = event as CustomEvent<PrivateGoogleConnectorChangedDetail>;
    if (detail?.connector === "calendar") retireCalendarPreview();
  });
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
    userId: owner, vaultOwnerToken, isConnected: active && !calendarStatus.loading && calendarStatus.connected, windowHours: 24,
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

  const calendarNow: ForYouCalendar = !calendarStatus.loading && calendarStatus.loaded
    ? calendarStatus.connected ? "connected" : "not-connected"
    : "unknown";
  const reading = !active || calendarStatus.loading ||
    (unlocked && format === null) ||
    memoryPages.loading ||
    (Boolean(owner) && !calendarStatus.loaded && !calendarStatus.error) ||
    (calendarStatus.connected && !upcoming.loaded && !upcoming.error);

  const revision = calendarRevision;
  const cache = CacheService.getInstance();
  const cacheKey = owner && unlocked ? CACHE_KEYS.FEED_FOR_YOU(owner) : null;
  useEffect(() => {
    if (!cacheKey || reading || revision !== calendarRevision) return;
    cache.set<LastView>(
      cacheKey, { calendarRevision: revision, memory, events: [...upcoming.events], calendar: calendarNow }, CACHE_TTL.SHORT);
  }, [cache, cacheKey, revision, reading, memory, upcoming.events, calendarNow]);
  const subscribe = useCallback((notify: () => void) => {
    if (!cacheKey || !reading) return () => {};
    return cache.subscribe(event => {
      if (event.type !== "set" || event.key === cacheKey) notify();
    });
  }, [cache, cacheKey, reading]);
  const last = useSyncExternalStore(subscribe,
    () => cacheKey && reading ? cache.peek<LastView>(cacheKey)?.data ?? null : null,
    () => null);
  const lastCalendar = revision === 0 || last?.calendarRevision === revision ? last : null;
  const events = lastCalendar?.events ?? upcoming.events;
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
      calendar={lastCalendar?.calendar ?? calendarNow}
      now={now}
      onAsk={ask}
      onHide={hide}
      onOpenCalendar={() => router.push(ROUTES.CALENDAR)}
      onConnectCalendar={() => router.push(ROUTES.ONE_SETUP_CALENDAR)}
    />
  );
}
