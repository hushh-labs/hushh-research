"use client";

import type { CalendarInvitationHandoff, CalendarAttendanceHandoff } from "@/lib/calendar/calendar-invitation-handoff";
import type { CalendarSlotHandoff } from "@/lib/calendar/calendar-slot-handoff";
import { create } from "zustand";
import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from "react";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { clearActiveAgentTurnSession } from "@/lib/agent/active-agent-turn-session";
import * as inAppChatSelection from "@/lib/agent/in-app-chat-selection";
import type { PendingTextAttachment } from "@/lib/agent/large-text-attachment";
import type { SpecialistDirectiveEvent } from "@/lib/services/agent-chat-client";
import type { GmailInformationRequestWorkflow } from "@/lib/services/gmail-information-requests-service";

export type OneConversationMirrorEvent = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  source: "location_command" | "agent_chat";
  turnId?: string | null;
  actionId?: string | null;
  resultSummary?: string | null;
  createdAtMs: number;
};

export type AgentChatHandoffReason =
  | "user_requested"
  | "action_requires_chat"
  | "sensitive_action"
  | "long_running"
  | "manual_only"
  | "delegated_action"
  | "pkm_memory_candidate";

export type GmailInformationRequestHandoff = Pick<
  GmailInformationRequestWorkflow,
  | "workflow_id"
  | "requested_field_labels"
  | "candidate_scopes"
  | "attachment_review_required"
>;

/**
 * A Mail compose or reply opened from the Mail Overview. Metadata only: no
 * message body and no Gmail id travel here. A reply carries the envelope the
 * server derived from the exact original and its short-lived source
 * reference; the existing reviewed card re-derives recipient and thread from
 * that reference on every prepare and send, so only the body is the person's.
 */
export type MailComposeHandoff = {
  /** The signed-in owner. A draft for one owner's mailbox never opens for another. */
  ownerId: string;
  /** The Google account the screen was showing. */
  accountKey: string;
  accountEmail: string | null;
  /** The connected Google account's id, so a renewed reply can only come from it. */
  expectedAccount: string | null;
  intent: "compose" | "reply";
  reply?: {
    to: string;
    subject: string;
    sourceMailRef: string;
    recipientLabel: string | null;
    /**
     * The stable, owner- and account-bound id of the exact original email. It
     * renews the short-lived reference without ever naming a Gmail message.
     */
    sourceId: string;
    expiresInSeconds: number;
    /** When the reference was issued, on this device's clock. */
    issuedAtMs: number;
    /**
     * An optional starting text the server verified against the thread. It is only
     * a first draft: the person edits it, and nothing sends without their Send.
     */
    body?: string | null;
  };
};

export type AgentChatHandoff = {
  id: string;
  reason: AgentChatHandoffReason;
  transcript?: string | null;
  calendarSlot?: CalendarSlotHandoff;
  calendarInvitation?: CalendarInvitationHandoff;
  calendarAttendance?: CalendarAttendanceHandoff;
  calendarRequest?: { ownerId: string; request: string; timeZone?: string; meeting?: { calendar_id: string; event_id: string; expected_account_email: string } };
  /** A user-initiated Gmail draft request. It never authorizes delivery. */
  emailDraftInstruction?: string | null;
  /** Opens the existing reviewed draft card directly; it never authorizes delivery. */
  mailCompose?: MailComposeHandoff | null;
  /**
   * An active personal-Gmail KYC workflow that must retain its original
   * reply context. This is metadata only; private PKM values and Gmail bodies
   * never travel in the handoff.
   */
  gmailInformationRequest?: GmailInformationRequestHandoff | null;
  assistantText?: string | null;
  actionId?: string | null;
  resultSummary?: string | null;
  specialistDirective?: SpecialistDirectiveEvent | null;
  createdAtMs: number;
};

export type OneEntryWelcomeMarker = {
  userId: string;
  kind: "post_setup";
};

