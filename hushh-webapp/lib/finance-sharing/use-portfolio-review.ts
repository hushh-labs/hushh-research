"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AdvisorReviewError, advisorRequest } from "@/lib/advisor-review/service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { isRequestTimeoutError } from "@/lib/utils/request-timeouts";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import type { FinanceSource } from "./contract";
import {
  authorizeSelectedPortfolioReview,
  hasSelectedPortfolioReviewAuthorization,
  PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED,
} from "@/lib/finance-sharing/portfolio-review-authorization";
import {
  portfolioReviewCacheGeneration,
  readSavedPortfolioReview,
  savePortfolioReviewOnDevice,
  type PortfolioReviewResponse,
} from "@/lib/finance-sharing/portfolio-review-cache";
import { readPortfolioReviewInput } from "./portfolio-review-input";

type ReviewInput = Awaited<ReturnType<typeof readPortfolioReviewInput>>;
type ReviewState =
  | { status: "loading" | "unavailable" }
  | { status: "unselected"; input: ReviewInput; confirm: () => Promise<void> }
  | { status: "authorizing" | "reviewing"; input: ReviewInput }
  | { status: "ready"; input: ReviewInput; review: PortfolioReviewResponse }
  | { status: "failed"; input: ReviewInput; error: string };

type ReadyReviewCacheEntry = {
  epoch: number;
  vaultKey: string;
  input: ReviewInput;
  review: PortfolioReviewResponse;
};

const READY_REVIEW_CACHE = new Map<string, ReadyReviewCacheEntry>();
let readyCacheListenersAttached = false;

function readyReviewCacheKey(
  userId: string,
  kind: FinanceSource["kind"],
  snapshotId: string | null | undefined,
  representation: FinanceSource["representation"],
): string {
  return `${userId}:${kind}:${snapshotId ?? ""}:${representation ?? ""}`;
}

function ensureReadyReviewCacheListeners() {
  if (readyCacheListenersAttached || typeof window === "undefined") return;
  readyCacheListenersAttached = true;
  subscribeVaultSessionEpoch(() => {
    READY_REVIEW_CACHE.clear();
  });
  subscribeToPkmDomainChanges(({ userId, domain }) => {
    if (domain !== "financial") return;
    for (const cacheKey of READY_REVIEW_CACHE.keys()) {
      if (cacheKey.startsWith(`${userId}:`)) {
        READY_REVIEW_CACHE.delete(cacheKey);
      }
    }
  });
  window.addEventListener(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED, () => {
    READY_REVIEW_CACHE.clear();
  });
}

function peekReadyReviewCache(
  context: FinanceShareContext | null,
  kind: FinanceSource["kind"] | undefined,
  snapshotId: string | null | undefined,
  representation: FinanceSource["representation"],
): ReadyReviewCacheEntry | null {
  if (!context || !kind || !context.isCurrent()) return null;
  ensureReadyReviewCacheListeners();
  const cacheKey = readyReviewCacheKey(context.userId, kind, snapshotId, representation);
  const entry = READY_REVIEW_CACHE.get(cacheKey);
  if (!entry) return null;
  if (!isVaultSessionEpochCurrent(entry.epoch) || entry.vaultKey !== context.vaultKey) {
    READY_REVIEW_CACHE.delete(cacheKey);
    return null;
  }
  return entry;
}

