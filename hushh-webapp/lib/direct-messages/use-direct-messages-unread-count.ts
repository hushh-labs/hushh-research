"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { afterMotion } from "@hushh/morphy/physics/motion-activity";

import { subscribeToDirectMessagesUpdated } from "@/lib/direct-messages/direct-message-events";
import { FEED_STATE_CHANGED_EVENT } from "@/lib/feed/feed-events";
import { FEED_LIVE_POLL_INTERVAL_MS } from "@/lib/feed/use-feed-live-refresh";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { markPeriodicTaskRan, registerPeriodicTask } from "@/lib/perf/idle-scheduler";
import { DirectMessagesResourceService } from "@/lib/services/direct-messages-resource-service";
import { DirectMessagesService } from "@/lib/services/direct-messages-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

type MessageCountUser = { uid: string; getIdToken: () => Promise<string> };

/** Server unread messages, independent of setup status or inbox pagination. */
export function useDirectMessagesUnreadCount(
  user: MessageCountUser | null,
  ownerId: string | null,
): number | null {
  // A new session also fences an A -> B -> A account cycle using the same user object.
  const session = useMemo(() => ({ user, ownerId }), [user, ownerId]);
  const [snapshot, setSnapshot] = useState<{ session: typeof session; count: number } | null>(null);
  const taskId = `messages-unread:${useId()}`;

  useEffect(() => {
    if (!user) return;
    let active = true;
    let inFlight = false;
    let queued = false;
    let revision = 0;
    let published: number | null = null;
    let cancelPublication: (() => void) | undefined;

    const refresh = async (invalidateInFlight: boolean) => {
      if (inFlight) {
        if (invalidateInFlight) {
          revision += 1;
          queued = true;
        }
        return;
      }
      const requestedRevision = ++revision;
      const generation = snapshotVaultUnlockGeneration();
      const epoch = snapshotVaultSessionEpoch();
      const lease = ownerId ? DirectMessagesResourceService.beginRequest(ownerId) : null;
      const current = () => active && requestedRevision === revision;
      inFlight = true;
      try {
        const idToken = await user.getIdToken();
        if (!current()) return;
        const count = await DirectMessagesService.unreadCount({ idToken });
        if (!current()) return;
        const publish = () => {
          if (!current()) return;
          // A mutation can discard the copy even when the count is unchanged.
          if (ownerId && lease && isVaultSessionEpochCurrent(epoch) &&
              DirectMessagesResourceService.peek(ownerId)?.unreadCount !== count) {
            DirectMessagesResourceService.writeUnreadCount(ownerId, lease, count);
          }
          if (count === published) return;
          published = count;
          setSnapshot({ session, count });
        };
        // Only a passive recount can wait. Initial reads and live changes are immediate.
        // The unlock check covers that wait alone. On a first read it would drop the
        // count of anyone who unlocks while it loads, and leave no badge until the next poll.
        if (published === null || count === published || invalidateInFlight) publish();
        else cancelPublication = afterMotion(() => {
          if (isVaultUnlockGenerationCurrent(generation)) publish();
        });
      } catch {
        // Keep the last verified count; an unavailable inbox is not empty.
      } finally {
        inFlight = false;
        if (active && queued) {
          queued = false;
          void refreshVisible(true);
        }
      }
    };
    const refreshVisible = (invalidateInFlight = false) => {
      cancelPublication?.();
      cancelPublication = undefined;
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
      cancelPublication?.();
      unsubscribe();
      unsubscribeLifecycle();
      unregister();
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, refreshFromMutation);
      window.removeEventListener("focus", refreshFromWake);
      window.removeEventListener("online", refreshFromMutation);
      document.removeEventListener("visibilitychange", refreshFromWake);
    };
  }, [ownerId, session, taskId, user]);

  if (snapshot?.session === session) return snapshot.count;
  return user && ownerId ? DirectMessagesResourceService.peek(ownerId)?.unreadCount ?? null : null;
}
