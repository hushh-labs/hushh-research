import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hasHeaderRim } from "@/lib/agent/agent-edge-state";
import { isRefreshing, markVisit, noteNewData, showsTheSame, subscribeRefreshing, trackRead } from "@/lib/progress/refresh-activity";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";

const cache = CacheService.getInstance();
const key = CACHE_KEYS.FEED_LIST("owner");
const saved = { items: [{ id: "a", title: "Lunch" }], generated_at: "2026-12-30T01:00:00Z" };

async function visitAndRead(value: unknown, at = key) {
  markVisit();
  await trackRead(Promise.resolve());
  cache.set(at, value);
}

describe("newer data signal", () => {
  let stop = () => {};
  beforeEach(() => { vi.useFakeTimers(); cache.clear(); cache.set(key, saved); stop = subscribeRefreshing(() => {}); });
  afterEach(() => { vi.runAllTimers(); stop(); vi.useRealTimers(); });

  it("stays quiet when a visit reads the same content again", async () => {
    await visitAndRead({ ...saved, generated_at: "2026-12-30T02:00:00Z" });
    expect(isRefreshing()).toBe(false);
  });

  it("stays quiet while an answer is only awaited, however slow it is", async () => {
    markVisit();
    let answer = () => {};
    const read = trackRead(new Promise<void>((resolve) => { answer = resolve; }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(isRefreshing()).toBe(false);
    answer();
    await read;
    await vi.advanceTimersByTimeAsync(20_000);
  });

  it("shows once when the answer differs, then settles", async () => {
    await visitAndRead({ ...saved, items: [{ id: "b", title: "Dinner" }] });
    expect(isRefreshing()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(isRefreshing()).toBe(false);
  });

  it("stays quiet for a first load, a count and a background poll", async () => {
    cache.clear();
    await visitAndRead(saved);
    cache.set(CACHE_KEYS.FEED_UNREAD_COUNT("owner"), 1);
    cache.set(CACHE_KEYS.FEED_UNREAD_COUNT("owner"), 2);
    expect(isRefreshing()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await trackRead(Promise.resolve());
    cache.set(key, { ...saved, items: [] });
    expect(isRefreshing()).toBe(false);
  });

  it("shows newer data from a store outside the cache only during a visit", async () => {
    noteNewData();
    expect(isRefreshing()).toBe(false);
    markVisit();
    await trackRead(Promise.resolve());
    noteNewData();
    expect(isRefreshing()).toBe(true);
  });

  it("keeps the header sign for Chat and the top line for every other screen", () => {
    expect(["/", "/agent"].every(hasHeaderRim)).toBe(true);
    expect(["/connect", "/one", "/one/feed", "/one/finance"].some(hasHeaderRim)).toBe(false);
  });

  it("ignores signatures on links but not a different picture", () => {
    expect(showsTheSame({ photo: "https://a.b/1.png?sig=1" }, { photo: "https://a.b/1.png?sig=2" })).toBe(true);
    expect(showsTheSame({ photo: "https://a.b/1.png?sig=1" }, { photo: "https://a.b/2.png?sig=1" })).toBe(false);
    expect(showsTheSame({ created_at: 1 }, { created_at: 2 })).toBe(false);
  });

  it("compares Map and Set entries structurally so identical Calendar invitations stay quiet", async () => {
    expect(showsTheSame(new Map(), new Map())).toBe(true);
    expect(
      showsTheSame(
        new Map([["a", { holdId: "h1", checked_at: 1 }]]),
        new Map([["a", { holdId: "h1", checked_at: 2 }]]),
      ),
    ).toBe(true);
    expect(
      showsTheSame(
        new Map([["a", { holdId: "h1" }]]),
        new Map([["a", { holdId: "h2" }]]),
      ),
    ).toBe(false);
    expect(
      showsTheSame(
        new Map([["a", undefined]]),
        new Map([["b", undefined]]),
      ),
    ).toBe(false);
    expect(showsTheSame(new Set(["x", "y"]), new Set(["y", "x"]))).toBe(true);
    expect(showsTheSame(new Set(["x"]), new Set(["y"]))).toBe(false);
    expect(showsTheSame(new Set([{ id: 1 }]), new Set([{ id: 1 }]))).toBe(true);
    expect(showsTheSame(new Set([{ id: 1 }, { id: 1 }]), new Set([{ id: 1 }, { id: 2 }]))).toBe(false);

    const invitationsKey = `calendar_invitations_owner_["board","default"]`;
    cache.set(invitationsKey, { data: { events: [] }, offers: { open: new Map(), offersEnabled: true } });
    await visitAndRead(
      { data: { events: [] }, offers: { open: new Map(), offersEnabled: true } },
      invitationsKey,
    );
    expect(isRefreshing()).toBe(false);

    await visitAndRead(
      { data: { events: [] }, offers: { open: new Map([["cal:1", { holdId: "h1" }]]), offersEnabled: true } },
      invitationsKey,
    );
    expect(isRefreshing()).toBe(true);
  });

  it("ignores Wallet artworkExpiresAt metadata but still fires when cards change", async () => {
    const walletKey = CACHE_KEYS.WALLET_PRESENTATIONS("owner");
    const base = {
      ownerId: "owner",
      rows: [{ summary: { cardId: "card-1", nickname: "Sapphire Reserve", last4: "4242" } }],
      artworkExpiresAt: 0,
    };
    cache.set(walletKey, base);
    await visitAndRead({ ...base, artworkExpiresAt: 1_798_618_171_954 }, walletKey);
    expect(isRefreshing()).toBe(false);

    await visitAndRead(
      {
        ...base,
        rows: [{ summary: { cardId: "card-1", nickname: "Sapphire Preferred", last4: "4242" } }],
        artworkExpiresAt: 1_798_618_200_000,
      },
      walletKey,
    );
    expect(isRefreshing()).toBe(true);
  });
});
