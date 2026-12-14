/**
 * The email a card's open needs is read when the owner reaches for the card and reused for a short while,
 * but never for another vault session or mailbox, never for long, and never after a failure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({ openMailMessage: vi.fn() }));
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  ...client,
}));

import {
  forgetPreparedMessages,
  openPreparedMessage,
  PREPARED_MESSAGE_REUSE_MS,
  prepareMessageAhead,
} from "@/lib/mail/prepared-message";

const T0 = 1_800_000_000_000;
const base = { vaultOwnerToken: "HCT:one", expectedAccount: "acct-1" };
const message = (sourceId: string) => ({
  account: "acct-1",
  message: { sourceId, subject: "Timesheet", sender: "Akshat", receivedAt: null, unread: false, body: "Hi", bodyTruncated: false },
});

beforeEach(() => {
  forgetPreparedMessages();
  vi.useFakeTimers({ now: T0 });
  client.openMailMessage.mockReset().mockImplementation(async (input: { sourceId: string }) => message(input.sourceId));
});
afterEach(() => vi.useRealTimers());

describe("the email a card opens", () => {
  it("is read once when the owner reaches for the card, and the click reuses it", async () => {
    prepareMessageAhead({ ...base, sourceId: "ms1.a" });
    await vi.advanceTimersByTimeAsync(0);
    const opened = await openPreparedMessage({ ...base, sourceId: "ms1.a" });
    expect(client.openMailMessage).toHaveBeenCalledTimes(1);
    expect(opened.sourceId).toBe("ms1.a");
  });

  it("joins a read still under way instead of starting a second one, so the click waits for what is left", async () => {
    let release!: (value: ReturnType<typeof message>) => void;
    client.openMailMessage.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    prepareMessageAhead({ ...base, sourceId: "ms1.a" });
    const click = openPreparedMessage({ ...base, sourceId: "ms1.a" });
    release(message("ms1.a"));
    await click;
    expect(client.openMailMessage).toHaveBeenCalledTimes(1);
  });

  it("is reused for under a minute and read again after that", async () => {
    await openPreparedMessage({ ...base, sourceId: "ms1.a" });
    await openPreparedMessage({ ...base, sourceId: "ms1.a" }, T0 + PREPARED_MESSAGE_REUSE_MS - 1);
    expect(client.openMailMessage).toHaveBeenCalledTimes(1);
    await openPreparedMessage({ ...base, sourceId: "ms1.a" }, T0 + PREPARED_MESSAGE_REUSE_MS + 1);
    expect(client.openMailMessage).toHaveBeenCalledTimes(2);
  });

  it("is never shared with another vault session or another mailbox", async () => {
    await openPreparedMessage({ ...base, sourceId: "ms1.a" });
    await openPreparedMessage({ ...base, vaultOwnerToken: "HCT:two", sourceId: "ms1.a" });
    await openPreparedMessage({ ...base, expectedAccount: "acct-2", sourceId: "ms1.a" });
    expect(client.openMailMessage).toHaveBeenCalledTimes(3);
  });

  it("reads ahead for at most two cards at once and never twice for the same card", async () => {
    const gates: Array<() => void> = [];
    client.openMailMessage.mockImplementation((input: { sourceId: string }) => new Promise((resolve) => gates.push(() => resolve(message(input.sourceId)))));
    prepareMessageAhead({ ...base, sourceId: "ms1.a" });
    prepareMessageAhead({ ...base, sourceId: "ms1.a" });
    prepareMessageAhead({ ...base, sourceId: "ms1.b" });
    prepareMessageAhead({ ...base, sourceId: "ms1.c" });
    expect(client.openMailMessage).toHaveBeenCalledTimes(2);
    gates.forEach((open) => open());
  });

  it("keeps no failure: the click asks again", async () => {
    client.openMailMessage.mockRejectedValueOnce(new Error("offline"));
    prepareMessageAhead({ ...base, sourceId: "ms1.a" });
    await vi.advanceTimersByTimeAsync(0);
    await expect(openPreparedMessage({ ...base, sourceId: "ms1.a" })).resolves.toMatchObject({ sourceId: "ms1.a" });
    expect(client.openMailMessage).toHaveBeenCalledTimes(2);
  });

  it("lets a click be cancelled without cancelling the read another click shares", async () => {
    let release!: (value: ReturnType<typeof message>) => void;
    client.openMailMessage.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const controller = new AbortController();
    const first = openPreparedMessage({ ...base, sourceId: "ms1.a", signal: controller.signal });
    const second = openPreparedMessage({ ...base, sourceId: "ms1.a" });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    release(message("ms1.a"));
    await expect(second).resolves.toMatchObject({ sourceId: "ms1.a" });
    expect(client.openMailMessage).toHaveBeenCalledTimes(1);
  });
});
