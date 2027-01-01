/**
 * A turn that never reached the person's own agent ends with words that say
 * what happened. Live 2026-10-06: a stale endpoint pin threw
 * POD_ASSIGNMENT_CHANGED and the transcript only said "One couldn't complete
 * that response. Please try again.", which Try again could never fix.
 */
import { describe, expect, it, vi } from "vitest";

import { formatAgentChatErrorMessage } from "@/lib/services/agent-chat-client";
import {
  ownerPodTurnRecoveryAction,
  ownerPodTurnRecoveryPanel,
} from "@/lib/agent/owner-pod-turn-errors";

vi.mock("@/lib/services/api-service", () => ({ ApiService: {} }));

const GENERIC = "One couldn't complete that response. Please try again.";

describe("direct-path turn errors", () => {
  it("names a moved agent, a wake that timed out, and an agent that could not be reached", () => {
    expect(formatAgentChatErrorMessage("POD_ASSIGNMENT_CHANGED")).toMatch(/^Agent One moved/);
    expect(formatAgentChatErrorMessage("x", "POD_ASSIGNMENT_CHANGED")).toMatch(/Open Hosting in Profile/);
    expect(formatAgentChatErrorMessage("POD_CHAT_AUTHORITY_UNAVAILABLE:409:POD_ASSIGNMENT_CHANGED")).toMatch(/^Agent One moved/);
    expect(formatAgentChatErrorMessage("POD_WAKE_TIMEOUT", "POD_WAKE_TIMEOUT"))
      .toBe("Agent One did not wake up in time, so your message was not sent. Try again in a minute.");
    expect(formatAgentChatErrorMessage("POD_NOT_REACHED", "POD_NOT_REACHED")).toMatch(/could not be reached, so your message was not sent/);
    expect(formatAgentChatErrorMessage("POD_CHAT_AUTHORITY_UNAVAILABLE:403")).toMatch(/^Hussh could not confirm this chat/);
    expect(formatAgentChatErrorMessage("Failed to fetch")).toBe("One could not be reached. Check your internet connection, then try again.");
    expect(formatAgentChatErrorMessage("Load failed")).toMatch(/^One could not be reached/);
  });

  it("never calls a hub 409 a move unless the hub said the agent moved", () => {
    const code = (hubCode: string) => `POD_CHAT_AUTHORITY_UNAVAILABLE:409:${hubCode}`;
    expect(formatAgentChatErrorMessage(code("AGENT_NOT_READY"), code("AGENT_NOT_READY")))
      .toBe("Agent One isn't ready to chat yet. Try again in a moment. If this keeps happening, open Hosting in Profile.");
    const hubSentence = "Your agent is moving to your cloud. This takes a minute or two.";
    expect(formatAgentChatErrorMessage(hubSentence, code("AGENT_MIGRATING"))).toBe(hubSentence);
    expect(formatAgentChatErrorMessage("Moving \u2014 see https://x.example", code("AGENT_MIGRATING"))).toBe(hubSentence);
    // A 409 with no hub code, or any other code, is not evidence of a move.
    for (const text of ["POD_CHAT_AUTHORITY_UNAVAILABLE:409", code("POD_IDENTITY_NOT_DURABLE")]) {
      expect(formatAgentChatErrorMessage(text)).toMatch(/^Hussh could not confirm this chat/);
    }
  });

  it("is honest about a send that may or may not have arrived, and about an offline device", () => {
    expect(formatAgentChatErrorMessage("POD_SEND_UNCONFIRMED", "POD_SEND_UNCONFIRMED")).toMatch(/may not have been sent/);
    expect(formatAgentChatErrorMessage("POD_DEVICE_OFFLINE", "POD_DEVICE_OFFLINE")).toMatch(/^This device is offline/);
  });

  it("keeps the earlier direct-path copy and never echoes unknown text", () => {
    expect(formatAgentChatErrorMessage("ENDPOINT_UNAVAILABLE:PERSONAL_AGENT_DISABLED"))
      .toMatch(/Private chat is disabled.*not sent/);
    expect(formatAgentChatErrorMessage("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY")).toMatch(/connection is not ready/);
    expect(formatAgentChatErrorMessage("POD_CHALLENGE_REFUSED:revoked")).toMatch(/could not be established/);
    expect(formatAgentChatErrorMessage("ENDPOINT_VERSION_REGRESSION")).toMatch(/could not be established/);
    expect(formatAgentChatErrorMessage("x", "POD_CHAT_BUSY")).toMatch(/finishing active work/);
    expect(formatAgentChatErrorMessage("private provider details", "POD_CHAT_UPDATING"))
      .toBe("Agent One is updating. Check Agent updates in Profile before trying again.");
    expect(formatAgentChatErrorMessage("private provider details", "POD_RECEIPT_UPDATE_REQUIRED"))
      .toBe("Open Agent updates in Profile before resuming this receipt request.");
    expect(formatAgentChatErrorMessage("private provider details", "POD_CHAT_CAPABILITIES_INVALID"))
      .toMatch(/supported features could not be verified/);
    // Negative controls: a marker inside other text, or unknown text, stays generic.
    expect(formatAgentChatErrorMessage("detail POD_ASSIGNMENT_CHANGED at 10.0.0.1")).toBe(GENERIC);
    expect(formatAgentChatErrorMessage("Failed to fetch https://private.example/x")).toBe(GENERIC);
    for (const text of ["POD_ASSIGNMENT_CHANGED", "POD_WAKE_TIMEOUT", "Failed to fetch"]) {
      expect(formatAgentChatErrorMessage(text)).not.toContain(text);
    }
  });

  it.each(["", ":hussh_pods", ":unplaced"])("routes private placement %s to Profile", suffix => {
    const message = formatAgentChatErrorMessage("AGENT_PRIVATE_RUNTIME_REQUIRED" + suffix);
    expect(message).toContain("Open Hosting in Profile");
    expect(message).not.toMatch(/Settings|Shared/);
    expect(ownerPodTurnRecoveryPanel(message)).toBe("hosting");
  });

  it("uses calm copy without dashes", () => {
    for (const text of ["POD_ASSIGNMENT_CHANGED", "POD_WAKE_TIMEOUT", "POD_NOT_REACHED", "Failed to fetch", "POD_OWNER_CHANGED",
      "POD_SEND_UNCONFIRMED", "POD_DEVICE_OFFLINE", "POD_CHAT_AUTHORITY_UNAVAILABLE:409:AGENT_NOT_READY"]) {
      expect(formatAgentChatErrorMessage(text)).not.toMatch(/[–—]/);
    }
  });

  it("maps recoverable pod reachability and update turn errors to their exact Profile panel", () => {
    for (const code of [
      "POD_WAKE_TIMEOUT",
      "POD_NOT_REACHED",
      "POD_ASSIGNMENT_CHANGED",
      "ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY",
      "POD_CHALLENGE_REFUSED:revoked",
      "POD_CHAT_AUTHORITY_UNAVAILABLE:409:AGENT_NOT_READY",
      "POD_CHAT_CAPABILITIES_UNAVAILABLE",
    ]) {
      expect(ownerPodTurnRecoveryPanel(formatAgentChatErrorMessage(code, code)), code).toBe("hosting");
    }
    for (const code of ["POD_CHAT_UPDATING", "POD_RECEIPT_UPDATE_REQUIRED"]) {
      expect(ownerPodTurnRecoveryPanel(formatAgentChatErrorMessage("x", code)), code).toBe("software-updates");
    }
    for (const nonSettings of [
      GENERIC,
      formatAgentChatErrorMessage("Failed to fetch"),
      formatAgentChatErrorMessage("POD_DEVICE_OFFLINE", "POD_DEVICE_OFFLINE"),
      formatAgentChatErrorMessage("POD_SEND_UNCONFIRMED", "POD_SEND_UNCONFIRMED"),
      formatAgentChatErrorMessage("x", "POD_CHAT_CAPABILITIES_INVALID"),
      "",
      null,
    ]) {
      expect(ownerPodTurnRecoveryPanel(nonSettings)).toBeNull();
    }

    const capInvalid = formatAgentChatErrorMessage("x", "POD_CHAT_CAPABILITIES_INVALID");
    expect(ownerPodTurnRecoveryAction(capInvalid, { isNative: false })).toBe("refresh");
    expect(ownerPodTurnRecoveryAction(capInvalid, { isNative: true })).toBe("update-app");
    expect(ownerPodTurnRecoveryAction(formatAgentChatErrorMessage("POD_WAKE_TIMEOUT", "POD_WAKE_TIMEOUT"))).toBe("hosting");
    expect(ownerPodTurnRecoveryAction(formatAgentChatErrorMessage("x", "POD_CHAT_UPDATING"))).toBe("software-updates");
  });
});
