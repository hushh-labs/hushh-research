// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { memoryShareProposal, type ShareSelection } from "@/lib/agent/memory-share";
import type { AgentActionRuntimeResult } from "@/lib/agent/agent-action-runtime";
import { directMessageProposal } from "@/lib/agent/action-directive-summary";
import { connectPersonCard, type CardOrigin, type ConnectCardPerson } from "@/lib/agent/connect-person-card";
import { cardRecipient } from "@/lib/agent/waiting-card";
import type { AgentChatToolEvent } from "@/lib/services/agent-chat-client";

/**
 * The app actions waiting on the owner. A reply can prepare several, so each one is found and
 * settled by its own identity, and finishing one never reaches another.
 */
export type PendingAppCard = {
  anchorMessageId?: string;
  event: AgentChatToolEvent;
  details?: { label: string; value: string }[];
  cancel?: () => Promise<void>;
  execute: (selection?: ShareSelection) => Promise<AgentActionRuntimeResult>;
  /** Where the card was made. Its answers belong there, whatever is on screen by then. */
  origin: CardOrigin;
  /** Only these rows are in flight. Keep the directive intact for stable receipt positions. */
  finishing?: ConnectCardPerson[];
  /** The reply prepared other cards too, so what happens to this one is said by name. */
  oneOfSeveral?: boolean;
  /** The turn and time it appeared, so a much later yes is not read as an answer to it. */
  turn: number;
  stagedAtMs: number;
};

type Prepared = Pick<AgentChatToolEvent, "actionId" | "slots">;

const CONNECT = "connect.send_request";
/** New for every proposal, so they never tell two proposals apart. */
const PROPOSAL_IDS = new Set(["proposalId", "proposal_id", "clientMessageId", "client_message_id"]);

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** Who or what an action is for. A later card for the same one is a correction of it. */
function target({ actionId, slots }: Prepared): string {
  if (actionId === CONNECT) return CONNECT;
  const to = ["recipientPersonRef", "recipient_person_ref", "circleId", "circle_id"].map(key => text(slots?.[key]));
  return JSON.stringify([actionId, to.find(Boolean) ?? ""]);
}

function sameWords(value: Prepared): string {
  const slots = Object.entries(value.slots ?? {}).filter(([key]) => !PROPOSAL_IDS.has(key));
  return JSON.stringify([value.actionId, slots.sort(([a], [b]) => a < b ? -1 : 1)]);
}

/** What one reply prepared: an action prepared twice is one card, and the newest one stands. */
export function preparedOnce<Event extends Prepared>(events: readonly Event[]): Event[] {
  return events.filter((event, index) =>
    !events.slice(index + 1).some(later => sameWords(later) === sameWords(event)));
}

/**
 * The earlier cards that stay beside what a newer reply prepared. When every new card corrects
 * one of them, only the corrected ones go. Anything else means the owner moved on, and an old
 * button must never reach someone they have since left out.
 */
export function cardsKeptBeside<Card extends { event: Prepared }>(
  held: readonly Card[], prepared: readonly Prepared[],
): Card[] {
  if (!prepared.length) return [...held];
  const matches = (event: Prepared) => held.filter(card => target(card.event) === target(event));
  if (!prepared.every(event => matches(event).length)) return [];
  // Two cards for one person: nothing says which one was corrected, so the owner decides.
  const corrected = new Set(prepared.map(matches).filter(found => found.length === 1).flat());
  return held.filter(card => !corrected.has(card));
}

/**
 * Whether a card can come back live after a reload. Only when doing it twice changes nothing:
 * the same person is asked once, and a message sent again under its own id is the same message.
 */
export function restorableAppCard(actionId: string, slots: Record<string, unknown>): boolean {
  return Boolean(connectPersonCard(actionId, slots) ||
    (actionId === "messages.send_direct" && (directMessageProposal(slots) || memoryShareProposal(slots))));
}

/** What the chat says once the owner cancels a card. */
export function cancelledText({ event, oneOfSeveral }: Pick<PendingAppCard, "event" | "oneOfSeveral">): string {
  if (!oneOfSeveral) {
    return event.actionId === "circle_chat.send" ? "Cancelled. No message was sent." : "Cancelled.";
  }
  const name = messageRecipient(event);
  return name ? `Cancelled the message to ${name}.` : `Cancelled: ${event.label}.`;
}

/** What the chat says when a confirmed card did not go through. */
export function notCompletedText({ event, oneOfSeveral }: Pick<PendingAppCard, "event" | "oneOfSeveral">): string {
  const name = oneOfSeveral ? messageRecipient(event) : "";
  return name ? `I couldn’t send the message to ${name}.` : "I couldn’t complete the confirmed action.";
}

function messageRecipient({ actionId, slots }: Prepared): string {
  return actionId === "messages.send_direct" || actionId === "circle_chat.send" ? cardRecipient(slots) : "";
}
