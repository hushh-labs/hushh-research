"use client";

import { useEffect, useId, useMemo, useState } from "react";

import { subscribeToDirectMessagesUpdated } from "@/lib/direct-messages/direct-message-events";
import { FEED_STATE_CHANGED_EVENT } from "@/lib/feed/feed-events";
import { FEED_LIVE_POLL_INTERVAL_MS } from "@/lib/feed/use-feed-live-refresh";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { markPeriodicTaskRan, registerPeriodicTask } from "@/lib/perf/idle-scheduler";
import { DirectMessagesService } from "@/lib/services/direct-messages-service";

type MessageCountUser = { uid: string; getIdToken: () => Promise<string> };

/** Server unread messages, independent of setup status or inbox pagination. */
export function useDirectMessagesUnreadCount(
  user: MessageCountUser | null,
  ownerId: string | null,
): number | null {
  // A new session also fences an A -> B -> A account cycle using the same user object.
  const session = useMemo(() => ({ user }), [user]);
  const [snapshot, setSnapshot] = useState<{ session: typeof session; count: number } | null>(null);
  const taskId = `messages-unread:${useId()}`;

  useEffect(() => {
    if (!user) return;
    let active = true;
    let inFlight = false;
    let queued = false;
    let revision = 0;

    const refresh = async (invalidateInFlight: boolean) => {
      if (inFlight) {
        if (invalidateInFlight) {
          revision += 1;
          queued = true;
        }
        return;
      }
      const requestedRevision = ++revision;
      inFlight = true;
      try {
        const idToken = await user.getIdToken();
        if (!active) return;
        const count = await DirectMessagesService.unreadCount({ idToken });
        if (active && requestedRevision === revision) {
          setSnapshot({ session, count });
        }
      } catch {
        // Keep the last verified count; an unavailable inbox is not empty.
      } finally {
        inFlight = false;
        if (active && queued) {
          queued = false;
          void refreshVisible(false);
        }
      }
    };
    const refreshVisible = (invalidateInFlight = false) => {
      if (document.visibilityState !== "visible" || appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
      markPeriodicTaskRan(taskId);
      return refresh(invalidateInFlight);
    };
    const refreshFromWake = () => refreshVisible(false);
    const refreshFromMutation = () => refreshVisible(true);

    const unsubscribe = subscribeToDirectMessagesUpdated((detail) => {
      if (ownerId && detail.userId === ownerId) void refreshFromMutation();
    });
    // The global Feed stream already publishes message arrivals/deletions.
    // Recount after read-only changes too, without opening another SSE.
    window.addEventListener(FEED_STATE_CHANGED_EVENT, refreshFromMutation);
    window.addEventListener("focus", refreshFromWake);
    window.addEventListener("online", refreshFromMutation);
    document.addEventListener("visibilitychange", refreshFromWake);
    const unsubscribeLifecycle = appInteractionCoordinator.subscribeLifecycle(refreshFromWake);
    const unregister = registerPeriodicTask({
      id: taskId,
      intervalMs: FEED_LIVE_POLL_INTERVAL_MS,
      run: refreshFromWake,
    });
    void refreshFromWake();

    return () => {
      active = false;
      unsubscribe();
      unsubscribeLifecycle();
      unregister();
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, refreshFromMutation);
      window.removeEventListener("focus", refreshFromWake);
      window.removeEventListener("online", refreshFromMutation);
      document.removeEventListener("visibilitychange", refreshFromWake);
    };
  }, [ownerId, session, taskId, user]);

  return snapshot?.session === session ? snapshot.count : null;
}
