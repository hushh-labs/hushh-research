// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useRef } from "react";

import type { TranscriptItem } from "@/lib/one-voice/session-types";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** The last line, or one still being transcribed, may grow while the owner speaks. */
const SETTLED_MS = 8_000;

/**
 * Confidential Sandbox owners have one memory.md and only the app writes it, so
 * what the owner says by voice takes the same path as a chat message: pending
 * and encrypted, then the same rewrite and safety check. Only the owner's own
 * words are passed on, never One's spoken answers. Own-cloud agents keep saving
 * their voice sessions themselves.
 */
export function useVoiceMemory(input: {
  userId: string | null | undefined;
  vaultKey: string | null | undefined;
  getToken: (() => string | null) | undefined;
  transcript: readonly TranscriptItem[];
}): void {
  const { userId, vaultKey, getToken, transcript } = input;
  const conversation = useRef<string | null>(null);
  const sent = useRef(new Set<string>());

  useEffect(() => {
    const token = getToken?.();
    if (!userId || !vaultKey || !getToken || !token) return;
    const epoch = snapshotVaultSessionEpoch();
    const said = transcript.filter((item) => item.role === "you" && item.text.trim() && !sent.current.has(item.id));
    if (!said.length) return;
    let cancelled = false;
    const remember = async (items: readonly TranscriptItem[]) => {
      if (!items.length) return;
      const { resolveMemoryFormat } = await import("@/lib/pkm/memory-format");
      if (await resolveMemoryFormat(userId) !== "v2" || cancelled || epoch !== snapshotVaultSessionEpoch()) return;
      const { ownerChatMemory } = await import("@/lib/agent/chat-memory-owner");
      conversation.current ??= `voice:${crypto.randomUUID()}`;
      const conversationId = conversation.current;
      items.forEach((item) => sent.current.add(item.id));
      await ownerChatMemory({ userId, vaultKey, vaultEpoch: epoch, token, readToken: getToken }).registerSnapshot({
        conversationId,
        messages: items.map((item) => ({ id: item.id, conversationId, role: "user" as const, content: item.text })),
      }).catch(() => items.forEach((item) => sent.current.delete(item.id)));
    };
    const last = transcript.at(-1);
    const settled = said.filter((item) => item.final && item !== last);
    const growing = said.filter((item) => !settled.includes(item));
    void remember(settled);
    const timer = growing.length ? setTimeout(() => void remember(growing), SETTLED_MS) : undefined;
    return () => { cancelled = true; clearTimeout(timer); };
  }, [userId, vaultKey, getToken, transcript]);
}
