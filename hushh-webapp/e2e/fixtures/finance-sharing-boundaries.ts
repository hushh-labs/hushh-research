// Synthetic session/source/transport only. The sharing surfaces and projection are real.
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { projectFinance, type FinanceGrant, type FinancePolicy } from "@/lib/finance-sharing/contract";

export const sharingModel = mapPortfolioToDashboardViewModel({
  total_value: 10000, account_summary: { ending_value: 10000 },
  holdings: [{ symbol: "TEST", name: "Sample company", market_value: 8000, quantity: 10, price: 800, cost_basis: 7000, sector: "Technology" }],
  historical_values: [{ date: "2026-10-01", value: 9000 }, { date: "2026-10-15", value: 9500 }, { date: "2026-10-27", value: 10000 }],
});
const analysisPortfolio = {
  total_value: 10000,
  holdings: [
    { symbol: "SBSI", name: "Southside Bancshares", market_value: 2910, quantity: 10, price: 291, asset_type: "equity" },
    { symbol: "CASH", name: "US Dollar", market_value: 4850, quantity: 4850, price: 1, asset_type: "Cash" },
    { symbol: "FUND", name: "Sample fund", market_value: 2240, quantity: 10, price: 224, asset_type: "ETF" },
  ],
};
const analysisModel = mapPortfolioToDashboardViewModel(analysisPortfolio);
const fundAndCashPortfolio = {
  total_value: 10000,
  holdings: [
    { symbol: "FUND", name: "Sample fund", market_value: 4560, quantity: 10, price: 456, asset_type: "ETF" },
    { symbol: "CASH", name: "US Dollar", market_value: 5440, quantity: 5440, price: 1, asset_type: "Cash" },
  ],
};
const fundAndCashModel = mapPortfolioToDashboardViewModel(fundAndCashPortfolio);
const context = { userId: "synthetic-owner", vaultKey: "a".repeat(64), vaultOwnerToken: "fixture-only", getIdToken: async () => "fixture-only", isCurrent: () => true };
const capture = () => context;
export function useFinanceShareContext() { return { capture, session: "synthetic-session", ready: true }; }
export function requireFinanceSession(value: { isCurrent: () => boolean }) {
  if (!value.isCurrent()) throw new Error("Synthetic vault session retired");
}
export function readFixtureAnalysisModel() {
  return document.body.dataset.portfolioReviewFundAndCash === "true" ? fundAndCashModel : analysisModel;
}
export async function readSavedFinance() {
  const updated = document.body.dataset.portfolioReviewChanged === "true";
  const portfolio = document.body.dataset.portfolioReviewFundAndCash === "true" ? fundAndCashPortfolio : analysisPortfolio;
  const model = readFixtureAnalysisModel();
  const lossCapacity = document.body.dataset.portfolioPersonaIncomplete === "true" ? null : "flexible";
  return { model: updated ? { ...model, hero: { ...model.hero, totalValue: 12000 } } : model,
    portfolio: updated ? { ...portfolio, total_value: 12000 } : portfolio,
    profile: { preferences: { investment_horizon: "long_term", drawdown_response: "buy_more", volatility_preference: "large", loss_capacity: lossCapacity } }, source: { kind: "statement" as const, snapshotId: null }, sourceFence: "a".repeat(64) }; }
