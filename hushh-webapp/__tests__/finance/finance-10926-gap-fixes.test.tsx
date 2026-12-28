import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockLoadPublicStockQuotesBatch,
  mockSendRequest,
  mockGetRiaPublicProfile,
  mockRouterPush,
  mockSearchParamsGet,
} = vi.hoisted(() => ({
  mockLoadPublicStockQuotesBatch: vi.fn(),
  mockSendRequest: vi.fn(),
  mockGetRiaPublicProfile: vi.fn(),
  mockRouterPush: vi.fn(),
  mockSearchParamsGet: vi.fn((key: string) => (key === "riaId" ? "ria-demo-1" : null)),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockRouterPush }),
  usePathname: () => "/marketplace/ria",
  useSearchParams: () => ({ get: mockSearchParamsGet }),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: {
      uid: "investor-1",
      getIdToken: vi.fn(async () => "id-token-1"),
    },
    userId: "investor-1",
    loading: false,
  }),
}));

vi.mock("@/lib/persona/persona-context", () => ({
  usePersonaState: () => ({ activePersona: "investor" }),
}));

vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));

vi.mock("@/lib/observability/client", () => ({
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/capacitor/native-feedback", () => ({
  nativeFeedbackToast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/services/public-stock-quote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/public-stock-quote")>();
  return {
    ...actual,
    loadPublicStockQuotesBatch: mockLoadPublicStockQuotesBatch,
  };
});

vi.mock("@/lib/finance/use-live-market-quotes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/finance/use-live-market-quotes")>();
  return {
    ...actual,
    isMarketSessionOpen: () => false,
    useLiveMarketQuotes: () => ({ quotes: {}, flashBySymbol: {} }),
  };
});

vi.mock("@/lib/services/ria-service", () => ({
  RiaService: {
    getRiaPublicProfile: mockGetRiaPublicProfile,
  },
}));

vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: {
    sendRequest: mockSendRequest,
  },
}));

import { RiaPicksList } from "@/components/finance/cards/renaissance-market-list";
import { DecisionCard, type DecisionResult } from "@/components/finance/views/decision-card";
import {
  scoreAdvisorPersonalFit,
  type PooledCandidate,
} from "@/components/finance/advisor/advisor-recommendations";
import MarketplaceRiaProfilePageClient from "@/app/marketplace/ria/page-client";
import type { KaiHomeRenaissanceItem } from "@/lib/services/api-service";

const sampleRow: KaiHomeRenaissanceItem = {
  symbol: "NVDA",
  quote_symbol: "NVDA",
  company_name: "Nvidia",
  sector: "Semiconductors",
  tier: "ACE",
  tier_rank: 1,
  conviction_weight: 0.9,
  recommendation_bias: "BUY",
  investment_thesis: "Accelerated compute demand.",
  fcf_billions: 27.4,
  price: 185,
  change_pct: 1.5,
  volume: 1_000_000,
  market_cap: 3_000_000_000_000,
  source_tags: [],
  degraded: false,
  alias_repaired: false,
  as_of: "2026-12-15T16:00:00Z",
};

