import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/services/private-mail-state-service", () => ({ PrivateMailStateService: state }));

import { receiptAnswerStore, withAnswer, type ReceiptAnswer } from "@/lib/mail/mail-receipt-answers";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { isOwnerPodRoute } from "@/lib/services/pod-app-access";

const box = { account: "a", connection: "c", address: "sam@mail.zz" };
const paid = (at = new Date().toISOString()): ReceiptAnswer => ({ paid: true, money: { currency: "USD", minor: 100 }, at });
let held: { revision: number; value: unknown } | null;
beforeEach(() => {
  held = null;
  state.read.mockImplementation(async () => held);
  state.write.mockImplementation(async (_session, _box, _kind, value, expected) => {
    if (expected !== (held?.revision ?? 0)) throw new DurableResourceError("stale_version", "commit", "stale");
    held = { revision: expected + 1, value: JSON.parse(JSON.stringify(value)) };
    return expected + 1;
  });
});
const store = () => receiptAnswerStore({ userId: "u", vaultKey: "k", vaultOwnerToken: "t" });

it("keeps two quick answers, and takes one back", async () => {
  const answers = store();
  await Promise.all([answers.save(box, "one", paid()), answers.save(box, "two", paid())]);
  expect(Object.keys(await answers.read(box, new AbortController().signal))).toEqual(["one", "two"]);
  await answers.save(box, "one", null);
  expect(Object.keys(await answers.read(box, new AbortController().signal))).toEqual(["two"]);
});

it("keeps the answer another device gave in between", async () => {
  held = { revision: 1, value: { version: 1, answers: { theirs: paid() } } };
  state.read.mockResolvedValueOnce(null);
  await store().save(box, "ours", paid());
  expect(Object.keys((held.value as { answers: object }).answers)).toEqual(["theirs", "ours"]);
});

it("says when an answer could not be saved, and the next one still can be", async () => {
  const answers = store();
  state.write.mockRejectedValueOnce(new Error("offline"));
  await expect(answers.save(box, "one", paid())).rejects.toThrow("offline");
  await answers.save(box, "two", paid());
  expect(Object.keys((held!.value as { answers: object }).answers)).toEqual(["two"]);
});

it("drops answers no month on screen can need", () => {
  expect(Object.keys(withAnswer({ old: paid("2020-01-01T00:00:00Z"), kept: paid() }, "new", paid()))).toEqual(["kept", "new"]);
});

it("is a record the private agent may be asked for", () => {
  expect(isOwnerPodRoute(`connectors/gmail/accounts/${"a".repeat(32)}/state/receipt_answers/write`)).toBe(true);
});

it("reads an answer that is still being saved", async () => {
  const answers = store();
  void answers.save(box, "one", paid());
  expect(Object.keys(await answers.read(box, new AbortController().signal))).toEqual(["one"]);
});

it("retains owner decisions across a leap year", () => {
  const prior = paid("2023-03-01T00:00:00Z");
  expect(withAnswer({ prior }, "other", null, Date.parse("2024-03-01T12:00:00Z"))).toEqual({ prior });
});

it("never drops an answer to make room for another", () => {
  const many = Object.fromEntries(Array.from({ length: 600 }, (_, n) => [`email-${n}`, paid()]));
  expect(Object.keys(withAnswer(many, "new", paid()))).toHaveLength(601);
});
