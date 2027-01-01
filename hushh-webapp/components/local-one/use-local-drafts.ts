// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { LocalAgentBridge, LocalDraft } from "@/lib/desktop/agent";

const SAVE_AFTER = 400;

/** One unsent message for each chat. The vault keeps them, so they are still there after a lock. */
export function useLocalDrafts(agent: LocalAgentBridge) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const waiting = useRef(new Map<string, LocalDraft>());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  /** Saves what was typed a moment ago. */
  const keepDrafts = useCallback(async () => {
    clearTimeout(timer.current);
    const now = [...waiting.current.values()];
    waiting.current.clear();
    await Promise.all(now.map(({ chatId, text }) => agent.saveDraft(chatId, text).catch(() => {})));
  }, [agent]);

  useEffect(() => () => void keepDrafts(), [keepDrafts]);

  /** Reads what was kept. Says which chat the newest one belongs to, null for a new chat. */
  const loadDrafts = useCallback(async () => {
    const kept = await agent.listDrafts();
    setDrafts((typed) => ({ ...Object.fromEntries(kept.map((draft) => [keyOf(draft.chatId), draft.text])), ...typed }));
    return kept[0]?.chatId;
  }, [agent]);

  const setDraft = useCallback(
    (chatId: string | undefined, text: string) => {
      const key = keyOf(chatId);
      setDrafts((now) => ({ ...now, [key]: text }));
      waiting.current.set(key, { chatId: chatId ?? null, text });
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void keepDrafts(), SAVE_AFTER);
    },
    [keepDrafts],
  );

  return { draftOf: (chatId: string | undefined) => drafts[keyOf(chatId)] ?? "", setDraft, loadDrafts, keepDrafts };
}

const keyOf = (chatId: string | null | undefined) => chatId ?? "new";
