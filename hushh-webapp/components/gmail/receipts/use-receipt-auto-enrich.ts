"use client";

import { useEffect, useRef, useState } from "react";

import type { RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export const MAX_AUTO_ENRICH_PER_SESSION = 2;
export const AUTO_ENRICH_TIMEOUT_MS = 20_000;

export type ReceiptResolveOutcome = {
  status: "resolved" | "unchanged" | "unavailable";
  item: ReceiptListItem | null;
};

export type ResolveReceiptHandler = (
  sourceId: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<ReceiptResolveOutcome>;

function isEligibleForAutoEnrich(
  row: RecentReceiptRow,
  attempted: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
): boolean {
  return (
    row.attentionState === "needs_review" &&
    (row.resolvableSignals?.length ?? 0) > 0 &&
    row.enrichmentState !== "resolved" &&
    row.enrichmentState !== "unavailable" &&
    !attempted.has(row.primaryReceiptKey) &&
    !unavailable.has(row.primaryReceiptKey)
  );
}

function isPageVisibleAndOnline(): boolean {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    return false;
  }
  return isNetworkOnline();
}

async function runSingleAutoEnrich(params: {
  key: string;
  sessionSignal: AbortSignal;
  epoch: number;
  resolver: ResolveReceiptHandler;
  unavailable: Set<string>;
  onResolvingChange?: (key: string, resolving: boolean) => void;
  onResolvedItem?: (key: string, result: ReceiptResolveOutcome) => void;
}): Promise<void> {
  const { key, sessionSignal, epoch, resolver, unavailable, onResolvingChange, onResolvedItem } = params;
  const rowController = new AbortController();
  const abortRow = () => rowController.abort();
  sessionSignal.addEventListener("abort", abortRow, { once: true });
  const timer = setTimeout(abortRow, AUTO_ENRICH_TIMEOUT_MS);
  onResolvingChange?.(key, true);
  try {
    const result = await resolver(key, {
      signal: rowController.signal,
      timeoutMs: AUTO_ENRICH_TIMEOUT_MS,
    });
    if (result.status !== "resolved") {
      unavailable.add(key);
    }
    if (!rowController.signal.aborted && isVaultSessionEpochCurrent(epoch)) {
      onResolvedItem?.(key, result);
    }
  } catch {
    // Never loop on failed or timed-out rows within this session.
    unavailable.add(key);
  } finally {
    clearTimeout(timer);
    sessionSignal.removeEventListener("abort", abortRow);
    onResolvingChange?.(key, false);
  }
}

/**
 * Frugal bounded background deep-resolution for at most 2 visible `needs_review`
 * rows with resolvable signals, strictly 1 at a time, with a 20s per-row cap.
 * Stops immediately on tab hide, offline, scan start, vault lock, or unmount.
 */
export function useReceiptAutoEnrich({
  enabled,
  visibleRows,
  accountKey,
  onResolveReceipt,
  onResolvingChange,
  onResolvedItem,
}: {
  enabled: boolean;
  visibleRows: readonly RecentReceiptRow[];
  accountKey: string | null | undefined;
  onResolveReceipt?: ResolveReceiptHandler;
  onResolvingChange?: (key: string, resolving: boolean) => void;
  onResolvedItem?: (key: string, result: ReceiptResolveOutcome) => void;
}): void {
  const [wakeTick, setWakeTick] = useState(0);
  const attemptedRef = useRef<Set<string>>(new Set());
  const unavailableRef = useRef<Set<string>>(new Set());
  const enrichedCountRef = useRef(0);
  const inFlightRef = useRef(false);
  const sessionAbortRef = useRef<AbortController | null>(null);
  const sessionEpochRef = useRef(snapshotVaultSessionEpoch());

  const callbacksRef = useRef({ onResolveReceipt, onResolvingChange, onResolvedItem });
  callbacksRef.current = { onResolveReceipt, onResolvingChange, onResolvedItem };

  const eligibleKeys = visibleRows
    .filter((row) => isEligibleForAutoEnrich(row, attemptedRef.current, unavailableRef.current))
    .map((row) => row.primaryReceiptKey);
  const eligibleSignature = eligibleKeys.join("\u0000");
  const eligibleKeysRef = useRef<readonly string[]>(eligibleKeys);
  eligibleKeysRef.current = eligibleKeys;

  useEffect(() => {
    attemptedRef.current.clear();
    unavailableRef.current.clear();
    enrichedCountRef.current = 0;
  }, [accountKey]);

  useEffect(() => {
    if (!enabled) {
      sessionAbortRef.current?.abort();
      sessionAbortRef.current = null;
      return;
    }
    const epoch = snapshotVaultSessionEpoch();
    sessionEpochRef.current = epoch;
    sessionAbortRef.current = new AbortController();

    const handleVisibilityOrNetwork = () => {
      if (!isPageVisibleAndOnline() || !isVaultSessionEpochCurrent(epoch)) {
        sessionAbortRef.current?.abort();
        return;
      }
      if (!sessionAbortRef.current || sessionAbortRef.current.signal.aborted) {
        sessionAbortRef.current = new AbortController();
      }
      setWakeTick((tick) => tick + 1);
    };
    const unsubscribeEpoch = subscribeVaultSessionEpoch(() => {
      if (!isVaultSessionEpochCurrent(epoch)) sessionAbortRef.current?.abort();
    });

    document.addEventListener("visibilitychange", handleVisibilityOrNetwork);
    window.addEventListener("offline", handleVisibilityOrNetwork);
    window.addEventListener("online", handleVisibilityOrNetwork);
    return () => {
      sessionAbortRef.current?.abort();
      sessionAbortRef.current = null;
      unsubscribeEpoch();
      document.removeEventListener("visibilitychange", handleVisibilityOrNetwork);
      window.removeEventListener("offline", handleVisibilityOrNetwork);
      window.removeEventListener("online", handleVisibilityOrNetwork);
    };
  }, [enabled, accountKey]);

  useEffect(() => {
    if (!enabled || !eligibleSignature || inFlightRef.current) return;
    const sessionController = sessionAbortRef.current;
    const epoch = sessionEpochRef.current;
    if (!sessionController || sessionController.signal.aborted) return;

    const run = async () => {
      const canContinue = () =>
        !sessionController.signal.aborted &&
        sessionAbortRef.current === sessionController &&
        isVaultSessionEpochCurrent(epoch) &&
        isPageVisibleAndOnline() &&
        Boolean(callbacksRef.current.onResolveReceipt);

      if (inFlightRef.current || !canContinue()) return;
      inFlightRef.current = true;
      try {
        while (enrichedCountRef.current < MAX_AUTO_ENRICH_PER_SESSION && canContinue()) {
          const nextKey = eligibleKeysRef.current.find(
            (key) => !attemptedRef.current.has(key) && !unavailableRef.current.has(key),
          );
          const resolver = callbacksRef.current.onResolveReceipt;
          if (!nextKey || !resolver) break;
          attemptedRef.current.add(nextKey);
          enrichedCountRef.current += 1;
          await runSingleAutoEnrich({
            key: nextKey,
            sessionSignal: sessionController.signal,
            epoch,
            resolver,
            unavailable: unavailableRef.current,
            onResolvingChange: callbacksRef.current.onResolvingChange,
            onResolvedItem: callbacksRef.current.onResolvedItem,
          });
        }
      } finally {
        inFlightRef.current = false;
      }
    };

    queueMicrotask(() => {
      void run();
    });
  }, [enabled, accountKey, eligibleSignature, wakeTick]);
}
