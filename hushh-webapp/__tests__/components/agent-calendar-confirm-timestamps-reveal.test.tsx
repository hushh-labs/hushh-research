// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { A2uiFollowUpsRetiredContext } from "@/components/a2ui/a2ui-input-primitives";
import {
  isTrailingSpecialistLoadingMessage,
  settleCalendarProposalSurfacesInMessages,
  settledChatText,
} from "@/components/agent/agent-chat-workspace";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import type { AgentMessage } from "@/components/agent/workspace/agent-message-transforms";
import {
  createSettledCalendarProposalSurface,
  dispatchA2uiSurfaceIntent,
  resetSettledCalendarProposalsForTests,
} from "@/lib/a2ui/intent-registry";
import { applyA2uiMessage, ONE_A2UI_CATALOG, type A2uiSurface } from "@/lib/a2ui/surface-store";

vi.mock("@/lib/auth/session-owner", () => ({
  getAuthSessionGeneration: () => 1,
  isValidatedAuthSessionOwnerCurrent: () => true,
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner_test_1", generation: 1 }),
  subscribeAuthSessionGeneration: () => () => {},
}));

vi.mock("@/lib/vault/session-epoch", () => ({
  isVaultSessionEpochCurrent: () => true,
  snapshotVaultSessionEpoch: () => 1,
  subscribeVaultSessionEpoch: () => () => {},
}));

function buildCalendarProposalSurface(
  surfaceId: string,
  proposalId: string,
  title = "Design Review",
): A2uiSurface {
  const store = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      surfaceId,
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title,
          capabilityAccent: "calendar",
          semanticRole: "action",
          children: ["details", "actions"],
        },
        {
          id: "details",
          component: "KeyValueList",
          rows: [{ label: "When", value: "Tue, Dec 22 · 4:00 PM - 4:30 PM IST" }],
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: [
            {
              label: "Not now",
              intent: `calendar.dismiss_proposal:${proposalId}`,
              variant: "outline",
            },
            {
              label: "Add to Calendar",
              intent: `calendar.confirm_proposal:${proposalId}`,
              variant: "primary",
              semanticRole: "action",
            },
          ],
        },
      ],
      dataModel: {
        surfaceKind: "calendar_proposal",
        calendarAction: "create",
        title,
        when: "Tue, Dec 22 · 4:00 PM - 4:30 PM IST",
        proposalId,
      },
    },
  });
  return store.get(surfaceId)!;
}

