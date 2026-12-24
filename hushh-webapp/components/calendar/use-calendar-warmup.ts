"use client";

import { useEffect, useRef } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { activityPageKey, warmActivityPage, warmInvitations, type ActivityMode } from "@/lib/calendar/calendar-warm-reads";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

type WarmAccount = Pick<GoogleCalendarAccount, "account_id" | "google_email" | "connected" | "grant_generation" | "provider_subject_sha256">;
const ACTIVITY_MODES: readonly ActivityMode[] = ["activity", "history"];
/** Invitations and Insights each show at most three accounts. */
const MAX_ACCOUNTS = 3;

/**
 * Once Schedule has painted, read Invitations and Insights quietly in the background so both open on real data.
 * Low priority (idle time, never while the tab is hidden or the device is offline), memory only, and cancelled with
 * the page. A failure is dropped: the tab that needs the data reads it again and shows its own error.
 */
export function useCalendarWarmup({ enabled, userId, accounts, scope, zone, today, connectionRevision, getIdToken }: {
  enabled: boolean; userId: string; accounts: readonly WarmAccount[]; scope: string; zone: string; today: string;
  connectionRevision?: number; getIdToken: () => Promise<string>;
}) {
  const tokenGetter = useRef(getIdToken);
  const latest = useRef(accounts);
  // Read by the warm-up when it runs, never during render.
  useEffect(() => { tokenGetter.current = getIdToken; latest.current = accounts; });
  const accountsKey = accounts.map(account => [account.account_id, account.google_email, account.connected, account.grant_generation, account.provider_subject_sha256].join(":")).join("|");
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner)) && isVaultSessionEpochCurrent(epoch);
    const getToken = () => tokenGetter.current();
    const run = async () => {
      const connected = latest.current.filter(account => account.connected).slice(0, MAX_ACCOUNTS);
      // Invitations show the account in scope; Insights reads every connected account whatever the scope.
      const shown = connected.filter(account => scope === "all" || account.account_id === scope);
      await Promise.allSettled(shown.map(account => warmInvitations({
        userId, accountId: account.account_id, accountEmail: account.google_email ?? null, zone, today, connectionRevision,
        getIdToken: getToken, signal: controller.signal, isCurrent,
      })));
      if (!isCurrent()) return;
      await Promise.allSettled(connected.flatMap(account => ACTIVITY_MODES.map(mode => warmActivityPage({
        key: activityPageKey({ userId, accountId: account.account_id, mode, today, zone, ownerGeneration: owner?.generation, epoch, grant: [account.grant_generation, account.provider_subject_sha256] }),
        accountId: account.account_id, accountEmail: account.google_email ?? null, today, zone, mode, getIdToken: getToken, signal: controller.signal,
      }))));
    };
    const start = () => { if (isCurrent() && isNetworkOnline() && document.visibilityState === "visible") void run(); };
    const idle = typeof window.requestIdleCallback === "function";
    const handle = idle ? window.requestIdleCallback(start, { timeout: 1500 }) : window.setTimeout(start, 300);
    return () => {
      controller.abort();
      if (idle) window.cancelIdleCallback(handle as number); else window.clearTimeout(handle);
    };
  }, [enabled, userId, accountsKey, scope, zone, today, connectionRevision]);
}
