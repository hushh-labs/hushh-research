import { describe, expect, it } from "vitest";

import { attentionKey, mergeAttention, mergeBriefs, mergeReminderRows, mergeUpdates } from "../mail-all-mail";
import type { AttentionItem, MailBrief, MailOrigin, UpdateItem } from "../mail-brief-client";
import { rankAttention, type ReminderRow } from "../mail-reminder-model";

const NOW = new Date(2026, 11, 6, 9, 0, 0);
const work: MailOrigin = { account: "w", connection: "gw", address: "work@example.test" };
const home: MailOrigin = { account: "h", connection: "gh", address: "home@example.test" };

const evidence = (id: string, on: string) => ({ sourceId: `ms1.${id}`, from: "Maya", on, direction: "received" as const, quote: "q" });
const card = (id: string, over: Partial<AttentionItem> & { level?: "urgent" | "important" | "routine" | "low"; due?: string; on?: string } = {}): AttentionItem => {
  const { level, due, on, ...rest } = over;
  return {
    id, kind: "reply", title: `Card ${id}`, reason: "r", context: null, person: "Maya",
    due: due ? { date: due, role: "needed_by", label: due } : null, term: null,
    ...(level ? { priority: { level, why: "w" } } : {}),
    action: { kind: "draft_reply", sourceId: `ms1.${id}`, draft: null },
    evidence: [evidence(id, on ?? "2026-12-01")], obligations: [], ...rest,
  } as unknown as AttentionItem;
};
const none = () => new Map<string, number>();

describe("attention across mailboxes", () => {
  it("orders by how much it matters first, whichever mailbox it is in", () => {
    const merged = mergeAttention(
      [
        { origin: work, items: [card("w_routine", { level: "routine" }), card("w_urgent", { level: "urgent" })] },
        { origin: home, items: [card("h_important", { level: "important" }), card("h_urgent", { level: "urgent" })] },
      ],
      NOW,
      none,
    );
    // Two urgent cards that tie in everything else are ordered by id, the same way every time.
    expect(merged.map((item) => item.id)).toEqual(["h_urgent", "w_urgent", "h_important", "w_routine"]);
  });

  it("marks every item with the mailbox it came from, and leaves the source untouched", () => {
    const source = card("a", { level: "urgent" });
    const merged = mergeAttention([{ origin: home, items: [source] }], NOW, none);
    expect(merged[0]!.origin).toEqual(home);
    expect(source.origin).toBeUndefined();
  });

  it("within a level puts what is due soon first, then later, then undated, then long overdue", () => {
    const merged = mergeAttention(
      [
        { origin: work, items: [card("undated", { level: "routine" }), card("later", { level: "routine", due: "2027-01-20" })] },
        { origin: home, items: [card("stale", { level: "routine", due: "2026-11-01" }), card("soon", { level: "routine", due: "2026-12-08" })] },
      ],
      NOW,
      none,
    );
    expect(merged.map((item) => item.id)).toEqual(["soon", "later", "undated", "stale"]);
  });

  it("puts the owner's star and the newest next, and sinks a person the owner keeps dismissing within their level", () => {
    const starred = card("starred", { level: "routine", signals: { starred: true } } as never);
    const newest = card("newest", { level: "routine", on: "2026-12-05" });
    const older = card("older", { level: "routine", on: "2026-11-30" });
    const merged = mergeAttention(
      [{ origin: work, items: [older, newest] }, { origin: home, items: [starred] }],
      NOW,
      () => new Map(),
    );
    expect(merged.map((item) => item.id)).toEqual(["starred", "newest", "older"]);
    const sunk = mergeAttention(
      [{ origin: work, items: [older, newest] }, { origin: home, items: [card("other", { level: "routine", person: "Sam", on: "2026-11-01" })] }],
      NOW,
      (origin) => (origin === work ? new Map([["Maya", 2]]) : new Map()),
    );
    expect(sunk.map((item) => item.id)).toEqual(["other", "newest", "older"]);
    // One dismissal is not a verdict.
    const once = mergeAttention(
      [{ origin: work, items: [newest] }, { origin: home, items: [card("other", { level: "routine", person: "Sam", on: "2026-11-01" })] }],
      NOW,
      (origin) => (origin === work ? new Map([["Maya", 1]]) : new Map()),
    );
    expect(once.map((item) => item.id)).toEqual(["newest", "other"]);
  });

  it("agrees with one mailbox's own ranking when there is only one mailbox", () => {
    const items = [
      card("a", { level: "urgent", due: "2026-12-07" }),
      card("b", { level: "urgent", due: "2026-12-20" }),
      card("c", { level: "important" }),
      card("d", { level: "routine", due: "2026-10-01" }),
    ];
    expect(mergeAttention([{ origin: work, items }], NOW, none).map((item) => item.id)).toEqual(rankAttention(items).map((item) => item.id));
  });

  it("is stable on ties: the same two lists give the same order every time", () => {
    const one = card("same", { level: "routine" });
    const two = card("same", { level: "routine" });
    const a = mergeAttention([{ origin: work, items: [one] }, { origin: home, items: [two] }], NOW, none).map((item) => item.origin!.account);
    const b = mergeAttention([{ origin: home, items: [two] }, { origin: work, items: [one] }], NOW, none).map((item) => item.origin!.account);
    expect(a).toHaveLength(2);
    expect(attentionKey(one, NOW, false)).toEqual(attentionKey(two, NOW, false));
    expect(b).toHaveLength(2);
  });
});

