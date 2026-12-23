import { describe, expect, it } from "vitest";

import { cardBadge, cardNotes, markedPriority } from "@/lib/mail/mail-card-badge";

const important = { level: "important", why: "The renewal is due this week." } as const;
const urgent = { level: "urgent", why: "Payment is due tomorrow." } as const;
const reaction = { emoji: "👍", by: "Maya Rao <maya@example.com>" };

describe("the one badge on a card", () => {
  it("picks the strongest thing, in order: Urgent, Important, Starred, Marked important, a reaction", () => {
    const all = { starred: true, important: true, reaction } as const;
    expect(cardBadge(urgent, all)).toEqual({ kind: "urgent", label: "Urgent" });
    expect(cardBadge(important, all)).toEqual({ kind: "important", label: "Important" });
    expect(cardBadge(undefined, all)).toEqual({ kind: "starred", label: "Starred" });
    expect(cardBadge(undefined, { important: true, reaction })).toEqual({ kind: "marked_important", label: "Marked important" });
    expect(cardBadge(undefined, { reaction })).toEqual({ kind: "reaction", label: "Maya reacted 👍" });
  });

  it("never marks a level the product did not justify, and says nothing when there is nothing", () => {
    expect(markedPriority({ level: "important", why: null })).toBeNull();
    expect(markedPriority({ level: "routine", why: "x" })).toBeNull();
    expect(cardBadge({ level: "important", why: null }, undefined)).toBeNull();
    expect(cardBadge(undefined, undefined)).toBeNull();
  });

  it("never gives the same card both Important and Marked important", () => {
    for (const priority of [urgent, important]) {
      const badge = cardBadge(priority, { important: true, starred: true, reaction });
      expect(badge?.label).not.toMatch(/Marked important/);
    }
  });

  it("keeps every fact for Why this?, including the ones the badge did not need", () => {
    expect(cardNotes(important, { starred: true, important: true, reaction })).toEqual([
      { label: "Important", text: "The renewal is due this week." },
      { label: "Mailbox", text: "You starred this conversation. Your mailbox marks it important too. Maya reacted 👍." },
    ]);
    expect(cardNotes(undefined, { important: true })).toEqual([{ label: "Mailbox", text: "Your mailbox marks it important." }]);
    expect(cardNotes(undefined, undefined)).toEqual([]);
  });
});
