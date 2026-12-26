import { expect, it } from "vitest";

import { buildPendingEmailDraftContext, emailDraftForAgent, soleEmailDraft } from "@/lib/chat/email-agent-contract";
import { draftToRewrite, newEmailDraft, replyToRewrite } from "@/lib/chat/open-email-drafts";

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

it("never rewrites a reply that Mail tied to its own thread", () => {
  const reply = newEmailDraft({ slot: 1, openedAt: 1, instruction: "",
    initialValue: { ...email("maya@example.test", "Re: Lunch"), sourceMailRef: "rs1.nX4-qL9_c2VhbGVkLXJlcGx5" } });
  expect(draftToRewrite([reply], email("maya@example.test", "Lunch"), later)).toBeNull();
  expect(replyToRewrite([maya, reply], { to: "maya@example.test", subject: "Re: Lunch" })).toBe(reply);
  expect(replyToRewrite([maya, reply], { to: "sam@example.test", subject: "Re: Lunch" })).toBeNull();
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
