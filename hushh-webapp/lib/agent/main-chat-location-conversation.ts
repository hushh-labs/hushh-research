import type { NextAction } from "./follow-up-suggestions";
import type { MainLocationAction, MainLocationProposal } from "./main-chat-location-contract";
import { isBareAffirmativeReviewReply, isBareNegativeReviewReply } from "./mcp-review-typed-reply";
import type { MainLocationChoice, MainLocationPlan, MainLocationTarget } from "./main-chat-location";
import { formatLocationDurationLabel } from "@/lib/one-location/duration-copy";

/** False when the message is not an answer to this card. */
export type LocationConversationReplyOutcome =
  | boolean
  /** The message was a yes, but this card is only approved by a tap on the button named here. */
  | { tap: string }
  | {
      handled: true;
      /**
       * Immediate local selection or validation guidance that performs no async
       * Location execution. The composer records this reply immediately without
       * holding the pending execution lock so follow-up replies (such as
       * "30 minutes" -> "yes" or premature "yes" -> select -> "yes") are accepted.
       */
      immediateReplyText: string;
    };
/** `answer` is what One read in the owner's words for the card in `waiting`; then `text` is unused. */
export type LocationConversationReply = {
  (text: string, displayedQuestion?: string, answer?: "confirm" | "cancel"): LocationConversationReplyOutcome;
  /** The review that can be answered in the owner's own words now. One reads it, not this file. */
  waiting?: LocationWaitingReview | null;
};
export type LocationWaitingReview = { actionId: "location.send_request" | "location.add_emergency_contact"; names: string[] };

export function resolveLocationConversationReplyOutcome(
  outcome: Exclude<LocationConversationReplyOutcome, { tap: string }>,
): {
  handled: boolean;
  immediateReplyText: string | null;
  pendingLock: boolean;
} {
  if (outcome === false) {
    return { handled: false, immediateReplyText: null, pendingLock: false };
  }
  if (outcome === true) {
    return { handled: true, immediateReplyText: null, pendingLock: true };
  }
  return {
    handled: outcome.handled,
    immediateReplyText: outcome.immediateReplyText,
    pendingLock: false,
  };
}

export function dispatchLocationComposerReply(params: {
  proposalId: string;
  submittedText: string;
  displayedQuestion?: string;
  handle: LocationConversationReply;
  pendingLockRef: { current: string | null };
}):
  | { status: "refused" }
  | { status: "unhandled" }
  | { status: "tap"; button: string }
  | { status: "handled"; assistantText: string; immediate: boolean } {
  const { proposalId, submittedText, displayedQuestion, handle, pendingLockRef } = params;
  if (pendingLockRef.current === proposalId) {
    return { status: "refused" };
  }
  const outcome = handle(submittedText, displayedQuestion);
  if (typeof outcome === "object" && "tap" in outcome) {
    return { status: "tap", button: outcome.tap };
  }
  const resolved = resolveLocationConversationReplyOutcome(outcome);
  if (!resolved.handled) {
    return { status: "unhandled" };
  }
  if (resolved.pendingLock) {
    pendingLockRef.current = proposalId;
    return { status: "handled", assistantText: "Checking Location", immediate: false };
  }
  return {
    status: "handled",
    assistantText: resolved.immediateReplyText ?? "",
    immediate: true,
  };
}
export type LocationConversationScope = { ownerId: string; vaultEpoch: number; conversationId: string };

export function ownsLocationTranscript(scope: LocationConversationScope | undefined, ownerId: string, vaultEpoch: number, conversationId: string) {
  return scope?.ownerId === ownerId && scope.vaultEpoch === vaultEpoch && scope.conversationId === conversationId;
}

export function usesLocationConversation(action: MainLocationAction) {
  return ["share_options", "share_private", "share_live", "share_pin", "ask", "enable_location", "enable_device_location",
    "setup_location", "resume_updates", "view", "list_shares", "list_requests", "stop", "extend", "set_duration", "ask_extension", "approve", "decline"].includes(action);
}

export function usesLocationChildConversation(action: MainLocationAction) {
  return ["share_public", "manage_links", "enable_auto_approve", "disable_auto_approve", "sos_review", "sos_stop", "sms_contacts", "check_in", "nearby_check_in", "checkout_nearby", "invite_to_one", "manage_circles"].includes(action);
}

/**
 * Formats an expiry timestamp cleanly with date awareness so 24-hour request
 * approval windows never look identical to today's creation clock time.
 */
