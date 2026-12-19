import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  A2uiSurfaceView,
  type A2uiAgentBridgeInstance,
} from "@/components/a2ui/a2ui-surface-view";
import { A2uiFollowUpsRetiredContext } from "@/components/a2ui/a2ui-input-primitives";
import { A2uiCatalogMatrixSpecimen } from "@/components/design-system/a2ui-catalog-matrix-specimen";
import {
  ONE_A2UI_CATALOG,
  ONE_A2UI_CATALOG_COMPONENTS,
  applyA2uiMessage,
} from "@/lib/a2ui/surface-store";
import { toMorphyAxA2uiSummary } from "@/lib/a2ui/agent-bridge";
import {
  buildMorphyAxSnapshot,
  toOneVoiceContextSnapshot,
} from "@/lib/morphy-ax";
import type { OneVoiceContextSnapshot } from "@/lib/voice/screen-context-builder";

function baseVoiceFixture(): OneVoiceContextSnapshot {
  return {
    schema_version: "one_voice_context.v1",
    snapshot_id: "ctx_a2ui_test",
    revisions: { route: "r1", ui: "u1", cache: "c1", persona: "p1", voice: 1 },
    route: {
      screen: "one_chat",
      playbook_id: "route.one.chat",
      route_family: "/one",
      nav_stack: [],
    },
    ui: {
      visible_modules: ["One chat"],
      visible_control_ids: ["chat-composer"],
      selected_entity_present: false,
    },
    available_action_ids: ["chat.send"],
    pending_settlement: false,
    cache: {
      vault_ready: true,
      portfolio_ready: true,
      busy_operations: [],
      freshness: "fresh",
    },
    persona: {
      active: "investor",
      primary_nav: "investor",
      available: ["investor"],
    },
    onboarding: {
      phase: "ready",
      active_capability: null,
      root_resolved: true,
      return_route: "/one",
      phone_verified: true,
      callback_state: "none",
      setup_capability_ids: [],
    },
    voice: {
      state: "idle",
      transition_seq: 1,
      session_id: null,
      source_id: null,
      last_transition: null,
    },
    world_model: { summary_available: false, mode: "redacted_summary_only" },
    privacy: {
      redacted: true,
      excludes: ["raw_transcript", "credentials", "vault_material"],
    },
  };
}

