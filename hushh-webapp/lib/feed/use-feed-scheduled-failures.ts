"use client";

import { useEffect, useState } from "react";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { FEED_STATE_CHANGED_EVENT } from "@/lib/feed/feed-events";
import { isScheduledTaskId, isScheduleOccurrenceId, scheduledTaskHref } from "@/lib/navigation/scheduled-run-link";
import { areScheduledTasksAvailable, PodScheduledTasksClient, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type ScheduledFailure = { id: string; title: string; description: string; href: string; at: number };
const NO_FAILURES: ScheduledFailure[] = [];

/** Read the owner's sealed run receipt; never infer a failure from an opaque Hub notice. */
export function scheduledFailures(tasks: readonly ScheduledTask[]): ScheduledFailure[] {
  const seen = new Set<string>();
  return tasks.flatMap(task => {
    const run = task.last_run;
    if (!isScheduledTaskId(task.id) || !run || !isScheduleOccurrenceId(run.id) ||
      ["cancelled", "completed", "cancelling"].includes(task.state)) return [];
    const descriptions: Record<string, string> = {
      failed: "This scheduled run failed. Review what happened and choose the next step.",
      outcome_uncertain: "The result of this scheduled run is uncertain. Review it before trying again.",
      needs_review: "This scheduled run needs your review before it can continue.",
    };
    const description = descriptions[run.state];
    const instant = run.finished_at ?? run.started_at;
    if (!description || !Number.isSafeInteger(instant) || !instant || instant < 1 || instant < run.started_at ||
      !Number.isFinite(new Date(instant * 1000).getTime())) return [];
    const identity = `${task.id}:${run.id}`;
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ id: `scheduled:${task.id}:${run.id}`, title: task.title,
      description, href: scheduledTaskHref(task.id, run.id), at: instant * 1000 }];
  });
}

/** Memory-only owner/pod read. No titles, results or status are exported to the Hub. */
export function useFeedScheduledFailures({ owner, vaultOwnerToken, getVaultOwnerToken, enabled }: {
  owner: string | null; vaultOwnerToken: string | null;
  getVaultOwnerToken: () => string | null; enabled: boolean;
}): ScheduledFailure[] {
  const generation = getAuthSessionGeneration();
  const [result, setResult] = useState<{ owner: string; generation: ReturnType<typeof getAuthSessionGeneration>; token: string;
    epoch: ReturnType<typeof snapshotVaultSessionEpoch>; items: ScheduledFailure[] } | null>(null);
  useEffect(() => {
    setResult(null);
    if (!enabled || !owner || !vaultOwnerToken || !areScheduledTasksAvailable()) return;
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    let pending = false;
    const current = () => !controller.signal.aborted && getAuthSessionGeneration() === generation &&
      isVaultSessionEpochCurrent(epoch) && getVaultOwnerToken() === vaultOwnerToken;
    const load = async () => {
      if (pending || !current() || document.visibilityState === "hidden") return;
      pending = true;
      try {
        const value = await new PodScheduledTasksClient(owner).status(controller.signal);
        if (current()) setResult({ owner, generation, token: vaultOwnerToken, epoch,
          items: value.available ? scheduledFailures(value.tasks) : [] });
      } catch {
        // An unavailable pod is not proof of failure or success. Do not retain stale private receipts.
        if (current()) setResult(null);
      } finally { pending = false; }
    };
    const refresh = () => { void load(); };
    refresh();
    const timer = setInterval(refresh, 60000);
    window.addEventListener(FEED_STATE_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort(); clearInterval(timer);
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, owner, vaultOwnerToken, getVaultOwnerToken, generation]);
  return enabled && result?.owner === owner && result.generation === generation &&
    result.token === vaultOwnerToken && isVaultSessionEpochCurrent(result.epoch) &&
    getVaultOwnerToken() === vaultOwnerToken ? result.items : NO_FAILURES;
}