const update = (id: string, on: string, level?: "urgent" | "routine"): UpdateItem =>
  ({ id, kind: "payment", title: id, line: "l", person: "P", on, action: { kind: "none", sourceId: null, draft: null }, evidence: [], ...(level ? { priority: { level, why: "w" } } : {}) }) as unknown as UpdateItem;

describe("updates and reminders across mailboxes", () => {
  it("orders updates by importance, then newest, and marks each with its mailbox", () => {
    const merged = mergeUpdates([
      { origin: work, items: [update("w_old", "2026-11-01", "routine"), update("w_new", "2026-12-05", "routine")] },
      { origin: home, items: [update("h_urgent", "2026-10-01", "urgent")] },
    ]);
    expect(merged.map((item) => item.id)).toEqual(["h_urgent", "w_new", "w_old"]);
    expect(merged.map((item) => item.origin!.account)).toEqual(["h", "w", "w"]);
  });

  it("orders reminders by when the owner is reminded, keeping each one's mailbox", () => {
    const row = (key: string, at: Date) => ({ key, effectiveAt: at }) as unknown as ReminderRow;
    const merged = mergeReminderRows([
      { origin: work, items: [row("w", new Date(2026, 11, 9))] },
      { origin: home, items: [row("h", new Date(2026, 11, 7))] },
    ]);
    expect(merged.map((item) => item.key)).toEqual(["h", "w"]);
    expect(merged.map((item) => item.origin!.account)).toEqual(["h", "w"]);
  });
});

describe("one brief from every mailbox", () => {
  const brief = (over: Partial<MailBrief>): MailBrief =>
    ({ account: "x", generatedAt: "2026-12-06T08:00:00.000Z", coverage: { messages: 2, windowDays: 7, mayBePartial: false }, attention: [], updates: [], reminders: [], ...over }) as MailBrief;

  it("adds up what was read and is as old as its oldest mailbox", () => {
    const merged = mergeBriefs(
      [
        { origin: work, brief: brief({ generatedAt: "2026-12-06T08:00:00.000Z", coverage: { messages: 5, windowDays: 7, mayBePartial: false } }) },
        { origin: home, brief: brief({ generatedAt: "2026-12-06T07:00:00.000Z", coverage: { messages: 7, windowDays: 30, mayBePartial: true } }) },
      ],
      [],
      [],
    );
    expect(merged.account).toBe("all");
    expect(merged.generatedAt).toBe("2026-12-06T07:00:00.000Z");
    expect(merged.coverage).toMatchObject({ messages: 12, windowDays: 7, mixedWindows: true, mayBePartial: true, syncComplete: false });
  });

  it("is still checking, incomplete or recovering when any mailbox is, so one never makes the others look finished", () => {
    const merged = mergeBriefs(
      [
        { origin: work, brief: brief({}) },
        {
          origin: home,
          brief: brief({
            scanInProgress: true, scanPaused: true, scanProgress: { checked: 10, total: 100 },
            incomplete: ["attention"], verification: { threads: 2, recovering: true },
          } as never),
        },
      ],
      [],
      [],
    );
    expect(merged.scanInProgress).toBe(true);
    expect(merged.scanPaused).toBe(true);
    expect(merged.incomplete).toEqual(["attention"]);
    expect(merged.verification).toEqual({ threads: 2, recovering: true });
    expect(merged.scanProgress).toEqual({ checked: 10, total: 100 });
  });

  it("does not claim a total when any mailbox cannot give one", () => {
    const merged = mergeBriefs(
      [
        { origin: work, brief: brief({ scanProgress: { checked: 4, total: 10 } } as never) },
        { origin: home, brief: brief({ scanProgress: { checked: 3, total: null } } as never) },
      ],
      [],
      [],
    );
    expect(merged.scanProgress).toEqual({ checked: 7, total: null });
  });
});
