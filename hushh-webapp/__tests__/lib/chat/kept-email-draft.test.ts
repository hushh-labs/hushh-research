import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { changeKeptEmails, dropKeptEmailDraft, isKeptEmailSending, isKeptEmailSlotFree, keepEmailDraft, keptEmailSlotId, lockKeptEmailDrafts, markKeptEmailPrepared, readKeptEmailDraft, settleKeptEmailSend, startKeptEmailSend } from "@/lib/chat/kept-email-draft";
import * as storage from "@/lib/storage/encrypted-owner-ui-cache";

const chat = { ownerId: "owner", vaultKey: "a".repeat(64), conversationId: "chat-1" };
const kept = (body: string) => ({
  draft: { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body }, instruction: "Ask Maya", options: {},
});

const signIn = (ownerId: string | null) => publishValidatedAuthSessionPrincipal(
  ownerId ? { firebaseUid: ownerId, ownerId, accountGeneration: 0 } : null);

beforeEach(() => {
  signIn(chat.ownerId);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => { dropKeptEmailDraft(chat.ownerId, chat.conversationId); vi.useRealTimers(); vi.restoreAllMocks(); });

it("brings back the last words written, in that chat and for that owner only", async () => {
  keepEmailDraft(chat, kept("Lun"));
  keepEmailDraft(chat, kept("Lunch on Friday?"));
  vi.runAllTimers();
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readKeptEmailDraft(chat)).toEqual(kept("Lunch on Friday?")));
  expect(await readKeptEmailDraft({ ...chat, conversationId: "chat-2" })).toBeNull();
  expect(await readKeptEmailDraft({ ...chat, vaultKey: "b".repeat(64) })).toBeNull();
});

it("brings a card back with its own id, so the same email is still meant", async () => {
  const cardRef = `card_${"a".repeat(32)}`;
  keepEmailDraft(chat, { ...kept("Lunch?"), cardRef });
  vi.runAllTimers();
  vi.useRealTimers();
  await vi.waitFor(async () => expect((await readKeptEmailDraft(chat))?.cardRef).toBe(cardRef));
});

it("never brings back an email that was sent or dismissed, even while its last words are being saved", async () => {
  keepEmailDraft(chat, kept("Sent already"));
  dropKeptEmailDraft(chat.ownerId, chat.conversationId);
  vi.runAllTimers();
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await readKeptEmailDraft(chat)).toBeNull();
});

it("keeps each open email of a chat apart, so dropping the first leaves the second", async () => {
  // The first keeps the place every chat already used, so a draft kept by an older app comes back.
  expect(keptEmailSlotId(chat.conversationId, 0)).toBe(chat.conversationId);
  const second = { ...chat, conversationId: keptEmailSlotId(chat.conversationId, 1) };
  keepEmailDraft(chat, kept("First"));
  keepEmailDraft(second, kept("Second"));
  expect(isKeptEmailSlotFree(chat.ownerId, second.conversationId)).toBe(false);
  vi.runAllTimers();
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readKeptEmailDraft(second)).toEqual(kept("Second")));
  dropKeptEmailDraft(chat.ownerId, chat.conversationId);
  await vi.waitFor(async () => expect(await readKeptEmailDraft(chat)).toBeNull());
  expect(await readKeptEmailDraft(second)).toEqual(kept("Second"));
  dropKeptEmailDraft(second.ownerId, second.conversationId);
  await vi.waitFor(() => expect(isKeptEmailSlotFree(chat.ownerId, second.conversationId)).toBe(true));
});

it("saves each chat's words on its own, and nothing after sign-out", async () => {
  const other = { ...chat, conversationId: "chat-2" };
  keepEmailDraft(chat, kept("First chat"));
  dropKeptEmailDraft(other.ownerId, other.conversationId);
  vi.runAllTimers();
  keepEmailDraft(other, kept("Second chat"));
  signIn(null);
  vi.runAllTimers();
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readKeptEmailDraft(chat)).toEqual(kept("First chat")));
  expect(await readKeptEmailDraft(other)).toBeNull();
});

it("writes nothing after the vault locks", async () => {
  keepEmailDraft(chat, kept("Typed just before the lock"));
  lockKeptEmailDrafts();
  vi.runAllTimers();
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await readKeptEmailDraft(chat)).toBeNull();
});

