"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AdvisorReviewError, advisorRequest } from "@/lib/advisor-review/service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { isRequestTimeoutError } from "@/lib/utils/request-timeouts";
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
    const publish = (state: ReviewState) => {
      if (isCurrent()) setSettled({ key, state });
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
        const review = await advisorRequest<PortfolioReviewResponse>(
          requestContext, "/portfolio-analysis", "POST",
          { ...input.payload, allow_model_processing: true }, abort.signal,
        );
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

  const state: ReviewState = settled?.key === key && visible && context?.isCurrent()
    ? settled.state
    : { status: "loading" };
  return {
    state,
    input: "input" in state ? state.input : undefined,
    review: state.status === "ready" ? state.review : undefined,
    refresh,
  };
}

export type PortfolioReviewController = ReturnType<typeof usePortfolioReview>;
