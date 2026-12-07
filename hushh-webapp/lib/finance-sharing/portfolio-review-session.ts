import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { SavedPortfolioReview } from "./portfolio-review-cache";

type ReviewApproval = { scope: string; sourceFence: string };
type ReviewSession = { approval: ReviewApproval; cached?: SavedPortfolioReview };
let session: ReviewSession | null = null;
const listeners = new Set<() => void>();

export const getReviewSession = () => session;
export function setReviewSession(value: ReviewSession | null) {
  session = value;
  for (const listener of listeners) listener();
}
export function subscribeReviewSession(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
if (typeof window !== "undefined") {
  // Only reset review approval when the vault session actually changes (lock,
  // sign-out, or account switch). Switching browser tabs while a portfolio
  // review is running must not cancel or wipe the user's in-flight analysis.
  subscribeVaultSessionEpoch(() => setReviewSession(null));
}
