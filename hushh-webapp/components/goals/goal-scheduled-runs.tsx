"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { AgentRunResult } from "@/components/scheduled-tasks/agent-run-result";
import { ScheduledRunInformation } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { areScheduledTasksAvailable, PodScheduledTasksClient, scheduledTaskHref, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

export function useGoalScheduledRuns(ownerId: string, goalId: string | null) {
  const client = useMemo(() => new PodScheduledTasksClient(ownerId), [ownerId]);
  const [result, setResult] = useState<{ ownerId: string; goalId: string; tasks: ScheduledTask[] } | null>(null);

  useEffect(() => {
    if (!goalId || !areScheduledTasksAvailable()) return;
    const operation = new AbortController();
    void client.listForGoal(goalId, operation.signal).then(value => {
      if (!operation.signal.aborted) setResult({ ownerId, goalId, tasks: value });
    }).catch(() => {
      // Existing deployments may not offer goal-scoped results.
    });
    return () => operation.abort();
  }, [client, goalId, ownerId]);
  return { client, tasks: result?.ownerId === ownerId && result?.goalId === goalId ? result.tasks : [] };
}

export function GoalScheduledRuns({ client, tasks }: ReturnType<typeof useGoalScheduledRuns>) {
  if (!tasks.length) return null;
  return <section aria-label="Scheduled work" className="space-y-2 border-t border-border pt-4">
    <h2 data-one-type-role="label" className="text-one-label font-semibold text-foreground">Scheduled work</h2>
    <ul className="divide-y divide-border">
      {tasks.map(task => <li key={task.id} className="space-y-1 py-3 text-one-body">
        <p className="font-medium text-foreground">{task.title}</p>
        <ScheduledRunInformation task={task} renderResult={run => run.id &&
          (run.state === "completed" || run.state === "failed") &&
          <AgentRunResult key={run.id} client={client} task={task} occurrenceId={run.id} />} />
        {task.approval_needed && (
          <Button size="compact" asChild><Link href={scheduledTaskHref(task.id)}>Review in Tasks</Link></Button>
        )}
      </li>)}
    </ul>
  </section>;
}