export function formatLocationClockTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const now = new Date(nowMs);
  let timeStr: string;
  try {
    timeStr = parsed.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZoneName: "short",
    });
  } catch {
    timeStr = parsed.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  }
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  if (sameDay) return timeStr;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow =
    parsed.getFullYear() === tomorrow.getFullYear() &&
    parsed.getMonth() === tomorrow.getMonth() &&
    parsed.getDate() === tomorrow.getDate();
  if (isTomorrow) return `tomorrow at ${timeStr}`;
  const dateStr = parsed.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${dateStr}, ${timeStr}`;
}

const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

/** "Share it" is only a yes to a card that shares. */
export function locationReviewDecision(text: string, sharing = false) {
  if (isBareAffirmativeReviewReply(text) || sharing && /^(?:yes,? )?share(?: it)?$/.test(normalize(text).replace(/[.!]+$/, ""))) return "confirm";
  if (isBareNegativeReviewReply(text) || isNaturalCancelReply(text)) return "cancel";
  return null;
}

/**
 * Recognizes bare and natural-sentence cancellation replies (English + Hinglish)
 * so dismissing a pending confirmation card never pulses Confirm or sends
 * an unnecessary follow-up round-trip.
 */
export function isNaturalCancelReply(text: string): boolean {
  const reply = normalize(text).replace(/[.!?]+$/, "");
  if (!reply || reply.length > 96) return false;
  if ([
    "no", "cancel", "cancel it", "cancel that", "no thanks", "no thank you",
    "never mind", "nevermind", "forget it", "forget that", "nah", "nope",
    "not now", "stop", "abort", "drop it", "skip", "skip it", "dismiss",
    "rehne do", "rahne do", "nahi", "nahi chahiye", "nhi chahiye",
    "mat bhejo", "mat karo", "chhod do", "band karo",
  ].includes(reply)) {
    return true;
  }
  return /^(?:cancel(?:\s+(?:that|it|this))?|never\s*mind|forget\s+(?:it|that)|no\s+thanks?|don'?t\s+(?:need|want|share|send|do)(?:\s+(?:that|it|this|a\s+link))?|i\s+do\s*not\s+(?:need|want)|i\s+don'?t\s+(?:need|want)|nahi\s+chahiye|rehne\s+do)\b/.test(
    reply,
  );
}

export type ShareAudienceModeReply = "connections" | "circles" | "public" | "mode";

/**
 * Parse natural conversational replies at the underspecified "Share my location"
 * step so users can either tap the inline option OR type phrases like
 * "from my connections", "with my circle", or "public link" with zero LLM delay.
 */
export function parseShareAudienceModeReply(text: string): ShareAudienceModeReply | null {
  const cleaned = normalize(text).replace(/[.!?,]+$/g, "");
  if (
    /^(?:from |with |to |in )?(?:my |mere )?(?:con+ections?|conections?|contacts?|contcts?|people|friends?|frnds?|a person|a contact|a connection|someone)(?:\s+(?:se|ke saath|ko))?$/.test(
      cleaned,
    ) ||
    cleaned === "1"
  ) {
    return "connections";
  }
  if (
    /^(?:from |with |to |in )?(?:my |a |mere )?(?:circles?|circls?|groups?)(?:\s+(?:se|ke saath|me|mein|ko))?$/.test(
      cleaned,
    ) ||
    cleaned === "2"
  ) {
    return "circles";
  }
  if (
    /^(?:a |create |make |via |with )?(?:temporary |temp )?(?:public )?link(?:\s+(?:banao|do|de do|chahiye))?$/.test(
      cleaned,
    ) ||
    cleaned === "public" ||
    cleaned === "3"
  ) {
    return "public";
  }
  if (/^(?:back|go back|options|other options|show options|wapas)$/.test(cleaned)) {
    return "mode";
  }
  return null;
}

/**
 * Parse a direct typed reply like "Neelesh", "Neelesh for 15 minutes", or
 * "NM circle for 1 hour" during an active audience chooser so simple replies
 * resolve client-side in <150ms without another LLM round-trip.
 */
export function parseQuickAudienceReply(text: string): {
  query: string;
  explicitCircle: boolean;
  durationHours?: number;
  durationMode?: "timed" | "until_stopped";
} | null {
  const trimmed = text.trim().replace(/[.!]+$/, "");
  if (!trimmed || trimmed.length > 100) return null;
  let body = trimmed.replace(/^(?:with|to|from|share with|ask)\s+/i, "").trim();
  let durationHours: number | undefined;
  let durationMode: "timed" | "until_stopped" | undefined;

  const untilMatch = /\s+(?:for\s+)?(until i stop|until stopped|indefinitely|forever)$/i.exec(body);
  if (untilMatch) {
    durationMode = "until_stopped";
    body = body.slice(0, untilMatch.index).trim();
  } else {
    const forMatch = /\s+for\s+(.+)$/i.exec(body);
    if (forMatch?.[1]) {
      const parsedHours = locationDurationReply(forMatch[1]);
      if (parsedHours) {
        durationHours = parsedHours;
        durationMode = "timed";
        body = body.slice(0, forMatch.index).trim();
      }
    }
  }

  if (!body) return null;
  const explicitCircle = /\bcircle$/i.test(body);
  const query = body.replace(/\s+circle$/i, "").trim();
  if (!query) return null;
  return { query, explicitCircle, durationHours, durationMode };
}

/**
 * Remove stale interactive button/reply CTAs when rendering restored historical
 * Location messages where live review buttons are no longer mounted.
 * Returns empty string when no meaningful historical content remains so
 * minimize/restore never renders repeating boilerplate rows.
 */
export function sanitizeHistoricalLocationText(text: string): string {
  const cleaned = text
    .replace(/\s*Reply\s+[“"']?yes[”"']?\s+or\s+tap\s+[^.]+?\./gi, "")
    .replace(/\s*Reply yes or tap Try again[^.]*\.?/gi, "")
    .replace(/\s*Reply yes to ask or no to cancel\.?/gi, "")
    .replace(/\s*Reply yes to [^.]+?\./gi, "")
    .replace(/\s*Tap [^.]+ to confirm(?: both)?,\s*or Cancel\.?/gi, "")
    .replace(/\s*Tap [^.]+ to confirm(?:\.|$)/gi, "")
    .replace(/\s*Tap [^.]+ to continue,\s*or Cancel\.?/gi, "")
    .replace(/\s*Confirm below,\s*or Cancel\.?/gi, "")
    .replace(/\s*Tap Try again[^.]*\.?/gi, "")
    .replace(/\s*Tap Send (?:Save My Soul|SMS) alert[^.]*\.?/gi, "")
    .replace(/\s*Tap Stop (?:Save My Soul|SMS) alert[^.]*\.?/gi, "")
    .replace(/\s*Review [^.]+ below\.?/gi, "")
    .replace(/\s*Choose an option below or type a name\.?/gi, "")
    .replace(/^(?:Checking Location…?|Checking your (?:Save My Soul|SMS) alert…?|Working on your (?:Save My Soul|SMS) request…?|Opening Location setup…?)$/gi, "")
    .trim();
  return cleaned;
}

const NON_RESUMABLE_HISTORY_LOCATION_ACTIONS = new Set([
  "stop",
  "pause_updates",
  "sos_stop",
  "sos_test",
  "emergency_share",
  "check_in",
  "nearby_check_in",
  "checkout_nearby",
  "view_self",
  "sharing_history",
  "forget_location_history",
  "set_geofence",
  "manage_geofences",
  "block_location_peer",
  "refer_location_share",
  "stop_viewing",
]);

/**
 * Whether a restored historical Location proposal may re-open as an active
 * review card after reload. An action that ran by itself never comes back, or
 * it would run again. A review still waiting for a tap does. A new end time
 * (`set_duration`) carries `autoExecute` either way: the card asks unless
 * every share ends sooner.
 */
export function isResumableWaitingLocationProposal(
  proposal: { action?: string; autoExecute?: boolean } | null | undefined,
): boolean {
  if (!proposal?.action) return false;
  if (proposal.autoExecute === true && proposal.action !== "set_duration") return false;
  return !NON_RESUMABLE_HISTORY_LOCATION_ACTIONS.has(proposal.action);
}

export type LiveLocationMessageLike = {
  id: string;
  role?: string;
  text?: string;
  restoredFromHistory?: boolean;
  locationChatProposal?: { id: string } | null;
  locationChatProposals?: readonly { id: string }[];
  locationChatText?: string;
  locationTextScope?: LocationConversationScope;
  locationSettlement?: { title?: string; status: string };
  locationComposerProposal?: boolean;
  locationReplyFor?: string;
  nativeSurfaces?: ReadonlyMap<string, unknown>;
  followUps?: readonly NextAction[];
  structuredExperiences?: readonly unknown[];
  structuredExperience?: unknown;
  receiptPrivate?: unknown;
};

/**
 * Preserve active in-memory Location proposal liveness, client-authored
 * `locationChatText`, local `locationReplyFor` rows, and live A2UI/follow-up
 * presentations when the same conversation reconciles with history cache
 * or backend transcript (e.g. after minimizing to iOS Settings and restoring).
 */
export function preserveLiveLocationMessages<T extends LiveLocationMessageLike>(
  nextMessages: T[],
  currentMessages: readonly T[],
  activeProposalId?: string | null,
): T[] {
  if (!currentMessages.length || !nextMessages.length) return nextMessages;
  const byId = new Map<string, T>();
  const byProposalId = new Map<string, T>();
  for (const row of currentMessages) {
    byId.set(row.id, row);
    if (row.locationChatProposal?.id) {
      byProposalId.set(row.locationChatProposal.id, row);
    }
  }
  const merged = nextMessages.map((incoming) => {
    const existing =
      byId.get(incoming.id) ??
      (incoming.locationChatProposal?.id ? byProposalId.get(incoming.locationChatProposal.id) : undefined);
    if (!existing) return incoming;
    const isActiveLiveProposal = Boolean(
      activeProposalId &&
        incoming.locationChatProposal?.id === activeProposalId &&
        !existing.restoredFromHistory,
    );
    const keepText = !incoming.locationChatText && Boolean(existing.locationChatText);
    const keepSettlement = !incoming.locationSettlement && Boolean(existing.locationSettlement);
    const keepProposals =
      !incoming.locationChatProposals?.length && Boolean(existing.locationChatProposals?.length);
    const keepNativeSurfaces = !incoming.nativeSurfaces?.size && Boolean(existing.nativeSurfaces?.size);
    const keepFollowUps = !incoming.followUps?.length && Boolean(existing.followUps?.length);
    const keepExperiences = !incoming.structuredExperiences?.length && Boolean(existing.structuredExperiences?.length);
    const keepExperience = !incoming.structuredExperience && Boolean(existing.structuredExperience);
    const keepPrivateAnswer = Boolean(existing.receiptPrivate && !incoming.receiptPrivate && existing.text);
    if (
      !isActiveLiveProposal &&
      !keepText &&
      !keepSettlement &&
      !keepProposals &&
      !keepNativeSurfaces &&
      !keepFollowUps &&
      !keepExperiences &&
      !keepExperience &&
      !keepPrivateAnswer
    ) {
      return incoming;
    }
    return {
      ...incoming,
      ...(keepText
        ? {
            locationChatText: existing.locationChatText,
            locationTextScope: incoming.locationTextScope ?? existing.locationTextScope,
          }
        : {}),
      ...(keepSettlement
        ? {
            locationSettlement: existing.locationSettlement,
            locationTextScope: incoming.locationTextScope ?? existing.locationTextScope,
          }
        : {}),
      ...(keepProposals ? { locationChatProposals: existing.locationChatProposals } : {}),
      ...(keepNativeSurfaces ? { nativeSurfaces: existing.nativeSurfaces } : {}),
      ...(keepFollowUps ? { followUps: existing.followUps } : {}),
      ...(keepExperiences ? { structuredExperiences: existing.structuredExperiences } : {}),
      ...(keepExperience ? { structuredExperience: existing.structuredExperience } : {}),
      ...(keepPrivateAnswer ? { text: existing.text, receiptPrivate: existing.receiptPrivate } : {}),
      ...(isActiveLiveProposal
        ? {
            restoredFromHistory: false,
            locationComposerProposal: existing.locationComposerProposal ?? incoming.locationComposerProposal,
          }
        : {}),
    };
  });
  const mergedProposalIds = new Set<string>();
  if (activeProposalId) mergedProposalIds.add(activeProposalId);
  for (const row of merged) {
    if (row.locationChatProposal?.id) mergedProposalIds.add(row.locationChatProposal.id);
  }
  if (mergedProposalIds.size > 0) {
    const seenIds = new Set(merged.map((row) => row.id));
    const localReplyRows = currentMessages.filter(
      (row) => row.locationReplyFor && mergedProposalIds.has(row.locationReplyFor) && !seenIds.has(row.id),
    );
    if (localReplyRows.length) {
      return [...merged, ...localReplyRows];
    }
  }
  return merged;
}

const ORDINAL_CHOICE_WORDS: Readonly<Record<string, number>> = {
  first: 1, "1st": 1,
  second: 2, "2nd": 2,
  third: 3, "3rd": 3,
  fourth: 4, "4th": 4,
  fifth: 5, "5th": 5,
};

export function locationChoiceFromReply(text: string, choices: readonly MainLocationTarget[], visible?: { start: number; end: number }) {
  const reply = normalize(text).replace(/[.!]+$/, "");
  const number = /^(?:option )?([1-9]\d*)$/.exec(reply);
  if (number) {
    const index = Number(number[1]) - 1;
    return !visible || (index >= visible.start && index < visible.end) ? choices[index] : undefined;
  }
  const ordinalMatch = /^(?:the )?(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)(?: one| option)?$/.exec(reply);
  if (ordinalMatch) {
    const ordinal = ORDINAL_CHOICE_WORDS[ordinalMatch[1]!];
    if (ordinal) {
      const index = ordinal - 1;
      return !visible || (index >= visible.start && index < visible.end) ? choices[index] : undefined;
    }
  }
  const matches = choices.filter(({ label, detail }) => [label, detail && `${label} ${detail}`, detail && `${label}, ${detail}`]
    .some((value) => value && normalize(value) === reply));
  return matches.length === 1 ? matches[0] : undefined;
}

const DURATION_NUMBER_WORDS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, thirty: 30, "forty five": 45, "forty-five": 45,
};

export function locationDurationReply(text: string) {
  const cleaned = normalize(text)
    .replace(/[.!?]+$/g, "")
    .replace(/^(?:no,?\s+|actually,?\s+|wait,?\s+|instead,?\s+)/, "")
    .replace(/^(?:make\s+(?:it|the\s+link|this)\s+|change\s+(?:it\s+)?to\s+|set\s+(?:it\s+)?to\s+|update\s+(?:it\s+)?to\s+|extend\s+(?:it\s+)?to\s+|keep\s+it\s+(?:for\s+)?|use\s+)/, "")
    .replace(/^for\s+/, "")
    .replace(/\s+(?:please|instead|thanks|thank you)$/, "")
    .trim();
  if (["half an hour", "a half hour", "half hour"].includes(cleaned)) return 0.5;
  if (["an hour and a half", "one and a half hours", "1.5 hours", "1.5 hrs"].includes(cleaned)) return 1.5;
  if (["a couple hours", "a couple of hours", "couple hours", "couple of hours"].includes(cleaned)) return 2;
  if (["a day", "one day", "1 day"].includes(cleaned)) return 24;
  const wordMatch = /^(a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|thirty|forty[- ]five)\s+(minutes?|mins?|m|hours?|hrs?|h)$/.exec(cleaned);
  if (wordMatch) {
    const amount = DURATION_NUMBER_WORDS[wordMatch[1]!];
    if (amount) {
      const minutes = wordMatch[2]!.startsWith("m") ? amount : amount * 60;
      return minutes >= 15 && minutes <= 1440 && Number.isInteger(minutes) ? minutes / 60 : undefined;
    }
  }
  const match = /^(\d+(?:\.\d+)?)\s*(minutes?|mins?|m|hours?|hrs?|h)$/.exec(cleaned);
  if (!match) return undefined;
  const rawMinutes = Number(match[1]) * (match[2]!.startsWith("m") ? 1 : 60);
  const roundedMinutes = Math.round(rawMinutes);
  return Math.abs(rawMinutes - roundedMinutes) < 1e-6 && roundedMinutes >= 15 && roundedMinutes <= 1440
    ? roundedMinutes / 60
    : undefined;
}

export type DirectLocationShare = {
  audience: { label: string; circle: boolean; proposedCircle: boolean }[];
  durationHours: number;
  current: () => boolean;
};

const canonicalName = (value: string) => normalize(value.normalize("NFKC"));
const circleName = (value: string) => value.replace(/\s+circle$/u, "");

const MASKED_PHONE_SUFFIX_RE = /\s+[-–—·]\s+(?:[+\d\s()]*[*•●]{2,}[\d*•●\s()-]*)$/u;

function stripMaskedPhoneTail(label: string): string {
  const trimmed = label.trim();
  const stripped = trimmed.replace(MASKED_PHONE_SUFFIX_RE, "").trim();
  return stripped || trimmed;
}

/**
 * Strip a trailing masked phone suffix (e.g. "Ankit Kumar Singh - **********9407")
 * when the contact's base name is unique across the candidate list; retain it
 * only when two or more contacts share the same base name.
 */
export function stripUniqueMaskedPhone(
  label: string,
  allLabels: readonly string[],
): string {
  const trimmed = label.trim();
  const base = stripMaskedPhoneTail(trimmed);
  if (base === trimmed) return trimmed;
  const canonicalBase = canonicalName(base);
  const matchingCount = allLabels.filter(
    (other) => canonicalName(stripMaskedPhoneTail(other)) === canonicalBase,
  ).length;
  return matchingCount <= 1 ? base : trimmed;
}

export function locationConfirmActionLabel(params: {
  action: MainLocationAction;
  shareMode?: "live" | "static_pin" | "task_bound" | null;
  includeEta?: boolean | null;
}): string | null {
  switch (params.action) {
    case "ask":
      return "Send location request";
    case "share_live":
      if (params.shareMode === "static_pin") return "Send current location";
      if (params.shareMode === "task_bound") return "Share pickup location";
      if (params.includeEta) return "Share live location & ETA";
      return "Share live location";
    case "share_pin":
      return "Send current location";
    case "stop":
      return "Stop sharing";
    case "extend":
      return "Extend share";
    case "ask_extension":
      return "Ask for more time";
    case "set_duration":
      return "Update end time";
    case "approve":
      return "Approve request";
    case "decline":
      return "Decline request";
    default:
      return null;
  }
}

// A literal consent witness for the model's proposal. Any unconsumed text,
// missing term, alternate mode or edited recipient keeps the review step.
export function directLocationShareTerms(text: string, proposal: MainLocationProposal): Omit<DirectLocationShare, "current"> | null {
  if (!proposal.conversation || proposal.action !== "share_live" || proposal.durationMode === "until_stopped" ||
      proposal.direction || proposal.attemptId || proposal.shareMode || proposal.precision ||
      proposal.startsAt || proposal.endsAt || proposal.taskLabel || /[\p{Cc}\p{Cf}]/u.test(text)) return null;
  const command = /^(?:please )?share my (?:live )?location (?:privately )?with (.+?) for ((?:\d+(?:\.\d+)?|one|an?)\s*(?:minutes?|mins?|hours?|hrs?))(?: please)?[.!]?$/u.exec(canonicalName(text));
  if (!command) return null;
  const hours = locationDurationReply(command[2]!.replace(/^(?:one|an?)\s+/u, "1 "));
  if (!hours || hours !== proposal.durationHours) return null;
  const audience = command[1]!.split(/,\s*(?:and\s+)?|\s+and\s+/u).map(label => ({ label: label.trim(), circle: /\s+circle$/u.test(label.trim()) }));
  if (!audience.length || audience.length > 20 || audience.some(({ label }) => !/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .'’_-]{0,119}$/u.test(label)) ||
      new Set(audience.map(item => circleName(item.label))).size !== audience.length) return null;
  const proposed = [...proposal.people ?? [], ...proposal.circles ?? []].map(canonicalName);
  if (proposed.length !== audience.length || audience.some(({ label, circle }) =>
    proposed.filter(value => value === label || (circle && value === circleName(label))).length !== 1)) return null;
  const proposedCircles = (proposal.circles ?? []).map(canonicalName);
  return { audience: audience.map(item => ({ ...item, proposedCircle: proposedCircles.some(label =>
    label === item.label || item.circle && label === circleName(item.label)) })), durationHours: hours };
}

export function exactDirectShareTargets(share: DirectLocationShare, choices: MainLocationChoice[]) {
  if (choices.length !== share.audience.length) return null;
  const targets: MainLocationTarget[] = [];
  for (const { label, circle, proposedCircle } of share.audience) {
    const matches = choices.filter(choice => choice.exactMatch && !choice.requiresSelection && choice.targets.length === 1)
      .flatMap(choice => choice.targets).filter(target => {
        const name = canonicalName(target.label);
        if (proposedCircle && (!target.circleId || target.personUserId)) return false;
        return (circle ? Boolean(target.circleId && !target.personUserId) && (name === label || name === circleName(label)) : name === label);
      });
    if (matches.length !== 1 || !matches[0] || (!matches[0].personUserId && !matches[0].circleId)) return null;
    targets.push(matches[0]);
  }
  return targets;
}

export function literalShareProposal(proposal: MainLocationProposal, share: DirectLocationShare): MainLocationProposal {
  return { ...proposal, people: share.audience.filter(item => !item.circle).map(item => item.label),
    circles: share.audience.filter(item => item.circle).map(item => item.label) };
}

export function sameDirectShareRecipients(left: MainLocationTarget[], right: MainLocationTarget[]) {
  const keys = (targets: MainLocationTarget[]) => targets.map(target => JSON.stringify([target.circleId ?? null, target.personUserId ?? null])).sort();
  const a = keys(left), b = keys(right);
  return a.length > 0 && a.length === b.length && new Set(a).size === a.length && a.every((key, index) => key === b[index]);
}

function directShareLabelMatches(targetLabel: string, planLabel: string) {
  const target = canonicalName(targetLabel);
  const plan = canonicalName(planLabel);
  if (target === plan) return true;
  // Server plans append a masked phone suffix ("Name - ********8011") from _identity_display_label.
  const stripped = plan.replace(/\s+-\s+\*{2,}[\d*]+$/u, "");
  return Boolean(stripped) && stripped === target;
}

export function exactDirectSharePlans(share: DirectLocationShare, targets: MainLocationTarget[], plans: MainLocationPlan[]) {
  const now = Date.now();
  const requestedEnd = now + share.durationHours * 3_600_000;
  // Plans remain valid up to their 10-minute server TTL; allow a 10-minute
  // review/clock-skew tolerance instead of rejecting after 60s of user review.
  const toleranceMs = 10 * 60_000;
  return plans.length > 0 && plans.every(plan => plan.action === "share_live" && plan.status === "pending" &&
    plan.personDisplayLabel && targets.some(target => target.personUserId === plan.personUserId && (
      directShareLabelMatches(target.label, plan.personDisplayLabel!) ||
      canonicalName(stripMaskedPhoneTail(target.label)) === canonicalName(stripMaskedPhoneTail(plan.personDisplayLabel!))
    )) &&
    plan.durationMode === "timed" && plan.durationHours === share.durationHours && plan.personUserId && plan.recipientKey?.keyId &&
    plan.recipientKey.publicKeyJwk && plan.planId && plan.expiresAt && Date.parse(plan.expiresAt) > now && plan.nextExpiresAt &&
    Math.abs(Date.parse(plan.nextExpiresAt) - requestedEnd) < toleranceMs) &&
    new Set(plans.map(plan => plan.planId)).size === plans.length &&
    new Set(targets.map(target => target.personUserId)).size === targets.length &&
    sameDirectShareRecipients(targets, plans.map(plan => ({ label: "", personUserId: plan.personUserId ?? undefined, circleId: plan.circleId ?? undefined })));
}

const managementVerbs: Partial<Record<MainLocationPlan["action"], readonly [string, string]>> = {
  stop: ["Stop sharing your location with", "Stopped sharing your location with"],
  extend: ["Extend your location share with", "Extended your location share with"],
  set_duration: ["Change the end time of your location share with", "Changed the end time of your location share with"],
  ask_extension: ["Request extra location sharing time from", "Requested extra location sharing time from"],
  approve: ["Approve the location request from", "Approved the location request from"],
  decline: ["Decline the location request from", "Declined the location request from"],
};

const PAGE_SIZE = 5;

export function locationTextPage<T>(items: readonly T[], page: number, describe: (item: T, index: number) => string) {
  const start = Math.max(0, Math.min(page, Math.ceil(items.length / PAGE_SIZE) - 1)) * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, items.length);
  const lines = items.slice(start, end).map((item, index) => describe(item, start + index));
  if (items.length > PAGE_SIZE) lines.push([`${start + 1}–${end} of ${items.length}.`,
    end < items.length ? 'Type “more” for the next page.' : "", start ? 'Type “previous” to go back.' : ""].filter(Boolean).join(" "));
  return { text: lines.join("\n"), start, end, total: items.length, hasPages: items.length > PAGE_SIZE };
}

export function nextLocationTextPage(text: string, page: { start: number; end: number; total: number }) {
  const value = normalize(text);
  if (["more", "next"].includes(value) && page.end < page.total) return page.start / PAGE_SIZE + 1;
  if (["previous", "back"].includes(value) && page.start > 0) return page.start / PAGE_SIZE - 1;
  return null;
}

/**
 * The server keeps one live share per person: a new live share replaces the
 * active one (it never adds a second). Say so, so a retry never reads as a
 * duplicate. One-time pins and future trips sit in their own lanes.
 */
function replacesActiveShare(plan: MainLocationPlan) {
  return plan.action === "share_live" && Boolean(plan.grantId) && plan.shareMode !== "static_pin" && !plan.startsAt;
}

export function locationPlanGroups(plans: readonly MainLocationPlan[]) {
  const groups = new Map<string, MainLocationPlan[]>();
  for (const plan of plans) {
    const key = JSON.stringify([plan.action, plan.durationHours, plan.durationMode,
      managementVerbs[plan.action] ? plan.nextExpiresAt : null, replacesActiveShare(plan)]);
    const group = groups.get(key);
    if (group) group.push(plan); else groups.set(key, [plan]);
  }
  return [...groups.values()];
}

export function locationPlanSentence(plans: readonly MainLocationPlan[], targets: readonly MainLocationTarget[], completed: boolean, includeDecision = true) {
  const first = plans[0];
  if (!first) return "";
  const rawNames = plans.map(plan => {
    const target = targets.find(candidate => candidate.personUserId && candidate.personUserId === plan.personUserId);
    return plan.personDisplayLabel || target?.label || "";
  });
  const planned = new Set(plans.map(plan => plan.personUserId));
  const uniquenessPool = [
    ...rawNames.filter(Boolean),
    ...targets.filter(target => target.personUserId && !planned.has(target.personUserId)).map(target => target.label),
  ];
  const names = plans.map((plan, index) => {
    const target = targets.find(candidate => candidate.personUserId && candidate.personUserId === plan.personUserId);
    const rawName = rawNames[index];
    if (!rawName) return undefined;
    const name = stripUniqueMaskedPhone(rawName, uniquenessPool);
    // The masked phone detail only tells apart people who share a name.
    const sharesName = uniquenessPool.filter(
      label => canonicalName(stripMaskedPhoneTail(label)) === canonicalName(name),
    ).length > 1;
    return !completed && sharesName && target?.detail?.startsWith("Connection") && target.detail !== "Connection"
      ? `${name} (${target.detail})` : name;
  })
    .filter((label): label is string => Boolean(label));
  if (names.length !== plans.length) return "";
  const formatAudience = new Intl.ListFormat("en");
  let audience = formatAudience.format(names);
  if (targets.some(target => target.circleId && !target.personUserId) || plans.length > PAGE_SIZE) {
    const scopes: string[] = [];
    const counted = new Set<string>();
    for (const target of targets) {
      if (!target.circleId || target.personUserId || counted.has(target.circleId)) continue;
      const group = plans.filter(plan => plan.circleId === target.circleId);
      if (!group.length || group.some(plan => !plan.personUserId) || new Set(group.map(plan => plan.personUserId)).size !== group.length) continue;
      counted.add(target.circleId);
      const circle = /\bcircle$/i.test(target.label) ? target.label : `the ${target.label} circle`;
      if (plans.length > PAGE_SIZE) {
        scopes.push(`${group.length} member${group.length === 1 ? "" : "s"} of ${circle}`);
      } else {
        const memberNames = names.filter((_, index) => plans[index]?.circleId === target.circleId);
        scopes.push(`${formatAudience.format(memberNames)} (${circle})`);
      }
    }
    const others = names.filter((_, i) => !counted.has(plans[i]?.circleId ?? ""));
    scopes.push(...(completed && others.length > PAGE_SIZE ? [`${others.length} recipients`] : others));
    audience = formatAudience.format(scopes);
  }
  const duration = formatLocationDurationLabel(first.durationHours);
  const term = first.durationMode === "until_stopped" ? " until you stop" : duration ? ` for ${duration}` : "";
  const confirmButton = locationConfirmActionLabel(first);
  const decision = confirmButton
    ? `Tap ${confirmButton} to confirm, or Cancel.`
    : "Confirm below, or Cancel.";
  const decisionPrompt = `? ${decision}`;
  if (first.action === "view") return `${audience} already ${names.length === 1 ? "shares" : "share"} their location with you.`;
  const action = managementVerbs[first.action];
  if (action) {
    const end = first.nextExpiresAt ? formatLocationClockTime(first.nextExpiresAt) : "";
    const terms = first.action === "stop" || first.action === "decline" ? "" :
      first.durationMode === "until_stopped" ? " until you stop" : end ? ` until ${end}` : term;
    return `${action[completed ? 1 : 0]} ${audience}${terms}${completed || !includeDecision ? "." : decisionPrompt}`;
  }
  if (first.action === "ask") return completed ? `Sent your location request to ${audience}${term}.`
    : `Ask ${audience} to share their location${term}${includeDecision ? decisionPrompt : "."}`;
  const pin = first.action === "share_pin" || first.shareMode === "static_pin";
  const precisionNote =
    first.precision === "city"
      ? " (city-level only)"
      : first.precision === "approximate"
        ? " (approximate only)"
        : "";
  const etaNote = first.includeEta
    ? first.destination
      ? ` with live ETA to ${first.destination}`
      : " with live ETA"
    : "";
  const taskNote =
    first.shareMode === "task_bound" && first.taskLabel
      ? ` for ${first.taskLabel}`
      : "";
  const scheduledStart = first.startsAt ? formatLocationClockTime(first.startsAt) : "";
  const fixedEnd = first.nextExpiresAt ? formatLocationClockTime(first.nextExpiresAt) : "";
  const clockEnd = first.nextExpiresAt ? formatLocationClockTime(first.nextExpiresAt) : "";
  const effectiveTerm =
    scheduledStart && fixedEnd
      ? ` from ${scheduledStart} until ${fixedEnd}`
      : !duration && first.durationMode !== "until_stopped" && fixedEnd
        ? ` until ${fixedEnd}`
        : duration && first.durationMode !== "until_stopped" && clockEnd
          ? `${term} (until ${clockEnd})`
          : term;
  if (!pin && replacesActiveShare(first)) {
    const updatedTerm = first.durationMode === "until_stopped" ? " until you stop" : duration ? ` to ${duration}` : effectiveTerm;
    return completed
      ? `Updated your live location share${precisionNote} with ${audience}${updatedTerm}${taskNote}${etaNote}. They still have one share from you.`
      : `You already share your live location with ${audience}. Replace it with a new share${precisionNote}${effectiveTerm}${taskNote}${etaNote}?${includeDecision ? ` ${decision}` : ""}`;
  }
  return completed
    ? pin
      ? `Sent your current location once to ${audience}. It does not update.`
      : `Shared your live location${precisionNote} with ${audience}${effectiveTerm}${taskNote}${etaNote}.`
    : pin
      ? `Send your current location once to ${audience}${includeDecision ? `? It will not update. ${decision}` : ". It will not update."}`
      : `Share your live location${precisionNote} with ${audience}${effectiveTerm}${taskNote}${etaNote}${includeDecision ? decisionPrompt : "."}`;
}

export function locationReviewText(plans: readonly MainLocationPlan[], targets: readonly MainLocationTarget[]) {
  const groups = locationPlanGroups(plans);
  if (groups.length < 2) return locationPlanSentence(plans, targets, false);
  const terms = groups.map(group => locationPlanSentence(group, targets, false, false));
  const confirmButton = plans[0] ? locationConfirmActionLabel(plans[0]) : null;
  const decisionLine = confirmButton
    ? `Tap ${confirmButton} to confirm, or Cancel.`
    : "Confirm below, or Cancel.";
  return terms.every(Boolean) ? [...terms, decisionLine].join("\n") : "";
}

export type LocationAudienceName = { name: string; circle: boolean };

export const locationAudienceNames = (proposal: MainLocationProposal): LocationAudienceName[] => [
  ...(proposal.people ?? []).map(name => ({ name, circle: false })),
  ...(proposal.circles ?? []).map(name => ({ name, circle: true })),
];

export const sameLocationAudienceName = (left: LocationAudienceName, right: LocationAudienceName) =>
  left.circle === right.circle && (left.circle
    ? circleName(canonicalName(left.name)) === circleName(canonicalName(right.name))
    : canonicalName(left.name) === canonicalName(right.name));

export const namesLocationAudience = (proposal: MainLocationProposal, name: LocationAudienceName) =>
  locationAudienceNames(proposal).some((item) => sameLocationAudienceName(item, name));

/**
 * Normalize compound Location proposal queues containing both a share
 * (`share_live`/`share_private`) and a reciprocal `ask` regardless of order
 * (for example `[ask, nearby_check_in, share_live]`). Places share primary,
 * pairs `ask` directly behind it, and preserves any remaining clauses in order.
 * A time said once covers both halves: `ask` takes the share's, and the share
 * takes the request's only when both are for the same people. The share still
 * shows that time for review and starts only from the owner's tap.
 */
export function normalizeCompoundLocationProposals(
  queue: readonly MainLocationProposal[],
): MainLocationProposal[] {
  if (queue.length < 2) return [...queue];
  const shareIdx = queue.findIndex(
    (item) => item.action === "share_live" || item.action === "share_private",
  );
  const askIdx = queue.findIndex((item) => item.action === "ask");
  if (shareIdx === -1 || askIdx === -1) return [...queue];
  const share = queue[shareIdx]!;
  const rawAsk = queue[askIdx]!;
  const shouldInheritDuration =
    rawAsk.durationHours == null &&
    !rawAsk.durationMode &&
    !rawAsk.endsAt &&
    typeof share.durationHours === "number" &&
    Number.isFinite(share.durationHours) &&
    share.durationHours > 0;
  const normalizedAsk: MainLocationProposal = shouldInheritDuration
    ? { ...rawAsk, durationHours: share.durationHours }
    : rawAsk;
  const shareHasNoTime = share.durationHours == null && !share.durationMode && !share.shareMode &&
    !share.startsAt && !share.endsAt;
  const requested = locationAudienceNames(rawAsk);
  const shared = locationAudienceNames(share);
  const samePeople = !requested.length || (requested.length === shared.length &&
    requested.every((name) => namesLocationAudience(share, name)) &&
    shared.every((name) => namesLocationAudience(rawAsk, name)));
  const normalizedShare: MainLocationProposal =
    shareHasNoTime && samePeople && typeof rawAsk.durationHours === "number" && rawAsk.durationHours > 0
      ? { ...share, durationHours: rawAsk.durationHours }
      : share;
  const rest = queue.filter((_, idx) => idx !== shareIdx && idx !== askIdx);
  return [normalizedShare, normalizedAsk, ...rest];
}
