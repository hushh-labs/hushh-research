/**
 * Finance report 21 Dec (R23, R26, R27): chat says Buy, Hold or Sell, names its
 * steps in plain words, and leads the portfolio card with losses.
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/one",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

import { FinanceStockDecisionCard } from "@/components/agent/finance-optimizer-and-decision-cards";
import { buildNativeAdkToolEvent } from "@/lib/services/agent-chat-client";

const JARGON = /conviction|committee|specialist|reduce|capabilities|optimizer|verdict|mirror|tranche|staged/i;

describe("Finance chat plain wording", () => {
  it("shows a reduce decision as Sell with confidence, never committee jargon", () => {
    render(
      <FinanceStockDecisionCard
        ticker="TSLA"
        decision="REDUCE"
        dataModel={{
          ticker: "TSLA",
          decision: "REDUCE",
          conviction: 0.64,
          summary: "Price looks high for the upside left.",
          pillars: [
            { specialist: "Valuation", stance: "REDUCE", summary: "Stretched." },
            { specialist: "Sentiment", stance: "neutral", summary: "Mixed." },
          ],
        }}
      />,
    );

    expect(screen.getByText("SELL")).toBeVisible();
    expect(screen.getByText("64% confidence")).toBeVisible();
    expect(screen.getByText("Stock analysis")).toBeVisible();
    expect(screen.getByText(/What each review found \(2\)/)).toBeVisible();
    expect(document.body.textContent ?? "").not.toMatch(/REDUCE|conviction|Committee/);
  });

  it.each([
    ["load_tools", "Getting ready"],
    ["get_cached_stock_verdict", "Stock view"],
    ["get_stock_verdict", "Stock view"],
    ["run_portfolio_optimizer", "Portfolio review"],
    ["read_portfolio_snapshot", "Your portfolio"],
    ["read_advisor_brochure_fees", "Advisor fees"],
  ])("names the %s step in plain words", (toolName, label) => {
    for (const phase of ["start", "result"] as const) {
      const event = buildNativeAdkToolEvent(phase, { callId: "c1", toolName, conversationId: "t1" });
      expect(event?.label).toBe(label);
      expect(`${event?.label} ${event?.activity ?? ""}`).not.toMatch(JARGON);
    }
  });
});