describe("Morphy-One A2UI v1.0 catalog and Semantic Agent Bridge", () => {
  it("exposes all 66 synced Morphy-One catalog components and rejects raw CSS/hex props", () => {
    expect(ONE_A2UI_CATALOG).toBe("hussh.ai:morphy-one/v1");
    expect(ONE_A2UI_CATALOG_COMPONENTS).toHaveLength(66);

    // Reject arbitrary raw Tailwind className / inline style / hex color on SurfaceCard
    const rawCssRejected = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "bad_css",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Injected",
            className: "bg-red-500",
            children: ["t"],
          },
          { id: "t", component: "TextBlock", text: "hi" },
        ],
      },
    });
    expect(rawCssRejected.size).toBe(0);

    // Reject unknown capabilityAccent / raw hex token
    const rawHexRejected = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "bad_accent",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            capabilityAccent: "#007aff",
            children: ["t"],
          },
          { id: "t", component: "TextBlock", text: "hi" },
        ],
      },
    });
    expect(rawHexRejected.size).toBe(0);

    // Reject PasswordField missing secretRef
    const missingSecretRef = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "bad_secret",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "PasswordField",
            fieldName: "pwd",
            label: "Password",
          },
        ],
      },
    });
    expect(missingSecretRef.size).toBe(0);
  });

  it("enforces secretRef redaction, blocked_secret writes, and batched act with allow policy", async () => {
    const surfaceMap = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "ria_ask",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Ask Manish",
            capabilityAccent: "ria",
            children: ["fmt", "offer", "monthly", "pwd", "otp", "actions"],
          },
          {
            id: "fmt",
            component: "SegmentedFilter",
            fieldName: "format",
            label: "Format",
            defaultValue: "pdf",
            options: [
              { value: "pdf", label: "Official PDF" },
              { value: "either", label: "Either" },
            ],
          },
          {
            id: "offer",
            component: "CurrencyField",
            fieldName: "offerUsd",
            label: "Offer",
            defaultAmount: 25,
          },
          {
            id: "monthly",
            component: "SwitchRow",
            fieldName: "remindMonthly",
            label: "Remind monthly",
            defaultChecked: false,
          },
          {
            id: "pwd",
            component: "PasswordField",
            fieldName: "portalPassword",
            label: "Portal password",
            secretRef: "sec.schwab.password",
          },
          {
            id: "otp",
            component: "OtpField",
            fieldName: "portalOtp",
            label: "Authenticator code",
            secretRef: "sec.schwab.otp",
            length: 6,
            masked: true,
          },
          {
            id: "actions",
            component: "ActionRow",
            actions: [
              {
                label: "Send request",
                intent: "confirm_open_ended_request",
                variant: "primary",
                requiresConfirmation: true,
              },
            ],
          },
        ],
      },
    });

    const surface = surfaceMap.get("ria_ask")!;
    let bridge: A2uiAgentBridgeInstance | null = null;
    const onSurfaceAction = vi.fn();

    const view = render(
      <A2uiSurfaceView
        surfaceId="ria_ask"
        surface={surface}
        onSurfaceAction={onSurfaceAction}
        onBridgeReady={(instance) => {
          bridge = instance;
        }}
      />,
    );

    await waitFor(() => expect(bridge).not.toBeNull());

    // Simulate owner typing a real password locally into PasswordField
    const pwdInput = view.getByLabelText("Portal password", {
      selector: "input",
    }) as HTMLInputElement;
    fireEvent.change(pwdInput, { target: { value: "SuperSecretSchwab!2026" } });

    // Snapshot MUST redact secretRef plaintext and report hasValue=true only
    const snap = bridge!.snapshot();
    expect(JSON.stringify(snap)).not.toContain("SuperSecretSchwab!2026");
    const pwdSnap = snap.surfaces[0]!.fields.find((f) => f.fieldName === "portalPassword");
    expect(pwdSnap).toMatchObject({
      secret: true,
      value: "[redacted-secret-ref]",
      hasValue: true,
      actions: [],
    });

    // Batched act: updates format + offer + switch, blocks secret write, denies unconfirmed action
    let deniedRun!: Awaited<ReturnType<A2uiAgentBridgeInstance["act"]>>;
    await act(async () => {
      deniedRun = await bridge!.act({
        steps: [
          { ref: "ria_ask:format", action: "select", args: ["either"] },
          { ref: "ria_ask:offerUsd", action: "setValue", args: [50] },
          { ref: "ria_ask:remindMonthly", action: "toggle" },
          { ref: "ria_ask:portalPassword", action: "setValue", args: ["hijack"] },
          { ref: "confirm_open_ended_request", action: "triggerAction" },
        ],
      });
    });

    expect(deniedRun.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "blocked_secret",
      "denied",
    ]);
    expect(deniedRun.appliedCount).toBe(3);
    expect(onSurfaceAction).not.toHaveBeenCalled();

    // Explicitly allowed confirmation action executes with updated field values and opaque secretRef IDs only
    let allowedRun!: Awaited<ReturnType<A2uiAgentBridgeInstance["act"]>>;
    await act(async () => {
      allowedRun = await bridge!.act({
        steps: [{ ref: "confirm_open_ended_request", action: "triggerAction" }],
        allow: () => true,
      });
    });
    expect(allowedRun.results[0]?.status).toBe("applied");
    expect(onSurfaceAction).toHaveBeenCalledTimes(1);
    const [, calledIntent, calledPayload] = onSurfaceAction.mock.calls[0]!;
    expect(calledIntent).toBe("confirm_open_ended_request");
    expect(calledPayload.fieldValues).toMatchObject({
      format: "either",
      offerUsd: 50,
      remindMonthly: true,
    });
    expect(calledPayload.secretRefsPresent).toEqual(["sec.schwab.password"]);
    expect(JSON.stringify(calledPayload)).not.toContain("SuperSecretSchwab!2026");

    // Morphy AX integration stays redacted and preserves legacy One Voice wire projection
    const axSummary = toMorphyAxA2uiSummary(allowedRun.snapshot);
    expect(axSummary.surface_ids).toEqual(["ria_ask"]);
    expect(axSummary.redacted_secret_field_count).toBe(2);

    const baseline = baseVoiceFixture();
    const axSnapshot = buildMorphyAxSnapshot(baseline, { a2uiSurfaces: axSummary });
    expect(axSnapshot.context.a2ui_surfaces).toEqual(axSummary);
    expect(toOneVoiceContextSnapshot(axSnapshot, baseline)).toEqual(baseline);
  });

  it("renders all 3 Golden Journeys and primitive matrix tabs inside A2uiCatalogMatrixSpecimen", async () => {
    const logs: string[] = [];
    const view = render(<A2uiCatalogMatrixSpecimen onActionLog={(msg) => logs.push(msg)} />);

    expect(view.getByText("Ask Manish for latest brokerage statements")).toBeTruthy();

    // Switch through all 4 RIA statement sharing stages
    fireEvent.click(view.getByTestId("a2ui-ria-stage-manish_arrival"));
    expect(view.getByText("0 LLM tokens used so far")).toBeTruthy();

    fireEvent.click(view.getByTestId("a2ui-ria-stage-manish_fulfill"));
    expect(view.getByText("Choose how One should fetch your Schwab statement")).toBeTruthy();

    fireEvent.click(view.getByTestId("a2ui-ria-stage-vault_release"));
    expect(view.getByText("schwab-brokerage-statement-2026-11.pdf")).toBeTruthy();

    // Switch to Computer Use journey and run batched act to verify blocked_secret
    fireEvent.click(view.getByTestId("a2ui-journey-computer_use"));
    expect(view.getByText("Browser · Schwab Portal")).toBeTruthy();
    fireEvent.click(view.getByTestId("a2ui-bridge-act-btn"));
    await waitFor(() => {
      expect(view.getByTestId("a2ui-bridge-result").textContent).toContain("blocked_secret");
    });

    // Switch to Core Owner Daily journey
    fireEvent.click(view.getByTestId("a2ui-journey-daily_owner"));
    expect(view.getByText("Morning Portfolio & Vault Brief")).toBeTruthy();
  });

  it("preserves server-seeded public spot quotes on stock_preview and renders multi-ticker market_quotes surfaces", () => {
    const stockSurfaceMap = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "stock_nvda_live",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "NVDA research preview",
            subtitle: "NVIDIA Corp · Tier 1",
            capabilityAccent: "finance",
            children: ["stock_metrics"],
          },
          {
            id: "stock_metrics",
            component: "MetricStrip",
            items: [
              { label: "Ticker", value: "NVDA" },
              {
                label: "Last price",
                value: { "@path": "/stock/price" },
                delta: { "@path": "/stock/change" },
              },
              { label: "Your holding", value: { "@path": "/stock/positionSummary" } },
            ],
          },
        ],
        dataModel: {
          surfaceKind: "stock_preview",
          ticker: "NVDA",
          stock: {
            price: "$142.50",
            change: "+2.45%",
            positionSummary: "Checking vault",
          },
        },
      },
    });

    const stockView = render(
      <A2uiSurfaceView surfaceId="stock_nvda_live" surface={stockSurfaceMap.get("stock_nvda_live")!} />,
    );
    expect(stockView.getByText("NVDA research preview")).toBeTruthy();
    expect(stockView.getByText("$142.50")).toBeTruthy();
    expect(stockView.getByText("+2.45%")).toBeTruthy();
    expect(stockView.getByText("Vault locked")).toBeTruthy();

    const quotesSurfaceMap = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "market_quotes_batch",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Live market quotes",
            subtitle: "Live spot quotes (2 tickers)",
            capabilityAccent: "finance",
            children: ["quotes_metrics", "quotes_table"],
          },
          {
            id: "quotes_metrics",
            component: "MetricStrip",
            items: [
              { label: "NVDA", value: "$142.50", delta: "+2.45%", semanticRole: "success" },
              { label: "AAPL", value: "$234.10", delta: "-0.65%", semanticRole: "danger" },
            ],
          },
          {
            id: "quotes_table",
            component: "DataTable",
            label: "Public live spot quotes",
            columns: ["Ticker", "Company", "Spot Price", "Today", "Source"],
            rows: [
              ["NVDA", "NVIDIA Corp", "$142.50", "+2.45%", "yahoo_quote_fast"],
              ["AAPL", "Apple Inc", "$234.10", "-0.65%", "yahoo_quote_fast"],
            ],
          },
        ],
        dataModel: { surfaceKind: "market_quotes", quoteCount: 2 },
      },
    });

    const quotesView = render(
      <A2uiSurfaceView
        surfaceId="market_quotes_batch"
        surface={quotesSurfaceMap.get("market_quotes_batch")!}
      />,
    );
    expect(quotesView.getByText("Live market quotes")).toBeTruthy();
    expect(quotesView.getByText("NVIDIA Corp")).toBeTruthy();
    expect(quotesView.getByText("Apple Inc")).toBeTruthy();
  });

  it("parses and renders PortfolioOptimizerSurface (with 1-tap advisor handoff) and FinanceStockDecision", async () => {
    const optMap = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "finance_opt_1",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "PortfolioOptimizerSurface",
            riskProfile: "balanced",
          },
        ],
        dataModel: {
          surfaceKind: "portfolio_optimizer",
          overallScore: 78,
          riskProfile: "balanced",
          currency: "USD",
          observationDate: "2026-12-11",
          healthRadar: [{ dimension: "Diversification", score: 82, detail: "12 holdings" }],
          losers: [
            {
              symbol: "JNJ",
              name: "Johnson & Johnson",
              unrealized_gain_loss_pct: -7.4,
              advisor_brief_prompt: "Prepare a verified financial advisor review brief for my JNJ position.",
            },
          ],
          plans: [{ title: "Review JNJ", detail: "Evaluate tax-loss harvest vs hold." }],
          advisorBrief: {
            label: "Review JNJ with a verified advisor",
            prompt: "Prepare a verified financial advisor review brief for my JNJ position.",
          },
        },
      },
    });
    expect(optMap.get("finance_opt_1")?.components.get("root")).toEqual({
      id: "root",
      component: "PortfolioOptimizerSurface",
      riskProfile: "balanced",
    });

    const decisionMap = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "finance_decision_nvda",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "FinanceStockDecision",
            ticker: "NVDA",
            decision: "BUY",
          },
        ],
        dataModel: {
          surfaceKind: "stock_decision",
          ticker: "NVDA",
          decision: "BUY",
          conviction: 0.78,
          companyName: "NVIDIA Corporation",
          priceLabel: "$127.95",
          changeLabel: "+1.90%",
          asOfLabel: "As of 2026-12-11",
          summary: "Leading AI compute moat backed by strong FCF.",
          pillars: [{ specialist: "Fundamental", stance: "BUY", summary: "Tier 1 FCF margin" }],
          artifactId: "kai_decision_nvda_test",
        },
      },
    });
    expect(decisionMap.get("finance_decision_nvda")?.components.get("root")).toEqual({
      id: "root",
      component: "FinanceStockDecision",
      ticker: "NVDA",
      decision: "BUY",
    });

    // Negative control: invalid riskProfile or decision must fail closed.
    const badOpt = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "bad_opt",
        catalogId: ONE_A2UI_CATALOG,
        components: [{ id: "root", component: "PortfolioOptimizerSurface", riskProfile: "yolo" }],
      },
    });
    expect(badOpt.size).toBe(0);
  });

  it("hides an older message's follow-up chips instead of leaving a dead disabled bar", () => {
    // UAT QA 2026-12-18: Read top thread, Draft reply and Extract tasks stayed
    // as a permanently disabled row once a newer message arrived.
    const surface = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "mail_brief",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          { id: "root", component: "SurfaceCard", title: "Matched mail", children: ["chips"] },
          {
            id: "chips",
            component: "FollowUpChips",
            chips: [
              { label: "Read top thread", prompt: "Read thread 1 in full" },
              { label: "Draft reply", prompt: "Draft a reply to email 1" },
            ],
          },
        ],
      },
    }).get("mail_brief")!;
    const onFollowUpPrompt = vi.fn();

    const latest = render(
      <A2uiSurfaceView surfaceId="mail_brief" surface={surface} onFollowUpPrompt={onFollowUpPrompt} />,
    );
    fireEvent.click(latest.getByRole("button", { name: "Read top thread" }));
    expect(onFollowUpPrompt).toHaveBeenCalledWith("Read thread 1 in full");
    latest.unmount();

    // The latest message mid-turn keeps its chips in place, only disabled.
    const inFlight = render(<A2uiSurfaceView surfaceId="mail_brief" surface={surface} />);
    expect(inFlight.getByRole("button", { name: "Draft reply" })).toBeDisabled();
    inFlight.unmount();

    const retired = render(
      <A2uiFollowUpsRetiredContext.Provider value>
        <A2uiSurfaceView surfaceId="mail_brief" surface={surface} />
      </A2uiFollowUpsRetiredContext.Provider>,
    );
    expect(retired.container.querySelector('[data-slot="a2ui-follow-up-chips"]')).toBeNull();
    expect(retired.queryByRole("button", { name: "Read top thread" })).toBeNull();
    expect(retired.getByText("Matched mail")).toBeInTheDocument();
  });
});
