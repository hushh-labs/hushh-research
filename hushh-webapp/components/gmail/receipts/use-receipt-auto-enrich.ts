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
const AUTO_ENRICH_BUSY_RETRY_MS = 1_500;
const MAX_BUSY_RETRIES_PER_ROW = 1;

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

function isTransientResolveBusyError(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === "string"
    ? (error as { code: string }).code
    : null;
  const status = typeof (error as { status?: unknown })?.status === "number"
    ? (error as { status: number }).status
    : null;
  return code === "GMAIL_RECEIPT_RESOLVE_BUSY" || status === 503;
}

function isAbortLikeError(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === "AbortError"
  );
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type SingleAutoEnrichResult =
  | { kind: "settled"; outcome: ReceiptResolveOutcome }
  | { kind: "aborted" }
  | { kind: "busy" }
  | { kind: "failed" };

async function runSingleAutoEnrich(params: {
  key: string;
  sessionSignal: AbortSignal;
  resolver: ResolveReceiptHandler;
  onResolvingChange?: (key: string, resolving: boolean) => void;
}): Promise<SingleAutoEnrichResult> {
  const { key, sessionSignal, resolver, onResolvingChange } = params;
  const rowController = new AbortController();
  let timedOut = false;
  const abortFromSession = () => rowController.abort(new DOMException("Auto-enrich paused.", "AbortError"));
  sessionSignal.addEventListener("abort", abortFromSession, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    rowController.abort(new DOMException("Auto-enrich timed out.", "TimeoutError"));
  }, AUTO_ENRICH_TIMEOUT_MS);
  onResolvingChange?.(key, true);
  let onRowAbort: (() => void) | null = null;
  try {
    const abortedPromise = new Promise<never>((_, reject) => {
      onRowAbort = () => {
        const reason = rowController.signal.reason;
        reject(
          reason instanceof Error || reason instanceof DOMException
            ? reason
            : new DOMException("Auto-enrich cancelled.", "AbortError"),
        );
      };
      if (rowController.signal.aborted) onRowAbort();
      else rowController.signal.addEventListener("abort", onRowAbort, { once: true });
    });
    const outcome = await Promise.race([
      Promise.resolve().then(() =>
        resolver(key, {
          signal: rowController.signal,
          timeoutMs: AUTO_ENRICH_TIMEOUT_MS,
        }),
      ),
      abortedPromise,
    ]);
    if (sessionSignal.aborted) return { kind: "aborted" };
    return { kind: "settled", outcome };
  } catch (error) {
    if (sessionSignal.aborted || (!timedOut && isAbortLikeError(error))) {
      return { kind: "aborted" };
    }
    if (!timedOut && isTransientResolveBusyError(error)) {
      return { kind: "busy" };
    }
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
    if (onRowAbort) {
      rowController.signal.removeEventListener("abort", onRowAbort);
      onRowAbort = null;
    }
    sessionSignal.removeEventListener("abort", abortFromSession);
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
  const busyRetriesRef = useRef<Map<string, number>>(new Map());
  const enrichedCountRef = useRef(0);
  const inFlightRef = useRef(false);
  const activeRunIdRef = useRef(0);
  const mountedRef = useRef(true);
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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeRunIdRef.current += 1;
    attemptedRef.current.clear();
    unavailableRef.current.clear();
    busyRetriesRef.current.clear();
    enrichedCountRef.current = 0;
  }, [accountKey]);

  useEffect(() => {
    activeRunIdRef.current += 1;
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
        activeRunIdRef.current += 1;
        sessionAbortRef.current?.abort();
        return;
      }
      if (!sessionAbortRef.current || sessionAbortRef.current.signal.aborted) {
        activeRunIdRef.current += 1;
        sessionAbortRef.current = new AbortController();
      }
      setWakeTick((tick) => tick + 1);
    };
    const unsubscribeEpoch = subscribeVaultSessionEpoch(() => {
      if (!isVaultSessionEpochCurrent(epoch)) {
        activeRunIdRef.current += 1;
        sessionAbortRef.current?.abort();
      }
    });

    document.addEventListener("visibilitychange", handleVisibilityOrNetwork);
    window.addEventListener("offline", handleVisibilityOrNetwork);
    window.addEventListener("online", handleVisibilityOrNetwork);
    return () => {
      activeRunIdRef.current += 1;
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
    const runId = activeRunIdRef.current;
    if (!sessionController || sessionController.signal.aborted) return;

    const run = async () => {
      const canContinue = () =>
        activeRunIdRef.current === runId &&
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
          const result = await runSingleAutoEnrich({
            key: nextKey,
            sessionSignal: sessionController.signal,
            resolver,
            onResolvingChange: callbacksRef.current.onResolvingChange,
          });
          if (activeRunIdRef.current !== runId || result.kind === "aborted") {
            // Benign abort or account/session switch: never burn quota or blacklist across accounts.
            break;
          }
          if (result.kind === "busy") {
            const retries = busyRetriesRef.current.get(nextKey) ?? 0;
            if (retries < MAX_BUSY_RETRIES_PER_ROW) {
              busyRetriesRef.current.set(nextKey, retries + 1);
              const waited = await waitAbortable(AUTO_ENRICH_BUSY_RETRY_MS, sessionController.signal);
              if (!waited || !canContinue()) break;
              continue;
            }
            attemptedRef.current.add(nextKey);
            unavailableRef.current.add(nextKey);
            enrichedCountRef.current += 1;
            continue;
          }
          attemptedRef.current.add(nextKey);
          enrichedCountRef.current += 1;
          if (result.kind === "failed") {
            unavailableRef.current.add(nextKey);
            continue;
          }
          if (result.outcome.status !== "resolved") {
            unavailableRef.current.add(nextKey);
          }
          if (isVaultSessionEpochCurrent(epoch) && activeRunIdRef.current === runId) {
            callbacksRef.current.onResolvedItem?.(nextKey, result.outcome);
          }
        }
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current && activeRunIdRef.current !== runId) {
          setWakeTick((tick) => tick + 1);
        }
      }
    };

    queueMicrotask(() => {
      void run();
    });
  }, [enabled, accountKey, eligibleSignature, wakeTick]);
}
