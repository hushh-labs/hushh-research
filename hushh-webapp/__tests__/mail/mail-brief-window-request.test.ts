/**
 * How far back the shared brief reads is kept for the mailbox, never asked: the request carries the
 * account. Only an older hub's explicit choice gate needs a compatibility retry.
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
  it("starts the first scan on an older hub without displaying its choice gate", async () => {
    post.mockResolvedValueOnce({ ...answer, window: { needed: true, days: null } })
      .mockResolvedValueOnce(answer);

    const result = await fetchMailBrief({ vaultOwnerToken: "HCT:t" });

    expect(result.coverage.windowDays).toBe(7);
    expect(post.mock.calls.map(([, body]) => body)).toEqual([
      {}, { expected_account: "acct-1", scan_window_days: 7 },
    ]);
  });

  it.each([1, 30, 90])("leaves a stored %i-day window alone on an older hub", async (days) => {
    post.mockResolvedValue({
      ...answer, coverage: { ...answer.coverage, window_days: days },
      window: { needed: false, days },
    });
    const result = await fetchMailBrief({ vaultOwnerToken: "HCT:t", expectedAccount: "acct-1" });
    expect(result.coverage.windowDays).toBe(days);
    expect(post).toHaveBeenCalledTimes(1);
  });

});

it("requires the selected shared account for an explicit change and keeps normal checks unchanged", async () => {
  const input = { vaultOwnerToken: "HCT:t", expectedAccount: "acct-1" };
  post.mockResolvedValue({ ...answer, coverage: { ...answer.coverage, window_days: 30 } });
  await expect(fetchMailBrief({ vaultOwnerToken: "HCT:t", historyDays: 30 })).rejects.toMatchObject({ reason: "account_changed" });
  await fetchMailBrief({ ...input, historyDays: 30 });
  await fetchMailBrief(input);
  expect(post.mock.calls.map(([, body]) => body)).toEqual([
    { expected_account: "acct-1", history_days: 30 }, { expected_account: "acct-1" },
  ]);
});
