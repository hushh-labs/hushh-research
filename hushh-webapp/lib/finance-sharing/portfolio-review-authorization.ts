import { readSavedFinance } from "./saved-source";
import type { FinanceSource } from "./contract";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";

const RESOURCE_KEY = "finance-portfolio-review-authorization-v1";
export const PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED = "finance-portfolio-review-authorization-changed";
export const PORTFOLIO_REVIEW_DISCLOSURE = "One uses a summary of the selected portfolio to review it automatically.";

type ReviewAuthorization = { version: 1; sourceFence: string };

/** An explicit review must still refer to the same source the owner saw. */
export async function authorizeSelectedPortfolioReview(
  context: FinanceShareContext,
  source: FinanceSource,
  confirmation?: { sourceFence: string; signal: AbortSignal },
) {
  const [{ sourceFence }, expected] = await Promise.all([
    readSavedFinance(context, source, true, { requireActiveSource: true, ownerPortfolioReview: true }),
    SecureDurableResourceService.version(context.userId, RESOURCE_KEY),
  ]);
  if (confirmation && (confirmation.sourceFence !== sourceFence || confirmation.signal.aborted)) {
    throw new Error("The selected portfolio changed before confirmation.");
  }
  await SecureDurableResourceService.write<ReviewAuthorization>({
    userId: context.userId,
    vaultKey: context.vaultKey,
    resourceKey: RESOURCE_KEY,
    expected,
    isCurrent: context.isCurrent,
    signal: confirmation?.signal,
    value: { version: 1, sourceFence },
  });
  if (context.isCurrent()) {
    window.dispatchEvent(new Event(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED));
  }
}

export async function hasSelectedPortfolioReviewAuthorization(
  context: FinanceShareContext,
  sourceFence: string,
) {
  const receipt = await SecureDurableResourceService.read<ReviewAuthorization>(
    context.userId, RESOURCE_KEY, context.vaultKey, context.isCurrent,
  );
  return context.isCurrent() && receipt?.value.version === 1 && receipt.value.sourceFence === sourceFence;
}
