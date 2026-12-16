import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { formatCompactAxisNumber } from "@/components/a2ui/a2ui-charts";
import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { AgentFollowUpSuggestions } from "@/components/agent/agent-follow-up-suggestions";
import { PortfolioReviewHoldingsTable } from "@/components/kai/holdings/portfolio-review-holdings-table";
import { SymbolAvatar } from "@/components/kai/shared/symbol-avatar";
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
} from "@/lib/agent/action-directive-summary";

describe("Wave 3 Muse-grade Finance follow-ups, RIA review, and visual cards", () => {
  it("renders nativeActionReview and owner copy for advisor_reviews.create and fails closed on missing fields", () => {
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

    const ownerSentence = describeDirectiveForOwner(
      "advisor_reviews.create",
      "Request consultation booking",
      slots,
      { requiresConfirmation: true },
    );
    expect(ownerSentence).toContain("Maya Patel, CFA");
    expect(ownerSentence).toContain("CRD 6543210");
    expect(ownerSentence).toContain("fees are confirmed in writing");

    // Negative control: fails closed when CRD or message is missing.
    expect(nativeActionReview("advisor_reviews.create", { advisorCrd: "6543210" })).toBeNull();
    expect(nativeActionReview("advisor_reviews.create", { message: "Hello" })).toBeNull();
  });

  it("parses both explicit suggest_follow_ups and Finance surface suggestedFollowUps on native-adk-v1 SSE", () => {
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
          suggestedFollowUps: [
            "Run a 3-specialist buy/hold/reduce debate on NVDA",
            "Show recent news and catalysts moving NVDA",
          ],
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
    expect(afterSurface.output.surfaceFollowUps).toEqual([
      "Run a 3-specialist buy/hold/reduce debate on NVDA",
      "Show recent news and catalysts moving NVDA",
    ]);
    expect(afterSurface.output.followUps).toBeUndefined();

    // Model-authored suggest_follow_ups arrives and takes precedence cleanly.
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
    expect(settled.output.followUps).toEqual(["Compare NVDA vs AMD", "Check my NVDA weight"]);
  });

  it("renders stacked dashed Muse follow-ups with exact textContent and tapped checkmark state", () => {
    const onSelect = vi.fn();
    const choices = [
      "Show my true exposure incl. VOO overlap",
      "Estimate my dividend income",
    ];
    const { rerender } = render(
      <AgentFollowUpSuggestions suggestions={choices} onSelect={onSelect} />,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.textContent)).toEqual(choices);
    expect(buttons[0]?.className).toContain("border-dashed");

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
    expect(updatedButtons[0]?.className).toContain("border-solid");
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

  it("auto-infers green/red delta colors on A2UI MetricStrip when semanticRole is omitted", () => {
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
            children: ["m1"],
          },
          {
            id: "m1",
            component: "MetricStrip",
            items: [
              { label: "Total value", value: "$410,018.75", delta: "+$87,149.75 (+28.63%)" },
              { label: "NVDA", value: "$120.54", delta: "-2.50%" },
            ],
          },
        ],
        dataModel: {},
      },
    });
    const surface = surfaces.get("metrics_1")!;
    render(<A2uiSurfaceView surface={surface} />);
    const gainDelta = screen.getByText("+$87,149.75 (+28.63%)");
    const lossDelta = screen.getByText("-2.50%");
    expect(gainDelta.className).toContain(resolveSemanticRoleClasses("success").glyph);
    expect(lossDelta.className).toContain(resolveSemanticRoleClasses("danger").glyph);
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
    expect(avatar.className).toContain("bg-muted/60");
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
