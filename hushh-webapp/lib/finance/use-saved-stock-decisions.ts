"use client";

import { useEffect, useState } from "react";
import {
  KaiHistoryService,
  type SavedAnalysisDecision,
} from "@/lib/services/finance-history-service";

export type SavedStockDecisions = Readonly<Record<string, SavedAnalysisDecision>>;

const NO_DECISIONS: SavedStockDecisions = Object.freeze({});

export function savedDecisionForSymbol(
  decisions: SavedStockDecisions,
  symbol: string | null | undefined,
): SavedAnalysisDecision | null {
  const ticker = String(symbol ?? "").trim().toUpperCase();
  return ticker ? decisions[ticker] ?? null : null;
}

/**
 * The owner's saved stock analysis decisions, read from this device only (no
 * network). Reads once the vault is open and again whenever `refreshKey`
 * changes, keeping the last result meanwhile so an open screen never flashes.
 */
export function useSavedStockDecisions(
  userId: string | null | undefined,
  vaultKey: string | null | undefined,
  refreshKey?: unknown,
): SavedStockDecisions {
  const [loaded, setLoaded] = useState<{ owner: string; decisions: SavedStockDecisions } | null>(null);

  useEffect(() => {
    if (!userId || !vaultKey) return;
    if (typeof KaiHistoryService?.getLocalLatestDecisions !== "function") return;
    let active = true;
    void KaiHistoryService.getLocalLatestDecisions({ userId, vaultKey })
      .then((decisions) => {
        if (active) setLoaded({ owner: userId, decisions });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [userId, vaultKey, refreshKey]);

  return userId && vaultKey && loaded?.owner === userId ? loaded.decisions : NO_DECISIONS;
}
