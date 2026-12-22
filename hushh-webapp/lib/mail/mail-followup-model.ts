import { z } from "zod";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const identity = z.string().min(1).max(256);
const source = z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/);
export const mailboxSchema = z.object({
  account: identity,
  connection: identity,
  address: z.string().email(),
});
export type FollowupMailbox = z.infer<typeof mailboxSchema>;
/** A file held privately by the owner's pod for a reply: what is reviewed, never its bytes. */
export const attachmentSchema = z.object({
  id: z.string().regex(/^att_[A-Za-z0-9_-]{24}$/),
  name: z.string().min(1).max(120),
  mime: z.string().min(3).max(127),
  size: z.number().int().min(1).max(3 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type MailAttachment = z.infer<typeof attachmentSchema>;
/** The latest verified change of actor, separate from the original obligation. */
export const nextActionSchema = z.object({
  source,
  waiting_on: z.enum(["owner", "participant"]),
  title: z.string().min(1).max(160),
  quote: z.string().min(3).max(500),
  due_date: z.string().date().nullish(),
});
export const draftTones = ["Professional", "Friendly", "Firm", "Brief"] as const;

export const followupSchema = mailboxSchema.omit({ address: true }).extend({
  source_kind: z.literal("mail_thread"),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  thread: source,
  source,
  title: z.string().min(1).max(160),
  reason: z.string().min(1).max(220).optional(),
  participant: z.string().min(1).max(160),
  debtor: z.string().email(),
  waiting_on: z.enum(["owner", "participant"]),
  fulfilment: z.string().min(1).max(240),
  quote: z.string().min(3).max(500),
  due_date: z.string().date().nullish(),
  due_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullish(),
  promised_wording: z.string().max(80).nullable(),
  document: z.string().max(160).nullable(),
  received: z
    .object({
      source,
      filename: z.string().max(255).nullable(),
      /** The file arrived but could not be read here, so the owner checks it is the right one. */
      review: z.boolean().optional(),
      /** A later email in another conversation closed the request: it was done, or it was withdrawn. */
      outcome: z.enum(["completed", "cancelled"]).optional(),
    })
    .optional(),
  /**
   * A file arrived that could not be read here. The promise is not settled: it stays open, and the
   * owner opens the file and confirms it is the right one. Only that confirmation completes it.
   */
  arrived: z.object({ source, filename: z.string().min(1).max(255) }).optional(),
  scheduleId: z
    .string()
    .regex(/^schedule_[a-f0-9]{32}$/)
    .optional(),
  draftPlan: z.object({
    dueAt: z.string().datetime(),
    instruction: z.string().trim().min(1).max(240),
    tone: z.enum(draftTones).optional(),
  }).optional(),
  watching: z.boolean().optional(),
  next: nextActionSchema.optional(),
  lastReplySource: source.optional(),
  manualColumn: z.enum(["To Do", "In Progress"]).optional(),
  snoozedUntil: z.string().datetime().optional(),
  automatic: z.boolean().optional(),
  reviewed: z.boolean().optional(),
  /** The reply the owner sent from here, once Gmail confirmed it. Never set before. */
  sent: z.object({ source: source.optional(), at: z.string().datetime() }).optional(),
  draft: z
    .object({
      to: z.string().email(),
      subject: z.string().max(998),
      body: z.string().max(12000),
      /** Others on the reply. Only people already on the email (Reply all) or typed by the owner. */
      cc: z.array(z.string().email()).max(20).optional(),
      /** Only ever what the owner typed. Nothing is inferred. */
      bcc: z.array(z.string().email()).max(20).optional(),
      /** The owner chose Reply all, so the people on the email are re-read from it when it is sent. */
      replyAll: z.boolean().optional(),
      /** Someone handed the conversation to the owner: the reply goes to the person waiting, re-read from the email when sent. */
      handOver: z.boolean().optional(),
      /** The email asked the owner to pass this on: composed to that person, never a reply to the sender. */
      delegate: z.boolean().optional(),
      /** When the writer produced this text, so an old draft is never mistaken for a fresh one. */
      draftedAt: z.string().datetime().optional(),
      /** Files the owner attached: named here by digest only. The pod holds the bytes until it is sent. */
      attachments: z.array(attachmentSchema).max(10).optional(),
    })
    .optional(),
});
export type MailFollowup = z.infer<typeof followupSchema>;
export const sourceListSchema = z.object({
  items: z
    .array(
      z.object({
        source,
        subject: z.string(),
        sender: z.string(),
        /** Both absent from older pods. `thread_ref` only groups the messages of this one list. */
        received_at: z.string().nullish(),
        thread_ref: z.string().optional(),
      }),
    )
    .max(12),
});
export const evidenceSchema = z.object({
  subject: z.string(),
  sender: z.string(),
  body: z.string(),
  body_truncated: z.boolean(),
  files: z.array(z.string()),
  /** Each attachment's name and size in bytes (null when Gmail did not say). Absent from older pods. */
  file_details: z.array(z.object({ name: z.string(), size: z.number().int().nonnegative().nullable() })).optional(),
});

/** What became of the follow-up the owner approved, read from its scheduled send. */
export type FollowupSend = {
  /** `sending` is waiting for its time or running, `sent` went out, `failed` needs the owner, `stopped` was cancelled. */
  kind: "sending" | "sent" | "failed" | "stopped";
  /** Epoch seconds: when it goes out, went out, or last ran. */
  at: number;
};

type ScheduledSend = {
  state: string;
  next_run_at: number;
  last_run: { finished_at?: number; started_at?: number; sent_source?: string } | null;
};

/** Pure, so the board and its tests agree. A send with no sent email is never reported as sent. */
export function followupSend(schedule: ScheduledSend | undefined): FollowupSend | undefined {
  if (!schedule) return undefined;
  const ran = schedule.last_run?.finished_at ?? schedule.last_run?.started_at ?? schedule.next_run_at;
  switch (schedule.state) {
    case "pending_delivery":
    case "scheduled":
    case "running":
      return { kind: "sending", at: schedule.next_run_at };
    case "completed":
      return schedule.last_run?.sent_source ? { kind: "sent", at: ran } : { kind: "failed", at: ran };
    case "cancelled":
    case "cancelling":
      return { kind: "stopped", at: ran };
    default:
      return { kind: "failed", at: ran };
  }
}

export function mailboxTasks(
  tasks: readonly TodoItem[],
  mailboxes: readonly FollowupMailbox[],
  /** Sends by schedule id; a follow-up whose email is on its way or gone already is waiting, not waiting on the owner. */
  sends?: ReadonlyMap<string, FollowupSend>,
) {
  return tasks.flatMap((task) => {
    const item = task.mailFollowup;
    if (
      !item ||
      task.status === "deleted" ||
      (task.status === "pending" && item.snoozedUntil && Date.parse(item.snoozedUntil) > Date.now()) ||
      task.sourceAgent !== "gmail" ||
      !mailboxes.some(
        (box) =>
          box.account === item.account && box.connection === item.connection,
      )
    )
      return [];
    const send: FollowupSend | undefined = item.scheduleId
      ? sends?.get(item.scheduleId)
      : item.sent
        ? { kind: "sent", at: Math.floor(Date.parse(item.sent.at) / 1000) }
        : undefined;
    // A file that arrived and could not be read needs the owner, whatever became of the send before it.
    const column = task.status === "done" ? "Done"
      : item.arrived ? "To Do"
      : item.manualColumn ?? (
        item.next ? (item.next.waiting_on === "owner" ? "To Do" : "In Progress")
          : send?.kind === "sending" || send?.kind === "sent" ? "In Progress"
          : item.draft || item.waiting_on === "owner" ? "To Do" : "In Progress"
      );
    const latest = item.next && task.status === "pending" ? {
      ...item, source: item.next.source, quote: item.next.quote,
      waiting_on: item.next.waiting_on, title: item.next.title, reason: item.next.quote,
    } : item;
    return [{ task, item: latest, column, send: item.next ? undefined : send } as const];
  });
}
