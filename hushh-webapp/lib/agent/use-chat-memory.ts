"use client";

import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  createChatMemoryRuntime,
  EXPLICIT_MEMORY_DELETE_CUE_RE,
  hasImmediateMemoryMutationCue,
  type ChatMemoryMessage,
} from "./chat-memory-runtime";
import { ownerChatMemory } from "./chat-memory-owner";

const EXPLICIT_REMEMBER_OR_SAVE_CUE_RE =
  /\b(remember|memorize|forget|save (?:this|that|my|these|it|into|to)|add (?:this|that|these|it) to (?:my )?(?:wiki|memory|notes|profile)|(?:create|make|build|organize)(?: [\w-]+){0,4} (?:wiki|scope|scopes|memory)|in a wiki format|keep (?:this|that) in mind)\b/i;

export function hasExplicitChatMemoryCue(text: string): boolean {
  return (
    EXPLICIT_REMEMBER_OR_SAVE_CUE_RE.test(text) ||
    EXPLICIT_MEMORY_DELETE_CUE_RE.test(text) ||
    hasImmediateMemoryMutationCue(text)
  );
}

type SourceMessage = {
  id: string; serverMessageId?: string; role: "user" | "assistant"; text: string;
  attachments?: Array<{ text: string }>; status?: string; ephemeral?: boolean;
  restoredFromHistory?: boolean;
  consentBundleId?: string; consentAccess?: unknown; consentAccessEnded?: boolean;
  calendarMeeting?: unknown; receiptPrivate?: unknown;
};

