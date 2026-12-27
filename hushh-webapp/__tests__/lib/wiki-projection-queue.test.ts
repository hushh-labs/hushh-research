import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWikiProjectionQueue } from "@/lib/pkm/wiki-projection-queue";

const mock = vi.hoisted(() => ({
  project: vi.fn(), read: vi.fn(), peek: vi.fn(), unsubscribe: vi.fn(), status: vi.fn(),
  track: vi.fn(),
  notify: () => {},
}));
vi.mock("@/lib/observability/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/observability/client")>(),
  trackEvent: mock.track,
}));
vi.mock("@/lib/pkm/wiki-page-projection", () => ({ syncWikiPageProjections: mock.project }));
vi.mock("@/lib/pkm/wiki-projection-status", () => ({ publishProjectionStatus: mock.status }));
vi.mock("@/lib/pkm/markdown-memory", () => ({
  loadMarkdownMemory: mock.read,
  peekMarkdownMemory: mock.peek,
  subscribeMarkdownMemory: (_: string, fn: () => void) => {
    mock.notify = fn;
    return mock.unsubscribe;
  },
}));

describe("unlocked Wiki projection queue", () => {
  const page = (n: number) => "<!-- PAGE: memory -->\n- Fact " + n;
  let current = true;
  let queue: ReturnType<typeof createWikiProjectionQueue>;
  beforeEach(() => {
    vi.resetAllMocks();
    current = true;
    mock.peek.mockReturnValue({ markdown: page(1), persisted: true });
    mock.read.mockImplementation(async () => mock.peek());
    queue = createWikiProjectionQueue("owner", () => current ? {
      userId: "owner", vaultKey: "test", vaultOwnerToken: "fixture", isCurrent: () => current,
    } : null);
  });
  afterEach(() => queue.dispose());

  it("coalesces repeated loads and uses a diff only from the committed predecessor", async () => {
    await queue.backfill();
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledTimes(1));
    queue.saved({ markdown: page(1) });
    queue.saved({ markdown: page(2), previousMarkdown: page(1), changedPages: ["memory"] });
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledTimes(2));
    expect(mock.project.mock.calls[1]![1]).toMatchObject({ previousMarkdown: page(1), changedPages: ["memory"] });
    expect(mock.status).toHaveBeenLastCalledWith("owner", "idle", true);
  });

  it("waits for an authoritative cold read instead of replaying stale cached facts", async () => {
    let finish!: (value: unknown) => void;
    mock.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const load = queue.backfill();
    expect(mock.read).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    mock.notify();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(mock.project).not.toHaveBeenCalled();
    finish({ markdown: page(2), persisted: true });
    await load;
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledOnce());
    expect(mock.project.mock.calls[0]![1].markdown).toBe(page(2));
  });

  it("never uses the cache after a failed cold read, or overwrites a newer commit", async () => {
    mock.read.mockResolvedValueOnce(null);
    await queue.backfill();
    mock.notify();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(mock.project).not.toHaveBeenCalled();
    const load = queue.backfill();
    queue.saved({ markdown: page(3) });
    await load;
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledOnce());
    expect(mock.project.mock.calls[0]![1].markdown).toBe(page(3));
  });

  it("serializes writes and reconciles the newest full snapshot after a gap", async () => {
    let finish!: () => void;
    mock.project.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    queue.saved({ markdown: page(1) });
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledOnce());
    queue.saved({ markdown: page(2) });
    queue.saved({ markdown: page(3), previousMarkdown: page(2) });
    expect(mock.project).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledTimes(2));
    expect(mock.project.mock.calls[1]![1]).toMatchObject({ markdown: page(3), previousMarkdown: undefined });
  });

  it("drops pending work and invalidates an outstanding access check on lock", async () => {
    queue.saved({ markdown: page(1) });
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledOnce());
    queue.saved({ markdown: page(2) });
    current = false;
    queue.dispose();
    expect(mock.unsubscribe).toHaveBeenCalledOnce();
    expect(mock.project.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(() => mock.project.mock.calls[0]![0].check()).toThrow("Locked");
    await queue.backfill();
    expect(mock.project).toHaveBeenCalledOnce();
  });

  it("ignores uncommitted data and v1, retries the same revision on the next committed notification", async () => {
    mock.peek.mockReturnValueOnce({ markdown: page(1), persisted: true, syncStatus: "saving" });
    await queue.backfill();
    await new Promise(resolve => setTimeout(resolve, 10));
    queue.saved({ markdown: "classic" });
    expect(mock.project).not.toHaveBeenCalled();
    mock.project.mockRejectedValueOnce(new Error("offline"));
    mock.notify();
    await vi.waitFor(() => expect(mock.status).toHaveBeenCalledWith("owner", "error"));
    mock.notify();
    await vi.waitFor(() => expect(mock.status).toHaveBeenLastCalledWith("owner", "idle", true));
  });

  it("emits content-free Wiki projection counts and closed error buckets, suppressing lock aborts", async () => {
    mock.project.mockResolvedValueOnce({
      materializedCount: 2,
      candidateCount: 1,
      conflictedCount: 0,
      retractedCount: 1,
    });
    queue.saved({ markdown: page(1) });
    await vi.waitFor(() =>
      expect(mock.track).toHaveBeenCalledWith(
        "one_wiki_projection_sync",
        expect.objectContaining({
          trigger: "saved",
          outcome: "synced",
          materialized_bucket: "2_5",
          candidate_bucket: "1",
          conflicted_bucket: "0",
          retracted_bucket: "1",
          error_code: "none",
        }),
      ),
    );

    mock.track.mockClear();
    mock.project.mockRejectedValueOnce(new Error("WIKI_PKM_INVENTORY_INCOMPLETE"));
    queue.saved({ markdown: page(2) });
    await vi.waitFor(() =>
      expect(mock.track).toHaveBeenCalledWith(
        "one_wiki_projection_sync",
        expect.objectContaining({
          trigger: "saved",
          outcome: "error",
          error_code: "WIKI_PKM_INVENTORY_INCOMPLETE",
        }),
      ),
    );

    mock.track.mockClear();
    mock.read.mockResolvedValueOnce(null);
    await queue.backfill();
    expect(mock.track).toHaveBeenCalledWith(
      "one_wiki_projection_sync",
      expect.objectContaining({
        trigger: "backfill",
        outcome: "error",
        error_code: "WIKI_PKM_LOAD_FAILED",
      }),
    );

    mock.track.mockClear();
    let finish!: () => void;
    mock.project.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          finish = () => reject(new DOMException("Locked", "AbortError"));
        }),
    );
    queue.saved({ markdown: page(3) });
    await vi.waitFor(() => expect(mock.project).toHaveBeenCalledTimes(3));
    current = false;
    queue.dispose();
    finish();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(mock.track).not.toHaveBeenCalled();
  });
});
