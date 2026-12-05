"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AdvisorReviewError, advisorRequest } from "@/lib/advisor-review/service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { isRequestTimeoutError } from "@/lib/utils/request-timeouts";
import type { FinanceSource } from "./contract";
import {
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
  | { status: "unselected" | "reviewing"; input: ReviewInput }
  | { status: "ready"; input: ReviewInput; review: PortfolioReviewResponse }
  | { status: "failed"; input: ReviewInput; error: string };

export function usePortfolioReview(context: FinanceShareContext | null, source?: FinanceSource) {
  const [revision, setRevision] = useState(0);
  const activeRequest = useRef<AbortController | null>(null);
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
    document.addEventListener("visibilitychange", invalidate);
    return () => {
      unsubscribe();
      window.removeEventListener(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED, invalidate);
      document.removeEventListener("visibilitychange", invalidate);
    };
  }, [context, kind]);

  useEffect(() => {
    if (!context?.isCurrent() || !kind) return;
    const abort = new AbortController();
    activeRequest.current = abort;
    const isCurrent = () => !abort.signal.aborted && context.isCurrent();
    const requestContext = { ...context, isCurrent };
    const publish = (state: ReviewState) => {
      if (isCurrent()) setSettled({ key, state });
    };
    void (async () => {
      const [input, cached] = await Promise.all([
        readPortfolioReviewInput(requestContext, { kind, snapshotId: snapshotId ?? null, representation }),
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
        publish({ status: "unselected", input });
        return;
      }
      publish({ status: "reviewing", input });
      try {
        const generation = await portfolioReviewCacheGeneration(context.userId);
        if (!isCurrent()) return;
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

  const state: ReviewState = settled?.key === key && context?.isCurrent()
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