export function pendingFinanceShare() { return null; }
export async function readSavedPortfolioReview() {
  // eslint-disable-next-line no-restricted-globals -- Synthetic mock used to exercise a page reload.
  return JSON.parse(sessionStorage.getItem("fixture-portfolio-review") || "null");
}
export async function portfolioReviewCacheGeneration() { return 0; }
export async function savePortfolioReviewOnDevice(_context: unknown, review: unknown) {
  // eslint-disable-next-line no-restricted-globals -- This fixture never receives account information.
  sessionStorage.setItem("fixture-portfolio-review", JSON.stringify(review));
}
export const PORTFOLIO_REVIEW_DISCLOSURE = "One uses a summary of the selected portfolio to review it automatically.";
export const PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED = "finance-portfolio-review-authorization-changed";
export async function authorizeSelectedPortfolioReview() {
  document.body.dataset.reviewAuthorized = "true";
  window.dispatchEvent(new Event(PORTFOLIO_REVIEW_AUTHORIZATION_CHANGED));
}
export async function hasSelectedPortfolioReviewAuthorization() {
  return document.body.dataset.reviewAuthorized === "true";
}
const people = [{ userId: "synthetic-recipient", displayName: "Sample connection", isFinanceAdvisor: true, publicPersonRef: "11111111-1111-4111-8111-111111111111", keyId: "synthetic-key", publicKeyJwk: { kty: "EC" } }];
people.push(...Array.from({ length: 24 }, (_, index) => ({ ...people[0]!, userId: `synthetic-${index}`, displayName: `Other connection ${index + 1}`, isFinanceAdvisor: false, publicPersonRef: `11111111-1111-4111-8111-${String(index + 2).padStart(12, "0")}` })));
const basePolicy: FinancePolicy = { version: 1, mode: "snapshot", sections: ["allocation", "performance"], showAmounts: false, selectionHash: "a".repeat(64), model_processing: { version: 1, allowed: true }, durationSeconds: 86400 };
const stamp = new Date().toISOString();
function grant(direction: "outgoing" | "received", policy = basePolicy): FinanceGrant {
  return { id: "22222222-2222-4222-8222-222222222222", requestId: "33333333-3333-4333-8333-333333333333", ownerUserId: "synthetic-owner", recipientUserId: "synthetic-recipient", recipientPersonRef: people[0]!.publicPersonRef, recipientKeyId: "synthetic-key", senderName: "Sample sender", recipientName: "Sample connection", policy, revision: 1, contentHash: "b".repeat(64), createdAt: stamp, updatedAt: stamp, expiresAt: new Date(Date.now() + 3600000).toISOString(), serverNow: new Date().toISOString(), direction,
    status: document.body.dataset.financeEnded === "true" ? "stopped" : "active" };
}
const received = projectFinance(sharingModel, { sections: basePolicy.sections, holdingSymbols: [], showAmounts: false, note: "" }, { kind: "statement", snapshotId: null });
let sent: FinanceGrant[] = [];
export function seedActiveFinanceShare() {
  sent = [grant("outgoing", {
    ...basePolicy,
    version: 3,
    purpose: "verified_ria_share",
    model_processing: { version: 1, allowed: false },
  })];
}
export const FinanceSharingService = {
  activeRecipientRefs: async () => new Set(sent.filter(g => g.status === "active").map(g => g.recipientPersonRef)),
  recipients: async () => ({ items: people, hasMore: false, page: 1 }),
  history: async (_context: unknown, direction: "outgoing" | "received") => ({ items: direction === "received" ? [grant("received")] : sent, nextCursor: null }),
  prepare: async (_context: unknown, _config: unknown, _projection: unknown, policy: FinancePolicy) => ({ requestId: grant("outgoing").requestId, policy }),
  publish: async (_context: unknown, prepared: { policy: FinancePolicy }) => {
    document.body.dataset.financePublishes = String(Number(document.body.dataset.financePublishes || 0) + 1);
    document.body.dataset.financeDuration = String(prepared.policy.durationSeconds);
    document.body.dataset.financeSections = prepared.policy.sections.join();
    sent = [grant("outgoing", prepared.policy)]; return { items: sent };
  },
  view: async () => sent[0] ?? grant("received"),
  recipient: async () => people[0],
  ownerConfig: async () => ({ source: { kind: "statement", snapshotId: null }, sourceFence: "a".repeat(64), selection: { sections: sent[0]?.policy.sections ?? basePolicy.sections, holdingSymbols: [], showAmounts: false, note: "" } }),
  decrypt: async () => received,
  stop: async () => { document.body.dataset.financeEnded = "true"; return { stopped: true }; },
  review: async () => { document.body.dataset.financeReviews = "1"; return "Synthetic review: the shared allocation is concentrated in equities."; },
};

export const KaiProfileService = {
  getProfile: async () => (await readSavedFinance()).profile,
};
