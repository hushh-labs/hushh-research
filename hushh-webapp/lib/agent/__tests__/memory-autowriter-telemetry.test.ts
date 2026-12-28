import { afterEach, describe, expect, it, vi } from "vitest";
import { validateAndSanitizeEvent } from "@/lib/observability/schema";
import {
  classifyWikiProjectionError,
  measureMemoryOperation,
  recordConnectorMemorySaved,
  recordGoalTaskProgressed,
  recordMemoryCheck,
  recordWikiProjectionSync,
} from "../memory-autowriter-telemetry";

const track = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/observability/client")>(),
  trackEvent: track,
}));

afterEach(() => { track.mockReset(); vi.restoreAllMocks(); });

describe("autowriter measurements", () => {
  it("removes content and bucketizes both dimensions before dispatch", async () => {
    vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(310);
    const proposal = { markdown: "private note" };
    expect(await measureMemoryOperation("compile", "import", 3, async () => proposal, () => "prepared")).toBe(proposal);
    expect(track.mock.calls).toEqual([["one_memory_autowriter", {
      operation: "compile", source_kind: "import", outcome: "prepared",
      ops_bucket: "2_5", duration_ms_bucket: "100ms_300ms",
    }]]);
  });

  it("records why a prepared change stopped, and a broken adapter cannot stop the chat", () => {
    for (const outcome of ["rejected", "held", "declined"] as const) recordMemoryCheck("chat", 2, outcome);
    expect(track.mock.calls.map(([name, row]) => [name, row.operation, row.outcome, row.ops_bucket])).toEqual(
      ["rejected", "held", "declined"].map(outcome => ["one_memory_autowriter", "check", outcome, "2_5"]));
    for (const [, row] of track.mock.calls) {
      expect(validateAndSanitizeEvent("one_memory_autowriter", {
        env: "uat", platform: "web", event_category: "system", app_version: "1.0.0", ...row }).fatal).toBe(false);
    }
    track.mockImplementation(() => { throw new Error("sink"); });
    expect(() => recordMemoryCheck("chat", 1, "held")).not.toThrow();
  });

  it("rejects every non-enum value and strips unexpected fields in the production schema", () => {
    const sample = { operation: "commit", source_kind: "chat", outcome: "saved",
      ops_bucket: "1", duration_ms_bucket: "lt_100ms" } as const;
    const event = { env: "uat", platform: "web", event_category: "system", app_version: "1.0.0", ...sample } as const;
    const extra = { ...event, owner_id: "private", content: "private" };
    const clean = validateAndSanitizeEvent("one_memory_autowriter", extra);
    expect(clean.fatal).toBe(false);
    expect(clean.sanitized).toEqual(event);
    for (const key of Object.keys(sample)) {
      expect(validateAndSanitizeEvent("one_memory_autowriter", { ...event, [key]: "private" }).fatal).toBe(true);
    }
  });

  it("keeps the original write error private and isolates a broken analytics adapter", async () => {
    const error = new Error("private");
    track.mockImplementation(() => { throw new Error("sink"); });
    await expect(measureMemoryOperation("commit", "chat", 1, async () => { throw error; }, () => "saved")).rejects.toBe(error);
    expect(track.mock.calls[0]?.[1]).toMatchObject({ outcome: "failed" });
    expect(JSON.stringify(track.mock.calls)).not.toContain("private");
    await expect(measureMemoryOperation("commit", "chat", 1, async () => 42, () => "saved")).resolves.toBe(42);
  });

  it("validates Wiki projection, connector memory, and goal progression events under closed schemas", () => {
    expect(classifyWikiProjectionError(new Error("WIKI_PKM_INVENTORY_INCOMPLETE"))).toBe(
      "WIKI_PKM_INVENTORY_INCOMPLETE",
    );
    expect(classifyWikiProjectionError(new Error("WIKI_PKM_RETRACTION_INCOMPLETE"))).toBe(
      "WIKI_PKM_RETRACTION_INCOMPLETE",
    );
    expect(classifyWikiProjectionError(new Error("private vault details"))).toBe(
      "WIKI_PKM_SYNC_FAILED",
    );

    recordWikiProjectionSync({
      trigger: "saved",
      outcome: "synced",
      materializedCount: 3,
      candidateCount: 1,
      conflictedCount: 0,
      retractedCount: 1,
      elapsedMs: 140,
    });
    recordWikiProjectionSync({
      trigger: "backfill",
      outcome: "error",
      errorCode: "WIKI_PKM_RETRACTION_INCOMPLETE",
      elapsedMs: 420,
    });
    recordConnectorMemorySaved({
      connector: "gmail",
      outcome: "saved",
      opsCount: 1,
      elapsedMs: 85,
    });
    recordGoalTaskProgressed({
      outcome: "saved",
      completedTasks: 2,
      progressedGoals: 1,
      elapsedMs: 180,
    });

    const baseCtx = { env: "uat", platform: "web", event_category: "system", app_version: "1.0.0" } as const;
    for (const [name, payload] of track.mock.calls) {
      const checked = validateAndSanitizeEvent(name, {
        ...baseCtx,
        ...payload,
        owner_id: "private-owner",
        content: "private-text",
      });
      expect(checked.fatal).toBe(false);
      expect(checked.sanitized).toEqual({ ...baseCtx, ...payload });
    }

    // Undeclared closed-set values must fatally reject the entire event.
    expect(
      validateAndSanitizeEvent("one_wiki_projection_sync", {
        ...baseCtx,
        ...(track.mock.calls[0]?.[1] as Record<string, unknown>),
        error_code: "private_error_string_longer_than_24_chars",
      } as never).fatal,
    ).toBe(true);
    expect(
      validateAndSanitizeEvent("one_connector_memory_saved", {
        ...baseCtx,
        ...(track.mock.calls[2]?.[1] as Record<string, unknown>),
        connector: "private_connector",
      } as never).fatal,
    ).toBe(true);
    expect(
      validateAndSanitizeEvent("one_goal_task_progressed", {
        ...baseCtx,
        ...(track.mock.calls[3]?.[1] as Record<string, unknown>),
        outcome: "private_outcome",
      } as never).fatal,
    ).toBe(true);

    // Sink failure can never throw out of any counter helper.
    track.mockImplementation(() => { throw new Error("sink"); });
    expect(() => recordWikiProjectionSync({ trigger: "saved", outcome: "unchanged" })).not.toThrow();
    expect(() => recordConnectorMemorySaved({ connector: "plaid", outcome: "saved", opsCount: 2 })).not.toThrow();
    expect(() => recordGoalTaskProgressed({ outcome: "saved", completedTasks: 1, progressedGoals: 0 })).not.toThrow();
  });
});
