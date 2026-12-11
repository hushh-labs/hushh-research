"use client";

import { useEffect, useState } from "react";
import { AgentRunResult } from "@/components/scheduled-tasks/agent-run-result";
import { ScheduledRunInformation } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { areScheduledTasksAvailable, PodScheduledTasksClient, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

export function GoalScheduledRuns({ goalId, ownerId }: { goalId: string; ownerId: string }) {
  const [client] = useState(() => new PodScheduledTasksClient(ownerId));
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);

  useEffect(() => {
    if (!areScheduledTasksAvailable()) return;
    const operation = new AbortController();
    void client.listForGoal(goalId, operation.signal).then(value => {
      if (!operation.signal.aborted) setTasks(value);
    }).catch(() => {
      // Existing deployments may not offer goal-scoped results.
    });
    return () => operation.abort();
  }, [client, goalId]);

  if (!tasks.length) return null;
  return <section aria-label="Scheduled runs" className="space-y-2 border-t border-border pt-4">
    <h2 className="font-semibold">Scheduled runs</h2>
    <ul className="divide-y divide-border">
      {tasks.map(task => <li key={task.id} className="space-y-1 py-3 text-sm">
        <p className="font-medium">{task.title}</p>
        <ScheduledRunInformation task={task} renderResult={run => run.id &&
          (run.state === "completed" || run.state === "failed") &&
          <AgentRunResult key={run.id} client={client} task={task} occurrenceId={run.id} />} />
      </li>)}
    </ul>
  </section>;
}
