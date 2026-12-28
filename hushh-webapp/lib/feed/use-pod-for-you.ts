"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import {
  getPodForYou,
  refreshPodForYou,
  type PodForYou,
} from "@/lib/services/pod-feed-for-you";
import {
  isVaultUnlockGenerationCurrent,
  snapshotVaultUnlockGeneration,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

/** A refresh asked for this recently is not asked for again; the sandbox decides staleness. */
const REFRESH_GAP_MS = 5 * 60_000;
const POLL_MS = 5_000;
/** The sandbox gives a generation 150 s; stop watching a little after. */
const POLL_LIMIT_MS = 180_000;
/** Bounded consecutive failed reads tolerated while the sandbox is still making cards. */
const MAX_POLL_RETRIES = 3;

const lastRefresh = new Map<string, number>();
/** The last cards read during the current unlock, shown at once until a newer read lands. */
const lastSeen = new Map<string, PodForYou>();

let unlockGeneration = snapshotVaultUnlockGeneration();
subscribeVaultSessionEpoch(() => {
  // Silent token renewal advances session epoch only; unlock generation moves on lock/unlock/rotation.
  const currentGeneration = snapshotVaultUnlockGeneration();
  if (currentGeneration === unlockGeneration) return;
  unlockGeneration = currentGeneration;
  lastSeen.clear();
  lastRefresh.clear();
});

/** Asks the sandbox for today's cards unless this owner asked a moment ago. */
export async function requestForYouRefresh(userId: string, isCurrent?: () => boolean, now = Date.now()) {
  const last = lastRefresh.get(userId);
  if (last !== undefined && now - last < REFRESH_GAP_MS) return null;
  lastRefresh.set(userId, now);
  return refreshPodForYou(isCurrent).catch(() => null);
}

export type UsePodForYouResult = {
  data: PodForYou | null;
  loaded: boolean;
  /** The first read is in flight, or the sandbox is making cards now. */
  preparing: boolean;
  /** True when generation reported failure or bounded polling retries ran out. */
  failed: boolean;
  /** Retries loading today's cards. Null while the sandbox waits after a failed run. */
  retry: (() => void) | null;
};

type PodForYouState = {
  key: string;
  data: PodForYou | null;
  loaded: boolean;
  polling: boolean;
  pollFailed: boolean;
};

const EMPTY_STATE: PodForYouState = {
  key: "",
  data: null,
  loaded: false,
  polling: false,
  pollFailed: false,
};

/**
 * The sandbox's For you cards for a Private Sandbox owner. On open it shows the
 * last cards read during the current unlock, reads the stored ones, asks for a
 * refresh, then reads again and keeps polling while a generation runs (with
 * bounded retry on transient failures before settling to failed). Locking the
 * vault clears all remembered and visible cards immediately, while silent token
 * renewals keep them visible.
 */
export function usePodForYou({ userId, enabled }: { userId: string | null; enabled: boolean }): UsePodForYouResult {
  const generation = useSyncExternalStore(
    subscribeVaultSessionEpoch,
    snapshotVaultUnlockGeneration,
    snapshotVaultUnlockGeneration,
  );
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [coolingDown, setCoolingDown] = useState(false);
  const [state, setState] = useState<PodForYouState>(EMPTY_STATE);
  const key = enabled && userId ? `${userId}:${generation}` : "";

  const retry = useCallback(() => {
    if (!userId) return;
    lastRefresh.delete(userId);
    setRetryAttempt((attempt) => attempt + 1);
  }, [userId]);

  useEffect(() => {
    if (!key || !userId) {
      setState((previous) => (
        previous.key === "" && previous.data === null && !previous.loaded && !previous.polling && !previous.pollFailed
          ? previous
          : EMPTY_STATE
      ));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Cleanup runs when the key changes, so a stopped effect is a stale owner or unlock generation.
    let stopped = false;
    const current = () => !stopped && isVaultUnlockGenerationCurrent(generation);
    const started = Date.now();
    const remembered = lastSeen.get(key) ?? null;
    let activeData: PodForYou | null = remembered;
    let makingCards = Boolean(remembered?.running);
    let consecutiveFailures = 0;

    setCoolingDown(false);
    setState({
      key,
      data: remembered,
      loaded: remembered !== null,
      polling: makingCards,
      pollFailed: false,
    });

    const schedulePoll = () => {
      timer = setTimeout(() => void read(true), POLL_MS);
    };

    const settlePollFailed = () => {
      makingCards = false;
      const settled = activeData ? { ...activeData, running: false } : null;
      activeData = settled;
      if (settled) lastSeen.set(key, settled);
      else lastSeen.delete(key);
      setState({ key, data: settled, loaded: true, polling: false, pollFailed: true });
    };

    // The sandbox starts its run before it answers "started", so `running` is
    // already true on the first read and polling follows it to the end.
    const read = async (follow: boolean) => {
      const data = await getPodForYou(current).catch(() => null);
      if (stopped || !current()) return;
      if (data) {
        consecutiveFailures = 0;
        activeData = data;
        makingCards = data.running;
        lastSeen.set(key, data);
        if (follow && data.running) {
          if (Date.now() - started < POLL_LIMIT_MS) {
            setState({ key, data, loaded: true, polling: true, pollFailed: false });
            schedulePoll();
          } else {
            settlePollFailed();
          }
          return;
        }
        setState({ key, data, loaded: true, polling: false, pollFailed: false });
        return;
      }

      // The early read only adds what it found; the read after the refresh settles.
      if (!follow) return;

      if (makingCards) {
        consecutiveFailures += 1;
        if (consecutiveFailures <= MAX_POLL_RETRIES && Date.now() - started < POLL_LIMIT_MS) {
          setState((previous) => ({
            key,
            data: previous.key === key ? previous.data : activeData,
            loaded: true,
            polling: true,
            pollFailed: false,
          }));
          schedulePoll();
          return;
        }
        settlePollFailed();
        return;
      }

      setState((previous) => ({
        key,
        data: previous.key === key ? previous.data : activeData,
        loaded: true,
        polling: false,
        pollFailed: false,
      }));
    };

    void (async () => {
      // Stored cards first: an awake sandbox answers at once, a sleeping one is skipped.
      if (!remembered) await read(false);
      if (stopped || !current()) return;
      const refreshed = await requestForYouRefresh(userId, current);
      if (stopped || !current()) return;
      setCoolingDown(refreshed === "cooldown");
      if (refreshed === "started" || refreshed === "running") {
        makingCards = true;
      }
      await read(true);
    })();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, userId, generation, retryAttempt]);

  const mine = state.key === key && key !== "";
  const data = mine ? state.data : null;
  const failed = mine && (state.pollFailed || data?.status === "failed");
  const preparing = mine && !state.pollFailed && (!state.loaded || state.polling || Boolean(data?.running));
  return {
    data,
    loaded: mine && state.loaded,
    preparing,
    failed,
    retry: coolingDown ? null : retry,
  };
}

/** Tests only. */
export function resetPodForYouForTests(): void {
  unlockGeneration = snapshotVaultUnlockGeneration();
  lastRefresh.clear();
  lastSeen.clear();
}

/** Tests only. */
export function podForYouCacheSizeForTests(): number {
  return lastSeen.size;
}
