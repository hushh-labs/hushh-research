"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import type { PodScheduleProposal } from "@/lib/agent/pod-schedule-proposal";
import type { Goal } from "@/lib/goals/goal-model";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import type { TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import {
  ONE_TASK_TEMPLATE,
  PodScheduleError,
  PodScheduledTasksClient,
  formatLocalScheduleDateTime,
  scheduledRunBlockMessage,
  type ScheduledTask,
} from "@/lib/services/pod-scheduled-tasks";

type Terms = Parameters<PodScheduledTasksClient["scheduleOne"]>[0];

export function ChatAgentScheduleReview({
  requestId, proposal, ownerId, goalCredentials, disabled, onReply, onDismiss, onScheduled,
}: {
  /** The run is stored under this id, so confirming the same card again returns the same run. */
  requestId: string;
  proposal: PodScheduleProposal;
  ownerId: string;
  goalCredentials?: TodoWriteParams;
  disabled: boolean;
  onReply: (text: string) => void;
  onDismiss: () => void;
  onScheduled: (state: "scheduled" | "running" | "completed", id: string) => void;
}) {
  const [client] = useState(() => new PodScheduledTasksClient(ownerId));
  const [acting, setActing] = useState(false);
  const [notice, setNotice] = useState("");
  const [matchingGoals, setMatchingGoals] = useState<Goal[] | null>(null);
  const [selectedGoalId, setSelectedGoalId] = useState("");
  const approved = useRef<Terms | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const goalTitle = proposal.goalTitle;
  useEffect(() => {
    if (!goalTitle || !goalCredentials || goalCredentials.userId !== ownerId) return;
    let current = true;
    const normalizeTitle = (title: string) => title.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
    const wanted = normalizeTitle(goalTitle);
    void GoalsPkmService.loadWorkspace(goalCredentials, { fresh: true }).then(({ goals }) => {
      if (current) setMatchingGoals(goals.filter(goal =>
        goal.status === "active" && normalizeTitle(goal.title) === wanted));
    }).catch(() => {
      if (current) setMatchingGoals([]);
    });
    return () => { current = false; };
  }, [goalCredentials, goalTitle, ownerId]);
  const goal = matchingGoals?.find(item => item.id === selectedGoalId) ??
    (matchingGoals?.length === 1 ? matchingGoals[0] : undefined);
  const goalMissing = Boolean(goalTitle && !goal);

  const repeat = proposal.repeat === "weekdays" ? "weekly" : proposal.repeat;
  const repeating = repeat !== "once";
  const firstRun = proposal.runAt;
  const expiry = repeating ? proposal.endsAt : firstRun === null ? null : firstRun + 1800;
  const firstLabel = firstRun === null ? "" : formatLocalScheduleDateTime(firstRun, proposal.timezone);
  const lastLabel = repeating && expiry !== null ? formatLocalScheduleDateTime(expiry, proposal.timezone) : "";
  const timeMissing = !firstLabel || firstRun === null || expiry === null || expiry <= firstRun || (repeating && !lastLabel);

  async function confirm() {
    if (request.current || disabled || timeMissing || goalMissing || firstRun === null || expiry === null) return;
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
        const status = await client.status(operation.signal, ONE_TASK_TEMPLATE);
        if (operation.signal.aborted) return;
        if (!status.available || !status.templates.includes(ONE_TASK_TEMPLATE)) {
          setNotice(scheduledRunBlockMessage(status.code) ?? "Scheduled runs are unavailable on your private agent.");
          return;
        }
        if (goal && !status.goal_links_available) {
          setNotice("This private agent can’t link a run to a saved goal yet.");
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
          timezone: proposal.timezone, requestId,
          ...(goal ? { goalId: goal.id } : {}),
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
    } catch (error) {
      if (!operation.signal.aborted) {
        const refusal = error instanceof PodScheduleError ? scheduledRunBlockMessage(error.code) : null;
        setNotice(refusal ?? (approved.current
          ? "Scheduling couldn’t be confirmed. Check Tasks or retry this same request."
          : "Couldn’t reach your private agent. Try again."));
      }
    } finally {
      request.current = null;
      if (!operation.signal.aborted) setActing(false);
    }
  }

  return <section aria-label="Scheduled run proposal" className="my-3 max-w-xl space-y-2 break-words text-sm">
    <p className="font-medium">{proposal.title}</p>
    <p>{proposal.instruction}</p>
    <p className="text-muted-foreground">
      {firstLabel}
      <span className="block">{proposal.timezone} · {proposal.repeat.charAt(0).toUpperCase() + proposal.repeat.slice(1)}</span>
      {repeating && !timeMissing ? ` · Runs before ${lastLabel}` : ""}
    </p>
    {timeMissing && <p>{!firstLabel ? "When should it start?" : "When should the repeating run end?"}</p>}
    {goal && <p className="text-muted-foreground">Linked goal · {goal.title}</p>}
    {goalMissing && <div className="space-y-2">
      <p role="status">{!matchingGoals && goalCredentials ? "Checking your saved goals…"
        : matchingGoals?.length ? "Which saved goal should this run use?"
        : "I couldn’t find that active goal. Check its name or ask to schedule this without a goal."}</p>
      <div className="flex flex-wrap gap-2">
        {matchingGoals?.map(item => <Button className="h-auto min-h-11 whitespace-normal" key={item.id} type="button" variant="plain" disabled={disabled}
          onClick={() => setSelectedGoalId(item.id)}>{item.title} · {item.outcome}</Button>)}
      </div>
    </div>}
    {notice && <p role="status">{notice}</p>}
    <div className="flex flex-wrap gap-x-2 sm:gap-2">
      {!timeMissing && !goalMissing && <Button className="min-h-11 w-full sm:w-auto" type="button" disabled={disabled || acting} onClick={() => void confirm()}>
        {acting ? "Scheduling…" : approved.current ? "Retry scheduling" : "Confirm schedule"}
      </Button>}
      {!timeMissing && !approved.current && <Button className="min-h-11 flex-1 sm:flex-none" type="button" variant="plain" disabled={disabled || acting}
        onClick={() => onReply("I'd like to change when this run starts. Ask me for the new time.")}>Change time</Button>}
      <Button className="min-h-11 flex-1 sm:flex-none" type="button" variant="plain" disabled={disabled || acting} onClick={onDismiss}>Dismiss</Button>
    </div>
  </section>;
}
