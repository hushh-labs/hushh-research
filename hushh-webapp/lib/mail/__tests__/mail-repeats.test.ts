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

describe("Mail repeat grouping parity", () => {
  it("folds differently-worded repeat update notices while keeping distinct amounts separate", () => {
    const serverRows = [
      update("a", "Google Account access granted to Hushh", "Google reports that Hushh was allowed access to some of your Google Account data.", { on: "2026-12-05", repeatCount: 2 }),
      update("b", "Linked Google Account security alert", "Google reports that Hushh was granted access to your linked Google account.", { on: "2026-12-06" }),
      update("c", "SBI debit card cash withdrawal", "SBI reports an ATM cash withdrawal of INR 15000.00 on Dec 09, 2026.", { person: "SBI" }),
      update("d", "SBI debit card cash withdrawal", "SBI reports an ATM cash withdrawal of INR 2000.00 on Dec 10, 2026.", { person: "SBI" }),
    ];
    const snapshot = [...serverRows];
    const out = foldUpdateRepeats(serverRows);

    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ id: "a", repeatCount: 3 });
    expect(out[1]!.id).toBe("c");
    expect(out[2]!.id).toBe("d");
    expect(serverRows).toEqual(snapshot);
  });

  it("preserves distinct attention cards and server repeatCount verbatim without second-judgment subject folding", () => {
    const serverCards = [
      ask("p1", "Settle overdue Plaid balance", { repeatCount: 3, repeatsVerified: true }),
      ask("p2", "Settle Plaid balance", { summary: "Plaid asks you to settle $240." }),
      ask("p3", "Settle Plaid balance", { summary: "Plaid asks you to settle $120." }),
    ];
    const out = foldAttentionRepeats(serverCards);

    expect(out).toHaveLength(3);
    expect(out.map((card) => card.id)).toEqual(["p1", "p2", "p3"]);
    expect(out[0]!.repeatCount).toBe(3);
    expect(out).not.toBe(serverCards);
  });
});
