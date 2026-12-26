/**
 * The people on a connection card One shows for someone on Hussh the owner is not
 * connected with. The server decides who appears (`hushh_mcp/one_adk/people_offers.py`);
 * this reads its slots strictly and sends one request for one tapped person.
 *
 * The card holds a sealed `personRef`, never an account id, email or phone number.
 */

import type { SavedOutcome } from "@/lib/agent/chat-card-ledger";
import type { ConnectorContinuationWirePayload } from "@/lib/connections/connector-adapter-registry";

export type ConnectCardPerson = {
  name: string;
  personRef: string;
  relationship: "none" | "pending_outgoing" | "pending_incoming";
  photoUrl: string | null;
  role: string | null;
  mutualConnections: number;
};

export type ConnectPersonCard = {
  people: ConnectCardPerson[];
  /** A meeting, email or file request is waiting for the answer. */
  resume: boolean;
  /** One also asked something else, so a typed yes may not be about this card. */
  otherQuestion: boolean;
};

const RELATIONSHIPS = new Set(["none", "pending_outgoing", "pending_incoming"]);
const PERSON_REF_RE = /^cp1\.[A-Za-z0-9_-]{40,900}$/;

function text(value: unknown, max: number): string {
  return typeof value === "string" && value.trim().length <= max ? value.trim() : "";
}

function cardPerson(value: unknown): ConnectCardPerson | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const name = text(row.name, 256);
  const personRef = text(row.personRef, 1024);
  const relationship = text(row.relationship, 32);
  if (!name || !PERSON_REF_RE.test(personRef) || !RELATIONSHIPS.has(relationship)) return null;
  const photoUrl = text(row.photoUrl, 1024);
  const mutual = row.mutualConnections;
  return {
    name,
    personRef,
    relationship: relationship as ConnectCardPerson["relationship"],
    photoUrl: photoUrl.startsWith("https://") ? photoUrl : null,
    role: text(row.role, 80) || null,
    mutualConnections: typeof mutual === "number" && Number.isInteger(mutual) && mutual > 0 ? mutual : 0,
  };
}

/** A standing grant cannot supply a missing recipient. Check names, never approval words. */
export function namesConnectRecipients(text: string, slots: Record<string, unknown> | undefined): boolean {
  const words = (value: string) => value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const turn = words(text);
  const card = connectPersonCard("connect.send_request", slots);
  const targets = card?.people.filter(person => person.relationship === "none");
  if (!targets?.length) return false;

  // Each person needs a complete, separate name in this turn. Shared words
  // and overlapping names cannot authorize a second request.
  const used = new Set<number>();
  return targets.every(person => {
    const name = words(person.name);
    if (!name.length) return false;
    const matches = turn.flatMap((_, start) =>
      name.every((part, offset) => turn[start + offset] === part) ? [start] : []);
    if (matches.length !== 1) return false;
    const start = matches[0]!;
    if (name.some((_, offset) => used.has(start + offset))) return false;
    name.forEach((_, offset) => used.add(start + offset));
    return true;
  });
}

/** The card behind a `connect.send_request` review, or null for any other review. */
export function connectPersonCard(
  actionId: string | null | undefined,
  slots: Record<string, unknown> | null | undefined,
): ConnectPersonCard | null {
  if (actionId !== "connect.send_request" || !Array.isArray(slots?.people)) return null;
  const people = slots.people.map(cardPerson);
  // One unreadable person makes the whole card untrustworthy.
  if (!people.length || people.length > 3 || people.some((person) => !person)) return null;
  return {
    people: people as ConnectCardPerson[],
    resume: slots.resume === true,
    otherQuestion: slots.otherQuestion === true,
  };
}

export type ConnectCardOutcome =
  | { kind: "sent" }
  /** `final` means trying the same card again cannot work. */
  | { kind: "failed"; message: string; final: boolean };

/**
 * Where one person on a card stands. The workspace holds the only copy, so a tap, a typed
 * "no" and the card itself always read the same answer.
 */
export type PendingRequestAction = "accept" | "reject" | "cancel" | "connectOnly" | "dismiss";

export type ConnectCardStatus =
  | { kind: "recorded"; outcome: SavedOutcome }
  | { kind: "accepting" | "rejecting" | "cancelling" | "chooseSharing" }
  | { kind: "expired"; message: string }
  | { kind: "accepted" | "rejected" | "cancelled" }
  | { kind: "idle" | "sending" | "sent" | "declined" }
  | Extract<ConnectCardOutcome, { kind: "failed" }>;

/** One card in one chat. The same person on a later card starts again. */
export type ConnectCardId = { conversationId: string | null; proposalId: string };

export type ConnectCardStatuses = Readonly<Record<string, ConnectCardStatus>>;

export const NO_CONNECT_STATUSES: ConnectCardStatuses = Object.freeze({});

/** The chat, chat visit, unlocked vault and owner a review card was made under. */
export type CardOrigin = {
  conversationId: string | null; chatEpoch: number; unlockSession: number; ownerId: string;
};

const IDLE: ConnectCardStatus = { kind: "idle" };

function statusKey(card: ConnectCardId, person: ConnectCardPerson): string {
  return JSON.stringify([card.conversationId, card.proposalId, person.personRef]);
}

export function connectCardStatus(
  statuses: ConnectCardStatuses, card: ConnectCardId, person: ConnectCardPerson,
): ConnectCardStatus {
  return statuses[statusKey(card, person)] ?? IDLE;
}

