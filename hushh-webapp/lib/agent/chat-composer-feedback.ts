// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

export type GuardedTurnRefusalReason =
  | "secret_held"
  | "suggestion_blocked"
  | "slot_refused";

export type SuggestionBlockState = {
  voiceBusy: boolean;
  recoveryPending: boolean;
  openingConversation: boolean;
  turnBusy: boolean;
};

/**
 * Plain-English reason surfaced for assistive labels and disabled controls
 * while suggested prompts cannot be submitted.
 */
export function resolveSuggestionDisabledReason(
  input: SuggestionBlockState & { submitting: boolean },
): string | undefined {
  if (input.submitting) {
    return "Sending your suggestion…";
  }
  if (input.voiceBusy) {
    return "Voice is active. End voice before using a suggestion.";
  }
  if (input.recoveryPending) {
    return "Checking this chat. Try again in a moment.";
  }
  if (input.openingConversation) {
    return "Opening this chat. Try again in a moment.";
  }
  if (input.turnBusy) {
    return "One is working on a reply. Try again in a moment.";
  }
  return undefined;
}

/**
 * Plain-English feedback shown when a suggested prompt tap is refused after
 * invocation (for example when voice activates or the session changes mid-check).
 */
export function resolveSuggestionRefusalFeedback(
  input: SuggestionBlockState & {
    vaultCurrent: boolean;
    scopeCurrent: boolean;
    savedToComposer: boolean;
  },
): string {
  const savedSuffix = input.savedToComposer
    ? " Your suggestion is saved in the message box."
    : " Try again in a moment.";
  if (input.voiceBusy) {
    return input.savedToComposer
      ? "Voice is active. Your suggestion is saved in the message box."
      : "Voice is active. End voice before using a suggestion.";
  }
  if (!input.vaultCurrent) {
    return "Your session changed. Try that suggestion again.";
  }
  if (input.recoveryPending) {
    return `Checking this chat.${savedSuffix}`;
  }
  if (input.openingConversation) {
    return `Opening this chat.${savedSuffix}`;
  }
  if (!input.scopeCurrent) {
    return "This chat moved on. Try again.";
  }
  return `One is busy right now.${savedSuffix}`;
}

/**
 * Plain-English reason why live/command voice is unavailable on the current
 * chat setup. Kept free of internal infrastructure terms and tooltip-only text.
 */
export function resolveVoiceUnavailableLabel(input: {
  liveVoiceEnabled: boolean;
  voiceCommandsEnabled: boolean;
  signedIn: boolean;
  readinessStatus: "unknown" | "resolved" | string;
  microphoneOwner?: string;
  deploymentTarget?: string | null;
  serverStatus?: string;
}): string | undefined {
  if (input.liveVoiceEnabled || input.voiceCommandsEnabled) {
    return undefined;
  }
  if (!input.signedIn) {
    return "Sign in to use voice. You can type instead.";
  }
  const checkingVoice =
    input.readinessStatus === "unknown" && input.microphoneOwner !== "none";
  if (checkingVoice) {
    return "Checking voice connection…";
  }
  const azureVoiceHosting =
    input.deploymentTarget === "user_azure" ||
    input.deploymentTarget === "azure";
  if (azureVoiceHosting) {
    return "Voice isn’t available on this setup right now. You can type instead.";
  }
  if (
    input.readinessStatus === "resolved" &&
    input.serverStatus === "not_configured"
  ) {
    return "Voice isn’t set up right now. You can type instead.";
  }
  return "Voice isn’t available right now. You can type instead.";
}

/**
 * Plain-English reason why the composer mic is temporarily paused for an
 * active chat state, so touch users get an inline explanation on tap instead
 * of a silent dead button.
 */
export function resolveVoiceBlockedReason(input: {
  openingConversation: boolean;
  recoveryInspectionPending: boolean;
  isVoiceConnecting: boolean;
  emailDraftOpen: boolean;
}): string | undefined {
  if (input.isVoiceConnecting) {
    return "Connecting voice…";
  }
  if (input.emailDraftOpen) {
    return "Voice pauses while an email draft is open. You can type instead.";
  }
  if (input.recoveryInspectionPending) {
    return "Checking this chat. Try voice in a moment.";
  }
  if (input.openingConversation) {
    return "Opening this chat. Try voice in a moment.";
  }
  return undefined;
}
