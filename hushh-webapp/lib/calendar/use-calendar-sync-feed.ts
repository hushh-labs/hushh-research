"use client";

import { getAuthSessionGeneration, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useEffect, useRef } from "react";
import { knownCalendarRouting } from "@/lib/services/calendar-private-custody";
import { notifyCalendarChanged } from "./calendar-refresh";
import { runCalendarSync, SYNC_POLL_MS } from "./calendar-sync-feed";

/** Start after first paint, so the first schedule read never waits for it. */
export const SYNC_START_DELAY_MS = 1_200;

/**
 * Keep Schedule, Invitations and Insights current from the account's change feed.
 *
 * A shared owner's feed runs on the hub, a private owner's inside their agent (the service routes it).
 * The routing is the answer the status read already made, so this adds no hosting request.
 * Failure is silent; the page keeps reading Google directly.
 */
export function useCalendarSyncFeed(options: {
  userId: string; accountIds: string[]; connectionRevision: number; getIdToken: () => Promise<string>;
}) {
  const current = useRef(options);
  useEffect(() => { current.current = options; });
  const accountKey = JSON.stringify(options.accountIds);
  useEffect(() => {
    // Shared owners sync through the hub, private owners inside their agent; an undecided routing waits.
    if (knownCalendarRouting(options.userId) === undefined) return;
    const accounts = JSON.parse(accountKey) as string[];
    if (accounts.length === 0) return;
    const controller = new AbortController();
    const generation = getAuthSessionGeneration();
    const alive = () => snapshotValidatedAuthSessionOwner()?.userId === options.userId && !controller.signal.aborted
      && getAuthSessionGeneration() === generation && current.current.userId === options.userId
      && current.current.connectionRevision === options.connectionRevision;
    const checkAll = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void (async () => {
        for (const accountId of accounts) {
          if (!alive()) return;
          await runCalendarSync({
            userId: options.userId, accountId, getIdToken: current.current.getIdToken,
            onChanged: () => notifyCalendarChanged(options.userId),
            signal: controller.signal, isCurrent: alive,
          });
        }
      })();
    };
    const start = setTimeout(checkAll, SYNC_START_DELAY_MS);
    const poll = setInterval(checkAll, SYNC_POLL_MS);
    document.addEventListener("visibilitychange", checkAll);
    return () => {
      controller.abort();
      clearTimeout(start);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", checkAll);
    };
  }, [options.userId, accountKey, options.connectionRevision]);
}
