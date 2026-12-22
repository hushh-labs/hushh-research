// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { buildHoldingPlainVerdict } from "@/lib/finance/holding-verdict";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import {
  buildAdvisorPersonaFitLine,
  formatAdvisorNumericFee,
  formatAdvisorRatingState,
  rankAdvisorsForPersona,
} from "@/lib/advisor-review/persona-ranking";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { localCompanyMark } from "@/lib/finance/company-mark";
import { StockComparisonPreview } from "@/components/finance/cards/stock-comparison-preview";
import { StockDetailContent } from "@/components/finance/cards/stock-detail-content";
import { ImportReviewPlaceholder } from "@/components/finance/views/import-review-placeholder";
import { PersonProfileHero } from "@/components/connections/person-profile-hero";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";
import { HoldingDetailsDrawer } from "@/components/finance/holdings/holding-details-drawer";
import type { AdvisorCandidate } from "@/lib/advisor-review/contract";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/one/kai",
  useSearchParams: () => new URLSearchParams(),
}));

const UAT_ADVISORS: AdvisorCandidate[] = [
  {
    userId: "u-elena",
    personRef: "ref-elena",
    name: "Elena Vance, CFA",
    bio: "Fiduciary portfolio construction, equity concentration review, and multi-account retirement planning (San Francisco · ZIP 94105).",
    crd: "847934",
    regulator: "SEC / FINRA",
    firmName: null,
    locality: "San Francisco, CA",
    feeStructure: [],
    feeSummary: "Fee schedule per Form ADV",
    certifications: ["CFA"],
    rating: null,
    reviewCount: 0,
    verified: true,
    servicesOffered: ["Portfolio Management", "Retirement Planning"],
    keyId: "k1",
    publicKeyJwk: {},
    ready: true,
  },
  {
    userId: "u-marcus",
    personRef: "ref-marcus",
    name: "Marcus Sterling, CFP",
    bio: "Tax-aware rebalancing, capital-gains harvesting, and cross-generational estate planning (San Francisco · ZIP 94105).",
    crd: "873059",
    regulator: "SEC / FINRA",
    firmName: null,
    locality: "San Francisco, CA",
    feeStructure: [],
    feeSummary: "Fee schedule per Form ADV",
    certifications: ["CFP"],
    rating: null,
    reviewCount: 0,
    verified: true,
    servicesOffered: ["Tax Planning", "Estate Planning"],
    keyId: "k2",
    publicKeyJwk: {},
    ready: true,
  },
  {
    userId: "u-priya",
    personRef: "ref-priya",
    name: "Priya Nair, ChFC",
    bio: "Cross-border wealth strategy, tax optimization, and long-horizon retirement income planning (Remote & Network match).",
    crd: "6102945",
    regulator: "SEC / FINRA",
    firmName: null,
    locality: "Remote",
    feeStructure: [],
    feeSummary: "Fee schedule per Form ADV",
    certifications: ["ChFC"],
    rating: null,
    reviewCount: 0,
    verified: true,
    servicesOffered: ["Retirement Planning", "Tax Planning"],
    keyId: "k3",
    publicKeyJwk: {},
    ready: true,
  },
  {
    userId: "u-andrew",
    personRef: "ref-andrew",
    name: "Andrew Garrett Kirkland",
    bio: "Official IAPD records list Andrew Garrett Kirkland under CRD 7413463.",
    crd: "7413463",
    regulator: "SEC / FINRA",
    firmName: "YOUR WEALTH ADVISORS",
    locality: "Woodstock, GA",
    feeStructure: ["Fee-only"],
    feeSummary: "Fee-only · $500K min",
    certifications: [],
    rating: null,
    reviewCount: 0,
    verified: true,
    servicesOffered: [],
    keyId: "k4",
    publicKeyJwk: {},
    ready: true,
  },
];

