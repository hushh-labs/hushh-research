import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateAndSanitizeEvent } from "@/lib/observability/schema";
import { emptyMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { memoryClaimId, reconcileMemoryV3 } from "@/lib/pkm/memory-v3";
import { exchangeReviewedPodFacts, mergePodAdditions } from "@/lib/pkm/pod-reviewed-facts";

const calls = vi.hoisted(() => ({
  write: vi.fn(), exchange: vi.fn(), policy: vi.fn(), read: vi.fn(), review: vi.fn(), toast: vi.fn(), clear: vi.fn(),
  trackEvent: vi.fn(),
}));
vi.mock("@/lib/observability/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/observability/client")>()),
  trackEvent: calls.trackEvent,
}));
vi.mock("@/lib/services/pod-memory-document-sync", () => ({ syncMemoryDocumentToPod: calls.exchange }));
vi.mock("@/lib/agent/agent-pkm-auto-save-policy", () => ({
  loadAgentPkmAutoSavePolicy: calls.policy, AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT: "2026-09-04T00:00:00.000Z",
}));
vi.mock("@/lib/pkm/markdown-memory", () => ({
  asksBeforeSavingMemory: calls.review, loadOlderNotesSource: calls.read, peekMemoryProvenance: () => undefined,
  replaceChatMarkdownMemory: calls.write,
}));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: calls.clear }));
vi.mock("@/lib/agent/memory-save-receipt", () => ({ showMemorySaved: calls.toast }));

const session = { userId: "fixture", vaultKey: "fixture", vaultOwnerToken: "fixture" };
const base = {
  current: emptyMemoryV2(), updatedAt: "2026-12-22T12:00:00Z", index: null, deletedFactLabels: [], revisions: [],
  checkpoint: { version: 1 as const, editGeneration: 4, conversations: {}, requests: [] },
  classic: { memory: "", soul: "", identity: "" },
};
beforeEach(() => {
  vi.resetAllMocks();
  calls.read.mockResolvedValue(base);
  calls.review.mockReturnValue(false);
  calls.policy.mockResolvedValue({ enabled: true });
  calls.write.mockResolvedValue({ success: true });
});

