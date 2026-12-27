"use client";

import { getAuthSessionGeneration, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useEffect, useRef } from "react";
import { CacheService } from "@/lib/services/cache-service";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { CalendarFollowupsService } from "@/lib/services/calendar-followups-service";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { CATCH_UP_INTERVAL_MS, catchUpKey, lastCatchUp, initializeFollowupMonitor, readMonitor, scanWhilePending } from "./calendar-followup-sync";
import { calendarTimeZone } from "./calendar-time-zone";

/** Start at the connected Calendar workspace, before Insights is opened. */
export function useCalendarFollowupStartup(options: {
  userId: string; accountIds: string[]; connectionRevision: number;
  getIdToken: () => Promise<string>;
}) {
  const current = useRef(options);
  useEffect(() => { current.current = options; });
  const { userId, connectionRevision } = options;
  const accountKey = JSON.stringify(options.accountIds);
  useEffect(() => {
    const controller = new AbortController();
    const generation = getAuthSessionGeneration();
    const alive = () => snapshotValidatedAuthSessionOwner()?.userId === userId && !controller.signal.aborted && getAuthSessionGeneration() === generation && current.current.userId === userId
      && current.current.connectionRevision === connectionRevision;
    const zone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const { signal } = controller;
    const accounts: string[] = JSON.parse(accountKey);
    const timers = new Set<number>();
    let running = false;
    let publishTimer: number | undefined;
    const publish = () => {
      if (!alive() || publishTimer !== undefined) return;
      publishTimer = window.setTimeout(() => {
        publishTimer = undefined;
        if (alive()) CacheService.getInstance().set("calendar-mail-ready:" + userId, Date.now(), 60_000);
      }, 100);
    };
    const check = async (accountId: string, idToken: string) => {
      const key = catchUpKey(userId, accountId);
      const status = await readMonitor(userId, accountId, idToken, signal);
      if (!alive() || !status.mail_connected) return;
      const initializing = !status.monitoring_enabled || status.monitor_current === false;
      if (initializing) {
        if (!await initializeFollowupMonitor(userId, accountId, status, zone, idToken, signal)) return;
      } else if (status.coverage?.attention === "reconnect_mail") return;
      if (!alive()) return;
      if (!initializing && Date.now() - (lastCatchUp.get(key) ?? 0) < CATCH_UP_INTERVAL_MS) return;
      const started = Date.now();
      lastCatchUp.set(key, started);
      try {
        const result = await CalendarFollowupsService.scan(userId, accountId, idToken, {}, signal);
        if (!alive()) return;
        if (result?.state !== "scheduled" || initializing) publish();
        if (result?.state === "pending") {
          await scanWhilePending({ userId, accountId, signal, maxCalls: 2,
            getIdToken: () => current.current.getIdToken(), refresh: async () => publish() });
        } else if (result?.state === "scheduled") {
          // The drain runs separately. Re-read verified results without scheduling another scan.
          for (const delay of [10_000, 45_000]) {
            const timer = window.setTimeout(() => { timers.delete(timer); publish(); }, delay);
            timers.add(timer);
          }
        }
      } catch {
        if (lastCatchUp.get(key) === started) lastCatchUp.delete(key);
      } finally {
        if (!alive() && lastCatchUp.get(key) === started) lastCatchUp.delete(key);
      }
    };
    const wake = async () => {
      if (running || !accounts.length || document.visibilityState === "hidden" || !isNetworkOnline()) return;
      running = true;
      try {
        if (await sessionUsesPrivateConnectorCustody() || !alive()) return;
        const token = await current.current.getIdToken();
        if (alive()) await Promise.allSettled(accounts.map(account => check(account, token)));
      } catch { /* A missing session never prompts for another grant. */ }
      finally { running = false; }
    };
    void wake();
    const timer = window.setInterval(wake, CATCH_UP_INTERVAL_MS);
    document.addEventListener("visibilitychange", wake);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(publishTimer);
      timers.forEach(id => window.clearTimeout(id));
      document.removeEventListener("visibilitychange", wake);
    };
  }, [userId, accountKey, connectionRevision]);
}