type OneConversationSessionState = {
  sessionId: string;
  events: OneConversationMirrorEvent[];
  pendingHandoff: AgentChatHandoff | null;
  pendingEntryWelcome: OneEntryWelcomeMarker | null;
  /** Active and parked drafts stay in this unlocked process only. */
  composerDraft: OneComposerDraft | null;
  parkedDrafts: readonly OneComposerDraft[];
  ensureComposerDraft: (ownerId: string, conversationId?: string | null) => void;
  startNewComposerDraft: (ownerId: string, main?: boolean) => void;
  bindPinnedMainComposer: (ownerId: string, context: string, targetId: string, mainId: string | null) => void;
  assignComposerConversation: (ownerId: string, context: string, conversationId: string) => void;
  forgetComposerDraft: (ownerId: string, conversationId: string) => void;
  updateComposerDraft: (ownerId: string, context: string, update: (draft: OneComposerDraft) => OneComposerDraft) => void;
  clearComposerDraft: () => void;
  appendMirrorEvent: (event: Omit<OneConversationMirrorEvent, "id" | "createdAtMs"> & {
    id?: string;
    createdAtMs?: number;
  }) => void;
  createHandoff: (handoff: Omit<AgentChatHandoff, "id" | "createdAtMs"> & {
    id?: string;
    createdAtMs?: number;
  }) => AgentChatHandoff;
  consumeHandoff: (id: string) => void;
  queueEntryWelcome: (userId: string) => void;
  consumeEntryWelcome: (userId: string) => void;
  clearSession: () => void;
};

function createId(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `${prefix}_${random}`;
}

function createSessionId(): string {
  return createId("one_conv");
}

type OneComposerDraft = {
  /** An explicit New chat must not fall back to pinned Main when Chat remounts. */
  explicitNew?: boolean;
  pendingSlot?: { selection: CalendarSlotHandoff; epoch: number } | "expired" | null;
  conversationId: string | null;
  ownerId: string;
  context: string;
  input: string;
  attachment: PendingTextAttachment | null;
  expanded: boolean;
};
function emptyComposerDraft(ownerId: string, conversationId: string | null = null): OneComposerDraft {
  return { ownerId, conversationId, context: createId("composer"), input: "", attachment: null, expanded: false };
}

// Only inactive, saved conversations are parked. Bound both count and text
// (including pasted documents), without copying or serializing draft contents.
const MAX_PARKED_DRAFTS = 12;
const MAX_PARKED_CHARS = 1_000_000;

function selectComposer(state: OneConversationSessionState, ownerId: string, conversationId: string | null) {
  const active = state.composerDraft;
  const previous = active?.ownerId === ownerId ? state.parkedDrafts : [];
  const restored = previous.find(draft => draft.conversationId === conversationId);
  const parkedDrafts = previous.filter(draft => draft !== restored);
  if (active?.ownerId === ownerId && active.conversationId && (active.input || active.attachment)) {
    parkedDrafts.unshift(active);
  }
  let remaining = MAX_PARKED_CHARS;
  const retained = parkedDrafts.filter(draft => {
    const selection = draft.pendingSlot && draft.pendingSlot !== "expired" ? draft.pendingSlot.selection : null;
    const slotChars = selection ? Object.values(selection).reduce<number>(
      (total, value) => total + (typeof value === "string" ? value.length : 0), 0,
    ) : 0;
    const size = draft.input.length + (draft.attachment?.text.length ?? 0) + slotChars;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  }).slice(0, MAX_PARKED_DRAFTS);
  // The old editor must stay retired even on A -> B -> A.
  const composerDraft = restored ? { ...restored, context: createId("composer") }
    : emptyComposerDraft(ownerId, conversationId);
  return { composerDraft, parkedDrafts: retained };
}

