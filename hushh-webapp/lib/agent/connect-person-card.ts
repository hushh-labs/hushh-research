/**
 * The people on a connection card One shows for someone on Hussh the owner is not
 * connected with. The server decides who appears (`hushh_mcp/one_adk/people_offers.py`);
 * this reads its slots strictly and sends one request for one tapped person.
 *
 * The card holds a sealed `personRef`, never an account id, email or phone number.
 */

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

const FINAL_STATUSES = new Set([404, 409, 410, 422]);

export async function sendConnectCardRequest(
  person: ConnectCardPerson,
  input: { idToken: string | null | undefined; conversationId: string | null },
): Promise<ConnectCardOutcome> {
  const unavailable = "I couldn’t send that request. Try again in a moment.";
  if (!input.idToken || !input.conversationId) return { kind: "failed", message: unavailable, final: false };
  const { ConnectionsService } = await import("@/lib/services/connections-service");
  try {
    await ConnectionsService.sendRequest({
      idToken: input.idToken,
      personRef: person.personRef,
      conversationId: input.conversationId,
    });
    return { kind: "sent" };
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === "number" && FINAL_STATUSES.has(status) && error instanceof Error) {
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

export function connectCardSentText(sent: readonly ConnectCardPerson[]): string {
  const names = sent.map((person) => person.name);
  const last = names.pop();
  return `Connection request sent to ${names.length ? `${names.join(", ")} and ${last}` : last}.`;
}