export function usePortfolioReview(context: FinanceShareContext | null, source?: FinanceSource) {
  const [revision, setRevision] = useState(0);
  const activeRequest = useRef<AbortController | null>(null);
  const needsVisibleResume = useRef(false);
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  const refresh = () => {
    activeRequest.current?.abort();
    setRevision(value => value + 1);
  };
  const kind = source?.kind;
  const snapshotId = source?.snapshotId;
  const representation = source?.representation;
  const key = useMemo(() => ({ context, kind, snapshotId, representation, revision }), [
    context, kind, snapshotId, representation, revision,
  ]);
  const [settled, setSettled] = useState<{ key: typeof key; state: ReviewState } | null>(null);
  useLayoutEffect(() => () => { activeRequest.current?.abort(); }, [key]);

  useEffect(() => {
    if (!context || !kind) return;
    const invalidate = () => {
      activeRequest.current?.abort();
      setRevision(value => value + 1);
    };
    const unsubscribe = subscribeToPkmDomainChanges(({ userId, domain }) => {
      if (userId === context.userId && domain === "financial") invalidate();
    });
    window.addEventListener(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED, invalidate);
    const handleVisibility = () => {
      setVisible(!document.hidden);
      if (!document.hidden && needsVisibleResume.current) invalidate();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      unsubscribe();
      window.removeEventListener(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED, invalidate);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [context, kind]);

  useEffect(() => {
    if (!context || !kind) return;
    needsVisibleResume.current = document.hidden;
    if (!context.isCurrent()) return;
    const abort = new AbortController();
    activeRequest.current = abort;
    // Admission stays foreground-only. A dispatched, consented review still belongs to
    // this session while the window is hidden and remains abortable on authority changes.
    let dispatched = false;
    const isCurrent = () => {
      if (abort.signal.aborted) return false;
      if (dispatched) return (context.isSessionCurrent ?? context.isCurrent)();
      if (document.hidden) needsVisibleResume.current = true;
      return context.isCurrent();
    };
    const requestContext = { ...context, isCurrent };
    const selectedSource = { kind, snapshotId: snapshotId ?? null, representation };
    const memoryKey = readyReviewCacheKey(context.userId, kind, snapshotId, representation);
    const publish = (state: ReviewState) => {
      if (!isCurrent()) return;
      ensureReadyReviewCacheListeners();
      if (state.status === "ready") {
        READY_REVIEW_CACHE.set(memoryKey, {
          epoch: snapshotVaultSessionEpoch(),
          vaultKey: context.vaultKey,
          input: state.input,
          review: state.review,
        });
      } else {
        READY_REVIEW_CACHE.delete(memoryKey);
      }
      setSettled({ key, state });
    };
    void (async () => {
      const [input, cached] = await Promise.all([
        readPortfolioReviewInput(requestContext, selectedSource),
        readSavedPortfolioReview(requestContext).catch(() => null),
      ]);
      if (!isCurrent()) return;
      if (cached?.digest === input.digest) {
        publish({ status: "ready", input, review: cached.review });
        return;
      }
      READY_REVIEW_CACHE.delete(memoryKey);
      const authorized = await hasSelectedPortfolioReviewAuthorization(requestContext, input.sourceFence).catch(() => false);
      if (!isCurrent()) return;
      if (!authorized) {
        let confirming = false;
        const confirm = async () => {
          if (confirming || !isCurrent()) return;
          confirming = true;
          publish({ status: "authorizing", input });
          try {
            await authorizeSelectedPortfolioReview(requestContext, selectedSource, {
              sourceFence: input.sourceFence, signal: abort.signal,
            });
          } catch {
            publish({ status: "failed", input, error: "Couldn't confirm this portfolio. Try again to reload it." });
          }
        };
        publish({ status: "unselected", input, confirm });
        return;
      }
      try {
        const generation = await portfolioReviewCacheGeneration(context.userId);
        if (!isCurrent()) return;
        dispatched = true;
        publish({ status: "reviewing", input });
        const runAnalysis = () =>
          advisorRequest<PortfolioReviewResponse>(
            requestContext, "/portfolio-analysis", "POST",
            { ...input.payload, allow_model_processing: true }, abort.signal,
          );
        let review: PortfolioReviewResponse;
        try {
          review = await runAnalysis();
        } catch (firstError) {
          const transient =
            firstError instanceof AdvisorReviewError &&
            firstError.status >= 502 &&
            firstError.status <= 504;
          if (!transient || !isCurrent()) throw firstError;
          await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(resolve, 750);
            abort.signal.addEventListener(
              "abort",
              () => {
                window.clearTimeout(timer);
                reject(firstError);
              },
              { once: true },
            );
          });
          if (!isCurrent()) return;
          review = await runAnalysis();
        }
        if (!isCurrent()) return;
        if (generation !== undefined) {
          void savePortfolioReviewOnDevice(requestContext, { digest: input.digest, review }, generation);
        }
        publish({ status: "ready", input, review });
      } catch (error) {
        const message = isRequestTimeoutError(error) || (error instanceof AdvisorReviewError && error.status === 504)
          ? "The review timed out."
          : error instanceof AdvisorReviewError && error.status === 429
            ? "The review service is busy."
            : "One couldn’t finish this review.";
        publish({ status: "failed", input, error: message });
      }
    })().catch(() => publish({ status: "unavailable" }));
    return () => {
      abort.abort();
      if (activeRequest.current === abort) activeRequest.current = null;
    };
  }, [context, key, kind, snapshotId, representation]);

  const warmReady =
    settled?.key !== key && revision === 0 && visible
      ? peekReadyReviewCache(context, kind, snapshotId, representation)
      : null;
  const state: ReviewState = settled?.key === key && visible && context?.isCurrent()
    ? settled.state
    : warmReady
      ? { status: "ready", input: warmReady.input, review: warmReady.review }
      : { status: "loading" };
  return {
    state,
    input: "input" in state ? state.input : undefined,
    review: state.status === "ready" ? state.review : undefined,
    refresh,
  };
}

export type PortfolioReviewController = ReturnType<typeof usePortfolioReview>;
