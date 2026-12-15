/**
 * How far back the shared brief reads is kept for the mailbox, never asked: the request carries the
 * account and nothing about a window.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  overviewPost: post,
}));

import { fetchMailBrief } from "@/lib/mail/mail-brief-client";

const answer = { account: "acct-1", generated_at: "2026-12-10T09:00:00Z", coverage: { messages: 0, window_days: 7, may_be_partial: false }, attention: [], updates: [] };

afterEach(() => post.mockReset());

describe("the shared brief request", () => {
  it("sends only the account", async () => {
    post.mockResolvedValue(answer);
    await fetchMailBrief({ vaultOwnerToken: "HCT:t", expectedAccount: "acct-1" });
    expect(post).toHaveBeenCalledWith("/brief", { expected_account: "acct-1" }, expect.anything());
  });
});