export const useOneConversationSession = create<OneConversationSessionState>((set, get) => ({
  sessionId: createSessionId(),
  events: [],
  pendingHandoff: null,
  pendingEntryWelcome: null,
  composerDraft: null,
  parkedDrafts: [],
  ensureComposerDraft: (ownerId, conversationId = null) => {
    const state = get();
    if (!ownerId || (state.composerDraft?.ownerId === ownerId &&
      state.composerDraft.conversationId === conversationId)) return;
    set(selectComposer(state, ownerId, conversationId));
  },
  startNewComposerDraft: (ownerId, main = false) => {
    const state = get();
    if (state.composerDraft?.ownerId !== ownerId) return;
    const next = selectComposer(state, ownerId, null);
    next.composerDraft.explicitNew = !main;
    set(next);
  },
  bindPinnedMainComposer: (ownerId, context, targetId, mainId) => {
    // Passive history can identify a provisional Main editor, never redirect New or a selection.
    if (targetId !== mainId || get().composerDraft?.explicitNew) return;
    const selected = inAppChatSelection.selectedInAppChat(ownerId);
    if (selected && selected !== targetId) return;
    get().assignComposerConversation(ownerId, context, targetId);
  },
  assignComposerConversation: (ownerId, context, conversationId) => {
    const { composerDraft, parkedDrafts } = get();
    if (!conversationId || composerDraft?.ownerId !== ownerId ||
        composerDraft.context !== context || composerDraft.conversationId !== null) return;
    // Keep edits made while this editor was waiting for its stable ID.
    if (parkedDrafts.some(draft => draft.conversationId === conversationId)) return;
    set({ composerDraft: { ...composerDraft, conversationId, explicitNew: false } });
  },
  forgetComposerDraft: (ownerId, conversationId) => {
    const { composerDraft, parkedDrafts } = get();
    if (composerDraft?.ownerId !== ownerId) return;
    set({
      composerDraft: composerDraft.conversationId === conversationId
        ? emptyComposerDraft(ownerId, conversationId) : composerDraft,
      parkedDrafts: parkedDrafts.filter(draft => draft.conversationId !== conversationId),
    });
  },
  updateComposerDraft: (ownerId, context, update) => {
    const draft = get().composerDraft;
    if (!draft || draft.ownerId !== ownerId || draft.context !== context) return;
    set({ composerDraft: { ...update(draft), ownerId, context, conversationId: draft.conversationId } });
  },
  clearComposerDraft: () => set({ composerDraft: null, parkedDrafts: [] }),
  appendMirrorEvent: (event) => {
    const text = event.text.trim();
    if (!text) return;
    set((state) => ({
      events: [
        ...state.events,
        {
          ...event,
          text,
          id: event.id ?? createId("mirror"),
          createdAtMs: event.createdAtMs ?? Date.now(),
        },
      ].slice(-40),
    }));
  },
  createHandoff: (handoff) => {
    const next: AgentChatHandoff = {
      ...handoff,
      id: handoff.id ?? createId("handoff"),
      createdAtMs: handoff.createdAtMs ?? Date.now(),
    };
    set({ pendingHandoff: next });
    return next;
  },
  consumeHandoff: (id) => {
    if (get().pendingHandoff?.id !== id) return;
    set({ pendingHandoff: null });
  },
  queueEntryWelcome: (userId) => {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) return;
    set({
      pendingEntryWelcome: { userId: normalizedUserId, kind: "post_setup" },
    });
  },
  consumeEntryWelcome: (userId) => {
    if (get().pendingEntryWelcome?.userId !== userId) return;
    set({ pendingEntryWelcome: null });
  },
  clearSession: () => {
    clearActiveAgentTurnSession(undefined, { reason: "conversation_session_cleared" });
    if (typeof inAppChatSelection.clearInAppChatSelection === "function") {
      inAppChatSelection.clearInAppChatSelection();
    }
    set({
      sessionId: createSessionId(),
      events: [],
      pendingHandoff: null,
      pendingEntryWelcome: null,
      composerDraft: null,
      parkedDrafts: [],
    });
  },
}));

// Forget private availability even while the chat route is unmounted. Keep
// only a reminder that the attendee draft needs a fresh time selection.
let stopWatchingSlots: (() => void) | undefined;
function watchSlotEpoch() {
  stopWatchingSlots ??= subscribeVaultSessionEpoch(() => {
    stopWatchingSlots?.();
    stopWatchingSlots = undefined;
    const expire = (draft: OneComposerDraft): OneComposerDraft =>
      draft.pendingSlot ? { ...draft, pendingSlot: "expired" } : draft;
    useOneConversationSession.setState(state => ({
      composerDraft: state.composerDraft && expire(state.composerDraft),
      parkedDrafts: state.parkedDrafts.map(expire),
    }));
  });
}

