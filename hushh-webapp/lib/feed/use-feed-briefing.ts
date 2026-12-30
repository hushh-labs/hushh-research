"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { useAuth } from "@/hooks/use-auth";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import {
  useCalendarUpcomingEvents,
  type RedactedCalendarEvent,
} from "@/lib/calendar/use-calendar-upcoming-events";
import { useGmailNudges } from "@/lib/gmail/use-gmail-nudges";
import {
  FEED_STATE_CHANGED_EVENT,
  feedStateChangeReason,
} from "@/lib/feed/feed-events";
import { ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { GmailInformationRequestsService } from "@/lib/services/gmail-information-requests-service";
import { PrivateGoogleUnsupportedError } from "@/lib/services/private-google-connections";
import { useVault } from "@/lib/vault/vault-context";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export type FeedKycBriefing = {
  count: number;
  workflowId: string;
  receivedAt: string | null;
  createdAt: string | null;
};

export type UseFeedBriefingResult = {
  upcomingEvents: RedactedCalendarEvent[];
  pendingKyc: FeedKycBriefing | null;
  pendingKycRequests?: FeedKycBriefing[];
  needsReplyCount: number;
  kycLoading: boolean;
  kycError: boolean;
  retryKyc: () => Promise<void>;
};

/**
 * Current, owner-scoped briefing data for Feed. Unlike historical Feed rows,
 * every result here is read after vault unlock and remains in component memory.
 * This hook deliberately does not call an agent: Calendar, Gmail nudges, and
 * KYC workflows are already authoritative deterministic read models.
 */
export function useFeedBriefing({
  enabled = true,
  paused = false,
  includeCalendar = true,
  includeNudges = true,
}: {
  enabled?: boolean;
  paused?: boolean;
  includeCalendar?: boolean;
  includeNudges?: boolean;
} = {}): UseFeedBriefingResult {
  const { user, userId: ownerId } = useAuth();
  const { vaultOwnerToken: ownerToken } = useVault();
  const vaultOwnerToken = enabled ? ownerToken : null;
  const userId = enabled ? ownerId : null;
  const reading = enabled && !paused;
  const epoch = snapshotVaultSessionEpoch();
  const scope = useMemo(
    () =>
      Symbol(
        `feed-briefing:${Boolean(userId)}:${Boolean(vaultOwnerToken)}:${epoch}`,
      ),
    [userId, vaultOwnerToken, epoch],
  );
  const idTokenProvider = useCallback(
    () => user?.getIdToken() ?? Promise.resolve(""),
    [user],
  );

  const calendar = useCalendarConnectionStatus({
    userId: reading && includeCalendar ? userId : null,
    idTokenProvider: reading && includeCalendar && userId ? idTokenProvider : null,
  });
  const upcoming = useCalendarUpcomingEvents({
    userId,
    vaultOwnerToken,
    isConnected: reading && includeCalendar && calendar.connected,
    windowHours: 24,
  });
  const gmail = useGmailConnectorStatus({
    enabled: reading,
    userId,
    idTokenProvider: reading && userId ? idTokenProvider : null,
    routeHref: "/one/feed",
  });
  const gmailConnected =
    gmail.status?.connected === true && !gmail.status.revoked && gmail.status.needs_reauth !== true;
  const gmailNudges = useGmailNudges({
    userId,
    vaultOwnerToken,
    isConnected: enabled && includeNudges && gmailConnected,
    idTokenProvider: reading && userId ? idTokenProvider : null,
    limit: 10,
  });
  const [kyc, setKyc] = useState<{
    scope: symbol;
    value: FeedKycBriefing[];
  }>({ scope, value: [] });
  const [refreshKey, setRefreshKey] = useState(0);
  const [kycStatus, setKycStatus] = useState({
    scope,
    loading: false,
    error: false,
  });
  const refreshers = useRef({
    calendar: upcoming.refresh,
    gmail: gmailNudges.refresh,
  });
  useEffect(() => {
    refreshers.current = {
      calendar: upcoming.refresh,
      gmail: gmailNudges.refresh,
    };
  });
  const scheduleRefresh = useRef<(() => void) | null>(null);
  const taskId = `feed-briefing:${useId()}`;

  // General activity can affect the briefing. Document-only consent frames and
  // unread-watermark changes do not. Coalesce bursts and bound provider reads;
  // foreground + a slow visible-page fallback repair missed remote hints.
  useEffect(() => {
    if (!reading || !userId || !vaultOwnerToken) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastRefreshAt = Number.NEGATIVE_INFINITY;
    const schedule = () => {
      if (
        timer ||
        document.visibilityState === "hidden" ||
        !isVaultSessionEpochCurrent(epoch)
      )
        return;
      timer = setTimeout(
        () => {
          timer = null;
          if (
            document.visibilityState === "hidden" ||
            !isVaultSessionEpochCurrent(epoch)
          )
            return;
          lastRefreshAt = Date.now();
          if (includeCalendar && calendar.connected)
            refreshers.current.calendar();
          if (includeNudges && gmailConnected) refreshers.current.gmail();
          setRefreshKey((value) => value + 1);
        },
        Math.max(500, lastRefreshAt + 15_000 - Date.now()),
      );
    };
    const onFeed = (event: Event) => {
      if (feedStateChangeReason(event) !== "read") schedule();
    };
    scheduleRefresh.current = schedule;
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onFeed);
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      scheduleRefresh.current = null;
      if (timer) clearTimeout(timer);
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onFeed);
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [
    reading,
    scope,
    userId,
    vaultOwnerToken,
    epoch,
    calendar.connected,
    gmailConnected,
    includeCalendar,
    includeNudges,
  ]);
  usePeriodicTask(taskId, 120_000, () => scheduleRefresh.current?.(), {
    enabled: reading && Boolean(userId && vaultOwnerToken),
  });

  useEffect(() => {
    if (!userId || !vaultOwnerToken || !gmailConnected) {
      setKyc(last => last.scope === scope && !last.value.length ? last : { scope, value: [] });
      setKycStatus(last => last.scope === scope && !last.loading && !last.error ? last : { scope, loading: false, error: false });
      return;
    }

    if (!reading) return;
    let current = true;
    setKycStatus(status => status.scope === scope && status.loading && !status.error ? status : { scope, loading: true, error: false });
    void (async () => {
      try {
        if (await ownerUsesPrivateConnectorCustody(userId)) {
          if (current && isVaultSessionEpochCurrent(epoch)) {
            setKyc({ scope, value: [] });
          }
          return;
        }
        const firebaseIdToken = await idTokenProvider();
        if (!firebaseIdToken || !current || !isVaultSessionEpochCurrent(epoch))
          return;
        const result = await GmailInformationRequestsService.list({
          firebaseIdToken,
          vaultOwnerToken,
          limit: 25,
        });
        if (!current || !isVaultSessionEpochCurrent(epoch)) return;
        setKyc({
          scope,
          value: result.workflows.filter((workflow) => workflow.status === "detected")
            .map((workflow) => ({
              count: Math.max(result.total_count, 1),
              workflowId: workflow.workflow_id,
              receivedAt: workflow.received_at,
              createdAt: workflow.created_at ?? null,
            })),
        });
      } catch (error) {
        // A private briefing failure must not replace Feed's durable activity
        // with an error state. Private connector custody intentionally refuses
        // the legacy shared KYC list endpoint rather than indicating an outage.
        if (current && isVaultSessionEpochCurrent(epoch)) {
          setKyc({ scope, value: [] });
          if (!(error instanceof PrivateGoogleUnsupportedError)) {
            setKycStatus({ scope, loading: false, error: true });
          }
        }
      } finally {
        if (current && isVaultSessionEpochCurrent(epoch)) {
          setKycStatus((status) => ({ ...status, loading: false }));
        }
      }
    })();

    return () => {
      current = false;
    };
  }, [
    reading,
    gmailConnected,
    idTokenProvider,
    userId,
    vaultOwnerToken,
    scope,
    epoch,
    refreshKey,
  ]);

  const pendingKycRequests = gmailConnected && kyc.scope === scope && vaultOwnerToken ? kyc.value : [];
  return {
    upcomingEvents: upcoming.events,
    pendingKyc: pendingKycRequests[0] ?? null,
    pendingKycRequests,
    kycLoading:
      Boolean(userId && vaultOwnerToken) &&
      (gmail.loadingStatus || (kycStatus.scope === scope && kycStatus.loading)),
    kycError:
      Boolean(userId && vaultOwnerToken) &&
      (Boolean(gmail.statusError) ||
        (kycStatus.scope === scope && kycStatus.error)),
    retryKyc: async () => {
      if (!reading || !userId || !vaultOwnerToken || !isVaultSessionEpochCurrent(epoch))
        return;
      await gmail.refreshStatus({ force: true });
      if (isVaultSessionEpochCurrent(epoch))
        setRefreshKey((value) => value + 1);
    },
    needsReplyCount: reading && gmailConnected && vaultOwnerToken ? gmailNudges.nudges.filter(
      (nudge) => nudge.type === "needs_reply",
    ).length : 0,
  };
}
