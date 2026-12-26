import { describe, expect, it, vi } from "vitest";
import { applyCardAnswer, parseCardAnswer, shownBefore, waitingCardContext, type WaitingCard } from "@/lib/agent/waiting-card";

const card = (change: Partial<WaitingCard> = {}): WaitingCard => ({
  cardId: "card-1", actionId: "connect.send_request", options: ["Manish", "Chris"], canPickSome: true, fresh: true,
  isCurrent: () => true, answer: vi.fn(), ...change,
});
const answer = (approve: number[], decline: number[] = [], cardId = "card-1") => ({ cardId, approve, decline, more: false });

describe("an answer to the card on screen", () => {
  it("rejects the wrong activity type on either transport", () => {
    const payload = { actionId: "chat.answer_card", slots: { ...answer([1]), activity: 1 } };
    expect(parseCardAnswer(payload)).toBeNull();
    expect(parseCardAnswer({ ...payload, slots: { ...payload.slots, activity: "connect.send_request" } }))
      .toMatchObject({ activity: "connect.send_request" });
  });

  it("counts only a card that was already shown when the words were sent", () => {
    expect(shownBefore(100, 101, 150, 1000)).toBe(true);
    expect(shownBefore(101, 101, 150, 1000)).toBe(false);
    expect(shownBefore(200, 101, 250, 1000)).toBe(false);
    expect(shownBefore(100, 1200, 1100, 1000)).toBe(false);
    expect(shownBefore(undefined, 101, 150, 1000)).toBe(false);
  });

  it.each([
    ["stale", card({ fresh: false }), answer([1])],
    ["mismatched activity", card(), { ...answer([1]), activity: "messages.send_direct" }],
    ["no card", null, answer([1])],
    ["another card", card(), answer([1], [], "card-2")],
    ["nobody", card(), answer([])],
    ["someone not on it", card(), answer([3])],
    ["one person twice", card(), answer([1], [1])],
    ["part of a card sent as a whole", card({ canPickSome: false }), answer([1])],
    ["a yes and a no on a card sent as a whole", card({ canPickSome: false }), answer([1], [2])],
    ["a card that has gone", card({ isCurrent: () => false }), answer([1])],
  ])("does nothing for %s", (_why, waiting, given) => {
    expect(applyCardAnswer(waiting, given)).toBe(false);
    if (waiting) expect(waiting.answer).not.toHaveBeenCalled();
  });

  it("acts once on a good answer", () => {
    const waiting = card();
    expect(applyCardAnswer(waiting, answer([1], [2]))).toBe(true);
    expect(waiting.answer).toHaveBeenCalledExactlyOnceWith([1], [2], false);
  });

  it.each([
    { actionId: "account.delete", slots: { cardId: "a", approve: [1], decline: [], more: false } },
    { actionId: "chat.answer_card", slots: { cardId: "a", approve: ["1"], decline: [], more: false } },
    { actionId: "chat.answer_card", slots: { cardId: "a", approve: [0], decline: [], more: false } },
    { actionId: "chat.answer_card", slots: { cardId: "a", approve: [1], decline: [] } },
    { actionId: "chat.answer_card" }, null,
  ])("reads nothing from a malformed directive", (payload) => {
    expect(parseCardAnswer(payload)).toBeNull();
  });

  it("tells the server only what the card shows", () => {
    expect(Object.keys(waitingCardContext(card())).sort()).toEqual(["action_id", "can_pick_some", "card_id", "fresh", "options"]);
  });
});
