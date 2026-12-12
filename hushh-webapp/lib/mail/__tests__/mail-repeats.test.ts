import { describe, expect, it } from "vitest";

import type { AttentionItem, BriefEvidence, UpdateItem } from "@/lib/mail/mail-brief-client";
import { foldAttentionRepeats, foldUpdateRepeats } from "@/lib/mail/mail-repeats";

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const proof = (name: string, on: string, from = "Google <no-reply@accounts.google.com>"): BriefEvidence => ({
  sourceId: sid(name),
  from,
  on,
  direction: "received",
  quote: `quote of ${name}`,
});

const update = (id: string, title: string, line: string, over: Partial<UpdateItem> = {}): UpdateItem => ({
  id,
  kind: "confirmation",
  title,
  line,
  person: "Google",
  on: "2026-12-09",
  action: { kind: "none", sourceId: null, draft: null },
  evidence: [proof(id, over.on ?? "2026-12-09")],
  ...over,
});

const ask = (id: string, title: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  kind: "reply",
  title,
  reason: "They asked.",
  summary: "Plaid asks you to settle the balance.",
  context: null,
  person: "Plaid",
  due: null,
  term: null,
  action: { kind: "draft_reply", sourceId: sid(id), draft: null },
  evidence: [proof(id, "2026-12-09", "Plaid <noreply@plaid.com>")],
  obligations: [],
  ...over,
});

describe("Recent updates that say the same thing", () => {
  const google = [
    update("a", "Google Account access granted to Hushh", "Google reports that Hushh was allowed access to some of your Google Account data.", { on: "2026-12-05" }),
    update("b", "Linked Google Account security alert", "Google reports that Hushh was granted access to your linked Google account.", { on: "2026-12-06" }),
    update("c", "Google Account access granted", "Google reports that Muse and Hushh were allowed access to some of your Google Account data.", { on: "2026-12-07" }),
    update("d", "Google Account access granted to Hushh", "Google reports that you allowed Hushh access to some of your Google Account data.", { on: "2026-12-08" }),
  ];

  it("shows one row, with how many came, for the four Google notices in different words", () => {
    const folded = foldUpdateRepeats(google);
    expect(folded).toHaveLength(1);
    expect(folded[0]!.repeatCount).toBe(4);
  });

  it("keeps the oldest id, so what the owner already did to it holds, and shows the newest message", () => {
    const [row] = foldUpdateRepeats(google);
    expect(row!.id).toBe("a");
    expect(row!.evidence[0]!.sourceId).toBe(sid("d"));
    expect(row!.line).toContain("you allowed Hushh");
  });

  it("adds up counts that were already folded", () => {
    const rows = [{ ...google[0]!, repeatCount: 3 }, google[2]!];
    expect(foldUpdateRepeats(rows)[0]!.repeatCount).toBe(4);
  });

  it("never folds two notices that differ in an amount or a date", () => {
    const sbi = (id: string, amount: string, day: string) =>
      update(id, "SBI debit card cash withdrawal", `SBI reports an ATM cash withdrawal of INR ${amount} on ${day}.`, { person: "SBI" });
    expect(foldUpdateRepeats([sbi("x", "15000.00", "Dec 09, 2026"), sbi("y", "2000.00", "Dec 10, 2026")])).toHaveLength(2);
    expect(foldUpdateRepeats([sbi("x", "15000.00", "Dec 09, 2026"), sbi("y", "15000.00", "Dec 09, 2026")])).toHaveLength(1);
  });

  it("never folds notices from different people or different mailboxes", () => {
    const other = update("e", "Google Account access granted to Hushh", "Google reports that Hushh was allowed access to some of your Google Account data.", { person: "Someone Else", evidence: [proof("e", "2026-12-09", "Someone <else@example.com>")] });
    expect(foldUpdateRepeats([google[0]!, other])).toHaveLength(2);
    const a = { ...google[0]!, origin: { account: "1", connection: "1", address: "a@x.com" } };
    const b = { ...google[3]!, origin: { account: "2", connection: "2", address: "b@x.com" } };
    expect(foldUpdateRepeats([a, b])).toHaveLength(2);
  });

  it("needs the same words for a change or an approval, which are decisions and not news", () => {
    const moved = (id: string, day: string) => update(id, "Meeting moved", `Priya moved the meeting to ${day}.`, { kind: "change", person: "Priya" });
    expect(foldUpdateRepeats([moved("m1", "Friday"), moved("m2", "Monday")])).toHaveLength(2);
    expect(foldUpdateRepeats([moved("m1", "Friday"), moved("m2", "Friday")])).toHaveLength(1);
  });

  it("leaves unrelated updates alone and in order, and does not change its input", () => {
    const unrelated = update("z", "Invoice received", "Lakeview Print sent invoice LP-5301.", { person: "Lakeview Print", evidence: [proof("z", "2026-12-09", "Lakeview <ar@lakeview.test>")] });
    const input = [google[0]!, unrelated, google[3]!];
    const out = foldUpdateRepeats(input);
    expect(out.map((row) => row.id)).toEqual(["a", "z"]);
    expect(input).toHaveLength(3);
    expect(input[0]!.repeatCount).toBeUndefined();
  });

  it("takes the strongest priority and every mark of the folded rows", () => {
    const urgent = { ...google[1]!, priority: { level: "urgent" as const, why: "A security alert." }, signals: { starred: true as const } };
    const [row] = foldUpdateRepeats([google[0]!, urgent, google[2]!]);
    expect(row!.priority?.level).toBe("urgent");
    expect(row!.signals?.starred).toBe(true);
  });
});

describe("Needs your attention asks that say the same thing", () => {
  it("shows one card for the same ask in slightly different words, and says how many times it came", () => {
    const folded = foldAttentionRepeats([ask("p1", "Settle overdue Plaid balance"), ask("p2", "Settle Plaid balance")]);
    expect(folded).toHaveLength(1);
    expect(folded[0]!.repeatCount).toBe(2);
    expect(folded[0]!.id).toBe("p1");
    expect(folded[0]!.action.sourceId).toBe(sid("p2"));
  });

  it("never folds asks that differ in a number, a date, or the thing to do", () => {
    expect(foldAttentionRepeats([ask("i1", "Pay invoice LP-5301"), ask("i2", "Pay invoice LP-5302")])).toHaveLength(2);
    const due = (day: string) => ({ date: day, role: "due" as const, label: `Due ${day}` });
    expect(foldAttentionRepeats([ask("d1", "Settle Plaid balance", { due: due("2026-12-12") }), ask("d2", "Settle Plaid balance", { due: due("2026-12-20") })])).toHaveLength(2);
    expect(foldAttentionRepeats([ask("v1", "Approve Priya leave request", { person: "Priya" }), ask("v2", "Reject Priya leave request", { person: "Priya" })])).toHaveLength(2);
  });

  it("never folds a conversation that holds several requests, or cards of different kinds", () => {
    const open = { id: "o", kind: "reply" as const, title: "t", reason: "r", due: null, term: null, status: "open" as const, evidence: [], resolution: null };
    const several = ask("s1", "Settle Plaid balance", { obligations: [open, { ...open, id: "o2" }] });
    expect(foldAttentionRepeats([several, ask("s2", "Settle Plaid balance")])).toHaveLength(2);
    expect(foldAttentionRepeats([ask("k1", "Settle Plaid balance"), ask("k2", "Settle Plaid balance", { kind: "follow_up" })])).toHaveLength(2);
  });
});
