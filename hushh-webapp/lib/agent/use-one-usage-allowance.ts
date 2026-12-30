"use client";

import { useEffect, useState } from "react";

import { useAuth } from "@/hooks/use-auth";
import { normalizeInternalRouteHref, ROUTES } from "@/lib/navigation/routes";
import { ApiService } from "@/lib/services/api-service";

export type OneUsageAllowanceBreakdown = {
  textPctOfAllowance: number;
  voicePctOfAllowance: number;
  voiceMinutesUsed: number;
};

export type OneUsageAllowanceStatus =
  | "healthy"
  | "low"
  | "exhausted"
  | "high_demand"
  | "own_key";

export type OneUsageAllowanceSnapshot = {
  periodMonth: string;
  resetAt: string;
  remainingPct: number;
  usedPct: number;
  exhausted: boolean;
  tokensRemainingApprox: number;
  allowanceStatus: OneUsageAllowanceStatus;
  highDemandActive: boolean;
  highDemandCode: string | null;
  highDemandMessage: string | null;
  rapidVoiceDrain: boolean;
  rapidVoiceDrainMessage: string | null;
  phoneVerified: boolean;
  upgradeHref: string;
  breakdown?: OneUsageAllowanceBreakdown;
};

export type OneUsageNoticeDetail = {
  remainingPct: number;
  rapidVoiceDrain: boolean;
  highDemand: boolean;
  message: string;
};

export const ONE_USAGE_NOTICE_EVENT = "hussh:one-usage-notice";

const VALID_STATUSES: ReadonlySet<string> = new Set([
  "healthy",
  "low",
  "exhausted",
  "high_demand",
  "own_key",
]);

const MAX_CACHE_ENTRIES = 4;
const snapshotCache = new Map<string, OneUsageAllowanceSnapshot>();

function cacheSnapshot(userId: string, snapshot: OneUsageAllowanceSnapshot): void {
  if (snapshotCache.size >= MAX_CACHE_ENTRIES && !snapshotCache.has(userId)) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest !== undefined) snapshotCache.delete(oldest);
  }
  snapshotCache.set(userId, snapshot);
}

/** Clear cached usage snapshots (used on sign-out and unit tests). */
export function clearOneUsageAllowanceCache(): void {
  snapshotCache.clear();
}

/** Broadcast an in-flight Live Voice usage notice to any open mascot meter. */
export function dispatchOneUsageNotice(detail: OneUsageNoticeDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OneUsageNoticeDetail>(ONE_USAGE_NOTICE_EVENT, { detail }));
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampPct(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

export function normalizeOneUsageAllowancePayload(
  raw: unknown,
): OneUsageAllowanceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.remainingPct !== "number" || !Number.isFinite(record.remainingPct)) {
    return null;
  }
  const remainingPct = clampPct(record.remainingPct);
  const usedPct =
    typeof record.usedPct === "number" && Number.isFinite(record.usedPct)
      ? clampPct(record.usedPct)
      : clampPct(100 - remainingPct);
  const statusRaw = String(record.allowanceStatus || "");
  const allowanceStatus: OneUsageAllowanceStatus = VALID_STATUSES.has(statusRaw)
    ? (statusRaw as OneUsageAllowanceStatus)
    : record.highDemandActive === true
      ? "high_demand"
      : remainingPct <= 0
        ? "exhausted"
        : remainingPct <= 20
          ? "low"
          : "healthy";

  const rawUpgrade =
    typeof record.upgradeHref === "string"
      ? normalizeInternalRouteHref(record.upgradeHref)
      : null;
  const rawBreakdown =
    record.breakdown && typeof record.breakdown === "object"
      ? (record.breakdown as Record<string, unknown>)
      : null;

  return {
    periodMonth: typeof record.periodMonth === "string" ? record.periodMonth : "",
    resetAt: typeof record.resetAt === "string" ? record.resetAt : "",
    remainingPct,
    usedPct,
    exhausted: Boolean(record.exhausted) || (allowanceStatus === "exhausted" && remainingPct <= 0),
    tokensRemainingApprox: Math.max(0, Math.round(finiteNumber(record.tokensRemainingApprox, 0))),
    allowanceStatus,
    highDemandActive: record.highDemandActive === true,
    highDemandCode: typeof record.highDemandCode === "string" ? record.highDemandCode : null,
    highDemandMessage:
      typeof record.highDemandMessage === "string" && record.highDemandMessage.trim()
        ? record.highDemandMessage.trim()
        : null,
    rapidVoiceDrain: record.rapidVoiceDrain === true,
    rapidVoiceDrainMessage:
      typeof record.rapidVoiceDrainMessage === "string" && record.rapidVoiceDrainMessage.trim()
        ? record.rapidVoiceDrainMessage.trim()
        : null,
    phoneVerified: record.phoneVerified !== false,
    upgradeHref: rawUpgrade ?? ROUTES.PROFILE_PREFERENCES_GEMINI,
    breakdown: rawBreakdown
      ? {
          textPctOfAllowance: clampPct(finiteNumber(rawBreakdown.textPctOfAllowance, 0)),
          voicePctOfAllowance: clampPct(finiteNumber(rawBreakdown.voicePctOfAllowance, 0)),
          voiceMinutesUsed: Math.max(0, Math.round(finiteNumber(rawBreakdown.voiceMinutesUsed, 0) * 10) / 10),
        }
      : undefined,
  };
}

const resetDateFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

export function formatAllowanceResetDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return `Resets ${resetDateFormatter.format(parsed)}`;
}

export function formatApproxTokensRemaining(tokens: number): string | null {
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    return `~${(tokens / 1_000_000).toFixed(1)}M tokens left`;
  }
  if (tokens >= 1_000) {
    return `~${Math.round(tokens / 1_000)}K tokens left`;
  }
  return `~${Math.round(tokens)} tokens left`;
}

export function useOneUsageAllowance(enabled: boolean): {
  snapshot: OneUsageAllowanceSnapshot | null;
} {
  const { user, userId } = useAuth();
  const [snapshot, setSnapshot] = useState<OneUsageAllowanceSnapshot | null>(() =>
    userId ? snapshotCache.get(userId) ?? null : null,
  );

  useEffect(() => {
    if (!userId) {
      setSnapshot(null);
      return;
    }
    setSnapshot(snapshotCache.get(userId) ?? null);
  }, [userId]);

  useEffect(() => {
    if (!enabled || !user || !userId) return;
    const controller = new AbortController();
    let active = true;

    const load = async () => {
      try {
        const token = typeof user.getIdToken === "function" ? await user.getIdToken() : null;
        if (!token || !active) return;
        const response = await ApiService.apiFetch("/api/one/usage/allowance", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok || !active) return;
        const parsed = normalizeOneUsageAllowancePayload(await response.json().catch(() => null));
        if (!parsed || !active) return;
        cacheSnapshot(userId, parsed);
        setSnapshot(parsed);
      } catch {
        // Honest degradation: keep the last known snapshot or stay quiet offline.
      }
    };

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, user, userId]);

  useEffect(() => {
    if (!userId || typeof window === "undefined") return;
    const handleNotice = (event: Event) => {
      const detail = (event as CustomEvent<OneUsageNoticeDetail>).detail;
      if (!detail || typeof detail.remainingPct !== "number") return;
      setSnapshot((prev) => {
        if (!prev) return prev;
        const remainingPct = clampPct(detail.remainingPct);
        const next: OneUsageAllowanceSnapshot = {
          ...prev,
          remainingPct,
          usedPct: clampPct(100 - remainingPct),
          exhausted: remainingPct <= 0 && prev.allowanceStatus !== "own_key",
          rapidVoiceDrain: detail.rapidVoiceDrain || prev.rapidVoiceDrain,
          rapidVoiceDrainMessage:
            detail.rapidVoiceDrain && detail.message
              ? detail.message
              : prev.rapidVoiceDrainMessage,
          highDemandActive: detail.highDemand || prev.highDemandActive,
        };
        cacheSnapshot(userId, next);
        return next;
      });
    };
    window.addEventListener(ONE_USAGE_NOTICE_EVENT, handleNotice);
    return () => window.removeEventListener(ONE_USAGE_NOTICE_EVENT, handleNotice);
  }, [userId]);

  return { snapshot };
}