it("does not take newer words for the email being sent", () => {
  startKeptEmailSend("attempt", chat, kept("First"));
  expect(isKeptEmailSending(chat.ownerId, chat.conversationId)).toBe(true);
  keepEmailDraft(chat, kept("Second"));
  expect(isKeptEmailSending(chat.ownerId, chat.conversationId)).toBe(false);
  settleKeptEmailSend("attempt", "sent");
});

it("lets an email leave only once its send is on this device", async () => {
  vi.useRealTimers();
  const write = storage.writeEncryptedOwnerUiRecord;
  let land!: () => void;
  const held = new Promise<void>((resolve) => { land = resolve; });
  startKeptEmailSend("attempt", chat, kept("Words"));
  await vi.waitFor(async () => expect(await readKeptEmailDraft(chat)).toEqual(kept("Words")));
  vi.spyOn(storage, "writeEncryptedOwnerUiRecord").mockImplementation(async (input) => { await held; return write(input); });
  let ready: boolean | null = null;
  const prepared = markKeptEmailPrepared("attempt", "action-1").then((ok) => { ready = ok; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(ready).toBeNull();
  land();
  await prepared;
  expect(ready).toBe(true);
  expect((await readKeptEmailDraft(chat))?.actionId).toBe("action-1");
  settleKeptEmailSend("attempt", "unknown");
});

it("does not wait forever for a device that never answers", async () => {
  startKeptEmailSend("attempt", chat, kept("Words"));
  vi.spyOn(storage, "writeEncryptedOwnerUiRecord").mockReturnValue(new Promise(() => undefined));
  const prepared = markKeptEmailPrepared("attempt", "action-1");
  vi.runAllTimers();
  expect(await prepared).toBe(false);
  settleKeptEmailSend("attempt", "failed");
});

it.each([
  ["takes the old copy away", true, true],
  ["holds the email back when the old copy cannot be taken away", false, false],
])("%s when the send cannot be saved beside it", async (_name, removable, leaves) => {
  vi.useRealTimers();
  startKeptEmailSend("attempt", chat, kept("Words"));
  await vi.waitFor(async () => expect(await readKeptEmailDraft(chat)).toEqual(kept("Words")));
  vi.spyOn(storage, "writeEncryptedOwnerUiRecord").mockResolvedValue(false);
  if (!removable) vi.spyOn(storage, "deleteEncryptedOwnerUiRecords").mockResolvedValue(false);
  expect(await markKeptEmailPrepared("attempt", "action-1")).toBe(leaves);
  expect(await readKeptEmailDraft(chat)).toEqual(leaves ? null : kept("Words"));
  settleKeptEmailSend("attempt", "failed");
});

it("still sends from a browser that can store nothing", async () => {
  vi.useRealTimers();
  const other = { ...chat, conversationId: "chat-3" };
  vi.spyOn(storage, "writeEncryptedOwnerUiRecord").mockResolvedValue(false);
  startKeptEmailSend("attempt", other, kept("Words"));
  expect(await markKeptEmailPrepared("attempt", "action-1")).toBe(true);
  settleKeptEmailSend("attempt", "sent");
});

const store = (value: unknown) => storage.writeEncryptedOwnerUiRecord({ ownerId: chat.ownerId, vaultKey: chat.vaultKey,
  namespace: `chat-email-draft:v1:${chat.conversationId}`, value });

it("fills in what a kept email is missing, and drops what is not an email", async () => {
  vi.useRealTimers();
  await store({ draft: { to: "maya@example.test", subject: 7, body: "Friday?" }, openedAt: "soon", from: ["a1", 2], replyTo: {} });
  expect(await readKeptEmailDraft(chat)).toEqual({ instruction: "", options: {}, from: ["a1"],
    draft: { to: "maya@example.test", cc: "", bcc: "", subject: "", body: "Friday?" } });
  const senderMailbox = { account: "work", connection: "c1", address: "maya@example.test" };
  await store({ ...kept("Hi"), draft: { ...kept("Hi").draft, senderMailbox } });
  expect((await readKeptEmailDraft(chat))?.draft.senderMailbox).toEqual(senderMailbox);
  // It is never sent from a guessed account.
  for (const value of [null, "words", { draft: null }, { draft: { to: "maya@example.test" } },
    { ...kept("Hi"), draft: { ...kept("Hi").draft, senderMailbox: { account: "work" } } }]) {
    await store(value);
    expect(await readKeptEmailDraft(chat)).toBeNull();
    await vi.waitFor(async () => expect(await storage.readEncryptedOwnerUiRecord({ ownerId: chat.ownerId,
      vaultKey: chat.vaultKey, namespace: `chat-email-draft:v1:${chat.conversationId}` })).toBeNull());
  }
});

it.each([
  ["cardId", "call-maya", [7, "", {}, true]],
  ["replySource", "ms1.friday", [7, "", []]],
  ["from", ["a1"], [7, "a1", [7, "", null]]],
  ["openedAt", 5, ["5", null, {}]],
  ["scheduling", 5, ["5", true]],
  ["leaving", true, ["yes", 1, {}]],
  ["replyTo", { sourceId: "ms1.friday", expectedAccount: "maya" }, [7, { sourceId: 7 }, { sourceId: "" }]],
  ["options", { primaryAction: "schedule", scheduledSendAt: "2099-12-05T03:30:00Z", scheduledSendDisplay: "5 Dec", credentialWarning: true },
    [7, [], { primaryAction: "erase", scheduledSendAt: 7, scheduledSendDisplay: {} }]],
] as const)("reads a good %s back, and an unreadable one as if it was never saved", async (field, good, unreadable) => {
  vi.useRealTimers();
  await store({ ...kept("Friday?"), [field]: good });
  expect(await readKeptEmailDraft(chat)).toEqual({ ...kept("Friday?"), [field]: good });
  for (const value of unreadable) {
    await store({ ...kept("Friday?"), [field]: value });
    const read = await readKeptEmailDraft(chat);
    expect(read).toEqual(field === "from" && Array.isArray(value) ? { ...kept("Friday?"), from: [] } : kept("Friday?"));
  }
});

it("never offers an email again when it cannot read which send took it", async () => {
  vi.useRealTimers();
  await store({ ...kept("Maybe sent"), actionId: "action-1" });
  expect((await readKeptEmailDraft(chat))?.actionId).toBe("action-1");
  for (const actionId of [7, "", {}]) {
    await store({ ...kept("Maybe sent"), actionId });
    expect(await readKeptEmailDraft(chat)).toBeNull();
  }
});

it("changes only the emails that match, on screen or not, with the newest words", async () => {
  vi.useRealTimers();
  const second = { ...chat, conversationId: keptEmailSlotId(chat.conversationId, 1) };
  keepEmailDraft(chat, { ...kept("First"), from: ["a1"] }, { now: true });
  keepEmailDraft(second, { ...kept("Second"), from: ["a2"] }, { now: true });
  // Typed a moment ago and not stored yet.
  keepEmailDraft(chat, { ...kept("First, longer"), from: ["a1"] });
  const isFirst = ({ from }: { from?: string[] }) => from?.includes("a1") === true;

  await changeKeptEmails(chat, isFirst, () => null, () => false);
  await vi.waitFor(async () => expect((await readKeptEmailDraft(chat))?.draft.body).toBe("First"));
  // The vault locks while it reads.
  const untilRead = [true];
  await changeKeptEmails(second, () => true, () => null, () => untilRead.pop() ?? false);
  expect(await readKeptEmailDraft(second)).not.toBeNull();
  await changeKeptEmails(chat, isFirst, (email) => ({ ...email, leaving: true }), () => true);
  expect(await readKeptEmailDraft(chat)).toMatchObject({ leaving: true, draft: { body: "First, longer" } });
  expect(await readKeptEmailDraft(second)).toEqual({ ...kept("Second"), from: ["a2"] });
  await changeKeptEmails(chat, isFirst, () => null, () => true);
  expect(await readKeptEmailDraft(chat)).toBeNull();
  expect(await readKeptEmailDraft(second)).not.toBeNull();
  dropKeptEmailDraft(second.ownerId, second.conversationId);
});

it("leaves the note of an email on its way out alone, unless it is deleted", async () => {
  vi.useRealTimers();
  startKeptEmailSend("leaving", chat, kept("On its way"));
  const all = () => true;
  await changeKeptEmails(chat, all, (email) => ({ ...email, leaving: true }), all);
  expect((await readKeptEmailDraft(chat))?.leaving).toBeUndefined();
  expect(isKeptEmailSending(chat.ownerId, chat.conversationId)).toBe(true);
  await changeKeptEmails(chat, all, () => null, all);
  // Its words are gone even if the send now fails.
  settleKeptEmailSend("leaving", "failed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await readKeptEmailDraft(chat)).toBeNull();
});
