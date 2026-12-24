// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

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

type Row = { id: string; name: string; asksForInformation: boolean };

async function candidates(actionId: ChatConnectionAction, idToken: string, person: string): Promise<{ rows: Row[]; complete: boolean }> {
  if (actionId === "connect.remove_connection") {
    const page = await ConnectionsService.listConnectionsPage({ idToken, query: person, limit: 50 });
    return {
      rows: page.items.map((item) => ({ id: item.connectionId, name: connectPersonName(item), asksForInformation: false })),
      complete: !page.hasMore,
    };
  }
  const items = await ConnectionsService.listRequests({
    idToken, direction: actionId === "connect.cancel_request" ? "outgoing" : "incoming",
  });
  return {
    rows: items.filter((item) => item.status === "pending").map((item) => ({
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
  idToken: string | null | undefined;
  /** Checked just before the change, so a switched chat or account stops it. */
  isCurrent: () => boolean;
}): Promise<{ status: "succeeded" | "failed"; summary: string }> {
  const { actionId, ownerId, idToken } = input;
  const failed = (summary: string) => ({ status: "failed" as const, summary });
  const person = typeof input.slots?.person === "string" ? input.slots.person.trim().slice(0, 200) : "";
  if (!person) return failed("Tell me who you mean.");
  if (!idToken) return failed("Sign in again to do that.");
  const copy = ACTIONS[actionId];
  try {
    const { rows, complete } = await candidates(actionId, idToken, person);
    const matches = named(rows, folded(person));
    if (matches.length > 1 || (matches.length === 1 && !complete)) {
      return failed(`More than one person matches ${person}. Open Connect to choose the right one.`);
    }
    const [match] = matches;
    if (!match) return failed(`${copy.missing} ${person}.`);
    // A request that also asks for information has choices only its own screen can show.
    if (actionId === "connect.accept_request" && match.asksForInformation) {
      return failed(`${match.name} also asked for information. Open Connect to choose what to share.`);
    }
    if (!input.isCurrent()) return failed("This chat changed, so I didn\u2019t do that.");
    if (actionId === "connect.cancel_request") await ConnectionsService.cancel({ idToken, requestId: match.id });
    else if (actionId === "connect.reject_request") await ConnectionsService.reject({ idToken, requestId: match.id });
    else if (actionId === "connect.accept_request") await ConnectionsService.accept({ idToken, requestId: match.id });
    else {
      const { removed } = await ConnectionsService.removeConnection({ idToken, connectionId: match.id });
      if (removed < 1) return failed(`I couldn\u2019t remove your connection with ${match.name}.`);
    }
    if (actionId === "connect.accept_request" || actionId === "connect.remove_connection") {
      CacheSyncService.onConnectionGraphMutated(ownerId);
    } else CacheSyncService.onConnectionCapabilityMutated(ownerId);
    return { status: "succeeded", summary: `${copy.done} ${match.name}.` };
  } catch {
    return failed("I couldn\u2019t do that. Try again in a moment.");
  }
}
