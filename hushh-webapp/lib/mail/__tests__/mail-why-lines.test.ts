import { describe, expect, it } from "vitest";

import type { AttentionItem } from "../mail-brief-client";
import { mergeAttention } from "../mail-all-mail";
import { askedLine, daysUntil, orderLine, relativeDay, whyLines } from "../mail-why-lines";

const noon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0, 0);

describe("the date line is counted from the day it is read", () => {
  it("counts whole days, negative once the day has passed", () => {
    expect(daysUntil("2026-12-10", noon(2026, 12, 10))).toBe(0);
    expect(daysUntil("2026-12-09", noon(2026, 12, 10))).toBe(-1);
    expect(daysUntil("2026-12-13", noon(2026, 12, 10))).toBe(3);
    expect(daysUntil("not a day", noon(2026, 12, 10))).toBeNull();
  });

  it("is right across a month and a year end", () => {
    expect(daysUntil("2027-01-02", noon(2026, 12, 30))).toBe(3);
    expect(daysUntil("2026-12-30", noon(2027, 1, 2))).toBe(-3);
  });

  it("does not depend on the time of day", () => {
    expect(daysUntil("2026-12-11", new Date(2026, 11, 10, 0, 5, 0))).toBe(1);
    expect(daysUntil("2026-12-11", new Date(2026, 11, 10, 23, 55, 0))).toBe(1);
  });

  it.each([
    [0, "That is today."],
    [1, "That is tomorrow."],
    [-1, "That was yesterday."],
    [4, "That is in 4 days."],
    [-6, "That was 6 days ago."],
  ])("words %i days", (days, line) => expect(relativeDay(days)).toBe(line));
});

describe("who asked whom", () => {
  it("says what the headers say about the owner's part, and nothing the headers do not", () => {
    expect(askedLine({ kind: "reply", person: "Maya", askedRole: "direct" })).toBe("Maya asked you directly.");
    expect(askedLine({ kind: "reply", person: "Maya", askedRole: "cc_only" })).toBe("Maya asked, and you were only copied.");
    expect(askedLine({ kind: "reply", person: "Maya" })).toBe("Maya asked you.");
    expect(askedLine({ kind: "follow_up", person: "Maya", askedRole: "direct" })).toBe("Maya promised you this.");
  });
});

describe("the Why lines", () => {
  it("label what is owed and why that date, one row each", () => {
    const lines = whyLines(
      { kind: "reply", person: "Acme Billing", title: "Pay invoice INV-TEST-101.", due: { date: "2026-12-15", role: "due", label: "Due 15 December" } },
      noon(2026, 12, 10),
    );
    expect(lines).toEqual([
      { label: "What to do", text: "Pay invoice INV-TEST-101" },
      { label: "Due", text: "15 December. That is in 5 days." },
    ]);
  });

  it("says so when the mail states no date, instead of leaving the line out", () => {
    const lines = whyLines({ kind: "reply", person: "Sharuk", title: "Create new salary", due: null }, noon(2026, 12, 10));
    expect(lines[1]).toEqual({ label: "Due", text: "The email states no date." });
  });

  it("never repeats a stale claim: the same card read two days later says so", () => {
    const item = { kind: "reply" as const, person: "Maya", title: "Confirm the demo", due: { date: "2026-12-09", role: "needed_by" as const, label: "Needed by 9 December" } };
    expect(whyLines(item, noon(2026, 12, 9))[1]?.text).toBe("Needed by 9 December. That is today.");
    expect(whyLines(item, noon(2026, 12, 11))[1]?.text).toBe("Needed by 9 December. That was 2 days ago.");
  });
});

describe("why the first card is first", () => {
  const now = noon(2026, 12, 10);
  const card = (id: string, level: "urgent" | "important" | "routine", due: string | null, on = "2026-12-09") => ({
    id, person: "Maya", priority: { level, why: null }, due: due && { date: due }, evidence: [{ on }],
  }) as unknown as AttentionItem;
  /** In the order the list really has. */
  const line = (...cards: AttentionItem[]) =>
    orderLine(mergeAttention([{ origin: { account: "a", connection: "c", address: "" }, items: cards }], now, () => new Map()), false, now);

  it.each([
    ["Urgent emails come first, the soonest due on top.", [card("a", "routine", "2026-12-10"), card("b", "urgent", "2026-12-20"), card("c", "urgent", "2026-12-12")]],
    ["Urgent emails come first.", [card("a", "routine", "2026-12-10"), card("b", "urgent", null)]],
    ["Important emails come first.", [card("a", "routine", null), card("b", "important", null)]],
    ["The soonest due comes first.", [card("a", "routine", null), card("b", "routine", "2026-12-15")]],
    ["The newest comes first.", [card("a", "routine", null, "2026-12-01"), card("b", "routine", null, "2026-12-08")]],
    // Weeks overdue is listed last, so nothing is said to be due first.
    ["The newest comes first.", [card("a", "routine", null), card("b", "routine", "2026-11-01")]],
  ])("says %s", (said, cards) => expect(line(...cards)).toBe(said));

  it("says nothing that is not true of the list as it stands", () => {
    // Cards keep their place while mail is still checked, so an urgent one can come in below.
    expect(orderLine([card("a", "routine", null, "2026-12-01"), card("b", "urgent", "2026-12-11")], false, now)).toBeNull();
    expect(orderLine([card("a", "urgent", "2026-12-20"), card("b", "urgent", "2026-12-11")], false, now)).toBe("Urgent emails come first.");
    // A follow-up below the cards can be due sooner.
    expect(orderLine([card("a", "routine", "2026-12-20")], true, now)).toBeNull();
    expect(orderLine([card("a", "urgent", null)], false, now)).toBeNull();
  });
});
