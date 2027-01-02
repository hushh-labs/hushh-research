import { expect, it } from "vitest";

import { buildPendingEmailDraftContext, emailDraftForAgent, soleEmailDraft } from "@/lib/chat/email-agent-contract";
import { byOpened, draftToRewrite, keepUnsent, newEmailDraft, openedNow, replyToRewrite } from "@/lib/chat/open-email-drafts";

const email = (to: string, subject: string, body = "Words") => ({ to, cc: "", bcc: "", subject, body });
const open = (to: string, subject: string, anchorMessageId = "first") => newEmailDraft({
  slot: 0, openedAt: 0, instruction: "", initialValue: email(to, subject), anchorMessageId });
const maya = open("maya@example.test", "Lunch");
const sam = open("sam@example.test", "Report");
const both = [maya, sam];
const later = { messageId: "second" };

it("never lets one answer's second email take the place of its first", () => {
  const here = { messageId: "first" };
  expect(draftToRewrite([maya], email("sam@example.test", "Lunch"), here)).toBeNull();
  // Another email to the same person is still another email.
  expect(draftToRewrite([maya], email("maya@example.test", "Invoice"), here)).toBeNull();
  // The same one again corrects itself.
  expect(draftToRewrite([maya], email("Maya <MAYA@example.test>", "lunch", "Shorter"), here)).toBe(maya);
  // Unless One says it is another email, even with the same subject to the same person.
  expect(draftToRewrite([maya], email("maya@example.test", "Lunch"), { ...here, another: true })).toBeNull();
});

it.each([
  ["the one already addressed to them", email("maya@example.test", "Lunch", "Shorter"), later, maya],
  ["the newest, when no address is given", email("", "", "Shorter"), later, sam],
  ["the newest, when only the address changes", email("li@example.test", "", ""), later, sam],
  ["none, for a whole email to someone else", email("li@example.test", "Hello"), later, null],
  ["none, when One says it is another email", email("maya@example.test", "Lunch"), { ...later, another: true }, null],
  ["the newest, when One says it takes its place", email("li@example.test", "Report"), { ...later, another: false }, sam],
])("rewrites %s", (_name, incoming, options, expected) => {
  expect(draftToRewrite(both, incoming, options)).toBe(expected);
});

it("puts an email on the card the agent names, whatever either one says now", () => {
  const edited = { ...maya, live: { ...maya.live, value: email("kim@example.test", "Brunch") } };
  const named = (cardRef: string, another?: boolean) =>
    draftToRewrite([edited, sam], email("sam@example.test", "Report"), { ...later, another, cardRef });
  expect(named(maya.cardRef)).toBe(edited);
  expect(named(maya.cardRef, true)).toBe(edited);
  // A card that is not open is a new one, never the closest match.
  expect(named(`card_${"0".repeat(32)}`)).toBeNull();
  expect(named(`card_${"0".repeat(32)}`, false)).toBeNull();
});

it("gives every card its own id, and keeps the one it is given", () => {
  expect(maya.cardRef).toMatch(/^card_[0-9a-f]{32}$/);
  expect(maya.cardRef).not.toBe(sam.cardRef);
  expect(newEmailDraft({ slot: 1, openedAt: 1, instruction: "", initialValue: null, cardRef: maya.cardRef }).cardRef)
    .toBe(maya.cardRef);
});

it("rewrites a reply only when it answers the same email", () => {
  const answers = (slot: number, sourceMailRef: string, replySource: string | null) => newEmailDraft({
    slot, openedAt: slot, instruction: "", replySource, initialValue: { ...email("maya@example.test", "Re: Lunch"), sourceMailRef } });
  const friday = answers(1, "rs1.friday", "ms1.friday");
  const sunday = answers(2, "rs1.sunday", "ms1.sunday");
  const open = [maya, friday, sunday];
  expect(draftToRewrite(open, email("maya@example.test", "Re: Lunch"), later)).toBe(maya);
  // The reference is sealed anew each time. The email it answers is not.
  expect(replyToRewrite(open, { sourceMailRef: "rs1.new", sourceId: "ms1.friday" })).toBe(friday);
  expect(replyToRewrite(open, { sourceMailRef: "rs1.sunday" })).toBe(sunday);
  // The same person and subject, yet another email. An older agent does not say which.
  expect(replyToRewrite(open, { sourceMailRef: "rs1.new", sourceId: "ms1.other" })).toBeNull();
  expect(replyToRewrite([answers(1, "rs1.old", null)], { sourceMailRef: "rs1.new" })).toBeNull();
  // One was told about this reply alone, so it can only have prepared that one again.
  expect(replyToRewrite(open, { sourceMailRef: "rs1.new", revises: friday.key })).toBe(friday);
  expect(replyToRewrite(open, { sourceMailRef: "rs1.new", revises: maya.key })).toBeNull();
});

it("keeps one order, however the drafts were read back", () => {
  const at = (slot: number, openedAt: number) => newEmailDraft({ slot, openedAt, instruction: "", initialValue: null });
  const [first, second, third] = [at(3, 5), at(0, 7), at(2, 7)];
  expect([third, second, first].sort(byOpened)).toEqual([first, second, third]);
  // Two that open in one millisecond still have an order.
  const soon = Date.now() + 60_000;
  expect(openedNow([at(0, soon), at(1, 3)])).toBe(soon + 1);
});

it("tells only an agent that knows several cards about a draft that is not the only one", () => {
  const draft = buildPendingEmailDraftContext(maya.live.value, null, false)!;
  const besideEmail = { ...draft, others: [draft] };
  const besideMessage = { ...draft, besideOtherCard: true as const };
  expect(emailDraftForAgent(draft, false)).toEqual(draft);
  for (const several of [besideEmail, besideMessage]) {
    // An older agent would send this one on a typed "send it".
    expect(emailDraftForAgent(several, false)).toBeNull();
    expect(soleEmailDraft(several)).toEqual({});
    expect(emailDraftForAgent(several, true)).toEqual(several);
  }
});

it("keeps a draft unsendable through a rewrite until they ask to send it", () => {
  const held = newEmailDraft({ slot: 0, openedAt: 0, instruction: "", initialValue: email("maya@example.test", "Lunch"),
    options: { primaryAction: "save_draft" } });
  expect(keepUnsent(held, undefined).primaryAction).toBe("save_draft");
  expect(keepUnsent(held, { primaryAction: "send" }).primaryAction).toBe("send");
  expect(keepUnsent(maya, undefined).primaryAction).toBeUndefined();
  expect(keepUnsent(null, {}).primaryAction).toBeUndefined();
});
