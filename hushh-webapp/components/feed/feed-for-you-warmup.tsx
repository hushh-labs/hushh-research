"use client";

import { memo, useEffect } from "react";

import { useAuth } from "@/hooks/use-auth";
import { ensureFeedPage } from "@/lib/feed/feed-page-backfill";
import { restoreSandboxMemoryCopy } from "@/lib/feed/sandbox-memory-copy";
import { requestForYouRefresh } from "@/lib/feed/use-pod-for-you";
import { resolveMemoryFormat } from "@/lib/pkm/memory-format";
import { refreshPodForYou } from "@/lib/services/pod-feed-for-you";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** Out of the way of the first screen. */
const START_DELAY_MS = 4_000;
/** A saved page reaches the sandbox's copy a moment after the save. */
const SANDBOX_COPY_MS = 8_000;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * When a Private Sandbox owner opens the app: fill the Feed page of memory.md
 * if it was never written, then ask the sandbox for today's For you cards, so
 * Feed has them before the owner looks. If the sandbox has no copy of memory.md,
 * send it and ask again. Renders nothing.
 */
export const FeedForYouWarmup = memo(function FeedForYouWarmup() {
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();

  useEffect(() => {
    if (!userId || !vaultKey || !vaultOwnerToken) return;
    const epoch = snapshotVaultSessionEpoch();
    let cancelled = false;
    const isCurrent = () => !cancelled && isVaultSessionEpochCurrent(epoch);
    const timer = setTimeout(() => {
      void (async () => {
        if ((await resolveMemoryFormat(userId)) !== "v2" || !isCurrent()) return;
        const page = await ensureFeedPage({ userId, vaultKey, vaultOwnerToken, isCurrent }).catch(() => "failed" as const);
        if (!isCurrent()) return;
        if (page === "written") {
          await wait(SANDBOX_COPY_MS);
          // Past the usual gap: a run that already found no page must run again.
          if (isCurrent()) await refreshPodForYou(isCurrent).catch(() => null);
          return;
        }
        if (page === "blank") return;
        await requestForYouRefresh(userId, isCurrent);
        // A sandbox without its copy of memory.md makes no cards: send it once.
        if (isCurrent()) await restoreSandboxMemoryCopy({ userId, vaultKey, vaultOwnerToken, isCurrent });
      })().catch(() => undefined);
    }, START_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [userId, vaultKey, vaultOwnerToken]);

  return null;
});
