// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useContext, useEffect, useMemo, useState } from "react";

import { areGoalsAvailable } from "@/lib/goals/availability";
import { countGoalsActionsFromDomain } from "@/lib/goals/goals-action-count";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import { CACHE_KEYS, CACHE_TTL, CacheService } from "@/lib/services/cache-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { VaultContext } from "@/lib/vault/vault-context";

function readCachedGoalsCount(userId: string): number | null {
  const cache = CacheService.getInstance();
  const domainData = cache.peek<Record<string, unknown>>(
    CACHE_KEYS.DOMAIN_DATA(userId, TODO_LIST_PKM_DOMAIN),
  )?.data;
  const fromDomain = countGoalsActionsFromDomain(domainData);
  if (fromDomain !== null) return fromDomain;

  const cached = cache.peek<number>(CACHE_KEYS.GOALS_ACTION_COUNT(userId))?.data;
  return typeof cached === "number" && Number.isFinite(cached) && cached >= 0
    ? Math.trunc(cached)
    : null;
}

/**
 * Live count of open Goals and Tasks actions for the `/one` roster tile.
 * Reads only the owner's encrypted `one_todos` PKM domain when the vault is
 * unlocked so mounting `/one` never wakes or admits a private pod.
 */
export function useGoalsActionCount(userId: string | null): number | null {
  const goalsEnabled = areGoalsAvailable();
  const vault = useContext(VaultContext);
  const isVaultUnlocked = vault?.isVaultUnlocked === true;
  const vaultKey = vault?.vaultKey ?? null;
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const domainRevision = usePkmDomainChangeRevision(
    goalsEnabled ? userId : null,
    TODO_LIST_PKM_DOMAIN,
  );
  const ready = Boolean(
    goalsEnabled && userId && isVaultUnlocked && vaultKey && vaultOwnerToken,
  );
  const session = useMemo(
    () =>
      ready
        ? {
            userId: userId!,
            vaultKey: vaultKey!,
            vaultOwnerToken: vaultOwnerToken!,
          }
        : null,
    [ready, userId, vaultKey, vaultOwnerToken],
  );
  const [snapshot, setSnapshot] = useState<{
    session: typeof session;
    count: number;
  } | null>(null);

  useEffect(() => {
    if (!goalsEnabled || !userId || isVaultUnlocked) return;
    CacheService.getInstance().invalidate(CACHE_KEYS.GOALS_ACTION_COUNT(userId));
  }, [goalsEnabled, isVaultUnlocked, userId]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    const epoch = snapshotVaultSessionEpoch();

    void PersonalKnowledgeModelService.loadDomainData({
      userId: session.userId,
      vaultKey: session.vaultKey,
      vaultOwnerToken: session.vaultOwnerToken,
      domain: TODO_LIST_PKM_DOMAIN,
    })
      .then((domainData) => {
        if (!active || !isVaultSessionEpochCurrent(epoch)) return;
        const count =
          domainData === null ? 0 : countGoalsActionsFromDomain(domainData);
        if (count === null) return;
        CacheService.getInstance().setIfChanged(
          CACHE_KEYS.GOALS_ACTION_COUNT(session.userId),
          count,
          CACHE_TTL.SESSION,
        );
        setSnapshot((previous) =>
          previous?.session === session && previous.count === count ? previous : { session, count },
        );
      })
      .catch(() => {
        // Keep the last verified count for this session; an unavailable read is not empty.
      });

    return () => {
      active = false;
    };
  }, [domainRevision, session]);

  if (!session) return null;
  if (snapshot?.session === session) return snapshot.count;
  return readCachedGoalsCount(session.userId);
}