describe("Fix 1: Calendar proposal A2UI settlement and durable confirmation wiring", () => {
  it("wires AgentBubble onA2uiSettleSurface and onA2uiAppendConfirmationMessage for confirm and dismiss", async () => {
    const privateGoogle = await import("@/lib/services/private-google-connections");
    resetSettledCalendarProposalsForTests();
    const proposalId = "gcal_BubbleConfirm_1234567890";
    const confirmSpy = vi.spyOn(privateGoogle, "confirmPrivateGoogleAction").mockResolvedValue({
      status: "confirmed",
      action: "create",
      event: { title: "Design Review" },
    });

    try {
      const surface = buildCalendarProposalSurface("cal_surface_confirm", proposalId);
      const nativeSurfaces = new Map<string, A2uiSurface>([["cal_surface_confirm", surface]]);
      const message: AgentMessage = {
        id: "msg-cal-1",
        role: "assistant",
        text: "Ready to schedule your meeting.",
        timestamp: "4:00 PM",
        status: "done",
        nativeSurfaces,
      };
      const onA2uiSettleSurface = vi.fn();
      const onA2uiAppendConfirmationMessage = vi.fn();

      const { rerender } = render(
        <AgentBubble
          message={message}
          nativeSurfaces={nativeSurfaces}
          vaultOwnerToken="cap_token_test"
          onA2uiSettleSurface={onA2uiSettleSurface}
          onA2uiAppendConfirmationMessage={onA2uiAppendConfirmationMessage}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
      });

      const expectedMsg =
        "Added to your calendar: Design Review on Tue, Dec 22 · 4:00 PM - 4:30 PM IST.";
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(onA2uiSettleSurface).toHaveBeenCalledWith({
        messageId: "msg-cal-1",
        surfaceId: "cal_surface_confirm",
        status: "confirmed",
        message: expectedMsg,
        proposalId,
      });
      expect(onA2uiAppendConfirmationMessage).toHaveBeenCalledWith(expectedMsg);

      // Re-rendering with an immutably settled surface disables the CTA and removes Not now.
      const settled = settleCalendarProposalSurfacesInMessages([message], {
        messageId: "msg-cal-1",
        surfaceId: "cal_surface_confirm",
        proposalId,
        status: "confirmed",
        confirmationMessage: expectedMsg,
      });
      expect(settled.changed).toBe(true);
      expect(settled.messages[0]).not.toBe(message);
      expect(settled.messages[0]!.nativeSurfaces).not.toBe(nativeSurfaces);

      rerender(
        <AgentBubble
          message={settled.messages[0]!}
          nativeSurfaces={settled.messages[0]!.nativeSurfaces}
          vaultOwnerToken="cap_token_test"
          onA2uiSettleSurface={onA2uiSettleSurface}
          onA2uiAppendConfirmationMessage={onA2uiAppendConfirmationMessage}
        />,
      );
      expect(screen.getByRole("button", { name: "Added to Calendar" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();
    } finally {
      confirmSpy.mockRestore();
      resetSettledCalendarProposalsForTests();
    }
  });

  it("settles a calendar_proposal surface cleanly on dismiss_proposal without leaving stuck buttons", async () => {
    const proposalId = "gcal_DismissGuard_1234567890";
    const surface = buildCalendarProposalSurface("cal_surface_dismiss", proposalId, "Sprint Sync");
    const onSettleSurface = vi.fn();
    const onAppendConfirmationMessage = vi.fn();
    const onUpdateSurface = vi.fn();

    const outcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "cal_surface_dismiss",
      intent: `calendar.dismiss_proposal:${proposalId}`,
      surface,
      onUpdateSurface,
      onSettleSurface,
      onAppendConfirmationMessage,
    });

    expect(outcome).toMatchObject({
      handled: true,
      domain: "calendar",
      action: "dismiss_proposal",
      target: proposalId,
      settled: true,
    });
    expect(onUpdateSurface).toHaveBeenCalledTimes(1);
    expect(onSettleSurface).toHaveBeenCalledWith({
      surfaceId: "cal_surface_dismiss",
      status: "dismissed",
      message: "Dismissed calendar proposal: Sprint Sync. Nothing was changed.",
      proposalId,
    });
    expect(onAppendConfirmationMessage).toHaveBeenCalledWith(
      "Dismissed calendar proposal: Sprint Sync. Nothing was changed.",
    );
  });

  it("immutably settles both nativeSurfaces and structuredExperiences without mutating unrelated rows", () => {
    const proposalId = "gcal_ToolResult_1234567890";
    const originalSurface = buildCalendarProposalSurface("cal_tool_1", proposalId);
    const clonedBefore = createSettledCalendarProposalSurface(originalSurface, {
      status: "confirmed",
      confirmationMessage: "Added to your calendar.",
    });
    expect(clonedBefore).not.toBe(originalSurface);
    expect(originalSurface.dataModel.settledStatus).toBeUndefined();

    const unrelated: AgentMessage = {
      id: "msg-other",
      role: "assistant",
      text: "Earlier reply",
      timestamp: "3:00 PM",
      status: "done",
    };
    const withNative: AgentMessage = {
      id: "msg-native",
      role: "assistant",
      text: "",
      timestamp: "4:00 PM",
      status: "done",
      nativeSurfaces: new Map([["cal_tool_1", originalSurface]]),
    };
    const res = settleCalendarProposalSurfacesInMessages([unrelated, withNative], {
      proposalId,
      status: "confirmed",
      confirmationMessage: "Added to your calendar: Design Review.",
    });
    expect(res.changed).toBe(true);
    expect(res.messages[0]).toBe(unrelated);
    expect(res.messages[1]).not.toBe(withNative);
    expect(res.messages[1]!.nativeSurfaces?.get("cal_tool_1")?.dataModel.settledStatus).toBe(
      "confirmed",
    );
  });

  it("guarantees settledChatText uses calendar confirmation fallback instead of empty text", () => {
    const emptyAssistant: AgentMessage = {
      id: "msg-confirm-turn",
      role: "assistant",
      text: "",
      timestamp: "4:01 PM",
      status: "done",
    };
    expect(
      settledChatText(emptyAssistant, undefined, false, true, "Added to your calendar: Design Review."),
    ).toBe("Added to your calendar: Design Review.");
    expect(
      settledChatText(emptyAssistant, undefined, false, false, "Added to your calendar."),
    ).toBe("Added to your calendar.");
  });
});