/** Quiet owner-scoped maintenance; never joined to the main answer promise. */
export function useChatMemory(input: {
  userId: string | null | undefined; vaultKey: string | null; vaultEpoch: number;
  getToken: () => string | null; vaultOwnerToken: string | null; conversationId: string | null; messages: readonly SourceMessage[];
}) {
  const { userId, vaultKey, vaultEpoch, vaultOwnerToken, getToken, conversationId, messages: sourceMessages } = input;
  const registration = useRef<Promise<void>>(Promise.resolve());
  const inFlightExplicitCommit = useRef<Promise<unknown>>(Promise.resolve());
  const requested = useRef(new Set<string>());
  const sessionKeyRef = useRef<string | null>(null);
  const latest = useRef(input);
  useLayoutEffect(() => { latest.current = input; }, [input]);
  const runtimeRef = useRef<ReturnType<typeof createChatMemoryRuntime> | null>(null);
  useEffect(() => {
    const token = latest.current.getToken();
    if (!userId || !vaultKey || !token) return;
    const nextSessionKey = `${userId}:${vaultEpoch}`;
    const isFreshSession = sessionKeyRef.current !== nextSessionKey;
    if (isFreshSession) {
      sessionKeyRef.current = nextSessionKey;
      requested.current.clear();
    }
    const instance = ownerChatMemory({ userId, vaultKey, vaultEpoch, token,
      readToken: () => latest.current.getToken() });
    runtimeRef.current = instance;
    if (isFreshSession) {
      // Flush any encrypted pending batch persisted before reload/restart immediately on mount.
      void instance.hydrateAndFlush?.().catch(() => undefined);
    }
    return () => { if (runtimeRef.current === instance) runtimeRef.current = null; };
  }, [userId, vaultKey, vaultEpoch, vaultOwnerToken]);
  const runtime = useMemo(() => ({
    trigger: async (reason: Parameters<ReturnType<typeof createChatMemoryRuntime>["trigger"]>[0]) => {
      const instance = runtimeRef.current;
      await registration.current;
      return instance?.trigger(reason) ?? false;
    },
    flushPending: async (reason: Parameters<ReturnType<typeof createChatMemoryRuntime>["trigger"]>[0] = "remember") => {
      const instance = runtimeRef.current;
      await registration.current;
      await inFlightExplicitCommit.current.catch(() => undefined);
      if (!instance) return false;
      return instance.flush ? instance.flush(reason) : instance.trigger(reason);
    },
    waitForCommit: async () => {
      await registration.current;
      await inFlightExplicitCommit.current.catch(() => undefined);
      await runtimeRef.current?.waitForCommit?.();
    },
    awaitSettled: async (maxWaitMs = 12_000) => {
      await registration.current;
      return (await runtimeRef.current?.awaitSettled?.(maxWaitMs)) ?? true;
    },
    withdrawConversation: async (targetConversationId: string) => {
      const instance = runtimeRef.current;
      await instance?.withdrawConversation(targetConversationId);
    },
    peekPendingMessages: (excludeConversationId?: string) =>
      runtimeRef.current?.peekPendingMessages(excludeConversationId) ?? [],
    recordUsage: (usage: { requestId: string; inputTokens: number }) => runtimeRef.current?.recordUsage(usage) ?? Promise.resolve(),
    activity: () => runtimeRef.current?.activity(),
    /** Edit memory box / Import .md: same v2 rewrite, safety check and encrypted save as chat. */
    applyOwnerInstruction: async (instruction: { mode: "edit" | "import"; text: string; signal?: AbortSignal }) => {
      const instance = runtimeRef.current;
      if (!instance) return { ok: false as const, reason: "memory_locked" };
      return instance.applyOwnerInstruction(instruction);
    },
  }), []);
  useEffect(() => {
    if (!userId || !vaultKey || !conversationId || !getToken()) return;
    const occurrences = new Map<string, number>();
    const messages: Array<ChatMemoryMessage & { occurrence: number }> = [];
    for (const message of sourceMessages) {
      if (message.id === "agent-greeting" || message.ephemeral || message.status === "streaming" || message.status === "error") continue;
      const content = [message.text, ...(message.attachments ?? []).map(attachment => attachment.text)].filter(Boolean).join("\n\n");
      const baseIdentity = `${message.role}\n${content}`;
      const occurrence = (occurrences.get(baseIdentity) ?? 0) + 1;
      occurrences.set(baseIdentity, occurrence);
      // Historical transcript loads must never replay old turns or resurrect deleted facts.
      if (message.restoredFromHistory) continue;
      messages.push({
        id: message.serverMessageId ?? message.id,
        conversationId,
        role: message.role,
        content,
        occurrence,
        consentDerived: Boolean(message.consentBundleId || message.consentAccess || message.consentAccessEnded || message.receiptPrivate || message.calendarMeeting),
      });
    }
    const instance = runtimeRef.current;
    if (!instance || !messages.length) return;
    let cancelled = false;
    // UI and restored ADK ids differ. Content + per-conversation occurrence
    // identity survives closing-snapshot id updates without collapsing repeated
    // short confirmations ("Yes", "Save it") in the same conversation.
    const registered = Promise.all(messages.map(async ({ occurrence, ...message }) => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(occurrence === 1 ? `${message.role}\n${message.content}` : `${message.role}\n#${occurrence}\n${message.content}`),
      );
      return { ...message, id: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") };
    })).then(async stable => {
      if (cancelled) return null;
      await instance.registerSnapshot({ conversationId, messages: stable });
      return cancelled ? null : stable;
    });
    registration.current = registered.then(() => undefined, () => undefined);
    const explicitCommit = registered.then(stable => {
      if (!stable || cancelled) return false;
      const lastUser = stable.findLast(message => message.role === "user");
      if (
        lastUser &&
        !lastUser.consentDerived &&
        !requested.current.has(`${conversationId}:${lastUser.id}`) &&
        hasExplicitChatMemoryCue(lastUser.content)
      ) {
        requested.current.add(`${conversationId}:${lastUser.id}`);
        return instance.trigger("remember");
      }
      return false;
    }).catch(() => undefined);
    inFlightExplicitCommit.current = explicitCommit;
    void explicitCommit;
    return () => {
      cancelled = true;
    };
  }, [runtime, userId, vaultKey, vaultOwnerToken, conversationId, sourceMessages, getToken]);
  return runtime;
}
