/**
 * The shared brief request carries the owner's first answer to "how far back should One look?" and
 * nothing else about it: only an offered window is sent, so the hub's 422 is never what the owner sees.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  overviewPost: post,
}));

import { fetchMailBrief, type ScanWindowDays } from "@/lib/mail/mail-brief-client";

const answer = { account: "acct-1", generated_at: "2026-12-10T09:00:00Z", coverage: { messages: 0, window_days: 21, may_be_partial: false }, window: { days: null, needed: true }, attention: [], updates: [] };

afterEach(() => post.mockReset());

describe("the shared brief request", () => {
  it.each([1, 7, 30, 90] as ScanWindowDays[])("sends the %i-day answer", async (days) => {
    post.mockResolvedValue(answer);
    await fetchMailBrief({ vaultOwnerToken: "HCT:t", expectedAccount: "acct-1", scanWindowDays: days });
    expect(post).toHaveBeenCalledWith("/brief", { expected_account: "acct-1", scan_window_days: days }, expect.anything());
  });

  it.each([undefined, null, 0, 21, 91])("sends no answer for %s", async (days) => {
    post.mockResolvedValue(answer);
    await fetchMailBrief({ vaultOwnerToken: "HCT:t", expectedAccount: "acct-1", scanWindowDays: days as ScanWindowDays | null | undefined });
    expect(post).toHaveBeenCalledWith("/brief", { expected_account: "acct-1" }, expect.anything());
  });

  it("reads the window the hub reports, including that it still needs an answer", async () => {
    post.mockResolvedValue(answer);
    const brief = await fetchMailBrief({ vaultOwnerToken: "HCT:t", expectedAccount: "acct-1" });
    expect(brief.window).toEqual({ days: null, needed: true });
  });
});
