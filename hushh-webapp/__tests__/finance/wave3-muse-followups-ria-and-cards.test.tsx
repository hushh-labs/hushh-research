import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  captureAdvisorSnapshot: vi.fn(),
  prepareAdvisorReview: vi.fn(),
  sendAdvisorReview: vi.fn(),
  readForAnswer: vi.fn(),
  getIdToken: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("@/lib/advisor-review/snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/advisor-review/snapshot")>();
  return {
    ...actual,
    captureAdvisorSnapshot: hoisted.captureAdvisorSnapshot,
  };
});

vi.mock("@/lib/advisor-review/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/advisor-review/service")>();
  return {
    ...actual,
    AdvisorReviewService: {
      ...actual.AdvisorReviewService,
      prepare: hoisted.prepareAdvisorReview,
      send: hoisted.sendAdvisorReview,
    },
  };
});

vi.mock("@/components/finance/advisor/advisor-discovery", () => ({
  AdvisorDiscovery: ({ onChoose }: { onChoose: (person: unknown) => void }) => (
    <button
      type="button"
      data-testid="mock-choose-advisor"
      onClick={() =>
        onChoose({
          userId: "advisor-uid-1",
          personRef: "person-adv-1",
          name: "Maya Patel, CFA",
          bio: "Fee-only fiduciary.",
          crd: "6543210",
          verified: true,
          keyId: "key-1",
          publicKeyJwk: { kty: "RSA" },
          ready: true,
        })
      }
    >
      Choose Maya Patel
    </button>
  ),
}));

vi.mock("@/lib/finance/finance-financial-resource", () => ({
  KaiFinancialResourceService: {
    readForAnswer: hoisted.readForAnswer,
  },
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: {
    getIdToken: hoisted.getIdToken,
  },
}));

import { formatCompactAxisNumber } from "@/components/a2ui/a2ui-charts";
import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { AgentFollowUpSuggestions } from "@/components/agent/agent-follow-up-suggestions";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import {
  AdvisorRequestFlow,
  applyAdvisorSnapshotSelection,
} from "@/components/finance/advisor/advisor-request-flow";
import { PortfolioReviewHoldingsTable } from "@/components/finance/holdings/portfolio-review-holdings-table";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import {
  consumeNativeAdkFrames,
  createNativeAdkTurnOutput,
} from "@/lib/a2ui/native-adk-visual-stream";
import { applyA2uiMessage } from "@/lib/a2ui/surface-store";
import { resolveSemanticRoleClasses } from "@/lib/a2ui/theme";
import {
  describeDirectiveForOwner,
  nativeActionReview,
  resolveAdvisorReviewCreateFields,
} from "@/lib/agent/action-directive-summary";
import type { AdvisorSnapshot } from "@/lib/advisor-review/contract";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const SAMPLE_SNAPSHOT: AdvisorSnapshot = {
  schema: "advisor-finance-snapshot-v1",
  capturedAt: "2026-12-15T16:00:00.000Z",
  source: "statement",
  period: "Nov 2026",
  total: 410018.75,
  cash: 18450.25,
  holdings: [
    {
      symbol: "MSFT",
      name: "Microsoft",
      value: 49200,
      quantity: 120,
      costBasis: 35000,
      sector: "Technology",
      assetType: "Equity",
    },
    {
      symbol: "LLY",
      name: "Eli Lilly",
      value: 30185.37,
      quantity: 109,
      costBasis: 37827.36,
      sector: "Healthcare",
      assetType: "Equity",
    },
  ],
  allocation: [
    { name: "Technology", value: 49200 },
    { name: "Healthcare", value: 30185.37 },
  ],
  history: [
    { date: "2026-10-31", value: 390000 },
    { date: "2026-11-30", value: 410018.75 },
  ],
  profile: {
    horizon: "long_term",
    risk: "balanced",
    drawdown: "stay",
    volatility: "moderate",
  },
  nonce: "a".repeat(64),
};

