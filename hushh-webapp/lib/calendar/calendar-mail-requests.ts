import type { MeetingProposal } from "@/lib/mail/mail-brief-client";
import type { MailLane } from "@/lib/mail/private-mail-session";
import { mailboxTasks, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { visibleAttention } from "@/lib/mail/mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import type { MeetingAction } from "./calendar-insights-library-model";

export type MailRequest = {
  action: MeetingAction;
  person: string;
  detail: string;
  meeting: boolean;
  proposal?: MeetingProposal;
  documents: boolean;
  mailbox: string;
  /** The mailbox and email this came from, so it can be opened and answered without leaving Calendar. */
  box: FollowupMailbox;
  source: string | null;
  /** The words in the email that asked, exactly as Mail kept them. */
  quote: string;
  /** The day that email arrived (YYYY-MM-DD). Empty when Mail did not say. */
  askedOn: string;
  kind: "reply" | "follow_up";
  /** Set once Mail already keeps this as a follow-up. */
  task?: TodoItem;
};

type Account = Pick<GoogleCalendarAccount, "account_id" | "google_email" | "connected">;

/** Connector slots are independent. Match one readable mailbox by its verified address only.
 * This is a view of Mail's existing decisions. It never reads a message or starts a scan. */
export function calendarMailRequests(accounts: readonly Account[], lanes: readonly MailLane[], tasks: readonly TodoItem[], now: number) {
  const requests: MailRequest[] = [];
  let checking = false, incomplete = false, missing = false;
  for (const account of accounts) {
    if (!account.connected) continue;
    const address = account.google_email?.trim().toLowerCase();
    if (!address) { missing = true; continue; }
    const matches = lanes.filter(({ mailbox }) => mailbox.email?.trim().toLowerCase() === address
      && mailbox.status === "connected" && mailbox.capabilities.read);
    const lane = matches.length === 1 ? matches[0] : undefined;
    if (!lane) { missing = true; continue; }
    const { mailbox, brief } = lane;
    const box = { account: mailbox.accountId, connection: mailbox.credentialId, address };
    checking ||= lane.updating && !brief;
    incomplete ||= Boolean(lane.error || brief?.incomplete?.includes("attention") || brief?.scanPaused);
    const tracked = tasks.filter(task => task.sourceAgent === "gmail" && task.mailFollowup?.account === box.account
      && task.mailFollowup.connection === box.connection);
    const pending = mailboxTasks(tracked, [box]).filter(row => row.task.status === "pending");
    const shown = new Set<string>();
    const add = (key: string, title: string, person: string, detail: string, due: string | null, waiting: boolean, meeting: boolean, documents: boolean, day: string,
      from: Pick<MailRequest, "source" | "quote" | "kind" | "task" | "proposal">) => {
      const id = JSON.stringify([account.account_id, box.account, box.connection, key]);
      requests.push({ action: { id, title, due, meetingDate: day, series: id, done: false, completedAt: null,
        occurrenceRef: "", mail: { accountId: account.account_id, requestId: key, waiting } },
        person, detail, meeting, documents, mailbox: box.account, box, askedOn: day, ...from });
    };
    if (brief?.account === box.account) {
      for (const card of visibleAttention(brief.attention, tasks, box, new Date(now))) {
        if (card.askedRole === "cc_only") continue;
        for (const ask of card.obligations) {
          if (ask.status !== "open" || ask.resolution || !ask.requestType) continue;
          const source = ask.evidence[0];
          if (!source) continue;
          const task = tracked.find(t => t.mailFollowup?.source === source.sourceId && t.mailFollowup.quote === source.quote);
          const row = task && pending.find(r => r.task.id === task.id);
          if (task && (!row || row.item.next || row.item.arrived)) continue;
          if (task) shown.add(task.id);
          const waiting = row ? row.column === "In Progress" : ask.kind === "follow_up";
          const meeting = !waiting && ask.kind === "reply" && ask.requestType === "meeting_request";
          const documents = ask.requestType === "document_or_information";
          if (!meeting && !documents && !task) continue;
          add(ask.id, ask.title, card.person, ask.summary || ask.reason, ask.due?.date ?? null,
            waiting, meeting, documents, source.on,
            { ...(meeting && !ask.rescheduleMissed && !ask.due?.revisedFrom && !ask.evidence.some(item => item.role === "update") && ask.meetingProposal ? { proposal: ask.meetingProposal } : {}),
              source: source.sourceId, quote: source.quote, kind: ask.kind === "follow_up" ? "follow_up" : "reply", task });
        }
      }
    }
    for (const { task, item, column } of pending) {
      if (shown.has(task.id) || item.automatic && !item.next && !item.arrived) continue;
      add(task.id, item.title, item.participant, item.reason || item.fulfilment,
        item.next ? item.next.due_date ?? null : item.due_date ?? null, column === "In Progress",
        false, Boolean(item.document || item.arrived), task.date || "",
        { source: item.next?.source ?? item.source ?? null, quote: item.next?.quote ?? item.quote ?? "",
          kind: column === "In Progress" ? "follow_up" : "reply", task });
    }
  }
  return { requests, checking, incomplete, missing };
}
