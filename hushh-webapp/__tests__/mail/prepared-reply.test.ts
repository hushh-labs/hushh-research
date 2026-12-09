/**
 * A reply reference is prepared when the owner reaches for Draft and reused for a few minutes, but
 * never for another owner or mailbox, never past the server's own margin, and never after a failure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({ prepareMailReply: vi.fn() }));
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  ...client,
}));

import {
  forgetPreparedReplies,
  PREPARED_REPLY_REUSE_MS,
  prepareReply,
  prepareReplyAhead,
} from "@/lib/mail/prepared-reply";

const T0 = 1_800_000_000_000;
const base = { ownerKey: "owner-1", vaultOwnerToken: "HCT:t", expectedAccount: "acct-1" };
const answer = (expiresInSeconds = 900) => ({
  account: "acct-1",
  reply: { sourceMailRef: `rs1.${"a".repeat(24)}`, to: "m@example.com", subject: "Re", recipientLabel: null, expiresInSeconds },
});

beforeEach(() => {
  forgetPreparedReplies();
  vi.useFakeTimers({ now: T0 });
  client.prepareMailReply.mockReset().mockImplementation(async () => answer());
});
afterEach(() => vi.useRealTimers());

describe("the reference a Draft click needs", () => {
  it("is prepared once when the owner reaches for the button, and the click reuses it", async () => {
    prepareReplyAhead({ ...base, sourceId: "ms1.a" });
    await vi.advanceTimersByTimeAsync(0);
    const clicked = await prepareReply({ ...base, sourceId: "ms1.a" });

    expect(client.prepareMailReply).toHaveBeenCalledTimes(1);
    expect(clicked.reply.sourceMailRef).toMatch(/^rs1\./);
  });

  it("joins a preparation still under way instead of starting a second one", async () => {
    let release!: (value: ReturnType<typeof answer>) => void;
    client.prepareMailReply.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    prepareReplyAhead({ ...base, sourceId: "ms1.a" });
    const click = prepareReply({ ...base, sourceId: "ms1.a" });
    release(answer());
    await click;
    expect(client.prepareMailReply).toHaveBeenCalledTimes(1);
  });

  it("is reused across clicks for a few minutes and asked for again after that", async () => {
    await prepareReply({ ...base, sourceId: "ms1.a" });
    await prepareReply({ ...base, sourceId: "ms1.a" }, T0 + PREPARED_REPLY_REUSE_MS - 1);
    expect(client.prepareMailReply).toHaveBeenCalledTimes(1);
    await prepareReply({ ...base, sourceId: "ms1.a" }, T0 + PREPARED_REPLY_REUSE_MS + 1);
    expect(client.prepareMailReply).toHaveBeenCalledTimes(2);
  });

  it("is not reused close to the server's own expiry, whatever the reuse window", async () => {
    client.prepareMailReply.mockImplementation(async () => answer(150));
    await prepareReply({ ...base, sourceId: "ms1.a" });
    await vi.advanceTimersByTimeAsync(40_000);
    await prepareReply({ ...base, sourceId: "ms1.a" }, Date.now());
    expect(client.prepareMailReply).toHaveBeenCalledTimes(2);
  });

  it("is never shared with another owner, mailbox or message", async () => {
    await prepareReply({ ...base, sourceId: "ms1.a" });
    await prepareReply({ ...base, ownerKey: "owner-2", sourceId: "ms1.a" });
    await prepareReply({ ...base, expectedAccount: "acct-2", sourceId: "ms1.a" });
    await prepareReply({ ...base, sourceId: "ms1.b" });
    expect(client.prepareMailReply).toHaveBeenCalledTimes(4);
  });

  it("is not kept when preparing it failed: the click asks again", async () => {
    client.prepareMailReply.mockRejectedValueOnce(new Error("unavailable"));
    prepareReplyAhead({ ...base, sourceId: "ms1.a" });
    await vi.advanceTimersByTimeAsync(0);
    await expect(prepareReply({ ...base, sourceId: "ms1.a" })).resolves.toMatchObject({ account: "acct-1" });
    expect(client.prepareMailReply).toHaveBeenCalledTimes(2);
  });

  it("is forgotten when asked to forget", async () => {
    await prepareReply({ ...base, sourceId: "ms1.a" });
    forgetPreparedReplies();
    await prepareReply({ ...base, sourceId: "ms1.a" });
    expect(client.prepareMailReply).toHaveBeenCalledTimes(2);
  });

  it("never prepares more than two ahead at once, so passing the mouse over a list reads little", async () => {
    client.prepareMailReply.mockImplementation(() => new Promise(() => undefined));
    for (const id of ["a", "b", "c", "d", "e"]) prepareReplyAhead({ ...base, sourceId: `ms1.${id}` });
    expect(client.prepareMailReply).toHaveBeenCalledTimes(2);
  });
});
