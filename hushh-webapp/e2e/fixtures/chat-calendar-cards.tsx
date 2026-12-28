/** The calendar cards and buttons one reply can hold, with made-up people and no network. */
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { AgentCalendarProposalCard } from "../../components/agent/agent-calendar-proposal-card";
import { AgentFollowUpSuggestions } from "../../components/agent/agent-follow-up-suggestions";
import { OneChatBubble } from "../../components/agent/chat-message-styles";
import { CalendarSeriesReview } from "../../components/calendar/calendar-series-review";
import { afterCalendarCard, queueCalendarCards } from "../../lib/agent/calendar-card-queue";

const card = (proposalId: string, title: string, guest: string, hour: number) => ({
  delegateAgentId: "agent_calendar",
  directive: { payload: { type: "calendar.execute_proposal", proposalId, title, guest, startAt: `2030-01-17T${hour}:30:00Z`, endAt: `2030-01-17T${hour + 1}:00:00Z` } },
});
const CARDS = [
  card("one", "Quarterly partnership planning with the whole architecture team", "giri.partnerships.and.planning@averylongcompanyname.example", 11),
  card("two", "Catch up with Jhumma", "jhumma@example.com", 12),
];
const events = ["Standup", "Partnership review with every regional team and their planning leads"].map((title, index) => ({
  title, id: String(index).repeat(64), recurring_event_id: `series${index}`, calendar_id: "primary",
  start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" },
  response_status: "needsAction" as const, can_respond: true, series_available: true, conflicts: [], attendees: [],
  review_ref: String(index).repeat(64), review_revision: "a".repeat(64), conflict_summary: "No conflicts",
  organizer: { email: "host@example.test", displayName: "Priya Mehta" }, next_time: "Mon, Oct 14 · 10:00 AM - 10:30 AM UTC",
}));
const rows = events.map((event, index) => ({
  ref: event.review_ref, revision: event.review_revision, proof: "b".repeat(64), reason: "",
  decision: index ? "declined" as const : "accepted" as const,
}));
const session = {
  owner: "owner", custody: "shared" as const, getIdToken: async () => "synthetic", account: "default", zone: "UTC",
  start: "2030-10-01", end: "2030-11-01", current: () => true,
  review: { card: `1893456000.${"c".repeat(24)}`, chat: "chat", total: 2, rows, asked: rows.map((row) => row.ref) },
};

function Cards() {
  const [shown, setShown] = useState(() => queueCalendarCards(null, CARDS, []));
  if (!shown) return <p>Both answered</p>;
  const { title, guest, startAt, endAt } = shown.directive.payload;
  const next = () => setShown((current) => afterCalendarCard(current));
  return (
    <AgentCalendarProposalCard action="create" accountId="default" title={title} startAt={startAt} endAt={endAt} timeZone="Asia/Kolkata"
      attendees={[guest]} location={null} sendUpdates googleMeet conflicts={[]} confirmLabel="Add to Calendar" place={shown.queue} onConfirm={next} onCancel={next} />
  );
}

createRoot(document.getElementById("root")!).render(
  <main data-one-chat-surface="" className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4">
    <section data-part="choices">
      <OneChatBubble role="assistant">Which Bo Reed should I invite?</OneChatBubble>
      <AgentFollowUpSuggestions
        suggestions={["Bo Reed, b… (example.com)", "Bo Reed, b… (averylongcompanyname-partnerships.example)", "Use a different address"]}
        onSelect={(prompt) => { document.body.dataset.asked = prompt; }}
      />
    </section>
    <section data-part="cards"><Cards /></section>
    <section data-part="invitations">
      <CalendarSeriesReview session={session} events={events as never} complete getIdToken={async () => "synthetic"} onBusyChange={() => undefined} />
    </section>
  </main>,
);
