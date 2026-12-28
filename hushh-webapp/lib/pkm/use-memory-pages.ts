"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { loadMarkdownMemory, peekMarkdownMemory, subscribeMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { memoryPages } from "@/lib/pkm/memory-pages";

const emptySnapshot = () => null;
const unsubscribeNothing = () => {};

/** Live pages of the single memory.md; follows saves from chat, this screen and other devices. */
export function useMemoryPages(params: {
  userId: string | null | undefined;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  enabled: boolean;
}) {
  const { userId, vaultKey, vaultOwnerToken, enabled } = params;
  const owner = enabled && vaultKey && vaultOwnerToken && userId ? userId : null;

  // The cache can receive a correction or be cleared before an earlier load settles.
  // Read its current value on every notification, including a transition to null.
  const subscribe = useCallback((notify: () => void) =>
    owner ? subscribeMarkdownMemory(owner, notify) : unsubscribeNothing, [owner]);
  const snapshot = useCallback(() =>
    owner ? peekMarkdownMemory(owner)?.markdown ?? null : null, [owner]);
  const markdown = useSyncExternalStore(subscribe, snapshot, emptySnapshot);
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    if (!owner || !vaultKey || !vaultOwnerToken) return;
    let active = true;
    setSettled(false);
    const finish = () => { if (active) setSettled(true); };
    void loadMarkdownMemory({ userId: owner, vaultKey, vaultOwnerToken }).then(finish, finish);
    return () => { active = false; };
  }, [owner, vaultKey, vaultOwnerToken, attempt]);

  const pages = useMemo(() => memoryPages(markdown), [markdown]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const missing = owner !== null && markdown === null;
  return { pages, loading: missing && !settled, failed: missing && settled, retry };
}
