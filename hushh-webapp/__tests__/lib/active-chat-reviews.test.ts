import { expect, it } from "vitest";
import { observeServerDate, resetServerClock } from "@/lib/agent/server-clock";
import { activeChatReviews } from "@/lib/agent/active-chat-reviews";

it("restores one verified guest review without admitting automatic or linked effects", () => {
  const calendar = {
    type: "calendar.execute_proposal", action: "create", proposalId: "gcal_" + "a".repeat(24),
    title: "Planning", accountId: "default", calendarId: "primary", timeZone: "UTC",
    startAt: "2099-01-02T22:00:00Z", endAt: "2099-01-02T22:30:00Z",
    attendees: ["guest@example.invalid"], conflicts: [], sendUpdates: true,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const address = { actionId: "connect.review_address", needsConfirmation: true, slots: {
    choices: [{ id: "a".repeat(32), hint: "a… (example.invalid)" }], expires: Math.floor(Date.now() / 1000) + 60,
  } };
  const wire = { conversation_id: "chat", turn: { pending: false }, activeReviews: { calendar, sourceId: "answer", address } };
  const result = activeChatReviews(wire, "chat");
  expect(result.calendar?.directive.payload).toEqual(calendar);
  expect(result.calendar?.sourceAssistantMessageId).toBe("answer");
  expect(result.address).toEqual(address.slots);
  expect(activeChatReviews(wire, "other")).toEqual({});
  expect(activeChatReviews({ ...wire, turn: { pending: true } }, "chat")).toEqual({});
  for (const change of [
    { autoExecute: true }, { gmailReply: {} }, { also: [calendar] }, { alwaysAllowed: true },
    { action: "cancel" }, { attendees: [] }, { expiresAt: "2020-01-01T00:00:00Z" },
    { accountId: "" }, { proposalId: "not-a-proposal" },
  ]) {
    const activeReviews = { ...wire.activeReviews, calendar: { ...calendar, ...change } };
    expect(activeChatReviews({ ...wire, activeReviews }, "chat").calendar).toBeUndefined();
  }
  const clientAhead = { ...address.slots, expires: Math.floor(Date.now() / 1000) - 10 };
  const live = { ...calendar, expiresAt: new Date(Date.now() - 10_000).toISOString() };
  const stale = {
    ...wire,
    activeReviews: { ...wire.activeReviews, calendar: live, address: { ...address, slots: clientAhead } },
  };
  expect(activeChatReviews(stale, "chat")).toEqual({});
  try {
    observeServerDate(new Date(Date.now() - 60_000).toUTCString());
    expect(activeChatReviews(stale, "chat").address).toEqual(clientAhead);
    expect(activeChatReviews(stale, "chat").calendar?.directive.payload).toEqual(live);
    observeServerDate(new Date(Date.now() + 120_000).toUTCString());
    expect(activeChatReviews(wire, "chat")).toEqual({});
  } finally {
    resetServerClock();
  }
  address.slots.choices[0]!.hint = "unsafe@example.invalid";
  expect(activeChatReviews(wire, "chat").address).toBeUndefined();
});
