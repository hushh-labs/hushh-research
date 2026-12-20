import React from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isEmptySettledAssistantMessage } from "@/components/agent/agent-chat-workspace";
import { AgentTurnStreamPanel } from "@/components/agent/agent-turn-stream-panel";
import { FinanceStockDecisionCard } from "@/components/agent/finance-optimizer-and-decision-cards";
import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import { applyA2uiMessage, ONE_A2UI_CATALOG, type A2uiSurfaces } from "@/lib/a2ui/surface-store";
import {
  beginVaultTokenRenewalForActiveTurn,
  clearActiveAgentTurnSession,
  peekActiveAgentTurnSession,
  renewActiveAgentTurnSession,
  setActiveAgentTurnSession,
} from "@/lib/agent/active-agent-turn-session";
import {
  isNaturalCancelReply,
  locationReviewDecision,
  preserveLiveLocationMessages,
} from "@/lib/agent/main-chat-location-conversation";
import { webFetchTimeoutMsForPath } from "@/lib/services/api-service";
import { combineAbortSignals, createTimeoutSignal } from "@/lib/utils/abort-signal";
import {
  advanceVaultSessionEpoch,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

describe("Issue #11458 Batch 2: continuous chat history & Wave 0 P0 frontend fixes", () => {
  afterEach(() => {
    clearActiveAgentTurnSession(undefined, { abort: false });
    vi.restoreAllMocks();
  });

  it("combineAbortSignals works cleanly when AbortSignal.any is unavailable (iOS <17.4 / Android <116)", () => {
    const originalAny = (AbortSignal as unknown as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, "any", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const a = new AbortController();
      const b = new AbortController();
      const { signal, cleanup } = combineAbortSignals([a.signal, b.signal]);
      expect(signal.aborted).toBe(false);
      b.abort("watchdog");
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe("watchdog");
      cleanup();

      const pre = new AbortController();
      pre.abort("early");
      const { signal: preCombined, cleanup: cleanupPre } = combineAbortSignals([
        a.signal,
        pre.signal,
      ]);
      expect(preCombined.aborted).toBe(true);
      cleanupPre();
    } finally {
      Object.defineProperty(AbortSignal, "any", {
        value: originalAny,
        configurable: true,
        writable: true,
      });
    }

    const timeout = createTimeoutSignal(10_000);
    expect(timeout.signal.aborted).toBe(false);
    timeout.cleanup();
  });

  it("grants full 120s pod-wake timeout budget to /api/one/pod/agent-chat and /capabilities", () => {
    expect(webFetchTimeoutMsForPath("/api/one/pod/agent-chat")).toBeGreaterThanOrEqual(120_000);
    expect(
      webFetchTimeoutMsForPath("/u/ha1_owner_test/api/one/pod/agent-chat/capabilities"),
    ).toBeGreaterThanOrEqual(120_000);
  });

  it("FE-2: settled card-only assistant messages with nativeSurfaces never vanish after Turn 2 moves liveNativeVisual", () => {
    const surfaces: A2uiSurfaces = new Map();
    const updated = applyA2uiMessage(surfaces, {
      version: "1.0",
      createSurface: {
        surfaceId: "surf_nvda",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "NVDA preview",
            children: ["m1"],
          },
          {
            id: "m1",
            component: "MetricStrip",
            items: [{ label: "Ticker", value: "NVDA" }],
          },
        ],
        dataModel: { surfaceKind: "stock_preview", ticker: "NVDA" },
      },
    });
    expect(updated.size).toBe(1);
    const turn1CardOnly = {
      id: "msg-turn-1",
      role: "assistant" as const,
      text: "",
      timestamp: "10:00 AM",
      status: "done" as const,
      nativeSurfaces: updated,
    };
    // Turn 2 owns liveNativeVisual now; Turn 1 must STILL remain visible.
    expect(
      isEmptySettledAssistantMessage(turn1CardOnly, {
        assistantMessageId: "msg-turn-2",
        surfaces: new Map(),
        complete: true,
      }),
    ).toBe(false);
    expect(isEmptySettledAssistantMessage(turn1CardOnly, undefined)).toBe(false);
  });

  it("FE-6: preserveLiveLocationMessages keeps locationReplyFor across multiple proposals and preserves live A2UI/followUps", () => {
    const nativeSurfaces = new Map([["s1", { id: "s1" }]]);
    const current = [
      {
        id: "m1",
        role: "assistant",
        text: "Turn 1",
        locationChatProposal: { id: "prop-1" },
        locationChatText: "Shared with Raj for 1h.",
        nativeSurfaces,
        followUps: ["Check Raj ETA"],
      },
      {
        id: "r1",
        role: "user",
        text: "Raj for 1 hour",
        locationReplyFor: "prop-1",
      },
      {
        id: "m2",
        role: "assistant",
        text: "Turn 2",
        locationChatProposal: { id: "prop-2" },
        restoredFromHistory: false,
      },
      {
        id: "r2",
        role: "user",
        text: "With my circle",
        locationReplyFor: "prop-2",
      },
    ];
    const incoming = [
      { id: "m1", role: "assistant", text: "Turn 1", locationChatProposal: { id: "prop-1" } },
      { id: "m2", role: "assistant", text: "Turn 2", locationChatProposal: { id: "prop-2" } },
    ];
    const merged = preserveLiveLocationMessages(incoming, current, "prop-2");
    expect(merged.map((m) => m.id)).toEqual(["m1", "m2", "r1", "r2"]);
    expect(merged[0]?.locationChatText).toBe("Shared with Raj for 1h.");
    expect(merged[0]?.nativeSurfaces).toBe(nativeSurfaces);
    expect(merged[0]?.followUps).toEqual(["Check Raj ETA"]);
  });

  it("recognizes bare and natural-sentence cancellation replies (English + Hinglish)", () => {
    for (const phrase of [
      "cancel",
      "no",
      "Cancel that, I do not need a link now",
      "Never mind, forget it",
      "nahi chahiye",
      "rehne do",
      "don't share that",
    ]) {
      expect(isNaturalCancelReply(phrase)).toBe(true);
      expect(locationReviewDecision(phrase)).toBe("cancel");
    }
    for (const nonCancel of [
      "Share my location with Neelesh for 1 hour",
      "Analyze NVDA vs AAPL",
      "yes please",
    ]) {
      expect(isNaturalCancelReply(nonCancel)).toBe(false);
    }
  });

  it("routine vault token renewal migrates activeAgentTurnSession without aborting the live turn, while true lock still aborts", () => {
    const ownerId = "owner-renew-test";
    const epoch0 = snapshotVaultSessionEpoch();
    const abortSpy = vi.fn();
    const turnToken = Symbol("live-turn");
    setActiveAgentTurnSession({
      ownerId,
      vaultEpoch: epoch0,
      turnToken,
      conversationId: "conv-live",
      messages: [{ id: "m1", text: "Live answer" }],
      isChatLoading: true,
      isStreaming: true,
      stoppableTurn: true,
      startedAtMs: Date.now(),
      abort: abortSpy,
      stop: null,
    });

    const endRenewal = beginVaultTokenRenewalForActiveTurn(ownerId, epoch0);
    try {
      advanceVaultSessionEpoch();
      renewActiveAgentTurnSession({ userId: ownerId, previousEpoch: epoch0 });
    } finally {
      endRenewal();
    }

    const epoch1 = snapshotVaultSessionEpoch();
    expect(epoch1).not.toBe(epoch0);
    expect(abortSpy).not.toHaveBeenCalled();
    const migrated = peekActiveAgentTurnSession(ownerId, epoch1);
    expect(migrated).not.toBeNull();
    expect(migrated?.turnToken).toBe(turnToken);

    // Genuine lock/rekey (without renewal guard) MUST still abort and clear.
    advanceVaultSessionEpoch();
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(peekActiveAgentTurnSession(ownerId, snapshotVaultSessionEpoch())).toBeNull();
  });

  it("dedupes native surfaces by ticker so 2-stock comparisons keep BOTH cards mounted", () => {
    let surfaces: A2uiSurfaces = new Map();
    surfaces = applyA2uiMessage(surfaces, {
      version: "1.0",
      createSurface: {
        surfaceId: "surf_aapl",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "AAPL research preview",
            children: ["m_aapl"],
          },
          {
            id: "m_aapl",
            component: "MetricStrip",
            items: [{ label: "Ticker", value: "AAPL" }],
          },
        ],
        dataModel: { surfaceKind: "stock_preview", ticker: "AAPL" },
      },
    });
    surfaces = applyA2uiMessage(surfaces, {
      version: "1.0",
      createSurface: {
        surfaceId: "surf_nvda",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "NVDA research preview",
            children: ["m_nvda"],
          },
          {
            id: "m_nvda",
            component: "MetricStrip",
            items: [{ label: "Ticker", value: "NVDA" }],
          },
        ],
        dataModel: { surfaceKind: "stock_preview", ticker: "NVDA" },
      },
    });
    expect(surfaces.size).toBe(2);

    render(
      <AgentTurnStreamPanel
        streamEvents={[]}
        responseText="Comparing AAPL and NVDA."
        isStreaming={false}
        nativeSurfaces={surfaces}
      />,
    );
    expect(screen.getByText("AAPL research preview")).toBeInTheDocument();
    expect(screen.getByText("NVDA research preview")).toBeInTheDocument();
  });

  it("FIN-13: FinanceStockDecisionCard never exposes raw Dossier artifact IDs to users", () => {
    render(
      <FinanceStockDecisionCard
        ticker="NVDA"
        decision="BUY"
        dataModel={{
          ticker: "NVDA",
          decision: "BUY",
          conviction: 0.85,
          summary: "Strong AI data center demand.",
          artifactId: "art_internal_debug_999",
        }}
      />,
    );
    expect(screen.getByText(/NVDA/)).toBeInTheDocument();
    expect(screen.queryByText(/Dossier artifact/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/art_internal_debug_999/)).not.toBeInTheDocument();
  });

  it("FIN-11: finance.upload_statement stays inline in Chat when follow-up handler is available", async () => {
    const prompts: string[] = [];
    const navigated: string[] = [];
    await dispatchA2uiSurfaceIntent({
      surfaceId: "fin_chat_upload",
      intent: "finance.upload_statement",
      onFollowUpPrompt: (p) => prompts.push(p),
      navigate: (href) => navigated.push(href),
    });
    expect(prompts).toEqual(["Upload my brokerage statement here in chat."]);
    expect(navigated).toEqual([]);
  });
});
