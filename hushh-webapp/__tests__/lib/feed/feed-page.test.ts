import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  format: vi.fn(),
  load: vi.fn(),
  replace: vi.fn(),
  rewrite: vi.fn(),
  asksBeforeSaving: vi.fn(),
}));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: mocks.format }));
vi.mock("@/lib/pkm/markdown-memory", () => ({
  asksBeforeSavingMemory: mocks.asksBeforeSaving,
  loadMarkdownMemory: mocks.load,
  replaceChatMarkdownMemory: mocks.replace,
}));
vi.mock("@/lib/agent/chat-memory-rewrite", () => ({ rewriteChatMemory: mocks.rewrite }));

import {
  ensureFeedPage,
  FEED_PAGE_NOTE,
  forgetFeedPageBackfillState,
  resetFeedPageBackfillForTests,
} from "@/lib/feed/feed-page-backfill";
import {
  emptyMemoryV2, MEMORY_V2_FEED_PAGE, parseMemoryV2, readMemoryV2Page, spliceMemoryV2FeedPage, spliceMemoryV2Page,
  validateMemoryV2Rewrite,
} from "@/lib/pkm/memory-v2";
import { readPodForYou } from "@/lib/services/pod-feed-for-you";

const now = new Date("2026-12-28T10:00:00Z");
const FEED = "# Feed\n\n## Interests\n- Formula 1: follows every race\n- AI startups: works in one\n\n## Follow\n- Ferrari\n\n## Right now\n- 2027-01: Goa trip\n\n## Less of this\n";
const memory = () => spliceMemoryV2Page(emptyMemoryV2(), "career", "# Career\n\n- Founder of an AI startup", { folder: "career", owner: false, now });
const withFeed = (markdown: string, body = FEED) =>
  spliceMemoryV2Page(markdown, MEMORY_V2_FEED_PAGE, body, { folder: "preferences", owner: false, now });
const slugs = (markdown: string) => {
  const parsed = parseMemoryV2(markdown);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.pages.map((page) => page.slug);
};

describe("spliceMemoryV2FeedPage", () => {
  it("takes only the feed page from the writer and leaves every other page as saved", () => {
    const previous = memory();
    const proposed = withFeed(previous.replace("Founder of an AI startup", "Rewritten by the model"));
    const result = spliceMemoryV2FeedPage({ previous, proposed, now });
    if (!result.ok) throw new Error(result.reason);
    expect(result.changed).toBe(true);
    expect(slugs(result.markdown)).toEqual([...slugs(previous), "feed"]);
    expect(readMemoryV2Page(result.markdown, "career")!.body).toContain("Founder of an AI startup");
    expect(readMemoryV2Page(result.markdown, "feed")).toMatchObject({ folder: "preferences", owner: false, updated: "2026-12-28" });
    expect(spliceMemoryV2FeedPage({ previous: result.markdown, proposed: result.markdown, now })).toMatchObject({ ok: true, changed: false });
  });

  it("never replaces a feed page the owner wrote, and needs one with content", () => {
    const owned = spliceMemoryV2Page(memory(), MEMORY_V2_FEED_PAGE, "# Feed\n\n- Only cricket", { folder: "preferences", owner: true, now });
    expect(spliceMemoryV2FeedPage({ previous: owned, proposed: withFeed(memory()), now })).toEqual({ ok: false, reason: "owner_page" });
    expect(spliceMemoryV2FeedPage({ previous: memory(), proposed: memory(), now })).toEqual({ ok: false, reason: "no_feed_page" });
    expect(spliceMemoryV2FeedPage({ previous: memory(), proposed: withFeed(memory(), "# Feed\n\n## Interests\n"), now }))
      .toEqual({ ok: false, reason: "no_feed_page" });
  });
});

describe("chat saves and the feed page", () => {
  it("lets the writer drop stale feed lines without putting them back", () => {
    const previous = withFeed(memory());
    const proposed = withFeed(memory(), "# Feed\n\n## Interests\n- AI startups: works in one\n\n## Right now\n");
    const verdict = validateMemoryV2Rewrite({ previous, proposed, mode: "chat", ownerText: ["hi"], now });
    if (!verdict.ok) throw new Error(verdict.reason);
    const feed = readMemoryV2Page(verdict.markdown, "feed")!.body;
    expect(feed).not.toContain("Formula 1");
    expect(feed).not.toContain("Goa trip");
    expect(verdict.restoredPages).toEqual([]);
  });
});

describe("a full memory", () => {
  it("leaves a new feed page out instead of pouring it into memory.md", () => {
    let full = memory();
    for (let n = 0; full.split("<!-- PAGE:").length - 1 < 31; n += 1)
      full = spliceMemoryV2Page(full, `topic-${n}`, `# Topic ${n}\n\n- Fact ${n}`, { folder: "notes", owner: false, now });
    const verdict = validateMemoryV2Rewrite({ previous: full, proposed: withFeed(full), mode: "chat", ownerText: ["hi"], now });
    if (!verdict.ok) throw new Error(verdict.reason);
    expect(readMemoryV2Page(verdict.markdown, "feed")).toBeNull();
    expect(readMemoryV2Page(verdict.markdown, "memory")!.body).not.toContain("Formula 1");
    expect(spliceMemoryV2FeedPage({ previous: full, proposed: withFeed(full), now })).toEqual({ ok: false, reason: "too_many_pages" });
  });
});

