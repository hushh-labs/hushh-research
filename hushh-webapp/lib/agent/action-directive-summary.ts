/**
 * The one sentence a person reads before confirming what the private agent
 * is about to do on their behalf.
 *
 * Why this exists
 * ---------------
 * The chat surface used to print `action.meaning` from the action gateway,
 * which is the sentence written for the MODEL: it says what the verb is for
 * and which identifiers it takes, and it never mentions who or what a given
 * directive actually concerns. A person tapping "Approve" on "Ask someone for
 * access to their information" is being asked to confirm a category, not a
 * request. Confirmation only means something when the card names the person,
 * the things, and the duration the server resolved for this directive
 * (`_resolved_directive_slots` in action_tools.py), so this module reads those
 * slots and says them back in the person's own words.
 *
 * Every string here is owner-facing. It must never leak an identifier, a
 * slot name, or any of the plumbing words the owner copy rules forbid; the
 * unit test asserts that against every branch.
 */

import { isMemoryShare, memoryShareProposal } from "@/lib/agent/memory-share";
import { chatNavigation } from "./chat-navigation";
import { connectPersonCard } from "./connect-person-card";
import {
  CONNECT_CONNECTIONS_LIST_HREF,
  CONNECT_SEARCH_QUERY_PARAM,
  CONNECT_SURFACE_PARAM,
} from "@/lib/navigation/connect-routes";
import { ROUTES } from "@/lib/navigation/routes";

/**
 * How long a request's access lasts, worded one way on every surface: whole
 * days when the hours divide into days ("1 day", "7 days", "30 days"),
 * otherwise hours ("1 hour", "36 hours").
 *
 * This is the same rule the server uses for the labels it writes into Chat
 * history (`duration_label` in consent-protocol/api/routes/one/agent_chat.py),
 * so a card restored from history and a card drawn live say the same words.
 * The ask card, the living card, the Profile form and the owner's sheet all
 * call this; none keeps a second wording ("1 week" beside "7 days" was the
 * mismatch this replaced).
 */
