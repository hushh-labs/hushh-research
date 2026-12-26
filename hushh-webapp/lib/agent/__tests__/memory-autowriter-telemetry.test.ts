import { afterEach, describe, expect, it, vi } from "vitest";
import { validateAndSanitizeEvent } from "@/lib/observability/schema";
import { measureMemoryOperation } from "../memory-autowriter-telemetry";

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
});
