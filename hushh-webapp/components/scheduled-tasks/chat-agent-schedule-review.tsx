"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/lib/morphy-ux/button";
import type { PodScheduleProposal } from "@/lib/agent/pod-schedule-proposal";
import { ONE_TASK_TEMPLATE, PodScheduledTasksClient, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

type Terms = Parameters<PodScheduledTasksClient["scheduleOne"]>[0];

export function ChatAgentScheduleReview({
  proposal, ownerId, disabled, onReply, onDismiss, onScheduled,
}: {
  proposal: PodScheduleProposal;
  ownerId: string;
  disabled: boolean;
  onReply: (text: string) => void;
  onDismiss: () => void;
  onScheduled: (state: "scheduled" | "running" | "completed", id: string) => void;
}) {
  const [client] = useState(() => new PodScheduledTasksClient(ownerId));
  const [acting, setActing] = useState(false);
  const [notice, setNotice] = useState("");
  const approved = useRef<Terms | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const repeat = proposal.repeat === "weekdays" ? "weekly" : proposal.repeat;
  const repeating = repeat !== "once";
  const firstRun = proposal.runAt;
  const expiry = repeating ? proposal.endsAt : firstRun === null ? null : firstRun + 1800;
  const format = new Intl.DateTimeFormat(undefined, {
    timeZone: proposal.timezone, dateStyle: "medium", timeStyle: "short",
  });
  const displayTime = (value: number) => format.format(value * 1000);
  const timeMissing = firstRun === null || expiry === null || expiry <= firstRun;

  async function confirm() {
    if (request.current || disabled || timeMissing || firstRun === null || expiry === null) return;
    const operation = new AbortController();
    request.current = operation;
    setActing(true);
    setNotice("");
    try {
      if (!approved.current) {
        if (firstRun < Date.now() / 1000 + 60) {
          setNotice("Choose a time at least a minute from now.");
          return;
        }
        const status = await client.status(operation.signal);
        if (operation.signal.aborted) return;
        if (!status.available || !status.templates.includes(ONE_TASK_TEMPLATE)) {
          setNotice("Scheduled runs are unavailable on your private agent.");
          return;
        }
        if (repeating && !status.repeat_modes?.includes(repeat)) {
          setNotice("Your private agent doesn’t support this repeat interval. Choose another one.");
          return;
        }
        if (!status.authorization_limit_at || expiry > status.authorization_limit_at) {
          setNotice("Choose an earlier time within your approved access.");
          return;
        }
        approved.current = {
          title: proposal.title, goal: proposal.instruction, runAt: firstRun, expiresAt: expiry,
          timezone: proposal.timezone, requestId: crypto.randomUUID(),
          ...(repeating ? {
            recurrence: {
              repeat,
              ...(proposal.repeat === "weekdays" ? { weekdays: [0, 1, 2, 3, 4] } : {}),
            },
          } : {}),
        };
      }
      const task: ScheduledTask = await client.scheduleOne(approved.current, operation.signal);
      if (operation.signal.aborted) return;
      if (task.state === "scheduled" || task.state === "running" || task.state === "completed") {
        onScheduled(task.state, task.id);
      } else {
        setNotice("Check Tasks for the current state of this run.");
      }
    } catch {
      if (!operation.signal.aborted) {
        setNotice(approved.current
          ? "Scheduling couldn’t be confirmed. Check Tasks or retry this same request."
          : "Couldn’t reach your private agent. Try again.");
      }
    } finally {
      request.current = null;
      if (!operation.signal.aborted) setActing(false);
    }
  }

  return <section aria-label="Scheduled run proposal" className="my-3 max-w-xl space-y-2 text-sm">
    <p className="font-medium">{proposal.title}</p>
    <p>{proposal.instruction}</p>
    <p className="text-muted-foreground">
      {firstRun !== null ? `${displayTime(firstRun)} · ${proposal.timezone} · ` : ""}
      {proposal.repeat.charAt(0).toUpperCase() + proposal.repeat.slice(1)}
      {repeating && !timeMissing && expiry !== null ? ` through ${displayTime(expiry)}` : ""}
    </p>
    {timeMissing && <p>{firstRun === null ? "When should it start?" : "When should the repeating run end?"}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="flex flex-wrap gap-2">
      {!timeMissing && <Button type="button" disabled={disabled || acting} onClick={() => void confirm()}>
        {acting ? "Scheduling…" : approved.current ? "Retry scheduling" : "Confirm schedule"}
      </Button>}
      {!timeMissing && !approved.current && <Button type="button" variant="plain" disabled={disabled || acting}
        onClick={() => onReply("I'd like to change when this run starts. Ask me for the new time.")}>Change time</Button>}
      <Button type="button" variant="plain" disabled={disabled || acting} onClick={onDismiss}>Dismiss</Button>
    </div>
  </section>;
}
