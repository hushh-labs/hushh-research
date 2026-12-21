import { describe, expect, it, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";

import { AppStreamPanel } from "@/components/app-ui/stream-progress-panel";
import { extractStructuredChatExport } from "@/components/agent/workspace/chat-list-export-bar";
import {
  formatLocationClockTime,
  locationPlanSentence,
  preserveLiveLocationMessages,
} from "@/lib/agent/main-chat-location-conversation";
import {
  isLocationProposalDismissed,
  isLocationProposalSettled,
  markLocationProposalDismissed,
  markLocationProposalSettled,
} from "@/lib/agent/location-chat-cache-store";
import {
  formatPersonDisplayCase,
  recallLearnedDirectoryPerson,
  rememberDirectoryPerson,
} from "@/lib/agent/location-people-resolution";
import { parseNativeClientDirectiveToToolEvent } from "@/lib/services/agent-chat-client";

describe("Wave 9 Jhumma Green-Flag Closure Contracts", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it("suppresses 'Used N tool' machinery pill when showActivityTrace is false (Row 76)", () => {
    render(
      <AppStreamPanel
        title="One"
        isStreaming={false}
        showActivityTrace={false}
        progressItems={[
          { id: "1", label: "Location review", message: "Review location share", status: "waiting", durationMs: 500 },
        ]}
      />,
    );
    expect(screen.queryByText(/Used 1 tool/i)).not.toBeInTheDocument();
  });

  it("renders error attention plainly without 'Used N tool' pill when showActivityTrace is false", () => {
    render(
      <AppStreamPanel
        title="One"
        isStreaming={false}
        showActivityTrace={false}
        progressItems={[
          {
            id: "err-1",
            label: "Connections",
            message: "Could not load connections.",
            status: "error",
            durationMs: 400,
          },
        ]}
      />,
    );
    expect(screen.getByText("Could not load connections.")).toBeInTheDocument();
    expect(screen.queryByText(/Used 1 tool/i)).not.toBeInTheDocument();
  });

  it("does not attach a PDF or Sheet export bar to plain Circle member status lists (B4-4b)", () => {
    const statusText = [
      "Everything is clear right now:",
      "",
      "## Circle members",
      "- Trusted",
      "- Neelesh Meena",
      "- SMS Circle",
      "- Neelesh Meena",
      "- Contacts",
      "- Only you",
    ].join("\n");
    expect(extractStructuredChatExport(statusText)).toBeNull();
  });

  it("respects payload.confirmLabel on circle_chat.send so button matches prose (Row 55)", () => {
    const event = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-1",
        kind: "confirm_action",
        payload: {
          actionId: "circle_chat.send",
          confirmLabel: "Send to Trusted",
          circleName: "Trusted",
          message: "I reached home.",
        },
      },
      "thread-1",
    );
    expect(event).not.toBeNull();
    expect(event?.label).toBe("Send to Trusted");
  });

  it("persists dismissed and settled proposal flags in sessionStorage across reloads (Rows 71 & 72)", () => {
    markLocationProposalDismissed("owner-w9", "prop-cancel");
    markLocationProposalSettled("owner-w9", "prop-done", {
      title: "Circle created",
      status: "Created QA Party.",
    });
    expect(isLocationProposalDismissed("owner-w9", "prop-cancel")).toBe(true);
    expect(isLocationProposalSettled("owner-w9", "prop-done")).toBe(true);
    expect(isLocationProposalSettled("owner-w9", "prop-waiting")).toBe(false);
    expect(isLocationProposalDismissed("owner-w9", "prop-waiting")).toBe(false);
    expect(window.sessionStorage.getItem("hussh:loc-dismissed:v1:owner-w9")).toContain("prop-cancel");
  });

  it("includes end clock time on relative live share sentences and dates on tomorrow expiries (P1 & Row 20)", () => {
    const now = new Date(2026, 11, 21, 16, 30, 0);
    const inOneHour = new Date(2026, 11, 21, 17, 30, 0).toISOString();
    const tomorrow = new Date(2026, 11, 22, 16, 38, 0).toISOString();
    expect(formatLocationClockTime(tomorrow, now.getTime())).toMatch(/^tomorrow at /i);

    const sentence = locationPlanSentence(
      [
        {
          planId: "p-1",
          action: "share_live",
          personUserId: "u-1",
          personDisplayLabel: "Neelesh Meena - ********8011",
          durationHours: 1,
          durationMode: "timed",
          status: "executed",
          nextExpiresAt: inOneHour,
        },
      ],
      [{ label: "Neelesh Meena", personUserId: "u-1" }],
      true,
    );
    expect(sentence).toContain("Shared your live location with Neelesh Meena for 1 hour (until ");
    expect(sentence).not.toContain("8011");
  });

  it("preserves clean name casing and remembers directory matches across follow-ups (Row 47)", () => {
    expect(formatPersonDisplayCase("sharukh")).toBe("Sharukh");
    expect(formatPersonDisplayCase("Girisangar J")).toBe("Girisangar J");

    rememberDirectoryPerson("owner-w9", {
      query: "Girisangar J",
      userId: "uid-giri",
      displayName: "Girisangar J",
      relationship: "none",
    });
    const recalled = recallLearnedDirectoryPerson("owner-w9", "girisangar");
    expect(recalled?.userId).toBe("uid-giri");
    expect(recalled?.displayName).toBe("Girisangar J");
  });

  it("suppresses PDF/Sheet export bar on 6-part Location status confirmations with colons (C7 / B4-4b)", () => {
    const statusReply = [
      "Everything is currently clear on your location:",
      "- **Active location shares:** None (nobody is seeing your location right now).",
      "- **Active public links:** None.",
      "- **Pending location requests:** None (neither incoming nor outgoing).",
      "- **Active check-in:** None.",
      "- **Active Save My Soul alerts:** None.",
      "",
      "**Circles:**",
      "- **Trusted:** Neelesh Meena (You) as owner, and Neelesh Meena as a member.",
      "- **SMS Circle:** Neelesh Meena (You) as owner, and Neelesh Meena as a member.",
    ].join("\n");
    expect(extractStructuredChatExport(statusReply)).toBeNull();
  });

  it("preserves multi-clause locationChatProposals across live message reconciliation (C8 / Row 52)", () => {
    const p0 = { id: "prop-share" };
    const p1 = { id: "prop-ask" };
    const p2 = { id: "prop-checkin" };
    const merged = preserveLiveLocationMessages(
      [{ id: "msg-1", role: "assistant", text: "", locationChatProposal: p0 }],
      [
        {
          id: "msg-1",
          role: "assistant",
          text: "",
          restoredFromHistory: false,
          locationChatProposal: p0,
          locationChatProposals: [p0, p1, p2],
          locationComposerProposal: true,
        },
      ],
      p0.id,
    );
    expect(merged[0]?.locationChatProposals).toEqual([p0, p1, p2]);
  });
});