describe("ensureFeedPage", () => {
  const session = { userId: "owner-1", vaultKey: "k", vaultOwnerToken: "t" };
  beforeEach(() => {
    vi.clearAllMocks();
    resetFeedPageBackfillForTests();
    window.localStorage.clear();
    mocks.format.mockResolvedValue("v2");
    mocks.load.mockResolvedValue({ markdown: memory(), persisted: true, chatMemoryCheckpoint: null });
    mocks.replace.mockResolvedValue({ success: true });
    mocks.asksBeforeSaving.mockReturnValue(false);
  });

  it("writes the feed page once, as an app save that changes nothing else", async () => {
    mocks.rewrite.mockResolvedValue({ markdown: withFeed(memory().replace("Founder", "Model edit")) });
    await expect(ensureFeedPage(session, { now })).resolves.toBe("written");
    expect(mocks.rewrite.mock.calls[0]![1]).toMatchObject({
      format: "v2", mode: "feed", currentMarkdown: memory(), messages: [expect.objectContaining({ content: FEED_PAGE_NOTE })],
    });
    const saved = mocks.replace.mock.calls[0]![0];
    expect(saved).toMatchObject({ revisionReason: "app_feed", expectedMarkdown: memory() });
    expect(saved.confirmation).toMatchObject({ authorizationMode: "product_default_auto_save_policy" });
    expect(readMemoryV2Page(saved.markdown, "career")!.body).toContain("Founder of an AI startup");
    expect(readMemoryV2Page(saved.markdown, "feed")!.body).toContain("Formula 1");
    await expect(ensureFeedPage(session, { now })).resolves.toBe("skipped");
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a blank memory, a page already there, or an older format", async () => {
    mocks.load.mockResolvedValueOnce({ markdown: emptyMemoryV2(), persisted: true });
    await expect(ensureFeedPage(session, { now })).resolves.toBe("blank");
    mocks.load.mockResolvedValueOnce({ markdown: withFeed(memory()), persisted: true });
    await expect(ensureFeedPage(session, { now })).resolves.toBe("present");
    mocks.format.mockResolvedValueOnce("v1");
    await expect(ensureFeedPage(session, { now })).resolves.toBe("unsupported");
    expect(mocks.rewrite).not.toHaveBeenCalled();
  });

  it("tries again on a later day after a failure, not on the same one", async () => {
    mocks.rewrite.mockRejectedValue(new Error("POD_MEMORY_FORMAT_UNSUPPORTED"));
    await expect(ensureFeedPage(session, { now })).resolves.toBe("failed");
    resetFeedPageBackfillForTests();
    await expect(ensureFeedPage(session, { now })).resolves.toBe("skipped");
    await expect(ensureFeedPage(session, { now: new Date("2026-12-29T10:00:00Z") })).resolves.toBe("failed");
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("skips writing without marking tried when Ask before saving memory is enabled", async () => {
    mocks.asksBeforeSaving.mockReturnValue(true);
    await expect(ensureFeedPage(session, { now })).resolves.toBe("skipped");
    expect(mocks.rewrite).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("hussh.feed.page.tried:owner-1")).toBeNull();
  });

  it("clears only the departing user's local backfill marker on forgetFeedPageBackfillState", async () => {
    mocks.rewrite.mockResolvedValue({ markdown: withFeed(memory()) });
    await expect(ensureFeedPage(session, { now })).resolves.toBe("written");
    window.localStorage.setItem("hussh.feed.page.tried:owner-2", "2026-12-28");
    forgetFeedPageBackfillState("owner-1");
    expect(window.localStorage.getItem("hussh.feed.page.tried:owner-1")).toBeNull();
    expect(window.localStorage.getItem("hussh.feed.page.tried:owner-2")).toBe("2026-12-28");
  });
});

describe("readPodForYou", () => {
  it("keeps a news card's https picture and never gives an idea one", () => {
    const read = readPodForYou({
      status: "ready",
      cards: [
        { id: "a", kind: "news", title: "Story", url: "https://news.example/a", source: "news.example", image: "https://cdn.example/a.jpg" },
        { id: "b", kind: "news", title: "Plain", url: "https://news.example/b", source: "news.example", image: "http://cdn.example/b.jpg" },
        { id: "c", kind: "idea", title: "Idea", image: "https://cdn.example/c.jpg" },
      ],
    });
    expect(read?.cards.map((card) => card.image)).toEqual(["https://cdn.example/a.jpg", null, null]);
  });

  it("keeps news only with an https link and ideas without one", () => {
    const read = readPodForYou({
      status: "ready", generatedAt: "2026-12-28T09:00:00Z", running: false,
      cards: [
        { id: "a", kind: "news", title: "Story", url: "https://news.example/a", source: "news.example" },
        { id: "b", kind: "news", title: "No link" },
        { id: "c", kind: "news", title: "Bad link", url: "javascript:alert(1)" },
        { id: "d", kind: "idea", title: "Idea", url: "https://ignored.example" },
        { id: "e", kind: "other", title: "Unknown" },
      ],
    });
    expect(read?.cards.map((card) => card.id)).toEqual(["a", "d"]);
    expect(read?.cards[1]!.url).toBeNull();
    expect(readPodForYou({ status: "weird" })?.status).toBe("none");
  });
});