describe("Wave 3 Muse-grade Finance follow-ups, RIA review, consent, vault isolation, and visual cards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.captureAdvisorSnapshot.mockResolvedValue(SAMPLE_SNAPSHOT);
    hoisted.prepareAdvisorReview.mockResolvedValue({ requestId: "req-1" });
    hoisted.sendAdvisorReview.mockResolvedValue({ id: "req-1" });
    hoisted.getIdToken.mockResolvedValue("firebase-token");
    hoisted.readForAnswer.mockResolvedValue({
      isCurrent: () => true,
      resource: {
        activeSource: "statement",
        activeStatementSnapshotId: "snap-1",
        activePortfolio: { holdings: [{ symbol: "MSFT", market_value: 49200 }] },
      },
    });
  });

  afterEach(() => {
    publishValidatedAuthSessionOwner(null);
  });

  it("renders owner-safe nativeActionReview and aligned execution fields for advisor_reviews.create", () => {
    const slots = {
      advisorCrd: "6543210",
      advisorName: "Maya Patel, CFA",
      actionKind: "consultation_booking",
      preferredSlot: "Thu 2:00 PM PT",
      message: "Review concentrated tech holdings and tax-loss options.",
    };
    const review = nativeActionReview("advisor_reviews.create", slots);
    expect(review).not.toBeNull();
    expect(review?.summary).toBe("Request a consultation with Maya Patel, CFA?");
    expect(review?.details.map((row) => row.label)).toEqual([
      "Advisor",
      "Request type",
      "Preferred time",
      "Message",
      "Terms",
    ]);
    expect(review?.details[0]?.value).toContain("CRD 6543210");
    // Banned plumbing word "scope" never appears in owner-facing copy.
    expect(JSON.stringify(review).toLowerCase()).not.toContain("scope");

    const ownerSentence = describeDirectiveForOwner(
      "advisor_reviews.create",
      "Request consultation booking",
      slots,
      { requiresConfirmation: true },
    );
    expect(ownerSentence).toContain("Maya Patel, CFA");
    expect(ownerSentence).toContain("CRD 6543210");
    expect(ownerSentence).toContain("fees are confirmed in writing");
    expect(ownerSentence.toLowerCase()).not.toContain("scope");

    const resolved = resolveAdvisorReviewCreateFields(slots);
    expect(resolved.outboundMessage).toContain("Preferred time: Thu 2:00 PM PT");

    // Negative control: fails closed when CRD or message is missing.
    expect(nativeActionReview("advisor_reviews.create", { advisorCrd: "6543210" })).toBeNull();
    expect(nativeActionReview("advisor_reviews.create", { message: "Hello" })).toBeNull();
  });

  it("enforces AdvisorRequestFlow section redaction in preview and before AdvisorReviewService.prepare with no unbacked controls", async () => {
    const redactedHoldings = applyAdvisorSnapshotSelection(SAMPLE_SNAPSHOT, {
      includeHoldings: false,
      includeCostBasis: true,
      includeAllocation: false,
      includeHistory: false,
    });
    expect(redactedHoldings.holdings).toEqual([]);
    expect(redactedHoldings.allocation).toEqual([]);
    expect(redactedHoldings.history).toEqual([]);

    const onSent = vi.fn();
    render(
      <AdvisorRequestFlow
        context={{
          userId: "owner-1",
          vaultKey: "vault-key-1",
          vaultOwnerToken: "vault-token-1",
          getIdToken: async () => "id-tok",
          isCurrent: () => true,
        }}
        source={{ kind: "statement", snapshotId: "snap-1" }}
        onClose={vi.fn()}
        onSent={onSent}
      />,
    );

    fireEvent.click(screen.getByTestId("mock-choose-advisor"));
    await screen.findByText(/Before you share/i);

    // Unbacked controls ("Hide exact dollar amounts" and fake duration selectors) are absent.
    expect(screen.queryByText(/Hide exact dollar amounts/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /30 days/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Single review session/i })).toBeNull();

    // N9: All optional sharing checkboxes arrive unticked so the user explicitly opts in.
    const holdingsBox = screen.getByLabelText(/Itemized holdings/i);
    const costBasisBox = screen.getByLabelText(/Cost basis per holding/i);
    const allocationBox = screen.getByLabelText(/Sector & asset allocation/i);
    const historyBox = screen.getByLabelText(/Historical balance observations/i);
    expect(holdingsBox).not.toBeChecked();
    expect(costBasisBox).not.toBeChecked();
    expect(allocationBox).not.toBeChecked();
    expect(historyBox).not.toBeChecked();

    // Opt in ONLY to itemized holdings (leaving cost basis, allocation, and history unticked).
    fireEvent.click(holdingsBox);
    expect(holdingsBox).toBeChecked();

    // Preview reflects redacted history ("No dated history in this source.")
    expect(screen.getByText(/No dated history in this source\./i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Add a note/i), {
      target: { value: "  Please review my LLY position.  " },
    });
    fireEvent.click(screen.getByLabelText(/7-day read-only portfolio snapshot/i));
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));

    await waitFor(() => expect(hoisted.prepareAdvisorReview).toHaveBeenCalledTimes(1));
    const [, , sealedSnapshot, sealedIntro] = hoisted.prepareAdvisorReview.mock.calls[0]!;
    expect(sealedSnapshot.holdings).toHaveLength(2);
    expect(sealedSnapshot.holdings.every((h: { costBasis: number | null }) => h.costBasis === null)).toBe(true);
    expect(sealedSnapshot.allocation).toEqual([]);
    expect(sealedSnapshot.history).toEqual([]);
    expect(sealedIntro).toBe("Please review my LLY position.");
    expect(onSent).toHaveBeenCalledWith("req-1");
  });

  it("unmounts InlineAdvisorRequestFlow and wipes credentials immediately on vault epoch advance or lock", async () => {
    publishValidatedAuthSessionOwner("owner-1");
    const briefSurface = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "brief_1",
        catalogId: "hussh.ai:morphy-one/v1",
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Advisor review brief",
            children: ["t1", "actions"],
          },
          { id: "t1", component: "TextBlock", text: "Review brief ready." },
          {
            id: "actions",
            component: "ActionRow",
            align: "end",
            actions: [
              {
                label: "Choose verified advisor",
                intent: "finance.share_portfolio:verified_advisor",
                variant: "primary",
                density: "default",
              },
            ],
          },
        ],
        dataModel: { surfaceKind: "advisor_review_brief" },
      },
    });

    const baseProps = {
      message: {
        id: "msg-adv-1",
        role: "assistant" as const,
        text: "Your brief is ready.",
        status: "done" as const,
        sentAtMs: 1700000000000,
      },
      nativeSurfaces: briefSurface,
      vaultKey: "secret-vault-key",
      vaultOwnerToken: "secret-vault-token",
    };

    const { rerender } = render(<AgentBubble {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose verified advisor" }));
    expect(await screen.findByTestId("mock-choose-advisor")).toBeInTheDocument();

    // Advance vault session epoch (vault lock / key rotation) -> sheet unmounts immediately!
    act(() => {
      advanceVaultSessionEpoch();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("mock-choose-advisor")).toBeNull();
    });

    // Re-open, then lock vault via null credentials -> unmounts and does NOT reappear when re-unlocked.
    fireEvent.click(screen.getByRole("button", { name: "Choose verified advisor" }));
    expect(await screen.findByTestId("mock-choose-advisor")).toBeInTheDocument();

    rerender(<AgentBubble {...baseProps} vaultKey={null} vaultOwnerToken={null} />);
    await waitFor(() => {
      expect(screen.queryByTestId("mock-choose-advisor")).toBeNull();
    });
    rerender(<AgentBubble {...baseProps} />);
    expect(screen.queryByTestId("mock-choose-advisor")).toBeNull();
  });

  it("parses explicit suggest_follow_ups on native-adk-v1 SSE without injecting surfaceFollowUps", () => {
    const a2uiSurfaceMsg = {
      version: "1.0",
      createSurface: {
        surfaceId: "stock_nvda_1",
        catalogId: "hussh.ai:morphy-one/v1",
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "NVDA research preview",
            children: ["t1"],
          },
          {
            id: "t1",
            component: "TextBlock",
            text: "NVDA live spot snapshot.",
          },
        ],
        dataModel: {
          surfaceKind: "stock_preview",
          ticker: "NVDA",
        },
      },
    };
    const sseA2ui =
      `event: start\ndata: ${JSON.stringify({ sessionId: "sess-1" })}\n\n` +
      `data: ${JSON.stringify({
        id: "e-1",
        author: "one",
        partial: false,
        content: {
          parts: [
            { text: "NVDA is trading at $120.54 (-2.50%)." },
            {
              functionResponse: {
                name: "send_a2ui_json_to_client",
                response: { validated_a2ui_json: [a2uiSurfaceMsg] },
              },
            },
          ],
        },
      })}\n\n`;

    const afterSurface = consumeNativeAdkFrames(createNativeAdkTurnOutput(), sseA2ui);
    expect(afterSurface.output.followUps).toBeUndefined();

    // Model-authored suggest_follow_ups arrives cleanly.
    const sseFollow =
      `data: ${JSON.stringify({
        id: "e-2",
        author: "one",
        partial: false,
        content: {
          parts: [
            {
              functionResponse: {
                name: "suggest_follow_ups",
                response: {
                  status: "shown",
                  suggestions: ["Compare NVDA vs AMD", "Check my NVDA weight"],
                },
              },
            },
          ],
        },
      })}\n\n` + `event: done\ndata: {}\n\n`;

    const settled = consumeNativeAdkFrames(afterSurface.output, sseFollow, afterSurface.remainder);
    expect(settled.output.status).toBe("complete");
    expect(settled.output.followUps?.map(({ prompt }) => prompt)).toEqual(["Compare NVDA vs AMD", "Check my NVDA weight"]);
  });

  it("renders AgentFollowUpSuggestions as inline rounded action pills by default while supporting selected state", () => {
    const onSelect = vi.fn();
    const choices = [
      "Show my true exposure incl. VOO overlap",
      "Estimate my dividend income",
    ];
    const { rerender } = render(
      <AgentFollowUpSuggestions suggestions={choices} onSelect={onSelect} />,
    );
    expect(screen.getByRole("group", { name: "Suggested follow-ups" })).toBeInTheDocument();
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.textContent)).toEqual(choices);
    expect(buttons[0]?.className).toContain("!rounded-[10px]");
    expect(buttons[0]?.className).toContain("border-[color:var(--app-accent-border)]");

    fireEvent.click(buttons[0]!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(choices[0]);

    rerender(
      <AgentFollowUpSuggestions
        suggestions={choices}
        selectedSuggestion={choices[0]}
        onSelect={onSelect}
      />,
    );
    const updatedButtons = screen.getAllByRole("button");
    expect(updatedButtons[0]).toHaveAttribute("data-selected", "true");
    expect(updatedButtons[1]?.className).toContain("opacity-45");
  });

  it("formats compact chart Y-axis values without left-edge clipping", () => {
    expect(formatCompactAxisNumber(410018.75, "USD")).toBe("$410k");
    expect(formatCompactAxisNumber(304418.75, "USD")).toBe("$304k");
    expect(formatCompactAxisNumber(1660000, "USD")).toBe("$1.66M");
    expect(formatCompactAxisNumber(18450.25, "USD")).toBe("$18.5k");
    expect(formatCompactAxisNumber(120.54, "USD")).toBe("$120.54");
    expect(formatCompactAxisNumber(28.6, "%")).toBe("28.6%");
  });

  it("auto-infers green/red delta colors on A2UI MetricStrip and uses table-auto on SurfaceTable", () => {
    const surfaces = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "metrics_1",
        catalogId: "hussh.ai:morphy-one/v1",
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Portfolio overview",
            children: ["m1", "t1"],
          },
          {
            id: "m1",
            component: "MetricStrip",
            items: [
              { label: "Total value", value: "$410,018.75", delta: "+$87,149.75 (+28.63%)" },
              { label: "NVDA", value: "$120.54", delta: "-2.50%" },
            ],
          },
          {
            id: "t1",
            component: "DataTable",
            label: "Positions",
            columns: ["Ticker", "Company", "Price", "Today"],
            rows: [["NVDA", "NVIDIA Corp", "$120.54", "-2.50%"]],
          },
        ],
        dataModel: {},
      },
    });
    const surface = surfaces.get("metrics_1")!;
    const { container } = render(<A2uiSurfaceView surface={surface} />);
    const gainDelta = screen.getByText("+$87,149.75 (+28.63%)");
    const lossDelta = screen.getByText("-2.50%", { selector: "p" });
    expect(gainDelta.className).toContain(resolveSemanticRoleClasses("success").glyph);
    expect(lossDelta.className).toContain(resolveSemanticRoleClasses("danger").glyph);
    const table = container.querySelector("table");
    expect(table?.className).toContain("table-auto");
    expect(table?.className).not.toContain("table-fixed");
    expect(table?.className).toContain("text-[12px]");
    expect(table?.className).toContain("sm:text-[13px]");

    const longValNode = screen.getByText("$410,018.75");
    expect(longValNode.className).toContain("text-[0.875rem]");
    expect(longValNode.className).toContain("sm:text-[1rem]");
    const shortValNode = screen.getByText("$120.54", { selector: '[data-slot="a2ui-metric-value"]' });
    expect(shortValNode.className).toContain("text-[0.9375rem]");
    expect(shortValNode.className).toContain("sm:text-[1.0625rem]");

    const fourUpSurfaces = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "metrics_4up",
        catalogId: "hussh.ai:morphy-one/v1",
        components: [
          { id: "root", component: "SurfaceCard", title: "Portfolio overview", children: ["m4"] },
          {
            id: "m4",
            component: "MetricStrip",
            items: [
              { label: "Total value", value: "$25,446.40", delta: "+$1,267.82 (+10.71%)" },
              { label: "Cost basis", value: "$11,832.90" },
              { label: "Cash", value: "$12,345.68" },
              { label: "Positions", value: "13" },
            ],
          },
        ],
        dataModel: {},
      },
    });
    const fourUpView = render(<A2uiSurfaceView surface={fourUpSurfaces.get("metrics_4up")!} />);
    const strip = fourUpView.container.querySelector('[data-slot="a2ui-metric-strip"]');
    expect(strip?.className).toContain("@container");
    expect(strip?.firstElementChild?.className).toContain("grid-cols-2");
    expect(strip?.firstElementChild?.className).toContain("@[36rem]:grid-cols-4");

    const rows12 = Array.from({ length: 12 }, (_, idx) => [
      `Holding ${idx + 1}`,
      `SYM${idx + 1}`,
      `$${(100 + idx).toFixed(2)}`,
    ]);
    const scrollSurfaces = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "holdings_scroll",
        catalogId: "hussh.ai:morphy-one/v1",
        components: [
          { id: "root", component: "SurfaceCard", title: "Holdings", children: ["t12"] },
          {
            id: "t12",
            component: "DataTable",
            label: "Holdings",
            columns: ["Holding", "Symbol", "Market value"],
            rows: rows12,
          },
        ],
        dataModel: {},
      },
    });
    const scrollView = render(<A2uiSurfaceView surface={scrollSurfaces.get("holdings_scroll")!} />);
    const scrollTable = scrollView.container.querySelector('[data-slot="a2ui-data-table"]');
    expect(scrollTable).toHaveAttribute("data-scrollable", "true");
    expect(scrollTable?.querySelector("thead")?.className).toContain("sticky");
  });

  it("renders em-dash for zero/missing share prices like PRIVX and shows ticker monogram fallback", () => {
    render(
      <PortfolioReviewHoldingsTable
        totalValue={25000}
        onManageEntries={vi.fn()}
        positions={[
          {
            client_id: "pos-privx",
            symbol: "PRIVX",
            name: "Private Equity Fund",
            quantity: 100,
            price: 0,
            market_value: 25000,
            entries: [],
          } as never,
        ]}
      />,
    );
    expect(screen.getByText("—")).toBeInTheDocument();

    const { container } = render(<SymbolAvatar symbol="RLAY" name="Relay Therapeutics" size="md" />);
    const avatar = container.querySelector("[data-symbol-avatar]")!;
    expect(avatar).toHaveTextContent("RL");
    expect((avatar as HTMLElement).style.background).not.toBe("");
    fireEvent.error(avatar.querySelector("img")!);
    expect(avatar).toHaveTextContent("RL");
  });

  it("opens verified advisor picker directly on finance.share_portfolio:verified_advisor intent", async () => {
    const onOpenVerifiedAdvisorPicker = vi.fn().mockResolvedValue(true);
    const onFollowUpPrompt = vi.fn();
    const outcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "adv_brief_1",
      intent: "finance.share_portfolio:verified_advisor",
      onOpenVerifiedAdvisorPicker,
      onFollowUpPrompt,
    });
    expect(outcome).toEqual({
      handled: true,
      domain: "finance",
      action: "share_portfolio",
      target: "verified_advisor",
    });
    expect(onOpenVerifiedAdvisorPicker).toHaveBeenCalledTimes(1);
    expect(onFollowUpPrompt).not.toHaveBeenCalled();
  });
});