describe("Fix 2: Strict trailing specialist loading predicate prevents historical timestamp replay", () => {
  it("admits only live non-restored streaming empty placeholders without streamEvents or cards", () => {
    const livePlaceholder: AgentMessage = {
      id: "msg-live-streaming",
      role: "assistant",
      text: "",
      timestamp: "4:36 PM",
      status: "streaming",
    };
    expect(isTrailingSpecialistLoadingMessage(livePlaceholder, {})).toBe(true);

    // Restored historical empty rows must NEVER be dredged up below a pending card.
    const restoredEmpty: AgentMessage = {
      id: "msg-hist-dec18",
      role: "assistant",
      text: "",
      timestamp: "14:52",
      status: "done",
      restoredFromHistory: true,
    };
    expect(isTrailingSpecialistLoadingMessage(restoredEmpty, {})).toBe(false);

    // Restored streaming-flagged rows are also excluded.
    expect(
      isTrailingSpecialistLoadingMessage({ ...livePlaceholder, restoredFromHistory: true }, {}),
    ).toBe(false);

    // Settled turns with streamEvents (e.g. "Used 1 tool · 0.7s >") must stay in visibleMessages.
    const settledToolTurn: AgentMessage = {
      id: "msg-tool-trace",
      role: "assistant",
      text: "",
      timestamp: "14:52",
      status: "done",
      streamEvents: [
        {
          id: "evt-1",
          label: "Google Calendar",
          message: "Used 1 tool",
          status: "done",
          createdAtMs: 1_700_000_000_000,
        },
      ],
    };
    expect(isTrailingSpecialistLoadingMessage(settledToolTurn, {})).toBe(false);

    // Even while streaming, once streamEvents arrive it stays in visibleMessages.
    expect(
      isTrailingSpecialistLoadingMessage({ ...settledToolTurn, status: "streaming" }, {}),
    ).toBe(false);

    // Anchors are never moved to trailingSpecialistLoadingMessages.
    expect(
      isTrailingSpecialistLoadingMessage(livePlaceholder, {
        specialistDirectiveAnchorId: livePlaceholder.id,
      }),
    ).toBe(false);
  });
});

describe("Fix 3: Actionable A2UI ActionRow latest-controls tagging and workspace reveal wiring", () => {
  it("tags active latest-turn A2UI ActionRow with data-chat-latest-controls and removes it once settled or retired", () => {
    const proposalId = "gcal_LatestControls_1234567890";
    const activeSurface = buildCalendarProposalSurface("cal_controls_1", proposalId);

    const { container, rerender } = render(
      <A2uiFollowUpsRetiredContext.Provider value={false}>
        <A2uiSurfaceView surfaceId="cal_controls_1" surface={activeSurface} />
      </A2uiFollowUpsRetiredContext.Provider>,
    );
    expect(container.querySelector('[data-chat-latest-controls="true"]')).toBeTruthy();

    // Settled surface drops data-chat-latest-controls.
    const settledSurface = createSettledCalendarProposalSurface(activeSurface, {
      status: "confirmed",
      confirmationMessage: "Added to your calendar.",
    });
    rerender(
      <A2uiFollowUpsRetiredContext.Provider value={false}>
        <A2uiSurfaceView surfaceId="cal_controls_1" surface={settledSurface} />
      </A2uiFollowUpsRetiredContext.Provider>,
    );
    expect(container.querySelector('[data-chat-latest-controls="true"]')).toBeNull();

    // Retired (non-latest) message also drops data-chat-latest-controls.
    rerender(
      <A2uiFollowUpsRetiredContext.Provider value={true}>
        <A2uiSurfaceView surfaceId="cal_controls_1" surface={activeSurface} />
      </A2uiFollowUpsRetiredContext.Provider>,
    );
    expect(container.querySelector('[data-chat-latest-controls="true"]')).toBeNull();
  });

  it("wires all three fixes into agent-chat-workspace.tsx", () => {
    const source = readFileSync(
      join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    // Fix 1 wiring
    expect(source).toContain("onA2uiSettleSurface={handleA2uiSettleSurface}");
    expect(source).toContain(
      "onA2uiAppendConfirmationMessage={handleA2uiAppendConfirmationMessage}",
    );
    expect(source).toContain("calendarConfirmationFallbackText");
    expect(source).toContain("settleCalendarProposalSurfacesInMessages");

    // Fix 2 wiring
    expect(source).toContain("isTrailingSpecialistLoadingMessage(message, specialistLoadingAnchors)");
    expect(source).toContain("rendersVisibleTranscriptRow(message)");
    expect(source).toContain("!visibleMessageIdSetForTrailing.has(message.id)");

    // Fix 3 wiring
    expect(source).toContain("computeSettledTurnRevealScrollTop(");
    expect(source).toContain("lastRevealedSpecialistPortalKeyRef");
  });
});
