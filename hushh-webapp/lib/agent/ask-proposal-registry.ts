// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { createContext } from "react";

/**
 * The information requests on screen, for Chat's one approval router. A card never listens
 * for a typed yes itself: with two cards open, whichever listened first would have answered.
 */
export type OpenAskProposal = {
  conversationId: string | null;
  /** The reply this card belongs to. */
  messageId: string;
  personName: string;
  /** The words on its button. */
  label: string;
  /** Checked, complete and not already sending. */
  ready: boolean;
  sending: boolean;
  /** It costs coins, so only a tap sends it. */
  paid: boolean;
  submit: () => void;
  /** Takes the card away unsent. */
  dismiss: () => void;
};

export type AskProposalRegistry = {
  ownerId: string | null;
  conversationId: string | null;
  open: Map<symbol, OpenAskProposal>;
  /** When each request arrived in this session, by the reply it belongs to. */
  arrivedAtMs: Map<string, number>;
  /** Requests the owner turned down in words. They stay away for this session. */
  dismissed: Set<string>;
  /** True once, for a request that arrived in this session and that "Always allow" covers. */
  claimStanding: (messageId: string) => boolean;
  /** Places the preference control on the proposal that owns the send. */
  onStandingSend: (messageId: string) => void;
};

export const AskProposalRegistryContext = createContext<AskProposalRegistry | null>(null);
export const AskProposalMessageContext = createContext<string | null>(null);

/** Cards in this chat that belong to its latest reply. An older card needs a tap. */
export function openAskProposals(
  registry: AskProposalRegistry, latestReplyId: string | null | undefined,
): OpenAskProposal[] {
  return [...registry.open.values()].filter((card) =>
    card.conversationId === registry.conversationId && card.messageId === latestReplyId);
}
