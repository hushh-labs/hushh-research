/**
 * Copy for a chat turn that could not reach, or was refused by, the person's
 * own private agent before it ran.
 *
 * Every output is a fixed sentence keyed by a typed code from the direct path
 * (lib/services/pod-app-access.ts, lib/services/owner-pod-endpoint.ts,
 * lib/agent/owner-pod-wake.ts) or by a browser's fixed network-failure text.
 * No transport or server detail is ever echoed into the transcript.
 */
import {
  POD_DEVICE_OFFLINE,
  POD_NOT_REACHED,
  POD_SEND_UNCONFIRMED,
  POD_WAKE_TIMEOUT,
} from "@/lib/agent/owner-pod-wake";
import { OwnerPodEnrollmentError } from "@/lib/services/owner-pod-crypto";

export class ChatEnrollmentRefusal extends Error {
  constructor(error: OwnerPodEnrollmentError) {
    super(enrollmentMessage(error), { cause: error });
  }
}

function enrollmentMessage(error: OwnerPodEnrollmentError): string {
  switch (error.refusal) {
    case "AUTH_INDEPENDENT_SIGN_IN_REQUIRED":
      return "Sign in to this account with Google or Apple, then try again.";
    case "TRUSTED_DEVICE_BROWSER_APPROVAL_REQUIRED":
      return "This session cannot register this device. Open One in a browser and sign in directly to this account.";
    case "TRUSTED_DEVICE_REVIEW_SESSION_REFUSED":
      return "A review session cannot register this device. Use your regular account sign-in to continue.";
    default:
      return "This device could not be registered. Check your sign-in, then try again.";
  }
}

const NOT_READY =
  "Agent One connection is not ready. Open Hosting in Profile to reconnect, then try again.";
const NOT_ESTABLISHED =
  "Agent One connection could not be established. Check Hosting in Profile, then try again.";
const MOVED =
  "Agent One moved, and this device could not confirm its new address. Open Hosting in Profile to reconnect, then try again.";
const NOT_CONFIRMED = "Hussh could not confirm this chat with Agent One. Try again in a moment.";
/**
 * The hub says AGENT_NOT_READY for a starting agent and for one that needs attention, so say neither.
 * A bare gateway status (502, 503, 504) from the agent's ingress means the same and uses this sentence.
 */
