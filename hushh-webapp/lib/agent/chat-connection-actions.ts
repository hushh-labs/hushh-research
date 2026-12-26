// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { isFinalConnectCardError } from "@/lib/agent/connect-person-card";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { connectPersonName } from "@/lib/connections/person-label";
import { ConnectionsService } from "@/lib/services/connections-service";

/**
 * Answers to a connection that Chat carries out itself, without opening Connect. The person is
 * found by name in the owner's own requests and connections. An id in the proposal is never
 * used, and two people with the same name are never guessed between.
 */
const ACTIONS = {
  "connect.cancel_request": { missing: "You have no request waiting with", done: "Cancelled your connection request to" },
  "connect.reject_request": { missing: "There is no request waiting from", done: "Declined the connection request from" },
  "connect.accept_request": { missing: "There is no request waiting from", done: "You are now connected with" },
  "connect.remove_connection": { missing: "You are not connected with", done: "Removed your connection with" },
} as const;

type ChatConnectionAction = keyof typeof ACTIONS;

export function isChatConnectionAction(actionId: string | null | undefined): actionId is ChatConnectionAction {
  return Boolean(actionId && Object.hasOwn(ACTIONS, actionId));
}

const folded = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

/** Everyone with exactly this name, or everyone whose first name it is. */
function named<T extends { name: string }>(rows: readonly T[], wanted: string): T[] {
  const exact = rows.filter((row) => folded(row.name) === wanted);
  return exact.length ? exact : rows.filter((row) => folded(row.name).split(" ")[0] === wanted);
}

export type ConnectionChoice = {
  label: string;
  choose: () => Promise<string>;
};
type Row = { id: string; name: string; asksForInformation: boolean };

async function candidates(
  actionId: ChatConnectionAction, idToken: string, person: string, owner: string,
  transport: { chat?: string; signal: AbortSignal },
): Promise<{ rows: Row[]; complete: boolean }> {
  if (actionId === "connect.remove_connection") {
    const page = await ConnectionsService.listConnectionsPage({ idToken, query: person, limit: 50 });
    return {
      rows: page.items.map((item) => ({ id: item.connectionId, name: connectPersonName(item), asksForInformation: false })),
      complete: !page.hasMore,
    };
  }
  const items = await ConnectionsService.listRequests({
    ...transport, idToken, direction: actionId === "connect.cancel_request" ? "outgoing" : "incoming",
  });
  return {
    rows: items.filter((item) => item.status === "pending" && item.id &&
      (actionId === "connect.cancel_request" ? item.requesterUserId : item.addresseeUserId) === owner).map((item) => ({
      id: item.id,
      name: connectPersonName({ displayName: item.counterpartDisplayName }),
      asksForInformation: Boolean(item.scopes?.length),
    })),
    complete: true,
  };
}

export async function runChatConnectionAction(input: {
  actionId: ChatConnectionAction;
  slots: Record<string, unknown> | null | undefined;
  ownerId: string;
  conversationId?: string | null;
  personRef?: string;
  connectOnly?: boolean;
  offerChoices?: (choices: ConnectionChoice[]) => void;
  idToken: string | null | undefined;
  /** Checked just before the change, so a switched chat or account stops it. */
  isCurrent: () => boolean;
}): Promise<{ status: "succeeded" | "failed"; summary: string; needsConnectOnly?: boolean; expired?: boolean }> {
  const { actionId, ownerId, idToken } = input;
  const failed = (summary: string) => ({ status: "failed" as const, summary });
  const expired = () => ({ ...failed("Ask again to refresh this request."), expired: true });
  const person = typeof input.slots?.person === "string" ? input.slots.person.trim().slice(0, 200) : "";
  if (!person) return failed("Tell me who you mean.");
  if (!idToken) return failed("Sign in again to do that.");
  const copy = ACTIONS[actionId];
  try {
    const chat = input.conversationId ? Array.from(new Uint8Array(await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode("one-chat\x1f" + input.conversationId),
    )), (byte) => byte.toString(16).padStart(2, "0")).join("") : undefined;
    const transport = { chat, signal: AbortSignal.timeout(8000) };
    let matches: Row[];
    if (input.personRef) {
      if (!input.conversationId) return failed("This chat changed.");
      const row = await ConnectionsService.pendingCard({
        idToken, personRef: input.personRef, conversationId: input.conversationId, signal: transport.signal,
      });
      if (!row.id || typeof row.scopes !== "boolean" || row.incoming !== (actionId !== "connect.cancel_request") ||
          actionId === "connect.remove_connection") return expired();
      matches = [{ id: row.id, name: person, asksForInformation: row.scopes }];
    } else {
      const { rows, complete } = await candidates(actionId, idToken, person, ownerId, transport);
      if (!complete) return failed("Please give the full name.");
      matches = named(rows, folded(person));
    }
    if (!input.isCurrent()) return failed("This chat changed.");
    const [first] = matches;
    if (!first) return failed(copy.missing + " " + person + ".");
    const acceptOnly = (match: Row) => actionId === "connect.accept_request" && match.asksForInformation;
    let used = false;
    const apply = async (match: Row, choice = false) => {
      if (used || !input.isCurrent()) return failed("This request changed.");
      used = true;
      const args = { idToken, requestId: match.id, chat, signal: choice ? AbortSignal.timeout(8000) : transport.signal };
      if (actionId === "connect.cancel_request") await ConnectionsService.cancel(args);
      else if (actionId === "connect.reject_request") await ConnectionsService.reject(args);
      else if (actionId === "connect.accept_request") await ConnectionsService.accept({
        ...args, ...(acceptOnly(match) || input.connectOnly ? { selectedRequestedScopeHandles: [], selectedOfferedScopeHandles: [] } : {}),
      });
      else {
        const { removed } = await ConnectionsService.removeConnection({ idToken, connectionId: match.id });
        if (removed < 1) return failed("I couldn’t remove this connection.");
      }
      if (actionId === "connect.accept_request" || actionId === "connect.remove_connection") {
        CacheSyncService.onConnectionGraphMutated(ownerId);
      } else CacheSyncService.onConnectionCapabilityMutated(ownerId);
      return { status: "succeeded" as const, summary: copy.done + " " + match.name + "." };
    };
    // A sealed card has exactly one recipient. Ask on that row, then recheck
    // the live request with a fresh token instead of retaining a choice callback.
    if (input.personRef && acceptOnly(first) && !input.connectOnly) {
      return { ...failed("Connect without sharing information?"), needsConnectOnly: true };
    }
    if (matches.length === 1 && (!acceptOnly(first) || input.connectOnly)) return await apply(first);
    if (!input.offerChoices || matches.length > 8) return failed("Please give the full name.");
    if (new Set(matches.map((match) => folded(match.name))).size !== matches.length) {
      return failed("These names match. Review the requests in Connect.");
    }
    const verb = {
      "connect.cancel_request": "Cancel request to", "connect.reject_request": "Decline request from",
      "connect.accept_request": "Accept request from", "connect.remove_connection": "Remove",
    }[actionId];
    input.offerChoices(matches.map((match) => ({
      label: acceptOnly(match) ? "Connect only with " + match.name : verb + " " + match.name,
      choose: async () => (await apply(match, true)).summary,
    })));
    return failed(matches.length > 1 ? "Which person?" : "Connect without sharing information?");
  } catch (error) {
    if (input.personRef && isFinalConnectCardError(error)) return expired();
    return failed("I couldn’t verify that request. Please try again.");
  }
}