describe("background review to unlocked owner", () => {
  it("adds only new facts through the encrypted versioned write without replacing the four files", async () => {
    await exchangeReviewedPodFacts(() => session);
    const send = calls.exchange.mock.calls[0]![0];
    expect(send.markdown).toBe(base.current);
    await send.exchange(["Likes chai", "Likes chai"]);
    const write = calls.write.mock.calls[0]![0];
    expect(write).toMatchObject({ expectedMarkdown: base.current, expectedPersisted: true,
      expectedCheckpoint: base.checkpoint, checkpoint: base.checkpoint, revisionReason: "pod_background",
      confirmation: { authorizationMode: "product_default_auto_save_policy" } });
    for (const slug of ["memory", "identity", "soul", "style"])
      expect(readMemoryV2Page(write.markdown, slug)).toEqual(readMemoryV2Page(base.current, slug));
    expect(readMemoryV2Page(write.markdown, "pod-updates")?.body.match(/Likes chai/g)).toHaveLength(1);
    expect(calls.toast).toHaveBeenCalledOnce();
    expect(calls.clear).toHaveBeenCalledOnce();
    expect(await mergePodAdditions({ ...base, current: write.markdown }, ["Likes chai"])).toBeNull();
  });

  it("never imports tombstones or overwrites manual text", async () => {
    const index = await reconcileMemoryV3({ previous: null, previousMarkdown: base.current, markdown: base.current, source: "app" });
    index.tombstones.push(await memoryClaimId("Likes coffee"));
    const merged = await mergePodAdditions({ ...base, index }, ["LIKES COFFEE!", "Likes tea"]);
    expect(merged).not.toContain("COFFEE");
    expect(merged).toContain("Likes tea");
    const manual = spliceMemoryV2Page(base.current, "pod-updates", "# My notes", { owner: true, folder: "notes" });
    expect(await mergePodAdditions({ ...base, current: manual }, ["Likes tea"])).toBeNull();
  });

  it.each(["<!-- PAGE: identity -->", "Line\n- another", "Card: 4111 1111 1111 1111", "password: synthetic-value"])(
    "rejects structural or protected batches at the browser boundary (case %#)", async item => {
      expect(await mergePodAdditions(base, ["Valid fact", item])).toBeNull();
    });

  it("requests hold when Ask is enabled or the owner has disabled automatic writes", async () => {
    calls.review.mockReturnValue(true);
    await exchangeReviewedPodFacts(() => session);
    calls.review.mockReturnValue(false);
    calls.policy.mockResolvedValue({ enabled: false });
    await exchangeReviewedPodFacts(() => session);
    expect(calls.exchange.mock.calls.map(([request]) => request.exchange)).toEqual([false, false]);
    expect(calls.write).not.toHaveBeenCalled();
  });

  it("discards an answer delivered after a switch, lock or policy revocation", async () => {
    let live: typeof session | null = session;
    await exchangeReviewedPodFacts(() => live);
    const { exchange } = calls.exchange.mock.calls[0]![0];
    live = null;
    await exchange(["Likes tea"]);
    live = { ...session, userId: "other" };
    await exchange(["Likes tea"]);
    live = session;
    calls.review.mockReturnValue(true);
    await exchange(["Likes tea"]);
    expect(calls.write).not.toHaveBeenCalled();
  });

  it("checks the unlocked owner again after loading the policy", async () => {
    let live = session;
    calls.policy.mockImplementationOnce(async () => {
      live = { ...session, userId: "second" };
      return { enabled: true };
    });
    await exchangeReviewedPodFacts(() => live);
    expect(calls.exchange).not.toHaveBeenCalled();
  });

  it("never announces failed CAS or consumes the pending queue on conflict", async () => {
    calls.write.mockResolvedValue({ conflict: true, success: false });
    await exchangeReviewedPodFacts(() => session);
    await calls.exchange.mock.calls[0]![0].exchange(["Likes tea"]);
    expect(calls.toast).not.toHaveBeenCalled();
    expect(calls.exchange).toHaveBeenCalledOnce();
    const commit = calls.trackEvent.mock.calls.find(
      ([name, payload]) => name === "one_memory_autowriter" && payload.operation === "commit",
    );
    expect(commit?.[1]).toMatchObject({ operation: "commit", source_kind: "import", outcome: "conflict", ops_bucket: "1" });
  });

  it("emits schema-valid, content-free autowriter telemetry across compile, check, and commit outcomes", async () => {
    const secretFact = "Private cardiology clinic on Cedar Ave";
    await exchangeReviewedPodFacts(() => session);
    const { exchange } = calls.exchange.mock.calls[0]![0];
    await exchange([secretFact]);

    expect(calls.trackEvent.mock.calls.map(([name, payload]) => [name, payload.operation, payload.source_kind, payload.outcome, payload.ops_bucket])).toEqual([
      ["one_memory_autowriter", "compile", "import", "prepared", "1"],
      ["one_memory_autowriter", "commit", "import", "saved", "1"],
    ]);

    // Hold when Ask-before-saving turns on before write, and reject when session locks.
    calls.trackEvent.mockClear();
    calls.review.mockReturnValue(true);
    await exchange([secretFact]);
    expect(calls.trackEvent.mock.calls.map(([, payload]) => [payload.operation, payload.outcome])).toEqual([
      ["compile", "prepared"],
      ["check", "held"],
    ]);

    // Validate every emitted payload against the production observability schema and assert zero content/owner leakage.
    for (const [name, payload] of calls.trackEvent.mock.calls) {
      const checked = validateAndSanitizeEvent(name, {
        env: "uat", platform: "web", event_category: "system", app_version: "1.0.0", ...payload,
      });
      expect(checked.fatal).toBe(false);
      expect(checked.ok).toBe(true);
    }
    const serialized = JSON.stringify(calls.trackEvent.mock.calls);
    expect(serialized).not.toContain(secretFact);
    expect(serialized).not.toContain("cardiology");
    expect(serialized).not.toContain(session.userId);
  });
});
