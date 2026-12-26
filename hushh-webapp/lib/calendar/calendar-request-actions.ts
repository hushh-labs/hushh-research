import { trackedFor } from "@/lib/mail/mail-card-record";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { TodoListPkmService, type TodoItem, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { followupReadFence } from "./calendar-followup-resource";
import type { MailRequest } from "./calendar-mail-requests";

/** What a reply to this request has to do, in the words the mail writer is given. */
export function requestExpectation(request: MailRequest): string {
  return (request.kind === "follow_up" ? `Ask for this outstanding item: ${request.action.title}` : `Reply to this message: ${request.action.title}`).slice(0, 500);
}

type MailboxLanes = readonly { mailbox: { accountId: string; credentialId: string } }[] | undefined;

/** Whether the mailbox login a request was read with is still the one connected. */
export function holdsMailbox(lanes: MailboxLanes, box: MailRequest["box"]): boolean {
  return Boolean(lanes?.some(({ mailbox }) => mailbox.accountId === box.account && mailbox.credentialId === box.connection));
}

/**
 * Marks a request from email done, as the owner's own action. An ask Mail does not keep yet is
 * kept first, from the words Mail already found in it, so it cannot come back as open. No email is
 * sent, changed or archived.
 */
export async function completeMailRequest(
  session: TodoWriteParams, request: MailRequest, signal: AbortSignal, stillConnected: () => boolean,
): Promise<void> {
  const load = async () => (await TodoListPkmService.load(session)).tasks;
  const epoch = snapshotVaultSessionEpoch();
  const unchanged = followupReadFence();
  let kept = false;
  /** Asked before each write: a lock, a reconnect or the owner leaving saves nothing further. */
  const stillOpen = () => {
    signal.throwIfAborted();
    if (!isVaultSessionEpochCurrent(epoch)) throw new Error("Your vault changed while saving. Try again.");
    if (!unchanged() || !stillConnected())
      throw new Error(kept ? "Your mailbox changed. This request is saved but not marked done." : "Your mailbox changed. Open the request again.");
  };
  let task: TodoItem | undefined = request.task;
  if (!task) {
    const { box, source, quote } = request;
    if (!source || quote.length < 3) throw new Error("Open this email in Mail to mark it done.");
    const rows = await load();
    signal.throwIfAborted();
    task = trackedFor(rows, box, source, quote);
    if (!task) {
      const quotes = rows.flatMap(({ mailFollowup: item }) =>
        item?.source === source && item.connection === box.connection ? [item.quote] : []);
      const found = await MailFollowupsService.track(box, source, requestExpectation(request), signal, quotes, {
        kind: request.kind,
        title: request.action.title.slice(0, 160),
        reason: (request.detail || request.action.title).slice(0, 220),
        quote: quote.slice(0, 500),
        ...(request.action.due ? { due_date: request.action.due } : {}),
      });
      stillOpen();
      if (found.account !== box.account || found.connection !== box.connection || found.source !== source)
        throw new Error("The mailbox changed. Open the email again.");
      const tracked = await TodoListPkmService.trackMail(session, found);
      if (!tracked.success) throw new Error("This could not be saved. Try again.");
      kept = true;
      task = (await load()).find(({ mailFollowup: item }) =>
        item?.key === found.key && item.account === box.account && item.connection === box.connection);
    }
  }
  if (!task) throw new Error("This could not be saved. Try again.");
  stillOpen();
  const saved = await TodoListPkmService.setStatus({ ...session, task, status: "done" });
  if (!saved.success) throw new Error("This could not be saved. Try again.");
}

const listed = (names: string[]) => names.length === 1 ? names[0]! : names.length === 2 ? `${names[0]} and ${names[1]}` : "everyone";

/** "Hi Maya," for one or two people, "Hi everyone," for more. */
export const greeting = (names: readonly string[]) => {
  const first = names.map(name => name.trim().split(/[\s@]+/)[0] ?? "").filter(Boolean)
    .map(name => name.charAt(0).toLocaleUpperCase() + name.slice(1));
  return first.length ? `Hi ${listed(first)},` : "Hi,";
};

const dated = (word: "on" | "from", day: string) => day ? ` ${word} ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`))}` : "";

/**
 * A new email about a meeting's next step, laid out as a person writes one: a greeting, one short
 * paragraph, then the sign-off. It is only a starting point: nothing is sent until the owner does.
 */
export function followupEmail({ names, meeting, day, step }: {
  names: readonly string[]; meeting: string; day: string; step: string;
}): { subject: string; body: string } {
  const next = /[.!?]$/.test(step.trim()) ? step.trim() : `${step.trim()}.`;
  return {
    subject: `Follow-up: ${meeting}`.slice(0, 998),
    // The mail window adds the owner's name under the sign-off, only for their own mailbox.
    body: [greeting(names), `I'm following up on "${meeting}"${dated("from", day)}. Our next step: ${next}`, "Best regards,"].join("\n\n"),
  };
}

/** Asking the organiser for a meeting's notes or recording, for an owner with no in-app request. */
export function organiserEmail({ names, meeting, day }: { names: readonly string[]; meeting: string; day: string }): { subject: string; body: string } {
  return {
    subject: `Notes and recording: ${meeting}`.slice(0, 998),
    body: [greeting(names), `Could you share the notes or recording from "${meeting}"${dated("on", day)}? Thank you.`, "Best regards,"].join("\n\n"),
  };
}
