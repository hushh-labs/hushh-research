// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it } from "vitest";
import {
  resolveSuggestionDisabledReason,
  resolveSuggestionRefusalFeedback,
  resolveVoiceBlockedReason,
  resolveVoiceUnavailableLabel,
} from "@/lib/agent/chat-composer-feedback";

const IDLE_BLOCK = {
  voiceBusy: false,
  recoveryPending: false,
  openingConversation: false,
  turnBusy: false,
};

describe("chat composer suggestion and voice feedback helpers", () => {
  it("explains every suggestion disabled state in plain English", () => {
    expect(resolveSuggestionDisabledReason({ ...IDLE_BLOCK, submitting: false })).toBeUndefined();
    expect(resolveSuggestionDisabledReason({ ...IDLE_BLOCK, submitting: true })).toBe(
      "Sending your suggestion…",
    );
    expect(resolveSuggestionDisabledReason({ ...IDLE_BLOCK, voiceBusy: true, submitting: false })).toBe(
      "Voice is active. End voice before using a suggestion.",
    );
    expect(
      resolveSuggestionDisabledReason({ ...IDLE_BLOCK, recoveryPending: true, submitting: false }),
    ).toBe("Checking this chat. Try again in a moment.");
    expect(
      resolveSuggestionDisabledReason({
        ...IDLE_BLOCK,
        openingConversation: true,
        submitting: false,
      }),
    ).toBe("Opening this chat. Try again in a moment.");
    expect(resolveSuggestionDisabledReason({ ...IDLE_BLOCK, turnBusy: true, submitting: false })).toBe(
      "One is working on a reply. Try again in a moment.",
    );
  });

  it("produces clear refusal feedback for both saved-to-composer and immediate refusals", () => {
    expect(
      resolveSuggestionRefusalFeedback({
        ...IDLE_BLOCK,
        voiceBusy: true,
        vaultCurrent: true,
        scopeCurrent: true,
        savedToComposer: true,
      }),
    ).toBe("Voice is active. Your suggestion is saved in the message box.");
    expect(
      resolveSuggestionRefusalFeedback({
        ...IDLE_BLOCK,
        vaultCurrent: false,
        scopeCurrent: true,
        savedToComposer: false,
      }),
    ).toBe("Your session changed. Try that suggestion again.");
    expect(
      resolveSuggestionRefusalFeedback({
        ...IDLE_BLOCK,
        vaultCurrent: true,
        scopeCurrent: false,
        savedToComposer: false,
      }),
    ).toBe("This chat moved on. Try again.");
    expect(
      resolveSuggestionRefusalFeedback({
        ...IDLE_BLOCK,
        turnBusy: true,
        vaultCurrent: true,
        scopeCurrent: true,
        savedToComposer: true,
      }),
    ).toBe("One is busy right now. Your suggestion is saved in the message box.");
  });

  it("explains unavailable voice cleanly across signed-out, checking, and setup states", () => {
    expect(
      resolveVoiceUnavailableLabel({
        liveVoiceEnabled: true,
        voiceCommandsEnabled: false,
        signedIn: true,
        readinessStatus: "resolved",
      }),
    ).toBeUndefined();
    expect(
      resolveVoiceUnavailableLabel({
        liveVoiceEnabled: false,
        voiceCommandsEnabled: false,
        signedIn: false,
        readinessStatus: "unknown",
      }),
    ).toBe("Sign in to use voice. You can type instead.");
    expect(
      resolveVoiceUnavailableLabel({
        liveVoiceEnabled: false,
        voiceCommandsEnabled: false,
        signedIn: true,
        readinessStatus: "unknown",
      }),
    ).toBe("Checking voice connection…");
    expect(
      resolveVoiceUnavailableLabel({
        liveVoiceEnabled: false,
        voiceCommandsEnabled: false,
        signedIn: true,
        readinessStatus: "resolved",
        deploymentTarget: "user_azure",
        serverStatus: "disabled",
      }),
    ).toBe("Voice isn’t available on this setup right now. You can type instead.");
    expect(
      resolveVoiceUnavailableLabel({
        liveVoiceEnabled: false,
        voiceCommandsEnabled: false,
        signedIn: true,
        readinessStatus: "resolved",
        serverStatus: "not_configured",
      }),
    ).toBe("Voice isn’t set up right now. You can type instead.");
  });

  it("explains temporarily paused mic states without internal jargon or dashes", () => {
    const reasons = [
      resolveVoiceBlockedReason({
        openingConversation: false,
        recoveryInspectionPending: false,
        isVoiceConnecting: true,
        emailDraftOpen: false,
      }),
      resolveVoiceBlockedReason({
        openingConversation: false,
        recoveryInspectionPending: false,
        isVoiceConnecting: false,
        emailDraftOpen: true,
      }),
      resolveVoiceBlockedReason({
        openingConversation: false,
        recoveryInspectionPending: true,
        isVoiceConnecting: false,
        emailDraftOpen: false,
      }),
      resolveVoiceBlockedReason({
        openingConversation: true,
        recoveryInspectionPending: false,
        isVoiceConnecting: false,
        emailDraftOpen: false,
      }),
    ];
    expect(reasons).toEqual([
      "Connecting voice…",
      "Voice pauses while an email draft is open. You can type instead.",
      "Checking this chat. Try voice in a moment.",
      "Opening this chat. Try voice in a moment.",
    ]);
    for (const reason of reasons) {
      expect(reason).not.toMatch(/[\u2013\u2014]/);
      expect(reason).not.toMatch(/\b(PKM|Azure|sandbox|pod|scope|API)\b/i);
    }
    expect(
      resolveVoiceBlockedReason({
        openingConversation: false,
        recoveryInspectionPending: false,
        isVoiceConnecting: false,
        emailDraftOpen: false,
      }),
    ).toBeUndefined();
  });
});
