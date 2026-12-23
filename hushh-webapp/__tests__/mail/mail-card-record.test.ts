/** A draft and a send are kept on one follow-up: never two, never another mailbox's, and never by asking a model. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { draftAge, keepDraftOnCard, recordSentOnCard, removeDraftFromCard } from "@/lib/mail/mail-card-record";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";

const todos = vi.hoisted(() => ({ load: vi.fn(), trackMail: vi.fn(), updateMail: vi.fn() }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: todos }));

const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const box = { account: "acct-a", connection: "conn-a", address: "neha@example.test" };
const source = `ms1.${"m".repeat(24)}`;
const known = { kind: "reply" as const, title: "Choose the payment term", reason: "Morgan needs it.", quote: "Please choose a payment term." };
const target = { source, expectation: "Reply to this message: Choose the payment term", known };
const finding = { account: box.account, connection: box.connection, key: "b".repeat(64), source, quote: known.quote, waiting_on: "owner" } as MailFollowup;
const draft = { to: "morgan@example.test", subject: "Re: Terms", body: "Thirty days works." };
const row = (over: object = {}, item: object = {}) => ({ id: "t1", status: "pending", revision: 3, mailFollowup: { ...finding, ...item }, ...over }) as never;
const sent = { source: `ms1.${"s".repeat(24)}`, at: "2026-12-22T10:00:00.000Z", keepOpen: false };
const track = vi.fn();
const { signal } = new AbortController();
const keep = (to: Parameters<typeof keepDraftOnCard>[2] = target) => keepDraftOnCard(session, box, to, draft, signal, { track });
const record = (over = {}) => recordSentOnCard(session, box, target, draft, { ...sent, ...over }, { track });

beforeEach(() => {
  todos.load.mockResolvedValue({ tasks: [row()] });
  todos.trackMail.mockResolvedValue({ success: true });
  todos.updateMail.mockResolvedValue({ success: true });
  track.mockResolvedValue(finding);
});
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it("puts the draft on the follow-up that already tracks this email", async () => {
  await keep();
  expect(todos.updateMail).toHaveBeenCalledExactlyOnceWith(session, row(), { draft });
  expect(track).not.toHaveBeenCalled();
  expect(todos.trackMail).not.toHaveBeenCalled();
});

it("creates one from what the card already found when there is none", async () => {
  todos.load.mockResolvedValueOnce({ tasks: [] }).mockResolvedValue({ tasks: [row({}, { draft })] });
  await keep();
  expect(track).toHaveBeenCalledExactlyOnceWith(box, source, target.expectation, signal, [], known);
  expect(todos.trackMail).toHaveBeenCalledExactlyOnceWith(session, { ...finding, draft });
  expect(todos.updateMail).not.toHaveBeenCalled();
});

it("refuses another mailbox's finding, and a draft that changed somewhere else", async () => {
  todos.load.mockResolvedValue({ tasks: [] });
  track.mockResolvedValue({ ...finding, connection: "conn-b" });
  await expect(keep()).rejects.toThrow("The mailbox changed");
  expect(todos.trackMail).not.toHaveBeenCalled();
  todos.load.mockResolvedValue({ tasks: [row({}, { draft: { ...draft, body: "Edited on my phone." } })] });
  await expect(keep({ source, expectation: "x", task: row({}, { draft }) })).rejects.toThrow("changed somewhere else");
  expect(todos.updateMail).not.toHaveBeenCalled();
});

it("removes a draft from its follow-up, and says what is there when that was not confirmed", async () => {
  const held = row({}, { draft });
  const remove = () => removeDraftFromCard(session, box, target, draft);
  todos.load.mockResolvedValueOnce({ tasks: [held] }).mockResolvedValue({ tasks: [row()] });
  todos.updateMail.mockRejectedValueOnce(new Error("offline"));
  expect(await remove()).toEqual({ tasks: [row()] });
  expect(todos.updateMail).toHaveBeenCalledExactlyOnceWith(session, held, { draft: undefined });
  todos.load.mockResolvedValue({ tasks: [held] });
  await expect(remove()).rejects.toThrow("This draft was not deleted. Try again.");
  todos.load.mockResolvedValue({ tasks: [row({}, { draft: { ...draft, body: "Edited on my phone." } })] });
  await expect(remove()).rejects.toThrow("changed somewhere else, so it was not deleted");
  todos.load.mockResolvedValueOnce({ tasks: [held] }).mockRejectedValue(new Error("offline"));
  await expect(remove()).rejects.toThrow("We could not confirm this draft was deleted. Check Follow-ups.");
});

it("records a confirmed send, and that the owner still waits for an answer", async () => {
  expect(await record()).toEqual({ tasks: [row()] });
  expect(todos.updateMail).toHaveBeenLastCalledWith(session, row(), { sent: { source: sent.source, at: sent.at } });
  await record({ source: null, keepOpen: true });
  expect(todos.updateMail).toHaveBeenLastCalledWith(session, row(), { sent: { at: sent.at }, keepOpen: true });
});

it("tries a busy moment again, and says when it could not be saved", async () => {
  vi.useFakeTimers();
  todos.updateMail.mockResolvedValueOnce({ success: false });
  const second = record();
  await vi.runAllTimersAsync();
  expect(await second).not.toBeNull();
  todos.updateMail.mockResolvedValue({ success: false });
  const never = record();
  await vi.runAllTimersAsync();
  expect(await never).toBeNull();
});

it("says when a kept draft is from an earlier day, and nothing about one from today", () => {
  expect(draftAge({ draftedAt: new Date().toISOString() })).toBe("");
  expect(draftAge({ draftedAt: "2020-03-05T12:00:00.000Z" })).toMatch(/^Drafted .*5.* The conversation may have moved on\.$/);
  expect(draftAge({})).toMatch(/^Drafted earlier\./);
});
