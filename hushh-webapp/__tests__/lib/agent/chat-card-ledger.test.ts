import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetChatCardLedger, forgetOtherChatCardLedgers, isChatCardAnswered, markChatCardAnswered, onChatCardAnswered,
  outcome, reviewRow, saveOutcome, rememberAnsweredChatCards, subscribeChatCardLedger,
} from "@/lib/agent/chat-card-ledger";

const stored = () => JSON.stringify(Object.entries({ ...window.localStorage }));

describe("which cards the owner answered", () => {
  beforeEach(() => { window.localStorage.clear(); for (const owner of ["ana", "ben"]) forgetChatCardLedger(owner); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("isolates outcomes and leaves future versions inert and legacy answers neutral", () => {
    const row = reviewRow("thread", "card", 1);
    rememberAnsweredChatCards("ana", ["card"]);
    expect(outcome("ana", row)).toBeUndefined();
    saveOutcome("ana", row, "declined");
    expect(outcome("ana", row)).toBe("declined");
    expect(outcome("ben", row)).toBeUndefined();
    expect(outcome("ana", reviewRow("other", "card", 1))).toBeUndefined();
    expect(outcome("ana", reviewRow("thread", "card", 0))).toBeUndefined();
    rememberAnsweredChatCards("ana", [`${row}.v2.sent`]);
    expect(outcome("ana", row)).toBe("unknown");
  });

  it("keeps no provider name, address or card id on the device", () => {
    for (const id of ["connector_gmail_1", "connector_google_calendar_2", "drive:ana@example.test"]) markChatCardAnswered("ana", id);
    expect(isChatCardAnswered("ana", "connector_gmail_1")).toBe(true);
    expect(isChatCardAnswered("ana", "connector_gmail_2")).toBe(false);
    expect(stored()).toContain("chat-cards-answered");
    expect(stored()).not.toMatch(/gmail|calendar|drive|example|connector/i);
  });

  it("still knows when storage is blocked", () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("blocked"); });
    }
    markChatCardAnswered("ana", "card-1");
    expect(isChatCardAnswered("ana", "card-1")).toBe(true);
    expect(isChatCardAnswered("ben", "card-1")).toBe(false);
    expect(() => forgetChatCardLedger("ana")).not.toThrow();
    expect(isChatCardAnswered("ana", "card-1")).toBe(false);
  });

  it("hands each new answer over once, and never one the chat already holds", () => {
    const save = vi.fn();
    const changed = vi.fn();
    const stop = [onChatCardAnswered(save), subscribeChatCardLedger(changed)];
    rememberAnsweredChatCards("ana", ["card-1"]);
    markChatCardAnswered("ana", "card-1");
    markChatCardAnswered("ana", "card-2");
    markChatCardAnswered("ana", "card-2");
    expect(save).toHaveBeenCalledExactlyOnceWith("ana", "card-2");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(isChatCardAnswered("ana", "card-1")).toBe(true);
    stop.forEach(end => end());
  });

  it("forgets everyone but the owner who signed in", () => {
    markChatCardAnswered("ana", "card-1");
    markChatCardAnswered("ben", "card-1");
    forgetOtherChatCardLedgers("ben");
    expect(isChatCardAnswered("ana", "card-1")).toBe(false);
    expect(isChatCardAnswered("ben", "card-1")).toBe(true);
    expect(stored()).not.toContain("ana");
  });
});