export function hasRetainedNewChat(ownerId: string): boolean {
  const draft = useOneConversationSession.getState().composerDraft;
  return draft?.ownerId === ownerId && draft.conversationId === null && draft.explicitNew === true;
}

/** Route remounts use the existing session authority, not a mirrored draft.
 * Embedded and pre-vault intro chats remain local. A withdrawn owner reads no
 * retained contents; local intro editing never admits a native private editor. */
export function useOneComposerDraft(
  canonical: boolean, unlockedOwnerId: string | null, conversationId: string | null = null,
) {
  const retained = useOneConversationSession(state => state.composerDraft);
  const [local, setLocal] = useState(() => emptyComposerDraft("embedded"));
  const owned = canonical && retained?.ownerId === unlockedOwnerId && retained.conversationId === conversationId ? retained : null;
  useLayoutEffect(() => {
    if (!canonical) {
      setLocal(previous => previous.pendingSlot ? { ...previous, pendingSlot: null } : previous);
      return;
    }
    setLocal(emptyComposerDraft("embedded"));
    const session = useOneConversationSession.getState();
    if (unlockedOwnerId) session.ensureComposerDraft(unlockedOwnerId, conversationId);
    else session.clearComposerDraft();
    // Route unmount does not retire the authenticated vault session.
  }, [canonical, unlockedOwnerId, conversationId]);
  const retainsOwnerDraft = canonical && !!unlockedOwnerId;
  const context = retainsOwnerDraft ? owned?.context : local.context;
  // Pickers and previews can finish after their original editor has retired.
  // A remount can reuse its text context, but never a pending media callback.
  const mountedContext = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    mountedContext.current = context;
    return () => { mountedContext.current = undefined; };
  }, [context]);
  const isCurrentEditor = useCallback((epoch: number) => {
    if (!context || mountedContext.current !== context || !isVaultSessionEpochCurrent(epoch)) return false;
    if (!canonical) return true;
    const active = useOneConversationSession.getState().composerDraft;
    return !!unlockedOwnerId && active?.ownerId === unlockedOwnerId && active.context === context;
  }, [canonical, context, unlockedOwnerId]);
  const change = useCallback(<K extends "input" | "attachment" | "expanded" | "pendingSlot">(key: K, value: SetStateAction<OneComposerDraft[K]>) => {
    const update = (draft: OneComposerDraft): OneComposerDraft => ({ ...draft,
      [key]: typeof value === "function" ? (value as (previous: OneComposerDraft[K]) => OneComposerDraft[K])(draft[key]) : value });
    if (!canonical || !unlockedOwnerId) {
      setLocal(previous => previous.context === context ? update(previous) : previous);
      return;
    }
    if (unlockedOwnerId && context) useOneConversationSession.getState().updateComposerDraft(unlockedOwnerId, context, update);
  }, [canonical, unlockedOwnerId, context]);
  const setInput = useCallback((value: SetStateAction<string>) => change("input", value), [change]);
  const setAttachment = useCallback((value: SetStateAction<PendingTextAttachment | null>) => change("attachment", value), [change]);
  const setExpanded = useCallback((value: SetStateAction<boolean>) => change("expanded", value), [change]);
  const setPendingSlot = useCallback((selection: CalendarSlotHandoff | null) => {
    if (selection && selection.ownerId !== unlockedOwnerId) return;
    if (canonical && selection) watchSlotEpoch();
    change("pendingSlot", selection ? { selection, epoch: snapshotVaultSessionEpoch() } : null);
  }, [canonical, change, unlockedOwnerId]);
  const draft = retainsOwnerDraft ? owned : local;
  return { ready: !canonical || !!owned, context, isCurrentEditor, pendingSlot: draft?.pendingSlot, setPendingSlot, input: draft?.input ?? "", setInput,
    attachment: draft?.attachment ?? null, setAttachment, expanded: draft?.expanded ?? false, setExpanded };
}
