"use client";

import { toCountBucket, toDurationBucket, trackEvent } from "@/lib/observability/client";
import type { EventPayloadFor } from "@/lib/observability/events";

type Measurement = EventPayloadFor<"one_memory_autowriter">;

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