export function requestDurationLabel(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "";
  if (hours % 24 === 0) {
    const days = hours / 24;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/**
 * Human-readable duration in standard units (days + remaining hours, or hours/minutes)
 * so UI surfaces never display raw large hour totals such as "168 hours" or "168h".
 */
export function formatStandardDurationHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "";
  const totalMinutes = Math.round(hours * 60);
  if (totalMinutes < 60) {
    const mins = Math.max(1, totalMinutes);
    return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
  }
  const roundedHours = Math.round(hours);
  if (roundedHours % 24 === 0) {
    const days = roundedHours / 24;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (roundedHours > 24) {
    const days = Math.floor(roundedHours / 24);
    const remHours = roundedHours % 24;
    const dayPart = `${days} ${days === 1 ? "day" : "days"}`;
    const hourPart = `${remHours} ${remHours === 1 ? "hour" : "hours"}`;
    return `${dayPart} ${hourPart}`;
  }
  return `${roundedHours} ${roundedHours === 1 ? "hour" : "hours"}`;
}

export function formatStandardDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return formatStandardDurationHours(seconds / 3600);
}

/**
 * The durations a request can be made for, in the same order the profile page
 * offers them. Profile and inline Chat import this same typed list for their
 * shared review fields; neither maintains a second duration policy.
 */
export const REQUEST_DURATION_OPTIONS = [
  { hours: 24, label: requestDurationLabel(24) },
  { hours: 72, label: requestDurationLabel(72) },
  { hours: 168, label: requestDurationLabel(168) },
  { hours: 720, label: requestDurationLabel(720) },
] as const;

/** The duration a request is made for when nothing else was said. */
export const DEFAULT_REQUEST_DURATION_HOURS = 168;

/**
 * Join a list of labels the way a person would say them: "a", "a and b",
 * "a, b and c". An empty or malformed list reads as "what you asked for" so a
 * sentence built around it still parses.
 */
export function names(labels: unknown): string {
  const list = Array.isArray(labels)
    ? labels.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
  if (!list.length) return "what you asked for";
  if (list.length === 1) return list[0]!;
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function durationHoursFrom(value: unknown): number {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_REQUEST_DURATION_HOURS;
  return Math.round(hours);
}

/**
 * A label sits mid-sentence in the default branch ("One is ready to {label}"),
 * so a leading capital reads as a typo. Only the first letter moves, and only
 * when the next one is lower case, so an acronym keeps its shape.
 */
function midSentence(label: string): string {
  if (label.length < 2) return label;
  const second = label[1]!;
  if (second !== second.toLowerCase()) return label;
  return `${label[0]!.toLowerCase()}${label.slice(1)}`;
}

export type DescribeDirectiveOptions = {
  /**
   * Whether this directive waits for the owner's confirmation before it runs.
   * Only then may the sentence promise that nothing runs first: most gateway
   * actions run directly, and the same sentence lands on the activity panel
   * while they do.
   */
  requiresConfirmation?: boolean;
};

/**
 * The owner-facing sentence for a parked or staged action directive.
 *
 * `slots` are the server-resolved slots that arrived with the directive. The
 * consent branches read them by the names `_resolved_directive_slots` writes;
 * anything else falls to a neutral sentence built from the action's label.
 */
export function describeDirectiveForOwner(
  actionId: string | null | undefined,
  label: string,
  slots: Record<string, unknown> | null | undefined,
  options?: DescribeDirectiveOptions,
): string {
  const resolved = slots && typeof slots === "object" ? slots : {};
  const cleanLabel = label.trim() || "continue";

  switch (actionId) {
    case "consent.request": {
      const who = text(resolved.displayName);
      const what = names(resolved.labels);
      const nothingNamed = what === names([]);
      // The slots resolve on the server after the proposal is looked up, so a
      // start-phase event and a frontend-staged directive carry none of them.
      // Naming a recipient or a duration then would assert what is not known.
      if (!who && nothingNamed) {
        return "Send the information request One set up.";
      }
      const duration = requestDurationLabel(durationHoursFrom(resolved.durationHours));
      // With nothing named the fallback already ends in "for", so a comma
      // keeps the two "for"s from colliding.
      const joiner = nothingNamed ? ", for" : " for";
      return `Ask ${who || "them"} for ${what}${joiner} ${duration}.`;
    }
    case "consent.deny":
      return "Decline this request.";
    case "careers.apply": {
      // The slug is what the handler checks against the careers portal, so it
      // is what the card names; a model-written title could differ from it.
      const slug = text(resolved.slug);
      const role = slug ? `the hussh role "${slug}"` : "this hussh role";
      return `Apply to ${role}. Sends your name, location, resume and links from your memory to hussh careers.`;
    }
    case "consent.revoke": {
      const holder = text(resolved.holderLabel);
      const what = text(resolved.label) || "this information";
      return holder ? `End ${holder}'s access to ${what}.` : `End access to ${what}.`;
    }
    case "consent.cancel_request": {
      const who = text(resolved.displayName);
      return who ? `Withdraw your request to ${who}.` : "Withdraw your request.";
    }
    case "connect.accept_request":
      return `Accept the connection request from ${text(resolved.person) || "this person"}.`;
    case "connect.cancel_request":
      return `Cancel your connection request to ${text(resolved.person) || "this person"}.`;
    case "connect.reject_request":
      return `Decline the connection request from ${text(resolved.person) || "this person"}.`;
    case "connect.remove_connection":
      return `Remove your connection with ${text(resolved.person) || "this person"}.`;
    case "tasks.remove":
      return text(resolved.title) ? `Remove the task "${text(resolved.title)}".` : "Remove this task.";
    case "connect.send_request": {
      const who = text(
        resolved.person ??
          resolved.displayName ??
          resolved.display_name ??
          resolved.recipientName ??
          resolved.recipient_name ??
          resolved.name,
      );
      return who ? `Send a connection request to ${who}.` : "Send the connection request One set up.";
    }
    case "finance.review_portfolio_import":
      return "Open your brokerage statement holdings review in chat before saving anything to your vault.";
    case "finance.commit_portfolio_artifact": {
      const fileName = text(resolved.file_name ?? resolved.fileName);
      return fileName
        ? `Save the reviewed holdings from ${fileName} to your encrypted vault. Nothing saves until you confirm.`
        : "Save the reviewed brokerage statement holdings to your encrypted vault. Nothing saves until you confirm.";
    }
    case "advisor_reviews.create": {
      const advisorName = text(resolved.advisorName ?? resolved.advisor_name) || "this verified advisor";
      const advisorCrd = text(resolved.advisorCrd ?? resolved.advisor_crd);
      const rawKind = text(resolved.actionKind ?? resolved.action_kind);
      const actionPhrase =
        rawKind === "consultation_booking" ? "consultation booking request" : "advisor enquiry";
      const crdPart = advisorCrd ? ` (CRD ${advisorCrd})` : "";
      return `Send your ${actionPhrase} to ${advisorName}${crdPart}. Nothing is shared beyond what you approve, and fees are confirmed in writing before any payment.`;
    }
    default: {
      const ready = `One is ready to ${midSentence(cleanLabel)}.`;
      return options?.requiresConfirmation === true
        ? `${ready} Nothing runs until you confirm.`
        : ready;
    }
  }
}

/** Review and execution must use exactly the same replacement text and file. */
export function coreFileReplacement(slots: Record<string, unknown>) {
  const fileName = slots.fileName ?? slots.file_name;
  const markdown = slots.contentOrPatch ?? slots.content_or_patch;
  if ((fileName !== "soul.md" && fileName !== "identity.md" && fileName !== "style.md") ||
      typeof markdown !== "string" || !markdown.trim()) return null;
  return { fileName, markdown } as const;
}

/** Review and sending must use the same resolved person and message. */
export function directMessageProposal(slots: Record<string, unknown>) {
  if (isMemoryShare(slots)) return null;
  const personRef = slots.recipientPersonRef ?? slots.recipient_person_ref;
  const name = slots.recipientName ?? slots.recipient_name;
  const body = slots.body;
  const clientMessageId = slots.clientMessageId ?? slots.client_message_id;
  if (typeof personRef !== "string" || !personRef.trim() ||
      typeof name !== "string" || !name.trim() ||
      typeof body !== "string" || !body.trim() ||
      typeof clientMessageId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientMessageId)) return null;
  return { personRef: personRef.trim(), name: name.trim(), body: body.trim(), clientMessageId };
}

/** Review preview and execution must read the exact same advisor enquiry fields. */
export function resolveAdvisorReviewCreateFields(slots: Record<string, unknown>) {
  const advisorCrd = text(slots.advisorCrd ?? slots.advisor_crd);
  const messageText = text(slots.message ?? slots.messageText ?? slots.message_text);
  const advisorName =
    text(slots.advisorName ?? slots.advisor_name) ||
    (advisorCrd ? `Advisor CRD ${advisorCrd}` : "this verified advisor");
  const advisorPersonRef = text(slots.advisorPersonRef ?? slots.advisor_person_ref);
  const advisorRiaId = text(
    slots.advisorRiaId ?? slots.advisor_ria_id ?? slots.riaProfileId ?? slots.ria_profile_id,
  );
  const rawKind = text(slots.actionKind ?? slots.action_kind);
  const isBooking = rawKind === "consultation_booking";
  const preferredSlot = text(slots.preferredSlot ?? slots.preferred_slot);
  const outboundMessage =
    messageText && preferredSlot
      ? `${messageText}\n\nPreferred time: ${preferredSlot}`
      : messageText;
  return {
    advisorCrd,
    advisorName,
    advisorPersonRef,
    advisorRiaId,
    isBooking,
    preferredSlot,
    messageText,
    outboundMessage,
  } as const;
}

/** Review preview and execution must read the exact same Connect destination. */
export type ConnectNavigationProposal = {
  actionId: string;
  href: string;
  confirmLabel: string;
  summary: string;
  details: Array<{ label: string; value: string }>;
  resultSummary: string;
};

const CONNECT_NAVIGATION_ACTION_IDS = new Set([
  "route.one_connect",
  "route.connect",
  "connect.open_people",
  "connect.open_connections",
  "connect.explore_network",
  "connect.open_nearby",
  "connect.search_people",
]);

export function resolveConnectNavigationProposal(
  actionId: string,
  slots: Record<string, unknown>,
): ConnectNavigationProposal | null {
  if (!CONNECT_NAVIGATION_ACTION_IDS.has(actionId)) return null;
  const rawQuery = slots.query ?? slots.person ?? slots.searchQuery ?? slots.search_query;
  const query = typeof rawQuery === "string" ? rawQuery.trim().slice(0, 160) : "";

  if (actionId === "connect.open_connections") {
    return {
      actionId,
      href: CONNECT_CONNECTIONS_LIST_HREF,
      confirmLabel: "Open My connections",
      summary: "Open My connections in Connect?",
      details: [],
      resultSummary: "Opened My connections in Connect.",
    };
  }

  if (actionId === "connect.open_people") {
    const params = new URLSearchParams({ [CONNECT_SURFACE_PARAM]: "all" });
    if (query) params.set(CONNECT_SEARCH_QUERY_PARAM, query);
    return {
      actionId,
      href: `${ROUTES.CONNECT}?${params.toString()}`,
      confirmLabel: "Open Find people",
      summary: query ? `Open Find people in Connect for ${query}?` : "Open Find people in Connect?",
      details: query ? [{ label: "Search", value: query }] : [],
      resultSummary: "Opened Find people in Connect.",
    };
  }

  if (actionId === "connect.explore_network") {
    return {
      actionId,
      href: ROUTES.CONNECT,
      confirmLabel: "Explore your network",
      summary: "Open Explore your network in Connect?",
      details: [],
      resultSummary: "Opened Connect.",
    };
  }

  if (actionId === "connect.open_nearby") {
    return {
      actionId,
      href: `${ROUTES.CONNECT}?${new URLSearchParams({ [CONNECT_SURFACE_PARAM]: "all", directory: "nearby" }).toString()}`,
      confirmLabel: "Open advisors near you",
      summary: "Open advisors near you in Connect?",
      details: [],
      resultSummary: "Opened advisors near you in Connect.",
    };
  }

  if (actionId === "connect.search_people") {
    const params = new URLSearchParams({ [CONNECT_SURFACE_PARAM]: "all" });
    if (query) params.set(CONNECT_SEARCH_QUERY_PARAM, query);
    return {
      actionId,
      href: `${ROUTES.CONNECT}?${params.toString()}`,
      confirmLabel: query ? "Search Connect" : "Open Connect",
      summary: query ? `Search Connect for ${query}?` : "Open Connect to search for people?",
      details: query ? [{ label: "Search", value: query }] : [],
      resultSummary: query ? `Opened Connect searching for ${query}.` : "Opened Connect.",
    };
  }

  const href = query
    ? `${ROUTES.CONNECT}?${new URLSearchParams({
        [CONNECT_SURFACE_PARAM]: "all",
        [CONNECT_SEARCH_QUERY_PARAM]: query,
      }).toString()}`
    : ROUTES.CONNECT;
  return {
    actionId,
    href,
    confirmLabel: "Open Connect",
    summary: query ? `Open Connect to search for ${query}?` : "Open Connect?",
    details: query ? [{ label: "Search", value: query }] : [],
    resultSummary: "Opened Connect.",
  };
}

/** Review preview and execution must read the exact same connection request slots. */
export type ConnectSendRequestProposal = {
  person: string;
  userId: string;
  message: string;
  summary: string;
  details: Array<{ label: string; value: string }>;
};

export function resolveConnectSendRequestProposal(
  slots: Record<string, unknown>,
): ConnectSendRequestProposal | null {
  const rawUserId =
    slots.userId ?? slots.user_id ?? slots.addresseeUserId ?? slots.addressee_user_id;
  if (rawUserId !== undefined && rawUserId !== null) {
    if (typeof rawUserId !== "string") return null;
    const trimmedId = rawUserId.trim();
    if (!trimmedId || trimmedId.length > 256 || trimmedId !== rawUserId) return null;
  }
  const userId = typeof rawUserId === "string" ? rawUserId.trim() : "";

  const rawPerson =
    slots.person ??
    slots.displayName ??
    slots.display_name ??
    slots.recipientName ??
    slots.recipient_name ??
    slots.name;
  if (rawPerson !== undefined && rawPerson !== null) {
    if (typeof rawPerson !== "string") return null;
    if (rawPerson.trim().length > 200) return null;
  }
  const person = typeof rawPerson === "string" ? rawPerson.trim() : "";
  if (!person && !userId) return null;

  const rawMessage = slots.message ?? slots.note;
  const message = typeof rawMessage === "string" ? rawMessage.trim().slice(0, 500) : "";

  const details: Array<{ label: string; value: string }> = [];
  if (person) details.push({ label: "Person", value: person });
  if (message) details.push({ label: "Note", value: message });

  return {
    person,
    userId,
    message,
    summary: person
      ? `Send a connection request to ${person}?`
      : "Send this connection request?",
    details,
  };
}

const ABSENT_CONTROL_CLAIM_PATTERN =
  /\b(?:tap|click|press|use|hit|select)\b[^.!?\n]{0,80}\b(?:button|card|control|below|above|confirm|approve|open\s+connect)\b|\b(?:button|card|control)\b[^.!?\n]{0,60}\b(?:below|above|here|shown|added|ready|staged|appears?)\b|\b(?:added|staged|prepared|shown|placed)\b[^.!?\n]{0,60}\b(?:button|card|control)\b/i;

/**
 * When a native action directive fails client verification and no confirmation
 * card is rendered, never leave streamed prose claiming an absent button/card
 * below. Strip any contradictory control-claiming sentence(s) and pair with a
 * clear plain-English fallback.
 */
export function reconcileUnverifiedActionMessage(
  streamedText: string,
  reviewError: string,
  actionLabel?: string | null,
): string {
  const trimmed = streamedText.trim();
  const cleanLabel = text(actionLabel);
  const claimsMissingControl = Boolean(trimmed && ABSENT_CONTROL_CLAIM_PATTERN.test(trimmed));
  if (!claimsMissingControl) {
    return [trimmed, reviewError].filter(Boolean).join("\n\n");
  }

  const keptParagraphs: string[] = [];
  for (const paragraph of trimmed.split(/\n{2,}/)) {
    const sentences = paragraph
      .split(/(?<=[.!?])\s+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const nonClaiming = sentences.filter((sentence) => !ABSENT_CONTROL_CLAIM_PATTERN.test(sentence));
    if (nonClaiming.length > 0) {
      keptParagraphs.push(nonClaiming.join(" "));
    }
  }

  const fallback =
    reviewError.toLowerCase().includes("verify the details")
      ? cleanLabel
        ? `I couldn’t verify the details for ${cleanLabel}, so I didn’t show a button or run it. You can open it directly from the app or try again.`
        : "I couldn’t verify the details for this action, so I didn’t show a button or run it. You can open it directly from the app or try again."
      : reviewError;

  return [...keptParagraphs, fallback].filter(Boolean).join("\n\n");
}

/** Actions one sentence describes completely, for when they need the owner's answer. */
const ONE_LINE_REVIEWS: ReadonlySet<string> = new Set([
  "connect.accept_request", "connect.cancel_request", "connect.reject_request", "connect.remove_connection",
  "consent.deny", "consent.revoke", "consent.cancel_request", "tasks.remove",
]);

/** A label alone cannot authorize a write from a completed native turn. */
export function nativeActionReview(actionId: string, slots: Record<string, unknown>) {
  const connectNavigation = resolveConnectNavigationProposal(actionId, slots);
  if (connectNavigation) {
    return {
      summary: connectNavigation.summary,
      details: connectNavigation.details,
    };
  }
  if (actionId === "people.profile.connect") {
    return { summary: "Send a request to this profile?", details: [] };
  }
  if (actionId === "connect.send_request") {
    if (Array.isArray(slots.people)) {
      const card = connectPersonCard(actionId, slots);
      return card && {
        summary: `Connect with ${card.people.map((person) => person.name).join(", ")}?`,
        details: [],
      };
    }
    const connectRequest = resolveConnectSendRequestProposal(slots);
    if (connectRequest) {
      return {
        summary: connectRequest.summary,
        details: connectRequest.details,
      };
    }
  }
  if (actionId === "messages.send_direct") {
    const share = memoryShareProposal(slots);
    if (share) return { summary: `Choose memories to share with ${share.name}.`, details: [] };
    const message = directMessageProposal(slots);
    if (message) return {
      summary: `Send a message to ${message.name}?`,
      details: [{ label: "Message", value: message.body }],
    };
  }
  if (actionId === "circle_chat.send") {
    const circleId = text(slots.circleId ?? slots.circle_id);
    const circleName = text(slots.circleName ?? slots.circle_name);
    const body = text(slots.body);
    if (circleId && circleName && body) {
      return {
        summary: `Send a message to ${circleName}?`,
        details: [{ label: "Message", value: body }],
      };
    }
  }
  const navigation = chatNavigation(actionId, slots);
  if (navigation?.kind === "new") {
    return {
      summary: navigation.title
        ? "Start a new chat? Its title will be saved after the first reply."
        : "Start a new chat?",
      details: navigation.title ? [{ label: "Title", value: navigation.title }] : [],
    };
  }
  if (navigation?.kind === "switch") {
    return {
      summary: "Open this chat?",
      details: [{ label: "Chat", value: navigation.title || "Untitled chat" }],
    };
  }
  if (actionId === "core_files.apply_edit") {
    const edit = coreFileReplacement(slots);
    if (edit) return {
      summary: `Replace the contents of ${edit.fileName} with this text?`,
      details: [{ label: "New text", value: edit.markdown }],
    };
  }
  if (actionId === "preferences.set_theme") {
    const theme = slots.theme;
    if (theme === "light" || theme === "dark" || theme === "system") {
      return { summary: `Switch to the ${theme} theme?`, details: [] };
    }
  }
  if (actionId === "finance.commit_portfolio_artifact") {
    const artifactId = text(slots.artifact_id ?? slots.artifactId);
    const contentSha256 = text(slots.content_sha256 ?? slots.contentSha256);
    if (!artifactId || !/^[0-9a-f]{64}$/i.test(contentSha256)) {
      return null;
    }
    const fileName = text(slots.file_name ?? slots.fileName);
    const observationDate = text(slots.observation_date ?? slots.observationDate);
    const rawCount = slots.holding_count ?? slots.holdingCount;
    const holdingCount =
      typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount > 0 ? rawCount : null;
    const details: Array<{ label: string; value: string }> = [];
    if (fileName) details.push({ label: "Statement", value: fileName });
    if (holdingCount !== null) {
      details.push({
        label: "Holdings",
        value: `${holdingCount} position${holdingCount === 1 ? "" : "s"}`,
      });
    }
    if (observationDate) details.push({ label: "Statement date", value: observationDate });
    return {
      summary: fileName
        ? `Save the reviewed holdings from ${fileName} to your encrypted vault?`
        : "Save the reviewed statement holdings to your encrypted vault?",
      details,
    };
  }
  if (actionId === "advisor_reviews.create") {
    const resolved = resolveAdvisorReviewCreateFields(slots);
    if (!resolved.advisorCrd || !resolved.messageText) {
      return null;
    }
    const details: Array<{ label: string; value: string }> = [
      { label: "Advisor", value: `${resolved.advisorName} (CRD ${resolved.advisorCrd})` },
      { label: "Request type", value: resolved.isBooking ? "Consultation booking" : "Advisor enquiry" },
    ];
    if (resolved.preferredSlot) {
      details.push({ label: "Preferred time", value: resolved.preferredSlot });
    }
    details.push({ label: "Message", value: resolved.messageText });
    details.push({
      label: "Terms",
      value: "Nothing is shared beyond what you approve; fees are confirmed in writing before any payment.",
    });
    return {
      summary: resolved.isBooking
        ? `Request a consultation with ${resolved.advisorName}?`
        : `Send your enquiry to ${resolved.advisorName}?`,
      details,
    };
  }
  if (ONE_LINE_REVIEWS.has(actionId)) {
    return { summary: describeDirectiveForOwner(actionId, "do this", slots, { requiresConfirmation: true }), details: [] };
  }
  return null;
}
