"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { PodScheduledTasksClient, ScheduledRunResult, ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

export function AgentRunResult({ client, task, occurrenceId, className, disabled }: {
  client: PodScheduledTasksClient;
  task: ScheduledTask;
  occurrenceId: string;
  className?: string;
  disabled?: boolean;
}) {
  const [result, setResult] = useState<ScheduledRunResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function read() {
    if (request.current || disabled) return;
    const active = new AbortController();
    request.current = active;
    setLoading(true);
    setFailed(false);
    try {
      const value = await client.readRunResult(task, active.signal, occurrenceId);
      if (!active.signal.aborted) setResult(value);
    } catch {
      if (!active.signal.aborted) setFailed(true);
    } finally {
      request.current = null;
      if (!active.signal.aborted) setLoading(false);
    }
  }

  return (
    <div className={className ?? "my-2 space-y-2 whitespace-pre-wrap break-words"}>
      <h4>Run result</h4>
      {result ? (
        <>
          <p>{result.summary}</p>
          {result.checkpoint_notes?.map((note) => (
            <div key={note.id}>
              <h4>Saved note · {note.label}</h4>
              <p>{note.note}</p>
            </div>
          ))}
        </>
      ) : (
        <>
          {failed && <p role="status">The saved result couldn’t load.</p>}
          <Button variant="outline" size="compact" disabled={loading || disabled} onClick={() => void read()}>
            {loading ? "Loading result…" : failed ? "Try again" : "View result"}
          </Button>
        </>
      )}
    </div>
  );
}
