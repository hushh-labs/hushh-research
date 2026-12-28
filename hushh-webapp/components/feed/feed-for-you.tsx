"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { FeedForYouView, type ForYouCalendar } from "@/components/feed/feed-for-you-view";
import { useAuth } from "@/hooks/use-auth";
import { queuePendingChatLaunch } from "@/lib/agent/pending-chat-launch";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { useCalendarUpcomingEvents } from "@/lib/calendar/use-calendar-upcoming-events";
import { forYouMemoryState, inboxSummary, todayCalendarCards, upcomingCalendarCards } from "@/lib/feed/for-you";
import { usePodForYou } from "@/lib/feed/use-pod-for-you";
import { useGmailNudges } from "@/lib/gmail/use-gmail-nudges";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import { ROUTES } from "@/lib/navigation/routes";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { useVault } from "@/lib/vault/vault-context";

/**
 * Cards hidden with "×", per owner and local day, kept in memory only: a
 * provider event id is not written to storage, and a new day starts clean.
 */
const hiddenCards = new Map<string, ReadonlySet<string>>();

function localDay(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** For you, read from the owner's own memory, Calendar and Gmail, plus the sandbox's picks. */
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
  // Private Sandbox owners only: they are the ones with the paged memory.md.
  const picks = usePodForYou({ userId: owner, enabled: active && unlocked && format === "v2" });

  const idTokenProvider = useCallback(() => user?.getIdToken() ?? Promise.resolve(""), [user]);
  const calendarStatus = useCalendarConnectionStatus({
    userId: active ? owner : null,
    idTokenProvider: active && owner ? idTokenProvider : null,
  });
  // A week ahead, so a day with nothing left still shows what is coming.
  const upcoming = useCalendarUpcomingEvents({
    userId: owner, vaultOwnerToken, isConnected: active && calendarStatus.connected, windowHours: 24 * 8,
  });
  const gmail = useGmailConnectorStatus({
    userId: active ? owner : null,
    idTokenProvider: active && owner ? idTokenProvider : null,
    routeHref: "/one/feed",
  });
  const gmailConnected = gmail.status?.connected === true && gmail.status.needs_reauth !== true;
  const nudges = useGmailNudges({
    userId: owner,
    vaultOwnerToken,
    isConnected: active && gmailConnected,
    idTokenProvider: owner ? idTokenProvider : null,
    limit: 10,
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

  const cards = useMemo(
    () => todayCalendarCards(upcoming.events, now).filter((card) => !hidden.has(card.id)),
    [upcoming.events, now, hidden],
  );
  const comingUp = useMemo(
    () => upcomingCalendarCards(upcoming.events, now).filter((card) => !hidden.has(card.id)),
    [upcoming.events, now, hidden],
  );
  const inbox = useMemo(
    () => (hidden.has("gmail:needs-reply") ? null : inboxSummary(nudges.nudges)),
    [nudges.nudges, hidden],
  );
  const suggestions = useMemo(
    () => (picks.data?.cards ?? []).filter((card) => !hidden.has(`pick:${card.id}`)),
    [picks.data, hidden],
  );
  const calendar: ForYouCalendar = calendarStatus.loaded
    ? calendarStatus.connected ? "connected" : "not-connected"
    : "unknown";
  const loading =
    (unlocked && format === null) ||
    memoryPages.loading ||
    (Boolean(owner) && !calendarStatus.loaded && !calendarStatus.error) ||
    (calendarStatus.connected && !upcoming.loaded && !upcoming.error);

  const ask = useCallback((prompt: string) => {
    queuePendingChatLaunch({ prompt });
    router.push(ROUTES.HOME);
  }, [router]);

  return (
    <FeedForYouView
      memory={memory}
      loading={loading}
      cards={cards}
      upcoming={comingUp}
      weekClear={calendar === "connected" && upcoming.loaded && !upcoming.error && !cards.length && !comingUp.length}
      inbox={inbox}
      suggestions={suggestions}
      picks={format === "v2"
        ? {
            preparing: picks.preparing,
            status: picks.failed ? "failed" : (picks.data?.status ?? null),
            generatedAt: picks.data?.generatedAt ?? null,
          }
        : null}
      onRetryPicks={format === "v2" ? picks.retry ?? undefined : undefined}
      calendar={calendar}
      now={now}
      onAsk={ask}
      onHide={hide}
      onOpenCalendar={() => router.push(ROUTES.CALENDAR)}
      onConnectCalendar={() => router.push(ROUTES.ONE_SETUP_CALENDAR)}
      onOpenMail={() => router.push(ROUTES.GMAIL)}
    />
  );
}
