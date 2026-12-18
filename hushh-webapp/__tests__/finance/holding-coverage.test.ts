import { describe, expect, it } from "vitest";
import { holdingsTotalForWeights, toHoldingViewModel } from "@/components/finance/holdings/holding-view-model";
import { groupHoldingPositions } from "@/lib/finance/holding-positions";
import { buildHoldingPlainVerdict } from "@/lib/finance/holding-verdict";

const holding = {
  client_id: "example",
  symbol: "DEMO",
  name: "Example",
  quantity: 10,
  price: 10,
  market_value: 100,
  cost_basis: 100,
};

describe("Holding valuation coverage", () => {
  it("preserves an explicitly unavailable value through the card and verdict", () => {
    const missing = toHoldingViewModel({
      ...holding,
      price: 0,
      price_unavailable: true,
      market_value: 0,
      market_value_unavailable: true,
    }, 1000);
    expect(missing).toMatchObject({
      currentPrice: null,
      marketValue: null,
      gainLossPct: null,
      gainLossValue: null,
      portfolioWeightPct: null,
    });
    expect(buildHoldingPlainVerdict(missing)).toMatchObject({
      action: "UNAVAILABLE",
      needsAdvisorReview: false,
    });
  });

  it("keeps a reported value when only the quote is missing", () => {
    const missing = toHoldingViewModel({ ...holding, price_unavailable: true }, 1000);
    expect(missing.marketValue).toBe(100);
    expect(buildHoldingPlainVerdict(missing, { decision: "buy" }).action).toBe("UNAVAILABLE");
  });

  it("does not treat an unknown portfolio share as zero weight", () => {
    const missing = toHoldingViewModel(holding, 0);
    expect(missing.portfolioWeightPct).toBeNull();
    expect(buildHoldingPlainVerdict(missing).action).toBe("UNAVAILABLE");
  });

  it("keeps a partial position unavailable in either entry order", () => {
    const incomplete = { ...holding, client_id: "other", market_value_unavailable: true, price_unavailable: true };
    for (const entries of [[holding, incomplete], [incomplete, holding]]) {
      const grouped = groupHoldingPositions(entries);
      expect(grouped).toHaveLength(1);
      const model = toHoldingViewModel(grouped[0]!, 1000);
      expect(model.marketValue).toBeNull();
      expect(model.currentPrice).toBeNull();
      expect(buildHoldingPlainVerdict(model).action).toBe("UNAVAILABLE");
    }
  });

  it("does not compute weights from a partial portfolio", () => {
    const missing = { ...holding, client_id: "missing", market_value_unavailable: true };
    expect(holdingsTotalForWeights([holding, missing])).toBeNull();
    expect(holdingsTotalForWeights([holding, { ...missing, pending_delete: true }])).toBe(100);
  });

  it("keeps a genuine zero return with a known valuation", () => {
    const priced = toHoldingViewModel(holding, 1000);
    expect(priced.gainLossPct).toBe(0);
    expect(priced.portfolioWeightPct).toBe(10);
    expect(buildHoldingPlainVerdict(priced).action).toBe("UNANALYZED");
  });
});