export const NOT_READY_TO_CHAT = "Agent One isn't ready to chat yet. Try again in a moment. If this keeps happening, open Hosting in Profile.";
/** No answer reached this device at all. */
export const ONE_UNREACHABLE = "One could not be reached. Check your internet connection, then try again.";
/** The hub's own migrating sentence (pod_relay._not_ready), used if its copy is missing or unsafe. */
const MIGRATING = "Your agent is moving to your cloud. This takes a minute or two.";
/** A hub-written sentence is shown only when it is plain words: no links, codes, or dashes. */
const HUB_SENTENCE = /^[A-Z][A-Za-z0-9 ,.'’]{0,198}\.$/;
const CHAT_GRANTS_REFUSAL = /^POD_CHAT_AUTHORITY_UNAVAILABLE:\d{3}(?::([A-Z][A-Z_]{0,63}))?$/;

const FIXED_MESSAGES: Readonly<Record<string, string>> = {
  "ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY": NOT_READY,
  "ENDPOINT_UNAVAILABLE:PERSONAL_AGENT_DISABLED":
    "Private chat is disabled here. Your message was not sent. Check Hosting in Profile.",
  POD_CHAT_BUSY: "Agent One is finishing active work. Try again shortly.",
  POD_CHAT_UPDATING: "Agent One is updating. Check Agent updates in Profile before trying again.",
  POD_CHAT_RECOVERY_FAILED: "This answer could not be saved safely. Reconnect to Agent One before continuing.",
  POD_CHAT_AUTHORITY_UNAVAILABLE: "This action is not available through Agent One yet.",
  POD_RECEIPT_UPDATE_REQUIRED: "Open Agent updates in Profile before resuming this receipt request.",
  POD_CHAT_CAPABILITIES_INVALID: "Agent One's supported features could not be verified. Refresh or update One and try again.",
  POD_CHAT_CAPABILITIES_UNAVAILABLE: "Agent One's supported features could not be reached. Reconnect and try again.",
  POD_CHAT_RECEIPT_DECLARATION_INVALID: "This receipt request could not be verified. Open chat again to continue.",
  POD_APP_ROUTE_REFUSED: "This action is not available through Agent One yet.",
  [POD_WAKE_TIMEOUT]: "Agent One did not wake up in time, so your message was not sent. Try again in a minute.",
  [POD_NOT_REACHED]: "Agent One could not be reached, so your message was not sent. Try again in a moment.",
  [POD_SEND_UNCONFIRMED]:
    "The connection to Agent One dropped, so your message may not have been sent. Check this chat before you send it again.",
  [POD_DEVICE_OFFLINE]: "This device is offline, so your message was not sent. Check your internet connection, then try again.",
  POD_ASSIGNMENT_CHANGED: MOVED,
  POD_DIRECT_OWNER_MISMATCH: MOVED,
  POD_CHAT_GRANTS_INVALID: NOT_CONFIRMED,
  POD_OWNER_CHANGED: "You switched accounts while One was sending. Open chat again to continue.",
};

/** Fixed browser text for a request that never got a response (Chrome, Safari, Firefox). */
const BROWSER_NETWORK_FAILURES = new Set([
  "Failed to fetch",
  "Load failed",
  "NetworkError when attempting to fetch resource.",
]);

/**
 * Where the person's agent runs decides what a refusal means. The hub answers
 * AGENT_PRIVATE_RUNTIME_REQUIRED with the placement it read (owner_placement_guard.py),
 * and the direct path says the same before any request exists. Each placement has
 * one fixed sentence; an unrecognised one gets the generic sentence.
 */
const PRIVATE_RUNTIME = /^AGENT_PRIVATE_RUNTIME_REQUIRED(?::([a-z_]{1,32}))?$/;
const PLACEMENT_MESSAGES: Readonly<Record<string, string>> = {
  byoc: "Your agent runs in your own cloud. Open chat again so this device can reach it directly.",
  pending: "Your agent is still being set up in your cloud. Chat opens here as soon as it is ready.",
  hussh_pods:
    "Chat is paused here until this device connects to your private agent. Open Hosting in Profile to reconnect, then try again.",
  unplaced: "Choose where your agent runs to start chatting. Open Hosting in Profile to pick a home for it.",
};
const PRIVATE_RUNTIME_GENERIC =
  "Your agent runs privately. Open Hosting in Profile to check where it runs, then try again.";
const HOSTING_UNVERIFIED = "Your agent hosting could not be verified. Try again shortly.";

/** The fixed sentence for a placement refusal, or null when the code is not one. */
export function placementRefusalMessage(code: string): string | null {
  if (code === "AGENT_HOSTING_UNAVAILABLE") return HOSTING_UNVERIFIED;
  const match = PRIVATE_RUNTIME.exec(code);
  if (!match) return null;
  return (match[1] && PLACEMENT_MESSAGES[match[1]]) || PRIVATE_RUNTIME_GENERIC;
}

/**
 * A refusal body's code, carrying the hub's placement word for a private-runtime
 * refusal (`AGENT_PRIVATE_RUNTIME_REQUIRED:pending`). Only a bounded lower-case
 * word is carried; anything else leaves the bare code.
 */
export function refusalCode(detail: Record<string, unknown> | null, fallback = ""): string {
  const code = detail && typeof detail.code === "string" ? detail.code : fallback;
  const mode = detail?.hostingMode;
  return code === "AGENT_PRIVATE_RUNTIME_REQUIRED" && typeof mode === "string" && /^[a-z_]{1,32}$/.test(mode)
    ? `${code}:${mode}`
    : code;
}

const CONNECTION_REFUSAL = /^(?:ENDPOINT_UNAVAILABLE|BINDING_UNAVAILABLE|POD_CHALLENGE_REFUSED|POD_ADMISSION_REFUSED):[A-Za-z0-9_]+$/;
const ENDPOINT_PIN_REFUSAL = /^ENDPOINT_(?:MALFORMED|VERSION_REGRESSION|CHANGED_WITHOUT_VERSION_BUMP|OWNER_OR_ENVIRONMENT_CHANGED)$/;

/**
 * The hub's chat-grants refusal. A 409 means one of three things, and only one
 * of them is a move: telling a starting agent's owner to reconnect is the wrong fix.
 */
function chatGrantsRefusalMessage(code: string, message: string): string | null {
  const match = CHAT_GRANTS_REFUSAL.exec(code);
  if (!match) return null;
  const hubCode = match[1];
  if (hubCode === "AGENT_MIGRATING") return HUB_SENTENCE.test(message.trim()) ? message.trim() : MIGRATING;
  if (hubCode === "AGENT_NOT_READY") return NOT_READY_TO_CHAT;
  if (hubCode === "POD_ASSIGNMENT_CHANGED") return MOVED;
  return NOT_CONFIRMED;
}

const CLIENT_UPDATE_RECOVERY_MESSAGES = new Set<string>([
  FIXED_MESSAGES.POD_CHAT_CAPABILITIES_INVALID!,
]);

const SOFTWARE_UPDATE_RECOVERY_MESSAGES = new Set<string>([
  FIXED_MESSAGES.POD_CHAT_UPDATING!,
  FIXED_MESSAGES.POD_RECEIPT_UPDATE_REQUIRED!,
]);

const HOSTING_RECOVERY_MESSAGES = new Set<string>([
  NOT_READY,
  NOT_ESTABLISHED,
  FIXED_MESSAGES["ENDPOINT_UNAVAILABLE:PERSONAL_AGENT_DISABLED"]!,
  MOVED,
  NOT_READY_TO_CHAT,
  FIXED_MESSAGES[POD_WAKE_TIMEOUT]!,
  FIXED_MESSAGES[POD_NOT_REACHED]!,
  FIXED_MESSAGES.POD_CHAT_RECOVERY_FAILED!,
  FIXED_MESSAGES.POD_CHAT_CAPABILITIES_UNAVAILABLE!,
  PLACEMENT_MESSAGES.byoc!,
  PLACEMENT_MESSAGES.hussh_pods!,
  PLACEMENT_MESSAGES.unplaced!,
  PRIVATE_RUNTIME_GENERIC,
  HOSTING_UNVERIFIED,
]);

/**
 * Closed-set Settings destination for a direct-path turn failure that the owner
 * can inspect or resolve in Profile, or null when no Settings action applies.
 */
export function ownerPodTurnRecoveryPanel(
  message: string | null | undefined,
): "hosting" | "software-updates" | null {
  const normalized = typeof message === "string" ? message.trim() : "";
  if (!normalized) return null;
  if (SOFTWARE_UPDATE_RECOVERY_MESSAGES.has(normalized)) return "software-updates";
  if (HOSTING_RECOVERY_MESSAGES.has(normalized)) return "hosting";
  return null;
}

/**
 * Truthful recovery action for a direct-path turn failure: web client-skew
 * errors offer a 1-tap Refresh (or Update One guidance on native mobile),
 * keeping Open Hosting strictly for real pod/hosting issues.
 */
export function ownerPodTurnRecoveryAction(
  message: string | null | undefined,
  options?: { isNative?: boolean },
): "hosting" | "software-updates" | "refresh" | "update-app" | null {
  const normalized = typeof message === "string" ? message.trim() : "";
  if (!normalized) return null;
  if (CLIENT_UPDATE_RECOVERY_MESSAGES.has(normalized)) {
    return options?.isNative ? "update-app" : "refresh";
  }
  return ownerPodTurnRecoveryPanel(normalized);
}

/**
 * The owner-safe sentence for a direct-path failure, or null when the failure
 * is not one. The typed code wins; a bare message is matched only exactly.
 */
export function ownerPodTurnErrorMessage(message: string, code?: string): string | null {
  const connectionCode = code || message.trim();
  const fixed = FIXED_MESSAGES[connectionCode];
  if (fixed) return fixed;
  const placement = placementRefusalMessage(connectionCode);
  if (placement) return placement;
  if (CONNECTION_REFUSAL.test(connectionCode) || ENDPOINT_PIN_REFUSAL.test(connectionCode)) return NOT_ESTABLISHED;
  const grantsRefusal = chatGrantsRefusalMessage(connectionCode, message);
  if (grantsRefusal) return grantsRefusal;
  if (!code && BROWSER_NETWORK_FAILURES.has(message.trim())) {
    return ONE_UNREACHABLE;
  }
  return null;
}
