import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  refresh: vi.fn(),
  load: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("@/lib/services/pod-feed-for-you", () => ({ getPodForYou: mocks.get, refreshPodForYou: mocks.refresh }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: mocks.load, peekMemoryProvenance: () => undefined }));
vi.mock("@/lib/services/pod-memory-document-sync", () => ({ syncMemoryDocumentToPod: mocks.sync }));

import { resetSandboxMemoryCopyForTests, restoreSandboxMemoryCopy } from "@/lib/feed/sandbox-memory-copy";
import { emptyMemoryV2 } from "@/lib/pkm/memory-v2";

const session = { userId: "owner-1", vaultKey: "k", vaultOwnerToken: "t", isCurrent: () => true };
const noWait = { wait: async () => undefined };
const status = (value: string, running = false) => ({ status: value, running, generatedAt: null, cards: [] });

describe("restoreSandboxMemoryCopy", () => {
  beforeEach(() => {
    resetSandboxMemoryCopyForTests();
    Object.values(mocks).forEach((mock) => mock.mockReset());
    mocks.load.mockResolvedValue({ markdown: emptyMemoryV2(), updatedAt: "2026-12-28T08:00:00.000Z" });
    mocks.sync.mockResolvedValue(true);
    mocks.refresh.mockResolvedValue("started");
  });

  it("sends memory.md once when the sandbox ran without a copy, then asks again", async () => {
    mocks.get.mockResolvedValue(status("no_memory"));
    expect(await restoreSandboxMemoryCopy(session, noWait)).toBe("restored");
    expect(mocks.sync).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner-1", updatedAt: "2026-12-28T08:00:00.000Z" }));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(await restoreSandboxMemoryCopy(session, noWait)).toBe("skipped");
    expect(mocks.sync).toHaveBeenCalledTimes(1);
  });

  it("leaves a sandbox that has its copy, is busy or cannot be read", async () => {
    for (const seen of [status("ready"), status("no_feed_page"), status("no_memory", true), null]) {
      mocks.get.mockResolvedValueOnce(seen);
      expect(await restoreSandboxMemoryCopy(session, noWait)).toBe("present");
    }
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it("does not ask again when the copy was not confirmed, or the session ended", async () => {
    mocks.get.mockResolvedValue(status("no_memory"));
    mocks.sync.mockResolvedValue(false);
    expect(await restoreSandboxMemoryCopy(session, noWait)).toBe("failed");
    expect(mocks.refresh).not.toHaveBeenCalled();
    resetSandboxMemoryCopyForTests();
    expect(await restoreSandboxMemoryCopy({ ...session, isCurrent: () => false }, noWait)).toBe("skipped");
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });
});
