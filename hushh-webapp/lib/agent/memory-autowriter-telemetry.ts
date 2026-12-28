"use client";

import { toCountBucket, toDurationBucket, trackEvent } from "@/lib/observability/client";
import {
  WIKI_PROJECTION_ERROR_CODES,
  type EventPayloadFor,
} from "@/lib/observability/events";

type Measurement = EventPayloadFor<"one_memory_autowriter">;
type WikiProjectionMeasurement = EventPayloadFor<"one_wiki_projection_sync">;
type ConnectorMemoryMeasurement = EventPayloadFor<"one_connector_memory_saved">;
type GoalTaskProgressionMeasurement = EventPayloadFor<"one_goal_task_progressed">;

const WIKI_PROJECTION_ERROR_SET: ReadonlySet<string> = new Set(WIKI_PROJECTION_ERROR_CODES);

function record(operation: Measurement["operation"], source: Measurement["source_kind"], count: number,
  outcome: Measurement["outcome"], elapsedMs: number): void {
  try {
    trackEvent("one_memory_autowriter", {
      operation,
      source_kind: source,
      outcome,
      ops_bucket: toCountBucket(count),
      duration_ms_bucket: toDurationBucket(elapsedMs),
    });
  } catch {
    // The encrypted write and its original error always own the result.
  }
}

/** Map an internal Wiki projection failure to a closed WIKI_PKM_* error bucket without message text. */
export function classifyWikiProjectionError(error: unknown): WikiProjectionMeasurement["error_code"] {
  const raw =
    typeof error === "string"
      ? error.trim()
      : error instanceof Error
        ? error.message.trim()
        : "";
  if (!raw || raw === "none") return "WIKI_PKM_SYNC_FAILED";
  if (WIKI_PROJECTION_ERROR_SET.has(raw)) {
    return raw as WikiProjectionMeasurement["error_code"];
  }
  const match = raw.match(/\b(WIKI_PKM_[A-Z_]+)\b/);
  if (match?.[1] && WIKI_PROJECTION_ERROR_SET.has(match[1])) {
    return match[1] as WikiProjectionMeasurement["error_code"];
  }
  return "WIKI_PKM_SYNC_FAILED";
}

/** Content-free counters for Personal Wiki -> PKM projection queue runs. */
export function recordWikiProjectionSync(input: {
  trigger: WikiProjectionMeasurement["trigger"];
  outcome: WikiProjectionMeasurement["outcome"];
  materializedCount?: number;
  candidateCount?: number;
  conflictedCount?: number;
  retractedCount?: number;
  errorCode?: WikiProjectionMeasurement["error_code"];
  elapsedMs?: number;
}): void {
  try {
    const errorCode =
      input.outcome === "error"
        ? (input.errorCode && input.errorCode !== "none" ? input.errorCode : "WIKI_PKM_SYNC_FAILED")
        : "none";
    trackEvent("one_wiki_projection_sync", {
      trigger: input.trigger,
      outcome: input.outcome,
      materialized_bucket: toCountBucket(Math.max(0, input.materializedCount ?? 0)),
      candidate_bucket: toCountBucket(Math.max(0, input.candidateCount ?? 0)),
      conflicted_bucket: toCountBucket(Math.max(0, input.conflictedCount ?? 0)),
      retracted_bucket: toCountBucket(Math.max(0, input.retractedCount ?? 0)),
      error_code: errorCode,
      duration_ms_bucket: toDurationBucket(Math.max(0, input.elapsedMs ?? 0)),
    });
  } catch {
    // Projection sync errors and vault writes own the outcome; sink errors are isolated.
  }
}

/** Content-free counter for verified connector memory commits (Gmail, Plaid, etc.). */
export function recordConnectorMemorySaved(input: {
  connector: ConnectorMemoryMeasurement["connector"];
  outcome: ConnectorMemoryMeasurement["outcome"];
  opsCount?: number;
  elapsedMs?: number;
}): void {
  try {
    trackEvent("one_connector_memory_saved", {
      connector: input.connector,
      outcome: input.outcome,
      ops_bucket: toCountBucket(Math.max(0, input.opsCount ?? 0)),
      duration_ms_bucket: toDurationBucket(Math.max(0, input.elapsedMs ?? 0)),
    });
  } catch {
    // Sink failures must never disrupt connector memory commits.
  }
}

/** Content-free counter for committed Goals and Tasks progression deltas. */
export function recordGoalTaskProgressed(input: {
  outcome: GoalTaskProgressionMeasurement["outcome"];
  completedTasks?: number;
  progressedGoals?: number;
  elapsedMs?: number;
}): void {
  try {
    trackEvent("one_goal_task_progressed", {
      outcome: input.outcome,
      completed_tasks_bucket: toCountBucket(Math.max(0, input.completedTasks ?? 0)),
      progressed_goals_bucket: toCountBucket(Math.max(0, input.progressedGoals ?? 0)),
      duration_ms_bucket: toDurationBucket(Math.max(0, input.elapsedMs ?? 0)),
    });
  } catch {
    // Sink failures must never disrupt pod goals persistence.
  }
}

/** A prepared change that stopped before a write: refused, waiting for the owner, or turned down. */
export function recordMemoryCheck(source: Measurement["source_kind"], count: number,
  outcome: "rejected" | "held" | "declined"): void {
  record("check", source, count, outcome, 0);
}

/** Only fixed labels and buckets cross the analytics boundary. No content, error or identity. */
export async function measureMemoryOperation<T>(
  operation: Measurement["operation"],
  source: Measurement["source_kind"],
  count: number,
  run: () => Promise<T>,
  classify: (result: T) => Measurement["outcome"],
): Promise<T> {
  const start = performance.now();
  let outcome: Measurement["outcome"] = "failed";
  try {
    const result = await run();
    outcome = classify(result);
    return result;
  } finally {
    record(operation, source, count, outcome, performance.now() - start);
  }
}
