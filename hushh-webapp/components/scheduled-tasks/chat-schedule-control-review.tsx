"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/lib/morphy-ux/button";
import type { PodScheduleControlOffer } from "@/lib/agent/pod-schedule-proposal";
import { AgentRunResult } from "@/components/scheduled-tasks/agent-run-result";
import { ScheduledRunApprovalDialog } from "@/components/scheduled-tasks/scheduled-run-approval-dialog";
import { ScheduledRunInformation } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { ONE_TASK_TEMPLATE, PodScheduleError, PodScheduledTasksClient, scheduledRunBlockMessage, type ScheduledRun, type ScheduledTask, type ScheduledTasksStatus } from "@/lib/services/pod-scheduled-tasks";

export function ChatScheduleControlReview({
  offer, ownerId, vaultOwnerToken, recentScheduleId, disabled, onViewed, onSettled, onDismiss,
}: {
  offer: PodScheduleControlOffer;
  ownerId: string;
  vaultOwnerToken?: string;
  recentScheduleId?: string;
  onViewed?: (taskId?: string) => void;
  disabled: boolean;
  onSettled: (task: ScheduledTask, state: "paused" | "scheduled" | "pending_delivery") => void;
  onDismiss: () => void;
}) {
  const [client] = useState(() => new PodScheduledTasksClient(ownerId));
  const [status, setStatus] = useState<ScheduledTasksStatus | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [showOtherRuns, setShowOtherRuns] = useState(false);
  const [error, setError] = useState("");
  const [acting, setActing] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const request = useRef<AbortController | null>(null);
  const attempted = useRef(false);
  const viewing = offer.operation === "view";
  const pause = offer.operation === "pause";
  const label = viewing ? "Scheduled run" : pause ? "Pause run" : "Resume run";

  useEffect(() => {
    const requestScope = new AbortController();
    request.current = requestScope;
    void client.status(requestScope.signal).then(value => {
      if (!requestScope.signal.aborted) setStatus(value);
    }).catch(() => {
      if (!requestScope.signal.aborted) setError("Couldn’t load scheduled runs. Check your agent and ask again.");
    });
    return () => requestScope.abort();
  }, [client, refreshCount]);

  const tasks = status?.tasks ?? [];
  const parts = offer.query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const matches = tasks.filter(task => {
    if (showOtherRuns) return viewing ||
      (pause ? task.state === "scheduled" || task.state === "pending_delivery" : task.state === "paused");
    if (offer.referToLast) return task.id === recentScheduleId;
    return parts.every(part => `${task.title} ${task.repeat}`.toLocaleLowerCase().includes(part));
  });
  const task = matches.find(item => item.id === selectedId) ?? (matches.length === 1 ? matches[0] : undefined);
  // An unresolved view also supersedes the previous reference so “pause it” cannot target a stale run.
  const reportedView = useRef<string | null | undefined>(undefined);
  const viewedId = task?.id ?? null;
  useEffect(() => {
    if (!viewing || !onViewed || reportedView.current === viewedId) return;
    reportedView.current = viewedId;
    onViewed(viewedId ?? undefined);
  }, [viewing, onViewed, viewedId]);

  const canControl = task && (pause
    ? task.state === "scheduled" || task.state === "pending_delivery"
    : task.state === "paused" && status?.available);
  const alreadySet = task && (pause ? task.state === "paused" : task.state === "scheduled");
  const canReview = viewing && task?.capability === ONE_TASK_TEMPLATE &&
    task.state === "needs_review" && task.last_run?.state === "needs_review" &&
    task.review_available && Boolean(vaultOwnerToken);

  function exitReview() {
    setReviewing(false);
    setStatus(null);
    setError("");
    setRefreshCount(count => count + 1);
  }

  async function confirm() {
    const signal = request.current?.signal;
    if (offer.operation === "view" || disabled || !task || !canControl || !signal || signal.aborted || attempted.current) return;
    attempted.current = true;
    setActing(true);
    try {
      const updated = await client.control(task, offer.operation, signal);
      if (signal.aborted) return;
      const state = updated.state;
      if ((pause && state === "paused") || (!pause && (state === "scheduled" || state === "pending_delivery"))) {
        onSettled(updated, state);
      } else {
        setError("The run changed. Check its current state before asking again.");
      }
    } catch (error) {
      if (!signal.aborted) setError((error instanceof PodScheduleError && scheduledRunBlockMessage(error.code)) ||
        "Couldn’t confirm the change. Check the current run before asking again.");
    } finally {
      if (!signal.aborted) setActing(false);
    }
  }

  function renderResult(run: ScheduledRun) {
    if (!task || !run.id || (run.state !== "completed" && run.state !== "failed")) return null;
    return <AgentRunResult key={run.id} client={client} task={task} occurrenceId={run.id} disabled={disabled} />;
  }

  return <section aria-label={label} className="my-3 max-w-xl space-y-2 text-sm">
    {error ? <p role="alert">{error}</p> : !status ? <p role="status">Checking scheduled runs…</p> :
      task && viewing ? <>
        <p className="font-medium">{task.title}</p>
        <ScheduledRunInformation task={task} renderResult={renderResult} />
        {canReview && vaultOwnerToken && (reviewing
          ? <ScheduledRunApprovalDialog inline key={`${task.id}:${task.revision}`}
            task={task} client={client} vaultOwnerToken={vaultOwnerToken} onExit={exitReview} />
          : <Button type="button" disabled={disabled} onClick={() => setReviewing(true)}>Review action</Button>)}
      </> :
      task ? <>
        <p className="font-medium">{task.title}</p>
        {canControl && <Button type="button" disabled={disabled || acting || attempted.current}
          onClick={() => void confirm()}>{acting ? "Updating…" : label}</Button>}
        {alreadySet && <p>{pause ? "This run is already paused." : "This run is already scheduled."}</p>}
        {!canControl && !alreadySet && <p>
          {!pause && !status.available ? (scheduledRunBlockMessage(status.code) ?? "Connect and unlock your private agent, then try resuming.")
            : `This run is ${task.state.replaceAll("_", " ")}. It can’t be ${pause ? "paused" : "resumed"} from that state.`}
        </p>}
      </> : matches.length ? <>
        <p>Which run do you mean?</p>
        <div className="flex flex-wrap gap-2">
          {matches.map(item => <Button key={item.id} type="button" variant="plain" disabled={disabled}
            onClick={() => setSelectedId(item.id)}>{item.title} · {item.repeat} · {new Date(item.next_run_at * 1000).toLocaleString()}</Button>)}
        </div>
      </> : <>
        <p>{showOtherRuns ? "There are no runs that can be changed right now."
          : offer.referToLast ? "I couldn’t find a recent run to change in this chat."
          : "No scheduled runs match that name."}</p>
        {!showOtherRuns && tasks.length > 0 && <Button type="button" variant="plain" disabled={disabled}
          onClick={() => setShowOtherRuns(true)}>Choose another run</Button>}
      </>}
    {!reviewing && <Button type="button" variant="plain" disabled={acting} onClick={onDismiss}>Dismiss</Button>}
  </section>;
}
