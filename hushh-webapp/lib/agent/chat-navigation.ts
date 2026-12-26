// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

type ChatNavigation =
  | { kind: "switch"; id: string; title: string }
  | { kind: "new"; title: string };

function conversationId(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(value) &&
    value !== "." && value !== ".." ? value : null;
}

function chatTitle(value: unknown) {
  if (value == null) return "";
  if (typeof value !== "string" || Array.from(value).length > 160 || /\p{C}/u.test(value)) return null;
  return value.trim();
}

// The same parsed intent drives both the review card and its execution.
// A route, a title or an isMainChat flag never selects a conversation.
export function chatNavigation(actionId: string, slots: Record<string, unknown>): ChatNavigation | null {
  const title = chatTitle(slots.title);
  if (title === null) return null;
  if (actionId === "chat.start_new" && slots.type === "chat.new" &&
      slots.conversationId === undefined && slots.conversation_id === undefined) {
    return { kind: "new", title };
  }
  const id = conversationId(slots.conversationId);
  if (actionId === "chat.switch_conversation" && slots.type === "chat.switch" && id &&
      slots.conversation_id === undefined) return { kind: "switch", id, title };
  return null;
}

export function titleRevision(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
    ? value : undefined;
}

export function chatRenameReceipt(slots: Record<string, unknown>) {
  const id = conversationId(slots.conversationId);
  const title = chatTitle(slots.title);
  if (slots.type !== "chat.renamed" || !id || !title) return null;
  const revision = slots.undoable === true ? titleRevision(slots.titleRevision) : undefined;
  return { id, title, ...(revision ? {revision} : {}) };
}

export async function openReviewedChat(
  navigation: ChatNavigation | null,
  ports: {
    ready: () => boolean;
    newDraft: (title: string) => void;
    select: (id: string) => Promise<void>;
    current: () => string | null;
  },
) {
  if (!navigation || !ports.ready()) {
    return { status: "blocked", resultSummary: "Finish your current work before changing chats." } as const;
  }
  if (navigation.kind === "new") {
    ports.newDraft(navigation.title);
    if (ports.current() === null) return { status: "succeeded", resultSummary: "Started a new draft." } as const;
  } else {
    await ports.select(navigation.id);
    if (ports.current() === navigation.id) return { status: "succeeded", resultSummary: "Opened chat." } as const;
  }
  return { status: "failed", resultSummary: "Could not open the requested chat." } as const;
}

/** Chat changes One may make without a card when the owner's own message asked. */
export const OWNER_REQUESTED_CHAT_ACTIONS: ReadonlySet<string> = new Set([
  "chat.switch_conversation",
  "chat.start_new",
]);

/**
 * A parked navigation or chat change that owes no tap runs once the reply has
 * settled, never mid-stream, so leaving the chat cannot cut the answer short.
 * Inline actions (Memory, theme) keep running at once; they never leave Chat.
 */
export function runsAfterReply(
  event: {
    actionId?: string | null;
    requiresConfirmation?: boolean;
    trustedActivationRequired?: boolean;
    /** Cleared by the server and by its tier here; see directiveApproval. */
    autoRun?: true;
    raw?: { parked?: unknown } | null;
  },
  isNavigation: boolean,
): boolean {
  if (event.raw?.parked !== true || event.requiresConfirmation || event.trustedActivationRequired) return false;
  return isNavigation || event.autoRun === true || OWNER_REQUESTED_CHAT_ACTIONS.has(event.actionId ?? "");
}

/**
 * Leaving a saved chat parks its unsent draft for that chat, so a draft there
 * is safe. An unsaved draft has nowhere to park, and queued messages belong to
 * the chat being left: either one keeps the person where they are.
 */
export function chatChangeReady(state: {
  busy: boolean;
  conversationId: string | null;
  hasDraft: boolean;
  queued: number;
}): boolean {
  if (state.busy || state.queued > 0) return false;
  return !state.hasDraft || state.conversationId !== null;
}
