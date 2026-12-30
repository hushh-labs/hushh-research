"use client";

import { useSyncExternalStore } from "react";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

export function useAdviserScope() {
  const auth = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const unlock = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  return `${auth}:${unlock}`;
}

export function adviserReadDenied(error: unknown) {
  return error != null && typeof error === "object" && "status" in error &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

export function AdviserDisplay({ rows }: { rows: { title: string; subtitle?: string | null }[] }) {
  return (
    <ul className="divide-y divide-border rounded-[22px] border border-border bg-card">
      {rows.map(({ title, subtitle }, index) => (
        <li key={index} className="px-4 py-3">
          <p className="break-words text-sm font-semibold text-foreground">{title}</p>
          {subtitle ? <p className="break-words text-xs text-muted-foreground">{subtitle}</p> : null}
        </li>
      ))}
    </ul>
  );
}
