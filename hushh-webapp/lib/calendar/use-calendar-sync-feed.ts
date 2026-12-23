"use client";

import { getAuthSessionGeneration, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useEffect, useRef } from "react";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { notifyCalendarChanged } from "./calendar-refresh";
import { runCalendarSync, SYNC_POLL_MS } from "./calendar-sync-feed";

/** Start well after initial paint and cold board reads settle, so sync never aborts cold loads. */
export const SYNC_START_DELAY_MS = 15_000;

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
    if (knownConnectorCustody(options.userId) === undefined) return;
    const accounts = JSON.parse(accountKey) as string[];
    if (accounts.length === 0) return;
    const controller = new AbortController();
    const generation = getAuthSessionGeneration();
    const alive = () => snapshotValidatedAuthSessionOwner()?.userId === options.userId && !controller.signal.aborted
      && getAuthSessionGeneration() === generation && current.current.userId === options.userId
      && current.current.connectionRevision === options.connectionRevision;
    const checkAll = (baselineOnly = false) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void (async () => {
        for (const accountId of accounts) {
          if (!alive()) return;
          await runCalendarSync({
            userId: options.userId, accountId, getIdToken: current.current.getIdToken,
            onChanged: () => notifyCalendarChanged(options.userId),
            baselineOnly,
            signal: controller.signal, isCurrent: alive,
          });
        }
      })();
    };
    const onVisibility = () => checkAll(false);
    const start = setTimeout(() => checkAll(true), SYNC_START_DELAY_MS);
    const poll = setInterval(() => checkAll(false), SYNC_POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      clearTimeout(start);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [options.userId, accountKey, options.connectionRevision]);
}
