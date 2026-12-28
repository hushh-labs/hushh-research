"use client";

import { useEffect, useState } from "react";

import {
  getPodForYou,
  refreshPodForYou,
  type PodForYou,
} from "@/lib/services/pod-feed-for-you";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** A refresh asked for this recently is not asked for again; the sandbox decides staleness. */
const REFRESH_GAP_MS = 5 * 60_000;
const POLL_MS = 5_000;
/** The sandbox gives a generation 150 s; stop watching a little after. */
const POLL_LIMIT_MS = 180_000;

const lastRefresh = new Map<string, number>();
/** The last cards read this page load, shown again at once until a newer read lands. */
const lastSeen = new Map<string, PodForYou>();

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
};

/**
 * The sandbox's For you cards for a Private Sandbox owner. On open it shows the
 * last cards it read, reads the stored ones, asks for a refresh, then reads again
 * and keeps reading every few seconds only while a generation runs. A failed
 * read never clears cards already shown: older cards stay until newer ones land.
 */
export function usePodForYou({ userId, enabled }: { userId: string | null; enabled: boolean }): UsePodForYouResult {
  const [state, setState] = useState<{ key: string; data: PodForYou | null; loaded: boolean }>({
    key: "", data: null, loaded: false,
  });
  const key = enabled && userId ? `${userId}:${snapshotVaultSessionEpoch()}` : "";

  useEffect(() => {
    if (!key || !userId) return;
    const epoch = snapshotVaultSessionEpoch();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Cleanup runs when the key changes, so a stopped effect is a stale owner or session.
    let stopped = false;
    const current = () => !stopped && isVaultSessionEpochCurrent(epoch);
    const started = Date.now();
    const remembered = lastSeen.get(key) ?? null;
    setState({ key, data: remembered, loaded: remembered !== null });

    // The sandbox starts its run before it answers "started", so `running` is
    // already true on the first read and polling follows it to the end.
    const read = async (follow: boolean) => {
      const data = await getPodForYou(current).catch(() => null);
      if (stopped || !current()) return;
      if (data) lastSeen.set(key, data);
      // The early read only adds what it found; the read after the refresh settles.
      if (!follow && !data) return;
      setState((previous) => ({ key, data: data ?? (previous.key === key ? previous.data : null), loaded: true }));
      if (follow && data?.running && Date.now() - started < POLL_LIMIT_MS) {
        timer = setTimeout(() => void read(true), POLL_MS);
      }
    };

    void (async () => {
      // Stored cards first: an awake sandbox answers at once, a sleeping one is skipped.
      if (!remembered) await read(false);
      if (stopped || !current()) return;
      await requestForYouRefresh(userId, current);
      if (stopped || !current()) return;
      await read(true);
    })();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, userId]);

  const mine = state.key === key && key !== "";
  const data = mine ? state.data : null;
  return {
    data,
    loaded: mine && state.loaded,
    preparing: mine && (!state.loaded || Boolean(data?.running)),
  };
}

/** Tests only. */
export function resetPodForYouForTests(): void {
  lastRefresh.clear();
  lastSeen.clear();
}
