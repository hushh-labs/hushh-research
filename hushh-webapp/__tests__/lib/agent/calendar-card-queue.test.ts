import { describe, expect, it } from "vitest";
import { afterCalendarCard, calendarCardsToReview, openCalendarReviews, queueCalendarCards, queueCalendarInvitation } from "@/lib/agent/calendar-card-queue";

const payload = (proposalId: string, change: Record<string, unknown> = {}) => ({ type: "calendar.execute_proposal", proposalId, ...change });
const card = (id: string) => ({ delegateAgentId: "agent_calendar", directive: { payload: payload(id) } });
const shown = (queued: ReturnType<typeof queueCalendarCards>) => queued
  ? [queued.directive.payload.proposalId, ...(queued.queue?.rest ?? []).map((one) => one.directive.payload.proposalId)] : [];
const place = (queued: ReturnType<typeof queueCalendarCards>) => queued?.queue && [queued.queue.at, queued.queue.of];

describe("calendar cards that wait their turn", () => {
  it("lists what needs an answer once, in order, without what already runs", () => {
    const gym = payload("gym", { autoExecute: true });
    const rows = calendarCardsToReview(payload("team", { also: [gym, payload("kit"), payload("kit"), null, "x", { proposalId: "other" }] }), [gym]);
    expect(rows.map((row) => row.proposalId)).toEqual(["team", "kit"]);
    // A change this app will not run by itself still gets its card.
    expect(calendarCardsToReview(gym, [])).toEqual([gym]);
  });

  it("puts new cards first and keeps only the earlier ones that are still open", () => {
    const first = queueCalendarCards(null, [card("team"), card("kit")], []);
    expect([shown(first), place(first)]).toEqual([["team", "kit"], [1, 2]]);
    const next = queueCalendarCards(first, [card("review")], ["kit"]);
    expect([shown(next), place(next)]).toEqual([["review", "kit"], [1, 2]]);
    expect(shown(queueCalendarCards(first, [card("kit")], ["kit"]))).toEqual(["kit"]);
    expect(queueCalendarCards(first, [], [])).toBeNull();
  });

  it("moves on when the card on screen is answered, wherever that happened", () => {
    const all = queueCalendarCards(null, [card("team"), card("kit"), card("review")], []);
    const second = afterCalendarCard(all);
    expect([shown(second), place(second)]).toEqual([["kit", "review"], [2, 3]]);
    // One further back was answered elsewhere: the card on screen keeps its place.
    const fewer = afterCalendarCard(all, "review");
    expect([shown(fewer), place(fewer)]).toEqual([["team", "kit"], [1, 2]]);
    expect(afterCalendarCard(all, "unknown")).toBe(all);
    expect(afterCalendarCard(queueCalendarCards(null, [card("team")], []))).toBeNull();
  });

  it("never touches a card of another kind when a calendar change is answered elsewhere", () => {
    const mail = { delegateAgentId: "agent_email", directive: { payload: { type: "gmail" } } };
    expect(afterCalendarCard(mail, "team")).toBe(mail);
    expect(afterCalendarCard(mail)).toBeNull();
    expect(openCalendarReviews(["a", 1, null])).toEqual(["a"]);
    expect(openCalendarReviews(undefined)).toBeNull();
  });
});

it("retains one invitation and the same turn's changes in either arrival order", () => {
  const decline = { ...card(""), directive: { payload: { type: "calendar.invitations", decision: "declined" } } };
  const move = card("move");
  const normal = queueCalendarCards<typeof decline | typeof move>(decline, [move], []);
  const reversed = queueCalendarInvitation<typeof decline | typeof move>(move, decline);
  for (const queued of [normal, reversed]) {
    expect(afterCalendarCard(queued)?.directive.payload.type).toBe("calendar.invitations");
  }
});
