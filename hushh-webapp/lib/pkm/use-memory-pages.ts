"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { loadMarkdownMemory, peekMarkdownMemory, subscribeMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { memoryPages } from "@/lib/pkm/memory-pages";

/** Live pages of the single memory.md; follows saves from chat, this screen and other devices. */
export function useMemoryPages(params: {
  userId: string | null | undefined;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  enabled: boolean;
}) {
  const { userId, vaultKey, vaultOwnerToken, enabled } = params;
  const ready = Boolean(enabled && userId && vaultKey && vaultOwnerToken);
  const [markdown, setMarkdown] = useState<string | null>(() =>
    ready ? (peekMarkdownMemory(userId!)?.markdown ?? null) : null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!ready) {
      setMarkdown(null);
      return;
    }
    let active = true;
    const show = () => {
      const memory = peekMarkdownMemory(userId!);
      if (active && memory) setMarkdown(memory.markdown);
    };
    const stop = subscribeMarkdownMemory(userId!, show);
    show();
    setFailed(false);
    loadMarkdownMemory({ userId: userId!, vaultKey: vaultKey!, vaultOwnerToken: vaultOwnerToken! })
      .then((memory) => {
        if (active && memory) setMarkdown(memory.markdown);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      stop();
    };
  }, [ready, userId, vaultKey, vaultOwnerToken, attempt]);

  const pages = useMemo(() => memoryPages(markdown), [markdown]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { pages, loading: ready && markdown === null && !failed, failed: failed && markdown === null, retry };
}
