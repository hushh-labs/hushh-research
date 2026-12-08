import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED } from "@/lib/finance-sharing/portfolio-review-authorization";
import { usePortfolioReview } from "@/lib/finance-sharing/use-portfolio-review";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";

const boundary = vi.hoisted(() => ({
  advisorRequest: vi.fn(),
  readSavedReview: vi.fn(),
  saveReview: vi.fn(),
  readReceipt: vi.fn(),
}));

vi.mock("@/lib/advisor-review/service", () => ({
  AdvisorReviewError: class extends Error {},
  advisorRequest: boundary.advisorRequest,
}));
vi.mock("@/lib/finance-sharing/saved-source", () => ({}));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { read: boundary.readReceipt },
}));
vi.mock("@/lib/finance-sharing/portfolio-review-cache", () => ({
  portfolioReviewCacheGeneration: async () => 7,
  readSavedPortfolioReview: boundary.readSavedReview,
  savePortfolioReviewOnDevice: boundary.saveReview,
}));
vi.mock("@/lib/finance-sharing/portfolio-review-input", () => ({
  readPortfolioReviewInput: async () => ({
    sourceFence: "saved-portfolio",
    digest: "holdings-v1",
    payload: { position_count: 1 },
  }),
}));

const source: FinanceSource = { kind: "statement", snapshotId: null };
const context: FinanceShareContext = {
  userId: "fixture-owner",
  vaultKey: "fixture-key",
  vaultOwnerToken: "fixture-token",
  getIdToken: async () => "fixture-id-token",
  isCurrent: () => !document.hidden,
  isSessionCurrent: () => true,
};
const review = { score: 72, takeaway: "Review complete" };

function showPage(visible: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: !visible });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("portfolio review admission and tab continuity", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    showPage(true);
    boundary.readSavedReview.mockResolvedValue(null);
    boundary.readReceipt.mockResolvedValue({ value: { version: 1, sourceFence: "saved-portfolio" } });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, "hidden");
  });

  it("opens a matching cached result without authorization or model traffic", async () => {
    boundary.readSavedReview.mockResolvedValue({ digest: "holdings-v1", review });
    const { result } = renderHook(() => usePortfolioReview(context, source));

    await waitFor(() => expect(result.current.review).toEqual(review));
    expect(boundary.readReceipt).not.toHaveBeenCalled();
    expect(boundary.advisorRequest).not.toHaveBeenCalled();
  });

  it("requires the matching receipt and finishes one admitted review across a tab switch", async () => {
    boundary.readReceipt.mockResolvedValue({ value: { version: 1, sourceFence: "old-portfolio" } });
    let finish!: (value: typeof review) => void;
    boundary.advisorRequest.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => usePortfolioReview(context, source));

    await waitFor(() => expect(result.current.state.status).toBe("unselected"));
    expect(boundary.advisorRequest).not.toHaveBeenCalled();

    boundary.readReceipt.mockResolvedValue({ value: { version: 1, sourceFence: "saved-portfolio" } });
    act(() => window.dispatchEvent(new Event(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED)));
    await waitFor(() => expect(result.current.state.status).toBe("reviewing"));
    const signal = boundary.advisorRequest.mock.calls[0][4] as AbortSignal;

    act(() => showPage(false));
    expect(signal.aborted).toBe(false);
    await act(async () => { finish(review); });
    expect(result.current.review).toBeUndefined();
    act(() => showPage(true));
    expect(result.current.review).toEqual(review);
    expect(boundary.advisorRequest).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), "/portfolio-analysis", "POST",
      { position_count: 1, allow_model_processing: true }, signal,
    );
    expect(boundary.saveReview).toHaveBeenCalledTimes(1);
  });

  it("does not publish a result after the vault context closes", async () => {
    let finish!: (value: typeof review) => void;
    boundary.advisorRequest.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(
      ({ session }: { session: FinanceShareContext | null }) => usePortfolioReview(session, source),
      { initialProps: { session: context } },
    );
    await waitFor(() => expect(result.current.state.status).toBe("reviewing"));
    const signal = boundary.advisorRequest.mock.calls[0][4] as AbortSignal;

    rerender({ session: null });
    expect(signal.aborted).toBe(true);
    await act(async () => { finish(review); });
    expect(result.current.review).toBeUndefined();
    expect(boundary.saveReview).not.toHaveBeenCalled();
  });
});
