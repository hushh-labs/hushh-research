// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { afterCalendarCard } from "@/lib/agent/calendar-card-queue";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { A2uiFollowUpsRetiredContext } from "@/components/a2ui/a2ui-input-primitives";
import {
  isTrailingSpecialistLoadingMessage,
  resolveConfirmedCalendarProposalFromToolEvent,
  settleCalendarProposalSurfacesInMessages,
  settledChatText,
} from "@/components/agent/agent-chat-workspace";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import type { AgentMessage } from "@/components/agent/workspace/agent-message-transforms";
import {
  createSettledCalendarProposalSurface,
  dispatchA2uiSurfaceIntent,
  formatCalendarConfirmationMessage,
  isCalendarConfirmationUncertain,
  isPendingCalendarProposalSurface,
  resetSettledCalendarProposalsForTests,
} from "@/lib/a2ui/intent-registry";
import { applyA2uiMessage, ONE_A2UI_CATALOG, type A2uiSurface } from "@/lib/a2ui/surface-store";
import { parseSafeAdkTrace } from "@/lib/services/agent-chat-client";

vi.mock("@/lib/auth/session-owner", () => ({
  getAuthSessionGeneration: () => 1,
  isValidatedAuthSessionOwnerCurrent: () => true,
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner_test_1", generation: 1 }),
  subscribeAuthSessionGeneration: () => () => {},
}));

