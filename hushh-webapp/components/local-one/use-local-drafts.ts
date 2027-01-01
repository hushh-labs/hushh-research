// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { LocalAgentBridge, LocalDraft } from "@/lib/desktop/agent";

const SAVE_AFTER = 400;

/** One unsent message for each chat. The vault keeps them, so they are still there after a lock. */
export function useLocalDrafts(agent: LocalAgentBridge) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /** The same as `drafts`, for work that ends later. */
  const latest = useRef(drafts);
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
    latest.current = {
      ...Object.fromEntries(kept.map((draft) => [keyOf(draft.chatId), draft.text])),
      ...latest.current,
    };
    setDrafts(latest.current);
    return kept[0]?.chatId;
  }, [agent]);

  const setDraft = useCallback(
    (chatId: string | undefined, next: string | ((now: string) => string)) => {
      const key = keyOf(chatId);
      const text = typeof next === "string" ? next : next(latest.current[key] ?? "");
      latest.current = { ...latest.current, [key]: text };
      setDrafts(latest.current);
      waiting.current.set(key, { chatId: chatId ?? null, text });
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void keepDrafts(), SAVE_AFTER);
    },
    [keepDrafts],
  );

  /** What was typed for a new chat while its first message went out. */
  const moveNewDraft = useCallback(
    (chatId: string) => {
      const text = latest.current.new;
      if (!text) return;
      setDraft(undefined, "");
      setDraft(chatId, text);
    },
    [setDraft],
  );

  return { draftOf: (chatId: string | undefined) => drafts[keyOf(chatId)] ?? "", setDraft, moveNewDraft, loadDrafts, keepDrafts };
}

const keyOf = (chatId: string | null | undefined) => chatId ?? "new";
