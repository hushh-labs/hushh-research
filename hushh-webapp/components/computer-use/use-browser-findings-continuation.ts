"use client";

import { useContext, useEffect, useMemo, useRef } from "react";

import { AgentConnectorContinuationContext } from "@/components/agent/connector-read-receipt";
import { getConnectorAdapter } from "@/lib/connections/connector-adapter-registry";
import type { DiscoveredBrowserTask } from "@/lib/services/computer-use-client";

const TERMINAL = new Set(["completed", "unavailable", "outcome_uncertain", "cancelled"]);

/**
 * A browser task that outlives One's reply still reports back unasked.
 *
 * The server marks a finished task whose result One has not given yet
 * (`findingsPending`). When the chat is idle (the continuation context is
 * null while a reply streams), this sends one hidden, typed `browser`
 * continuation turn; One then reads the result and answers in the same
 * conversation. `refresh` re-reads the task list after a task finishes or a
 * reply ends, so a result One already gave inside its reply is not repeated.
 */
export function useBrowserFindingsContinuation(
  rows: readonly DiscoveredBrowserTask[],
  conversationKey: string | undefined,
  refresh: () => void,
): void {
  const continuation = useContext(AgentConnectorContinuationContext);
  const sentRef = useRef(new Set<string>());
  const idle = continuation !== null;
  const mine = useMemo(
    () => rows.filter((row) => row.current && conversationKey && row.conversationId === conversationKey),
    [conversationKey, rows],
  );
  const finishedKey = mine
    .filter((row) => TERMINAL.has(row.phase))
    .map((row) => row.binding.taskId)
    .sort()
    .join(",");
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });

  // Re-read the list once per newly finished set of tasks, and whenever a
  // reply ends, so `findingsPending` reflects what One has already reported.
  useEffect(() => {
    if (idle && finishedKey) refreshRef.current();
  }, [finishedKey, idle]);

  useEffect(() => {
    if (!continuation) return;
    const pending = mine.filter(
      (row) => row.findingsPending && !sentRef.current.has(row.binding.taskId),
    );
    if (!pending.length) return;
    for (const row of pending) sentRef.current.add(row.binding.taskId);
    continuation.continueAfterConnectorSync(getConnectorAdapter("browser").buildContinuation());
  }, [continuation, mine]);
}