vi.mock("@/lib/vault/session-epoch", () => ({
  isVaultSessionEpochCurrent: () => true,
  snapshotVaultSessionEpoch: () => 1,
  snapshotVaultUnlockGeneration: () => 1,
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
  it.each([
    {
      label: "Add to Calendar",
      progress: "Adding to Calendar",
      status: "confirmed",
      receipt: "Added to Calendar",
      message: "Added to your calendar: Design Review on Tue, Dec 22 · 4:00 PM - 4:30 PM IST.",
    },
    {
      label: "Not now",
      progress: "Dismissing",
      status: "dismissed",
      receipt: "Dismissed",
      message: "Dismissed calendar proposal: Design Review. Nothing was changed.",
    },
  ])("locks $label immediately, recovers on failure and settles the memoized bubble on retry", async ({
    label, progress, status, receipt, message,
  }) => {
    const service = await import("@/lib/services/private-google-connections");
    resetSettledCalendarProposalsForTests();
    const proposalId = "gcal_BubbleConfirm_1234567890";
    const surfaceId = "cal_surface_confirm";
    const surface = buildCalendarProposalSurface(surfaceId, proposalId);
    const initial: AgentMessage = {
      id: "msg-cal-1",
      role: "assistant",
      text: "Ready to schedule your meeting.",
      timestamp: "4:00 PM",
      status: "done",
      nativeSurfaces: new Map([[surfaceId, surface]]),
    };
    const first = Promise.withResolvers<never>();
    const confirm = vi.spyOn(service, "confirmPrivateGoogleAction").mockResolvedValue({
      status: "confirmed",
      action: "create",
      event: { title: "Design Review" },
    });
    const dismiss = vi.spyOn(service, "cancelPrivateCalendarAction").mockResolvedValue(undefined);
    const request = status === "confirmed" ? confirm : dismiss;
    request.mockReturnValueOnce(first.promise);
    const append = vi.fn();
    const settled = vi.fn();
    function Transcript() {
      const [row, setRow] = React.useState(initial);
      const settle = React.useCallback<
        NonNullable<React.ComponentProps<typeof AgentBubble>["onA2uiSettleSurface"]>
      >((detail) => {
        settled(detail);
        setRow((prior) => settleCalendarProposalSurfacesInMessages([prior], {
          ...detail, confirmationMessage: detail.message,
        }).messages[0]!);
      }, []);
      return (
        <AgentBubble
          message={row}
          nativeSurfaces={row.nativeSurfaces}
          vaultOwnerToken="cap_token_test"
          onA2uiSettleSurface={settle}
          onA2uiAppendConfirmationMessage={append}
        />
      );
    }

    try {
      render(<Transcript />);
      fireEvent.click(screen.getByRole("button", { name: label }));
      const pending = screen.getByRole("button", { name: progress });
      const sibling = screen.getByRole("button", {
        name: status === "confirmed" ? "Not now" : "Add to Calendar",
      });
      expect(pending).toHaveAttribute("aria-busy", "true");
      expect(pending).toBeDisabled();
      expect(sibling).toBeDisabled();
      fireEvent.click(pending);
      fireEvent.click(sibling);
      await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      expect(status === "confirmed" ? dismiss : confirm).not.toHaveBeenCalled();
      await act(async () => {
        first.reject(Object.assign(new Error("calendar_internal_error"), { beforeExecution: true }));
      });
      expect(screen.getByRole("alert")).toHaveTextContent(/Could not/);
      expect(screen.queryByText(/calendar_internal_error/)).not.toBeInTheDocument();
      expect(settled).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Add to Calendar" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Not now" })).toBeEnabled();

      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(await screen.findByRole("button", { name: receipt })).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add to Calendar" })).not.toBeInTheDocument();
      expect(request).toHaveBeenCalledTimes(2);
      expect(settled).toHaveBeenCalledWith({
        messageId: initial.id, surfaceId, status, message, proposalId,
      });
      expect(append).toHaveBeenCalledWith(message);
      expect(surface.dataModel.settledStatus).toBeUndefined();
      expect(surface.components.has("calendar_confirmation_receipt")).toBe(false);
    } finally {
      confirm.mockRestore();
      dismiss.mockRestore();
      resetSettledCalendarProposalsForTests();
    }
  });

  it("keeps Add to Calendar disabled after losing the answer to a dispatched request", async () => {
    const service = await import("@/lib/services/private-google-connections");
    const confirm = vi.spyOn(service, "confirmPrivateGoogleAction")
      .mockRejectedValue(new TypeError("network_request_failed"));
    const surfaceId = "cal_lost_response";
    const surface = buildCalendarProposalSurface(surfaceId, "gcal_LostResponse_1234567890");
    const settled = vi.fn();
    try {
      render(
        <AgentBubble
          message={{ id: "lost", role: "assistant", text: "", timestamp: "4:00 PM", status: "done" }}
          nativeSurfaces={new Map([[surfaceId, surface]])}
          vaultOwnerToken="cap_token_test"
          onA2uiSettleSurface={settled}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "We could not confirm this. Check your calendar before trying again.",
      );
      expect(screen.queryByText(/network_request_failed/)).not.toBeInTheDocument();
      const button = screen.getByRole("button", { name: "Add to Calendar" });
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
      resetSettledCalendarProposalsForTests();
    }
  });

  it("allows a 40s sleeping-agent wake answer to settle as Added to Calendar instead of timing out at 15s", async () => {
    vi.useFakeTimers();
    const { ApiService } = await import("@/lib/services/api-service");
    const proposalId = "gcal_SleepWake40s_1234567890";
    const surfaceId = "cal_sleep_wake_40s";
    const surface = buildCalendarProposalSurface(surfaceId, proposalId);
    let capturedSignal: AbortSignal | undefined;
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
      return controller.signal;
    });
    const ownerPodSpy = vi.spyOn(ApiService, "ownerPodRequest").mockImplementation((_path, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(capturedSignal?.reason ?? new DOMException("Aborted", "AbortError"));
        capturedSignal?.addEventListener("abort", onAbort, { once: true });
        setTimeout(() => {
          capturedSignal?.removeEventListener("abort", onAbort);
          resolve(
            Response.json({
              proposalId,
              kind: "calendar",
              result: {
                status: "confirmed",
                action: "create",
                event: { title: "Design Review" },
              },
            }),
          );
        }, 40_000);
      });
    });
    const settled = vi.fn();
    try {
      render(
        <AgentBubble
          message={{ id: "wake-40s", role: "assistant", text: "", timestamp: "4:00 PM", status: "done" }}
          nativeSurfaces={new Map([[surfaceId, surface]])}
          vaultOwnerToken="cap_token_test"
          onA2uiSettleSurface={settled}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
      expect(screen.getByRole("button", { name: "Adding to Calendar" })).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(timeoutSpy).toHaveBeenCalledWith(100_000);
      expect(capturedSignal?.aborted).toBe(false);
      expect(isCalendarConfirmationUncertain(proposalId)).toBe(false);
      expect(screen.getByRole("button", { name: "Added to Calendar" })).toBeDisabled();
      expect(settled).toHaveBeenCalledTimes(1);
    } finally {
      timeoutSpy.mockRestore();
      ownerPodSpy.mockRestore();
      vi.useRealTimers();
      resetSettledCalendarProposalsForTests();
    }
  });

  it.each([
    {
      group: "time became busy",
      code: "calendar_availability_changed",
      expected: "That time became busy, so nothing was added. Ask One for newly available times.",
    },
    {
      group: "accounts changed",
      code: "calendar_accounts_changed",
      expected: "Your Calendar changed after this review, so nothing was added. Ask One to prepare the meeting again.",
    },
    {
      group: "selection changed",
      code: "calendar_selection_changed",
      expected: "Your Calendar changed after this review, so nothing was added. Ask One to prepare the meeting again.",
    },
    {
      group: "booking cancelled",
      code: "calendar_cancelled_requires_review",
      expected: "The existing booking changed or was cancelled. Review it again.",
    },
    {
      group: "booking changed",
      code: "calendar_diverged_requires_review",
      expected: "The existing booking changed or was cancelled. Review it again.",
    },
  ])("shows plain refusal for 409 ($group) without marking uncertain while keeping Add disabled", async ({
    code,
    expected,
  }) => {
    const { ApiService } = await import("@/lib/services/api-service");
    const proposalId = `gcal_Refuse_${code.slice(0, 12)}_123456`;
    const surfaceId = `cal_409_${code}`;
    const surface = buildCalendarProposalSurface(surfaceId, proposalId);
    const ownerPodSpy = vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { code } }), { status: 409 }),
    );
    const settled = vi.fn();
    try {
      render(
        <AgentBubble
          message={{ id: `msg-${code}`, role: "assistant", text: "", timestamp: "4:00 PM", status: "done" }}
          nativeSurfaces={new Map([[surfaceId, surface]])}
          vaultOwnerToken="cap_token_test"
          onA2uiSettleSurface={settled}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
      expect((await screen.findByRole("alert")).textContent).toBe(expected);
      expect(isCalendarConfirmationUncertain(proposalId)).toBe(false);
      const addButton = screen.getByRole("button", { name: "Add to Calendar" });
      expect(addButton).toBeDisabled();
      fireEvent.click(addButton);
      expect(ownerPodSpy).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      ownerPodSpy.mockRestore();
      resetSettledCalendarProposalsForTests();
    }
  });

  it.each([
    {
      group: "5xx server error",
      setup: async () => {
        const { ApiService } = await import("@/lib/services/api-service");
        return vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
          new Response(JSON.stringify({ detail: { code: "PROVIDER_FAILED" } }), { status: 502 }),
        );
      },
    },
    {
      group: "timeout abort",
      setup: async () => {
        const { ApiService } = await import("@/lib/services/api-service");
        return vi.spyOn(ApiService, "ownerPodRequest").mockRejectedValueOnce(
          new DOMException("The operation timed out.", "TimeoutError"),
        );
      },
    },
    {
      group: "dropped connection",
      setup: async () => {
        const { ApiService } = await import("@/lib/services/api-service");
        return vi.spyOn(ApiService, "ownerPodRequest").mockRejectedValueOnce(
          new TypeError("Failed to fetch"),
        );
      },
    },
  ])("marks proposal uncertain and keeps Add off on $group", async ({ group, setup }) => {
    const proposalId = `gcal_Unc_${group.replace(/\W+/g, "").slice(0, 10)}_1234567890`;
    const surfaceId = `cal_unc_${proposalId}`;
    const surface = buildCalendarProposalSurface(surfaceId, proposalId);
    const spy = await setup();
    try {
      render(
        <AgentBubble
          message={{ id: `msg-${proposalId}`, role: "assistant", text: "", timestamp: "4:00 PM", status: "done" }}
          nativeSurfaces={new Map([[surfaceId, surface]])}
          vaultOwnerToken="cap_token_test"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "We could not confirm this. Check your calendar before trying again.",
      );
      expect(isCalendarConfirmationUncertain(proposalId)).toBe(true);
      expect(screen.getByRole("button", { name: "Add to Calendar" })).toBeDisabled();
    } finally {
      spy.mockRestore();
      resetSettledCalendarProposalsForTests();
    }
  });

  it("clears busy state on any A2UI card when onSurfaceAction throws synchronously", () => {
    const store = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "generic_sync_throw",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Quick Action",
            capabilityAccent: "neutral",
            semanticRole: "action",
            children: ["actions"],
          },
          {
            id: "actions",
            component: "ActionRow",
            align: "end",
            actions: [
              { label: "Run Check", intent: "generic.run_check", variant: "primary" },
            ],
          },
        ],
        dataModel: {},
      },
    });
    const genericSurface = store.get("generic_sync_throw")!;
    const handler = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("sync boom");
      })
      .mockImplementationOnce(() => undefined);

    render(
      <A2uiSurfaceView
        surfaceId="generic_sync_throw"
        surface={genericSurface}
        onSurfaceAction={handler}
      />,
    );
    const button = screen.getByRole("button", { name: "Run Check" });
    fireEvent.click(button);
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("settles a calendar_proposal surface cleanly on dismiss_proposal without leaving stuck buttons", async () => {
    const proposalId = "gcal_DismissGuard_1234567890";
    const surface = buildCalendarProposalSurface("cal_surface_dismiss", proposalId, "Sprint Sync");
    const onSettleSurface = vi.fn();
    const onAppendConfirmationMessage = vi.fn();
    const onUpdateSurface = vi.fn();

    const service = await import("@/lib/services/private-google-connections");
    const cancelSpy = vi.spyOn(service, "cancelPrivateCalendarAction").mockResolvedValue(undefined);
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
    expect(cancelSpy).toHaveBeenCalledWith(proposalId);
    cancelSpy.mockRestore();
  });

  it("does not claim a dismissal the server could not make", async () => {
    const proposalId = "gcal_DismissFails_1234567890";
    const service = await import("@/lib/services/private-google-connections");
    const cancelSpy = vi
      .spyOn(service, "cancelPrivateCalendarAction")
      .mockRejectedValue(new Error("It may still be open."));
    const onSettleSurface = vi.fn();
    const notifyError = vi.fn();
    const outcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "cal_surface_dismiss_fails",
      intent: `calendar.dismiss_proposal:${proposalId}`,
      surface: buildCalendarProposalSurface("cal_surface_dismiss_fails", proposalId),
      onSettleSurface,
      notifyError,
    });
    expect(outcome).not.toHaveProperty("settled");
    expect(onSettleSurface).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledWith(expect.stringMatching(/Could not/));
    cancelSpy.mockRestore();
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

  it("settles ONLY the matching calendar proposal card and directive when two pending proposals exist", () => {
    const dentistId = "gcal_dentist_1234567890abcdef";
    const designId = "gcal_design_1234567890abcdef";
    const dentistSurface = buildCalendarProposalSurface("cal_dentist", dentistId, "Dentist");
    const designSurface = buildCalendarProposalSurface("cal_design", designId, "Design review");
    const msgDentist: AgentMessage = {
      id: "msg-dentist",
      role: "assistant",
      text: "Ready to book Dentist.",
      timestamp: "3:00 PM",
      status: "done",
      nativeSurfaces: new Map([["cal_dentist", dentistSurface]]),
    };
    const msgDesign: AgentMessage = {
      id: "msg-design",
      role: "assistant",
      text: "Ready to book Design review.",
      timestamp: "3:05 PM",
      status: "done",
      nativeSurfaces: new Map([["cal_design", designSurface]]),
    };

    const trace = parseSafeAdkTrace({
      tool: "confirm_prepared_calendar_proposal",
      provider: "calendar",
      status: "ok",
      proposal_id: designId,
    });
    expect(trace).toEqual({
      tool: "confirm_prepared_calendar_proposal",
      provider: "calendar",
      status: "ok",
      proposal_id: designId,
    });

    const confirmed = resolveConfirmedCalendarProposalFromToolEvent({
      adkTrace: trace ?? undefined,
      raw: { protocol: "native-adk", toolName: "confirm_prepared_calendar_proposal" },
    });
    expect(confirmed?.proposalId).toBe(designId);

    const settled = settleCalendarProposalSurfacesInMessages([msgDentist, msgDesign], {
      proposalId: confirmed!.proposalId,
      status: "confirmed",
      confirmationMessage: "Added to your calendar: Design review.",
    });
    expect(settled.changed).toBe(true);
    // Dentist stays untouched and pending.
    expect(settled.messages[0]).toBe(msgDentist);
    expect(
      settled.messages[0]!.nativeSurfaces?.get("cal_dentist")?.dataModel.settledStatus,
    ).toBeUndefined();
    expect(isPendingCalendarProposalSurface(dentistSurface, dentistId)).toBe(true);
    // Design review is settled.
    expect(settled.messages[1]).not.toBe(msgDesign);
    expect(settled.messages[1]!.nativeSurfaces?.get("cal_design")?.dataModel.settledStatus).toBe(
      "confirmed",
    );

    // Pending specialist directive clearing is also strictly scoped by proposalId.
    const dentistDirective = {
      delegateAgentId: "agent_calendar",
      directive: {
        payload: {
          type: "calendar.execute_proposal",
          proposalId: dentistId,
        },
      },
    };
    const designDirective = {
      delegateAgentId: "agent_calendar",
      directive: {
        payload: {
          type: "calendar.execute_proposal",
          proposalId: designId,
        },
      },
    };
    expect(afterCalendarCard(dentistDirective, designId)).toBe(dentistDirective);
    expect(afterCalendarCard(designDirective, designId)).toBeNull();
  });

  it("settles ZERO cards and synthesizes zero fallback text when proposal_id is missing or invalid", () => {
    const dentistId = "gcal_dentist_1234567890abcdef";
    const dentistSurface = buildCalendarProposalSurface("cal_dentist", dentistId, "Dentist");
    const msgDentist: AgentMessage = {
      id: "msg-dentist",
      role: "assistant",
      text: "Ready to book Dentist.",
      timestamp: "3:00 PM",
      status: "done",
      nativeSurfaces: new Map([["cal_dentist", dentistSurface]]),
    };

    // Missing proposal_id on native adkTrace
    expect(
      resolveConfirmedCalendarProposalFromToolEvent({
        adkTrace: {
          tool: "confirm_prepared_calendar_proposal",
          provider: "calendar",
          status: "ok",
        },
        raw: { protocol: "native-adk", toolName: "confirm_prepared_calendar_proposal" },
      }),
    ).toBeNull();

    // Invalid / non-gcal / short proposal_id is stripped by parseSafeAdkTrace and rejected by resolver
    for (const badId of ["gcal_short", "Dentist meeting", "bad_12345678901234567890"]) {
      const parsed = parseSafeAdkTrace({
        tool: "confirm_prepared_calendar_proposal",
        provider: "calendar",
        status: "ok",
        proposal_id: badId,
      });
      expect(parsed?.proposal_id).toBeUndefined();
      expect(
        resolveConfirmedCalendarProposalFromToolEvent({
          adkTrace: {
            tool: "confirm_prepared_calendar_proposal",
            provider: "calendar",
            status: "ok",
            proposal_id: badId,
          },
          raw: {
            toolName: "confirm_prepared_calendar_proposal",
            result: { status: "confirmed", proposal_id: badId },
          },
        }),
      ).toBeNull();
    }

    // Direct settlement helper also refuses to blanket-settle without a valid proposalId or surfaceId
    expect(isPendingCalendarProposalSurface(dentistSurface, undefined)).toBe(false);
    expect(isPendingCalendarProposalSurface(dentistSurface, "invalid_id")).toBe(false);
    const noIdSettled = settleCalendarProposalSurfacesInMessages([msgDentist], {
      proposalId: undefined,
      status: "confirmed",
      confirmationMessage: "Added to your calendar.",
    });
    expect(noIdSettled.changed).toBe(false);
    expect(noIdSettled.messages[0]).toBe(msgDentist);
    expect(
      noIdSettled.messages[0]!.nativeSurfaces?.get("cal_dentist")?.dataModel.settledStatus,
    ).toBeUndefined();

    // Empty assistant message receives no synthetic "Added to your calendar" fallback text when confirmed is null.
    const emptyAssistant: AgentMessage = {
      id: "msg-no-fallback",
      role: "assistant",
      text: "",
      timestamp: "4:02 PM",
      status: "done",
    };
    expect(settledChatText(emptyAssistant, undefined, false, true, null)).toBe("");
    expect(settledChatText(emptyAssistant, undefined, false, false, null)).not.toContain(
      "Added to your calendar",
    );
    expect(
      settledChatText(
        { ...emptyAssistant, text: "That calendar proposal expired." },
        undefined,
        false,
        false,
        null,
      ),
    ).toBe("That calendar proposal expired.");
  });

  it("settles ZERO cards and synthesizes zero fallback text when confirm returns blocked (refused) or failed (conflict)", () => {
    const proposalId = "gcal_design_1234567890abcdef";
    const blockedTrace = parseSafeAdkTrace({
      tool: "confirm_prepared_calendar_proposal",
      provider: "calendar",
      status: "blocked",
      proposal_id: proposalId,
    });
    expect(blockedTrace).toEqual({
      tool: "confirm_prepared_calendar_proposal",
      provider: "calendar",
      status: "blocked",
    });
    expect(
      resolveConfirmedCalendarProposalFromToolEvent({
        adkTrace: blockedTrace ?? undefined,
        raw: {
          toolName: "confirm_prepared_calendar_proposal",
          result: { status: "refused", proposal_id: proposalId },
        },
      }),
    ).toBeNull();

    const failedTrace = parseSafeAdkTrace({
      tool: "confirm_prepared_calendar_proposal",
      provider: "calendar",
      status: "failed",
      proposal_id: proposalId,
    });
    expect(failedTrace).toEqual({
      tool: "confirm_prepared_calendar_proposal",
      provider: "calendar",
      status: "failed",
    });
    expect(
      resolveConfirmedCalendarProposalFromToolEvent({
        adkTrace: failedTrace ?? undefined,
        raw: {
          toolName: "confirm_prepared_calendar_proposal",
          result: { status: "conflict", proposal_id: proposalId },
        },
      }),
    ).toBeNull();

    // Legacy raw-result-only path also rejects refused and conflict.
    expect(
      resolveConfirmedCalendarProposalFromToolEvent({
        raw: {
          toolName: "confirm_prepared_calendar_proposal",
          result: { status: "refused", proposal_id: proposalId },
        },
      }),
    ).toBeNull();
    expect(
      resolveConfirmedCalendarProposalFromToolEvent({
        raw: {
          toolName: "confirm_prepared_calendar_proposal",
          result: { status: "conflict", proposal_id: proposalId },
        },
      }),
    ).toBeNull();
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

it("never says an event was added when the calendar action is unknown", () => {
  expect(formatCalendarConfirmationMessage({}, undefined)).toBe("Calendar change confirmed.");
  expect(formatCalendarConfirmationMessage({ event: { title: "Design Review" } }, undefined)).toBe(
    "Calendar change confirmed: Design Review.",
  );
  expect(formatCalendarConfirmationMessage({ action: "create" }, undefined)).toBe("Added to your calendar.");
  expect(formatCalendarConfirmationMessage({ action: "cancel" }, undefined)).toBe("Calendar event cancelled.");
});