/** Still the owner's to answer: never asked, or a send that failed and can be tried again. */
export function awaitsConnectAnswer(status: ConnectCardStatus): boolean {
  return status.kind === "idle" || (status.kind === "failed" && !status.final);
}

/**
 * The statuses after these people move to `next`. A send in flight only ends as sent or
 * failed, and nothing changes a request that was sent, so a late "no" can never undo either.
 * Returns the same object when nobody could move.
 */
export function moveConnectCard(
  statuses: ConnectCardStatuses,
  card: ConnectCardId,
  people: readonly ConnectCardPerson[],
  next: ConnectCardStatus,
): ConnectCardStatuses {
  const moved = people.filter((person) => {
    const now = connectCardStatus(statuses, card, person);
    if (person.relationship === "none") {
      if (next.kind === "sent" || next.kind === "failed") return now.kind === "sending";
      return (next.kind === "sending" || next.kind === "declined") && awaitsConnectAnswer(now);
    }
    // Claim the row before any token or network wait. Only its own result can settle it.
    if (next.kind === "expired") {
      return now.kind === "accepting" || now.kind === "rejecting" || now.kind === "cancelling";
    }
    switch (now.kind) {
      case "idle": return person.relationship === "pending_outgoing"
        ? next.kind === "cancelling" : next.kind === "accepting" || next.kind === "rejecting";
      case "chooseSharing": return next.kind === "idle" || next.kind === "accepting";
      case "accepting": return next.kind === "idle" || next.kind === "accepted" || next.kind === "chooseSharing";
      case "rejecting": return next.kind === "idle" || next.kind === "rejected";
      case "cancelling": return next.kind === "idle" || next.kind === "cancelled";
      default: return false;
    }
  });
  if (!moved.length) return statuses;
  return { ...statuses, ...Object.fromEntries(moved.map((person) => [statusKey(card, person), next])) };
}

/** Who on a card is waiting, in flight or answered. `settled` means nothing is left to happen. */
export function connectCardProgress(
  statuses: ConnectCardStatuses, card: ConnectCardId, people: readonly ConnectCardPerson[],
) {
  const open = people.filter((person) => person.relationship === "none");
  const by = (kind: ConnectCardStatus["kind"]) =>
    open.filter((person) => connectCardStatus(statuses, card, person).kind === kind);
  const unanswered = open.filter((person) => awaitsConnectAnswer(connectCardStatus(statuses, card, person)));
  const sending = by("sending");
  const sendsSettled = !unanswered.length && !sending.length;
  const requestsSettled = people.every((person) => {
    if (person.relationship === "none") return true;
    const { kind } = connectCardStatus(statuses, card, person);
    return kind === "recorded" || kind === "declined" || kind === "expired" || kind === "accepted" || kind === "rejected" || kind === "cancelled";
  });
  const declined = open.filter(person => {
    const status = connectCardStatus(statuses, card, person);
    return status.kind === "declined" || (status.kind === "recorded" && status.outcome === "declined");
  });
  return {
    unanswered, sending, sent: by("sent"), declined, sendsSettled,
    settled: people.length > 0 && sendsSettled && requestsSettled,
  };
}

const FINAL_STATUSES = new Set([404, 409, 410, 422]);

export function isFinalConnectCardError(error: unknown): error is Error {
  const status = (error as { status?: unknown } | null)?.status;
  return error instanceof Error && typeof status === "number" && FINAL_STATUSES.has(status);
}

export async function sendConnectCardRequest(
  person: ConnectCardPerson,
  input: { idToken: string | null | undefined; conversationId: string | null },
): Promise<ConnectCardOutcome> {
  const unavailable = "I couldn’t send that request. Try again in a moment.";
  if (!input.idToken || !input.conversationId) return { kind: "failed", message: unavailable, final: false };
  try {
    const { ConnectionsService } = await import("@/lib/services/connections-service");
    const request = await ConnectionsService.sendRequest({
      idToken: input.idToken,
      personRef: person.personRef,
      conversationId: input.conversationId,
    });
    if ((request?.status && request.status !== "pending") ||
        typeof request?.id !== "string" || !request.id.trim()) {
      return { kind: "failed", message: unavailable, final: false };
    }
    return { kind: "sent" };
  } catch (error) {
    if (isFinalConnectCardError(error)) {
      return { kind: "failed", message: error.message, final: true };
    }
    return { kind: "failed", message: unavailable, final: false };
  }
}

/** What the next hidden turn tells the server about a card answered during a task. */
export function connectCardContinuation(
  declined: readonly ConnectCardPerson[],
): ConnectorContinuationWirePayload {
  return {
    provider: "connections",
    hidden: true,
    ...(declined.length ? { declined: declined.map((person) => person.personRef) } : {}),
  };
}

export function connectCardSentText(sent: readonly Pick<ConnectCardPerson, "name">[]): string {
  const names = sent.map((person) => person.name);
  const last = names.pop();
  return `Connection request sent to ${names.length ? `${names.join(", ")} and ${last}` : last}.`;
}

/** History displays its own receipts. A restored decision is never a new send. */
export function restoreRecipient(
  statuses: ConnectCardStatuses, card: ConnectCardId, person: ConnectCardPerson, outcome: SavedOutcome,
): ConnectCardStatuses {
  return { ...statuses, [statusKey(card, person)]: { kind: "recorded", outcome } };
}
