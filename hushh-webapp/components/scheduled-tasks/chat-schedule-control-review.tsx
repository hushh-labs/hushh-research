"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import type { PodScheduleControlOffer } from "@/lib/agent/pod-schedule-proposal";
import { AgentRunResult } from "@/components/scheduled-tasks/agent-run-result";
import { ScheduledRunApprovalDialog } from "@/components/scheduled-tasks/scheduled-run-approval-dialog";
import { ScheduledRunInformation } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import {
  ONE_TASK_TEMPLATE,
  PodScheduleError,
  PodScheduledTasksClient,
  formatLocalScheduleDateTime,
  scheduledRunBlockMessage,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTasksStatus,
} from "@/lib/services/pod-scheduled-tasks";

const CANCELLABLE_STATES = new Set<ScheduledTask["state"]>([
  "pending_delivery",
  "scheduled",
  "paused",
  "running",
  "needs_review",
]);

const CONTROL_PROGRESS = { pause: "Pausing…", resume: "Resuming…", cancel: "Cancelling…" } as const;
type ControlOperation = keyof typeof CONTROL_PROGRESS;

export function ChatScheduleControlReview({
  offer, ownerId, vaultOwnerToken, recentScheduleId, disabled, onViewed, onSettled, onDismiss,
}: {
  offer: PodScheduleControlOffer;
  ownerId: string;
  vaultOwnerToken?: string;
  recentScheduleId?: string;
  onViewed?: (taskId?: string) => void;
  disabled: boolean;
  onSettled: (
    task: ScheduledTask,
    state: "paused" | "scheduled" | "pending_delivery" | "cancelled" | "cancelling",
  ) => void;
  onDismiss: () => void;
}) {
  const [client] = useState(() => new PodScheduledTasksClient(ownerId));
  const [status, setStatus] = useState<ScheduledTasksStatus | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [showOtherRuns, setShowOtherRuns] = useState(false);
  const [error, setError] = useState("");
  const [pendingOperation, setPendingOperation] = useState<ControlOperation | null>(null);
  const acting = pendingOperation !== null;
  const [reviewing, setReviewing] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const request = useRef<AbortController | null>(null);
  const attempted = useRef(false);
  const viewing = offer.operation === "view";
  const pause = offer.operation === "pause";
  const cancelOp = offer.operation === "cancel";
  const label = viewing ? "Scheduled run" : cancelOp ? "Cancel run" : pause ? "Pause run" : "Resume run";

  useEffect(() => {
    const requestScope = new AbortController();
    request.current = requestScope;
    void client.status(requestScope.signal, ONE_TASK_TEMPLATE).then(value => {
      if (!requestScope.signal.aborted) setStatus(value);
    }).catch(() => {
      if (!requestScope.signal.aborted) setError("Could not load scheduled runs. Check your agent and ask again.");
    });
    return () => requestScope.abort();
  }, [client, refreshCount]);

  const tasks = status?.tasks ?? [];
  const parts = offer.query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const matches = tasks.filter(task => {
    if (showOtherRuns) {
      if (viewing) return true;
      if (cancelOp) return CANCELLABLE_STATES.has(task.state);
      return pause
        ? task.state === "scheduled" || task.state === "pending_delivery"
        : task.state === "paused";
    }
    if (offer.referToLast) return task.id === recentScheduleId;
    return parts.every(part => `${task.title} ${task.repeat}`.toLocaleLowerCase().includes(part));
  });
  const task = matches.find(item => item.id === selectedId) ?? (matches.length === 1 ? matches[0] : undefined);
  // An unresolved view also supersedes the previous reference so "pause it" cannot target a stale run.
  const reportedView = useRef<string | null | undefined>(undefined);
  const viewedId = task?.id ?? null;
  useEffect(() => {
    if (!viewing || !onViewed || reportedView.current === viewedId) return;
    reportedView.current = viewedId;
    onViewed(viewedId ?? undefined);
  }, [viewing, onViewed, viewedId]);

  const canCancel = Boolean(task && CANCELLABLE_STATES.has(task.state));
  const canControl = Boolean(
    task &&
      (cancelOp
        ? canCancel
        : pause
          ? task.state === "scheduled" || task.state === "pending_delivery"
          : task.state === "paused" && status?.available),
  );
  const alreadySet = Boolean(
    task &&
      (cancelOp
        ? task.state === "cancelled" || task.state === "cancelling"
        : pause
          ? task.state === "paused"
          : task.state === "scheduled"),
  );
  const canReview = viewing && task?.capability === ONE_TASK_TEMPLATE &&
    task.state === "needs_review" && task.last_run?.state === "needs_review" &&
    task.review_available && Boolean(vaultOwnerToken);

  function exitReview() {
    setReviewing(false);
    setStatus(null);
    setError("");
    setRefreshCount(count => count + 1);
  }

  async function runControlOperation(operation: ControlOperation) {
    const signal = request.current?.signal;
    if (disabled || !task || !signal || signal.aborted || attempted.current) return;
    if (operation === "cancel" && !canCancel) return;
    if (operation !== "cancel" && !canControl) return;
    attempted.current = true;
    setPendingOperation(operation);
    setError("");
    try {
      const updated = await client.control(task, operation, signal);
      if (signal.aborted) return;
      const state = updated.state;
      if (operation === "cancel") {
        if (state === "cancelled" || state === "cancelling") {
          onSettled(updated, state);
        } else {
          attempted.current = false;
          setError("The run changed. Check its current state before asking again.");
        }
        return;
      }
      if ((operation === "pause" && state === "paused") || (operation === "resume" && (state === "scheduled" || state === "pending_delivery"))) {
        onSettled(updated, state);
      } else {
        attempted.current = false;
        setError("The run changed. Check its current state before asking again.");
      }
    } catch (err) {
      attempted.current = false;
      if (!signal.aborted) {
        setError(
          (err instanceof PodScheduleError && scheduledRunBlockMessage(err.code)) ||
            "Could not confirm the change. Check the current run before asking again.",
        );
      }
    } finally {
      if (!signal.aborted) setPendingOperation(null);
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
        <div className="flex flex-wrap gap-2">
          {canReview && vaultOwnerToken && (reviewing
            ? <ScheduledRunApprovalDialog inline key={`${task.id}:${task.revision}`}
              task={task} client={client} vaultOwnerToken={vaultOwnerToken} onExit={exitReview} />
            : <Button className="min-h-11" type="button" disabled={disabled || acting} onClick={() => setReviewing(true)}>Review action</Button>)}
          {!reviewing && canCancel && (
            <Button className="min-h-11"
              type="button"
              variant="plain"
              disabled={disabled || acting || attempted.current}
              onClick={() => void runControlOperation("cancel")}
            >
              {pendingOperation === "cancel" ? CONTROL_PROGRESS.cancel : "Cancel run"}
            </Button>
          )}
        </div>
      </> :
      task ? <>
        <p className="font-medium">{task.title}</p>
        <p className="text-muted-foreground">
          {task.repeat} · {formatLocalScheduleDateTime(task.next_run_at, task.timezone)}
        </p>
        <div className="flex flex-wrap gap-2">
          {canControl && <Button className="min-h-11" type="button" disabled={disabled || acting || attempted.current}
            onClick={() => void runControlOperation(cancelOp ? "cancel" : pause ? "pause" : "resume")}>
            {pendingOperation === offer.operation ? CONTROL_PROGRESS[pendingOperation] : label}
          </Button>}
          {!cancelOp && canCancel && (
            <Button className="min-h-11"
              type="button"
              variant="plain"
              disabled={disabled || acting || attempted.current}
              onClick={() => void runControlOperation("cancel")}
            >
              {pendingOperation === "cancel" ? CONTROL_PROGRESS.cancel : "Cancel run"}
            </Button>
          )}
        </div>
        {alreadySet && <p>{cancelOp ? "This run is already cancelled." : pause ? "This run is already paused." : "This run is already scheduled."}</p>}
        {!canControl && !alreadySet && <p>
          {!pause && !cancelOp && !status.available ? (scheduledRunBlockMessage(status.code) ?? "Connect and unlock your private agent, then try resuming.")
            : `This run is ${task.state.replaceAll("_", " ")}. It cannot be ${cancelOp ? "cancelled" : pause ? "paused" : "resumed"} from that state.`}
        </p>}
      </> : matches.length ? <>
        <p>Which run do you mean?</p>
        <div className="flex flex-wrap gap-2">
          {matches.map(item => <Button className="h-auto min-h-11 whitespace-normal" key={item.id} type="button" variant="plain" disabled={disabled}
            onClick={() => setSelectedId(item.id)}>{item.title} · {item.repeat} · {formatLocalScheduleDateTime(item.next_run_at, item.timezone)}</Button>)}
        </div>
      </> : <>
        <p>{showOtherRuns ? "There are no runs that can be changed right now."
          : offer.referToLast ? "I could not find a recent run to change in this chat."
          : "No scheduled runs match that name."}</p>
        {!showOtherRuns && tasks.length > 0 && <Button className="min-h-11" type="button" variant="plain" disabled={disabled}
          onClick={() => setShowOtherRuns(true)}>Choose another run</Button>}
      </>}
    {!reviewing && <Button className="min-h-11" type="button" variant="plain" disabled={acting} onClick={onDismiss}>Dismiss</Button>}
  </section>;
}