describe("Issue #10926 remaining gap fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("removes internal ACE/KING/QUEEN/JACK tier filter and hydrates searched SPY quotes after hours", async () => {
    mockLoadPublicStockQuotesBatch.mockResolvedValue({
      SPY: {
        symbol: "SPY",
        price: 595.4,
        changePct: 0.42,
        quotedAt: "2026-12-15T21:00:00Z",
        source: "FMP",
        stale: true,
        delayed: true,
      },
    });

    render(<RiaPicksList rows={[sampleRow]} />);

    expect(screen.queryByRole("combobox", { name: "Tier" })).toBeNull();
    expect(screen.queryByText("All tiers")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Sector" })).toBeTruthy();

    fireEvent.change(screen.getByRole("searchbox", { name: /Search (?:US )?stocks/i }), {
      target: { value: "SPY" },
    });

    await waitFor(() => {
      expect(mockLoadPublicStockQuotesBatch).toHaveBeenCalledWith(
        expect.arrayContaining(["SPY"]),
        expect.any(AbortSignal),
        false,
      );
    });

    expect(await screen.findByText("$595.40")).toBeTruthy();
    expect(screen.queryByText("Price unavailable")).toBeNull();
  });

  it("hides Renaissance tier badges and scrubs internal tier jargon in DecisionCard", () => {
    const result: DecisionResult = {
      ticker: "NVDA",
      decision: "buy",
      confidence: 0.84,
      consensus_reached: true,
      final_statement: "Renaissance screening marks NVDA as an ACE-tier STRONG_BUY.",
      agent_votes: { fundamental: "buy", sentiment: "buy", valuation: "buy" },
      raw_card: {
        renaissance_tier: "ACE",
        renaissance_score: 95,
        debate_digest: "Renaissance screening flags ACE-tier STRONG_BUY fundamentals.",
      },
    };

    render(<DecisionCard result={result} />);
    expect(screen.queryByText(/Renaissance Ace/i)).toBeNull();
    expect(screen.queryByText(/ACE-tier/i)).toBeNull();
  });

  it("asks explicit confirmation before sending an advisory request on /marketplace/ria", async () => {
    mockGetRiaPublicProfile.mockResolvedValue({
      id: "ria-demo-1",
      user_id: "advisor-user-1",
      display_name: "Elena Vance, CFA",
      headline: "Fiduciary portfolio management",
      verification_status: "finra_verified",
      firms: [{ legal_name: "Vance Capital Advisors" }],
      strategy_summary: "Tax-aware equity management.",
    });
    mockSendRequest.mockResolvedValue({ ok: true });

    render(<MarketplaceRiaProfilePageClient />);

    const trigger = await screen.findByRole("button", { name: "Request advisory" });
    fireEvent.click(trigger);

    expect(await screen.findByTestId("marketplace-ria-connect-confirm-dialog")).toBeTruthy();
    expect(mockSendRequest).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Don't send" }));
    expect(mockSendRequest).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("marketplace-ria-connect-confirm-send"));

    await waitFor(() => {
      expect(mockSendRequest).toHaveBeenCalledWith({
        idToken: "id-token-1",
        addresseeUserId: "advisor-user-1",
        message: "Would like to connect.",
      });
    });
  });

  it("honors explicit conservative persona even when current holdings are aggressive", () => {
    const growthAdvisor: PooledCandidate = {
      advisor: {
        userId: "adv-growth",
        personRef: "11111111-1111-4111-8111-111111111111",
        name: "Elena Vance, CFA",
        bio: "High-growth tech stock and concentrated equity portfolio management",
        verified: true,
        ready: true,
        servicesOffered: ["Portfolio Management", "Tax Planning"],
      },
      inNetwork: false,
      isNearby: false,
    };

    const preservationAdvisor: PooledCandidate = {
      advisor: {
        userId: "adv-pres",
        personRef: "22222222-2222-4222-8222-222222222222",
        name: "Priya Nair, ChFC",
        bio: "Conservative capital preservation, dividend income, retirement and estate fiduciary",
        verified: true,
        ready: true,
        servicesOffered: ["Portfolio Management", "Retirement Planning", "Estate Planning"],
      },
      inNetwork: false,
      isNearby: false,
    };

    const conservativeOnAggressivePortfolio = {
      personaRisk: "conservative" as const,
      portfolioRisk: "aggressive" as const,
      hasLosers: false,
      isConcentrated: false,
      totalValue: 410_000,
    };

    const presScore = scoreAdvisorPersonalFit(
      preservationAdvisor,
      "portfolio_management",
      conservativeOnAggressivePortfolio,
      null,
    );
    const growthScore = scoreAdvisorPersonalFit(
      growthAdvisor,
      "portfolio_management",
      conservativeOnAggressivePortfolio,
      null,
    );

    expect(presScore.score).toBeGreaterThan(growthScore.score);
    expect(presScore.fitReason).toContain("Careful (capital-preservation) persona");

    const aggressivePersona = {
      personaRisk: "aggressive" as const,
      portfolioRisk: "conservative" as const,
      hasLosers: false,
      isConcentrated: false,
      totalValue: 410_000,
    };
    const growthForAgg = scoreAdvisorPersonalFit(
      growthAdvisor,
      "portfolio_management",
      aggressivePersona,
      null,
    );
    const presForAgg = scoreAdvisorPersonalFit(
      preservationAdvisor,
      "portfolio_management",
      aggressivePersona,
      null,
    );
    expect(growthForAgg.score).toBeGreaterThan(presForAgg.score);
    expect(growthForAgg.fitReason).toContain("growth-oriented persona");
  });
});
