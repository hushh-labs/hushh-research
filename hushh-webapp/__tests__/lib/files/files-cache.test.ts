import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearFilesCache, invalidateFilesMutationCache, setFilesListCache } from "@/lib/files/files-cache";
import type { FilesPage } from "@/lib/files/service";
import { isRefreshing, markVisit, subscribeRefreshing, trackRead } from "@/lib/progress/refresh-activity";

const OWNER = "files-cache-owner";

function makePage(name: string, revision = 1): FilesPage {
  return {
    entries: [
      {
        id: "file-1",
        name,
        originalName: name,
        parent: "root",
        kind: "file",
        size: 2048,
        received: 2048,
        receivedHash: "0".repeat(64),
        state: "ready",
        revision,
        updatedAt: 1_798_610_400_000,
      },
    ],
    cursor: "",
    chunkBytes: 4_194_304,
  };
}

describe("setFilesListCache refresh activity", () => {
  let stop = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    clearFilesCache(OWNER, { includeDevice: false });
    stop = subscribeRefreshing(() => {});
  });

  afterEach(() => {
    vi.runAllTimers();
    stop();
    clearFilesCache(OWNER, { includeDevice: false });
    vi.useRealTimers();
  });

  it("stays quiet on cold first load and identical revisit, and lights once when entries change", async () => {
    markVisit();
    await trackRead(Promise.resolve());
    setFilesListCache(OWNER, "root", "", false, makePage("Quarterly Plan.md", 1));
    expect(isRefreshing()).toBe(false);

    // Same listing on revisit stays quiet.
    markVisit();
    await trackRead(Promise.resolve());
    setFilesListCache(OWNER, "root", "", false, makePage("Quarterly Plan.md", 1));
    expect(isRefreshing()).toBe(false);

    // Different listing during a tracked visit lights once and settles after ~1.5s.
    markVisit();
    await trackRead(Promise.resolve());
    setFilesListCache(OWNER, "root", "", false, makePage("Annual Plan.md", 2));
    expect(isRefreshing()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(isRefreshing()).toBe(false);
  });

  it("stays quiet when reloading after the owner's own mutation invalidates the cache", async () => {
    setFilesListCache(OWNER, "root", "", false, makePage("Quarterly Plan.md", 1));
    invalidateFilesMutationCache(OWNER, { includeDevice: false });

    markVisit();
    await trackRead(Promise.resolve());
    setFilesListCache(OWNER, "root", "", false, makePage("Annual Plan.md", 2));
    expect(isRefreshing()).toBe(false);
  });
});