describe("Jhumma Dec 16 Live UAT Retest — all 9 items regression suite", () => {
  it("Item 1: computes holding verdict and live value/gain on live price instead of stale statement price", () => {
    const metaHolding: HoldingMobileCardViewModel = {
      id: "meta-1",
      symbol: "META",
      name: "Meta Platforms",
      shares: 100,
      averagePrice: 416.01,
      currentPrice: 343.51,
      marketValue: 34351,
      costBasis: 41601,
      gainLossValue: -7250,
      gainLossPct: -17.43,
      portfolioWeightPct: 3.8,
      sector: "Communication Services",
      currency: "USD",
      isCash: false,
      valuationKind: "statement",
      statementAsOf: "2026-10-31",
    };

    const verdict = buildHoldingPlainVerdict(metaHolding, null, {
      price: 666.89,
      date: "2026-12-16",
      isLive: true,
    });

    expect(verdict.usingLivePrice).toBe(true);
    expect(verdict.liveMarketValue).toBeCloseTo(66689, 1);
    expect(verdict.liveGainLossValue).toBeCloseTo(25088, 1);
    expect(verdict.liveGainLossPct).toBeCloseTo(60.31, 1);
    expect(verdict.label).toBe("No analysis yet");
    expect(verdict.needsAdvisorReview).toBe(false);
    expect(verdict.reason).toContain("Meta Platforms");
    expect(verdict.reason).toContain("Communication Services");
    expect(verdict.reason).toContain("$666.89");
    expect(verdict.reason).not.toContain("down 17.4%");
  });

  it("#10926: the holding screen shows the saved Stocks analysis, and facts without one", () => {
    const tesla: HoldingMobileCardViewModel = {
      id: "tsla-1",
      symbol: "TSLA",
      name: "Tesla, Inc.",
      shares: 100,
      averagePrice: 1550,
      currentPrice: 563.65,
      marketValue: 56365,
      costBasis: 155000,
      gainLossValue: -98635,
      gainLossPct: -63.64,
      portfolioWeightPct: 22,
      sector: "Consumer Discretionary",
      currency: "USD",
      isCash: false,
      valuationKind: "statement",
    };
    const view = render(
      <HoldingDetailsDrawer open holding={tesla} onOpenChange={() => undefined}
        savedDecision={{ decision: "buy", summary: "Analysis summary." }} />,
    );
    // Fixed loss and weight thresholds would say SELL; the saved analysis decides.
    expect(screen.getByTestId("holding-verdict-badge")).toHaveTextContent("BUY");
    expect(screen.getByText("Analysis summary.")).toBeTruthy();

    view.rerender(<HoldingDetailsDrawer open holding={tesla} onOpenChange={() => undefined} />);
    const card = screen.getByTestId("holding-plain-verdict-card");
    expect(screen.getByTestId("holding-verdict-badge")).toHaveTextContent("No analysis yet");
    expect(card).toHaveTextContent("Next step:");
    expect(card).toHaveTextContent("down 63.6%");
    expect(card.textContent).not.toMatch(/\b(buy|hold|sell|trim)\b/i);
  });

  it("Item 3 & 7: uses ONE canonical GICS sector for AMZN across preview/holding/stocks and removes Tier ACE jargon", () => {
    const quoteSector = resolveEquitySector({ symbol: "AMZN", name: "Amazon.com Inc", holdingSector: "Retail" });
    const chipSector = resolveEquitySector({ symbol: "AMZN", name: "Amazon.com Inc", holdingSector: "Technology" });
    const holdingSector = resolveEquitySector({ symbol: "AMZN", name: "Amazon.com Inc", holdingSector: "Consumer Discretionary" });
    expect(new Set([quoteSector, chipSector, holdingSector])).toEqual(new Set(["Consumer Discretionary"]));

    render(
      <StockComparisonPreview
        preview={{
          symbol: "AMZN",
          active_pick_source: "default",
          pick_sources: [{ id: "default", label: "Default list", kind: "default", state: "ready", is_default: true }],
          quote: {
            symbol: "AMZN",
            company_name: "Amazon.com Inc",
            sector: "Retail",
            price: 248.84,
            change_pct: -0.81,
            as_of: "2026-12-16T18:15:38Z",
          },
          list_match: {
            in_list: true,
            source_id: "default",
            label: "Default list",
            company_name: "Amazon.com",
            tier: "ACE",
            sector: "Technology",
            recommendation_bias: "REDUCE",
            investment_thesis: "AWS + e-commerce dominance",
          },
        }}
      />,
    );

    expect(screen.getByTestId("stock-preview-quote-sector")).toHaveTextContent("Consumer Discretionary");
    expect(screen.getByTestId("stock-preview-list-sector")).toHaveTextContent("Consumer Discretionary");
    expect(screen.queryByText(/Tier ACE/i)).toBeNull();
    expect(screen.queryByText(/\bREDUCE\b/)).toBeNull();
    expect(screen.getByText("Sell")).toBeTruthy();
  });

  it("Item 4: opposite investing personas (Growth-oriented vs Careful) MUST produce different advisor order", () => {
    const growthOrder = rankAdvisorsForPersona(UAT_ADVISORS, "growth", {
      equityPct: 91,
      largestWeightPct: 18,
      losingCount: 2,
    }).map((a) => a.name);

    const carefulOrder = rankAdvisorsForPersona(UAT_ADVISORS, "careful", {
      equityPct: 91,
      largestWeightPct: 18,
      losingCount: 2,
    }).map((a) => a.name);

    expect(growthOrder).not.toEqual(carefulOrder);
    expect(growthOrder[0]).toBe("Elena Vance, CFA");
    expect(carefulOrder[0]).toBe("Marcus Sterling, CFP");
  });

  it("Item 5: every advisor card displays numeric fee rate/range, CRD, New advisor state, and one persona fit line", () => {
    for (const advisor of UAT_ADVISORS) {
      const fee = formatAdvisorNumericFee(advisor);
      expect(fee).toMatch(/\d+(?:\.\d+)?%|\$\d/);
      const ratingState = formatAdvisorRatingState(advisor, false);
      expect(ratingState).toBe("SEC/FINRA verified · No client reviews yet");
      const fit = buildAdvisorPersonaFitLine(advisor, "careful");
      expect(fit).toContain("Careful fit:");
    }

    render(
      <PersonProfileHero
        profile={{
          displayName: "Elena Vance, CFA",
          verifiedRole: "Registered investment adviser",
          advisorDetails: {
            crd: "847934",
            feeSummary: "Fee schedule per Form ADV",
            bio: "Fiduciary portfolio construction and retirement planning.",
            servicesOffered: ["Portfolio Management", "Retirement Planning"],
          },
        }}
        primaryActions={<button type="button">Connect</button>}
      />,
    );

    const trustText = screen.getByTestId("advisor-profile-trust-summary").textContent ?? "";
    expect(trustText).toContain("CRD 847934");
    expect(trustText).toMatch(/\d+\.\d+%/);
    expect(trustText).toContain("SEC/FINRA verified · No client reviews yet");
    expect(screen.getByTestId("advisor-profile-fit-line")).toBeTruthy();
  });

  it("Item 6: ImportReviewPlaceholder streams live holdings progressively with exact X of Y holdings read count", () => {
    render(
      <ImportReviewPlaceholder
        rows={[
          { symbol: "AAPL", name: "Apple Inc", quantity: 10, price: 220, market_value: 2200 },
          { symbol: "MSFT", name: "Microsoft Corp", quantity: 5, price: 430, market_value: 2150 },
        ]}
        total={52}
        extraction={{
          foundCount: 0,
          retainedCount: 0,
          units: {},
          rows: [],
        } as never}
      />,
    );

    expect(screen.getByTestId("import-holdings-read-count")).toHaveTextContent("2 of 52 holdings read");
    expect(screen.getAllByText("AAPL").length).toBeGreaterThan(0);
    expect(screen.getAllByText("MSFT").length).toBeGreaterThan(0);
  });

  it("Item 8: StockDetailContent shows verdict + so-what line with graph, and removes graph when no decision line exists", () => {
    const { rerender } = render(
      <StockDetailContent
        row={{
          symbol: "AAPL",
          quote_symbol: "AAPL",
          company_name: "Apple Inc",
          sector: "Technology",
          price: 326.51,
          change_pct: -0.36,
          recommendation_bias: "HOLD",
          investment_thesis: "Services ecosystem drives durable free cash flow.",
        }}
      />,
    );

    expect(screen.getByTestId("stock-detail-decision-line")).toHaveTextContent("Hold");
    expect(screen.getByTestId("stock-detail-sowhat-line").textContent).toContain("Services ecosystem");

    rerender(
      <StockDetailContent
        row={{
          symbol: "UNKNOWN",
          quote_symbol: "UNKNOWN",
          company_name: "Unknown Co",
          sector: "Other",
          price: null,
          change_pct: null,
        }}
      />,
    );

    expect(screen.queryByTestId("stock-detail-decision-card")).toBeNull();
  });

  it("Item 9: SymbolAvatar ships real marks for AMZN/ADBE/AXP/JPM and NEVER renders a blank white square while pending", () => {
    expect(localCompanyMark("AMZN")).toBe("/brand/email-domains/amazon.png");
    expect(localCompanyMark("ADBE")).toBe("/brand/email-domains/adobe.png");
    expect(localCompanyMark("AXP")).toBe("/brand/cards/amex.svg");
    expect(localCompanyMark("JPM")).toBe("/brand/chase-logo.svg");

    const { container } = render(
      <div>
        <SymbolAvatar symbol="AMZN" name="Amazon.com, Inc." size="lg" loading="eager" />
        <SymbolAvatar symbol="ZTS" name="Zoetis Inc" size="md" loading="eager" />
      </div>,
    );

    const avatars = container.querySelectorAll('[data-symbol-avatar="true"]');
    expect(avatars.length).toBe(2);
    for (const avatar of avatars) {
      // Every pending avatar MUST render a visible brand-colored monogram (zero blank white squares!)
      expect(avatar.textContent?.trim().length).toBeGreaterThan(0);
      expect((avatar as HTMLElement).style.background).not.toBe("");
    }
  });
});
