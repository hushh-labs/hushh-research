import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { dropKeptEmailDraft, isKeptEmailSending, keepEmailDraft, lockKeptEmailDrafts, readKeptEmailDraft, settleKeptEmailSend, startKeptEmailSend } from "@/lib/chat/kept-email-draft";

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
afterEach(() => { dropKeptEmailDraft(chat.ownerId, chat.conversationId); vi.useRealTimers(); });

it("brings back the last words written, in that chat and for that owner only", async () => {
  keepEmailDraft(chat, kept("Lun"));
  keepEmailDraft(chat, kept("Lunch on Friday?"));
  vi.runAllTimers();
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readKeptEmailDraft(chat)).toEqual(kept("Lunch on Friday?")));
  expect(await readKeptEmailDraft({ ...chat, conversationId: "chat-2" })).toBeNull();
  expect(await readKeptEmailDraft({ ...chat, vaultKey: "b".repeat(64) })).toBeNull();
});

it("never brings back an email that was sent or dismissed, even while its last words are being saved", async () => {
  keepEmailDraft(chat, kept("Sent already"));
  dropKeptEmailDraft(chat.ownerId, chat.conversationId);
  vi.runAllTimers();
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await readKeptEmailDraft(chat)).toBeNull();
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
