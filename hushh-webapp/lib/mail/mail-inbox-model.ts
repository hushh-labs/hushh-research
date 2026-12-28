import { z } from "zod";

import { calendarNoticeSchema, withCalendarNotice } from "@/lib/mail/calendar-notice";

/** Conversations shown on one page of the Inbox or of a search. */
export const MAIL_PAGE_SIZE = 50;

/** Important and Promotions are parts of the Inbox, which itself always lists everything in it. */
export const mailFolders = ["inbox", "important", "promotions", "receipts", "sent", "all", "label"] as const;
export type MailFolder = (typeof mailFolders)[number];

/** The most conversations one choice reaches, whatever the list holds. */
export const MAIL_CHOICE_MAX = 500;

/** Every action is reversible: Trash is recoverable in Gmail, and nothing here deletes for good. */
export const mailInboxActions = [
  "archive",
  "unarchive",
  "star",
  "unstar",
  "mark_read",
  "mark_unread",
  "trash",
  "untrash",
] as const;
export type MailInboxAction = (typeof mailInboxActions)[number];

/** The action that puts a conversation back the way it was, for Undo. */
export const undoOf: Record<MailInboxAction, MailInboxAction> = {
  archive: "unarchive",
  unarchive: "archive",
  star: "unstar",
  unstar: "star",
  mark_read: "mark_unread",
  mark_unread: "mark_read",
  trash: "untrash",
  untrash: "trash",
};

/** One conversation: in the Inbox by its newest message there, in every other list by its newest message. */
export const mailInboxRowSchema = z.object({
  /** Sealed reference to the message shown. Opens, replies to and acts on the conversation. */
  source: z.string().min(16).max(2048),
  /** The message the Inbox shows for this conversation, or null when it is not in the Inbox. */
  inbox_source: z.string().min(16).max(2048).nullish(),
  /** Groups rows of one mailbox. Never a provider thread ID. */
  thread_ref: z.string().min(1),
  subject: z.string(),
  sender: z.string(),
  /** The sender's address, for people suggestions. Kept in memory only. */
  sender_address: z.string().nullish(),
  /** Who the owner wrote to, on mail that is theirs. An older agent does not say. */
  to: z.string().nullish(),
  preview: z.string(),
  notice: calendarNoticeSchema.nullish().catch(null),
  received_at: z.string().nullable(),
  unread: z.boolean(),
  starred: z.boolean(),
  has_attachment: z.boolean(),
  message_count: z.number().int().positive(),
  /** The message shown is the owner's own draft. An older agent does not say. */
  draft: z.boolean().optional(),
  /** The same mark on every draft to exactly the same people. An older agent does not say. */
  recipients: z.string().optional(),
});
export type MailInboxRow = Omit<z.infer<typeof mailInboxRowSchema>, "notice"> & {
  /** An invitation in this email that may still wait for an answer. The calendar says whether it does. */
  invitation?: string;
};

export const mailInboxPageSchema = z.object({
  items: z.array(mailInboxRowSchema.transform(withCalendarNotice)).max(MAIL_PAGE_SIZE),
  /** Sealed position of the next page. Null on the last page. */
  next_cursor: z.string().nullable(),
  /** Exact conversation count of a whole folder. Null for a search, which Gmail only estimates. */
  total: z.number().int().nonnegative().nullable(),
  /** Unread conversations in the whole Inbox. Null for every other list, absent from an older agent. */
  unread: z.number().int().nonnegative().nullish(),
});
/** The newest conversations of a list by name alone, for one change to all of them. */
export const mailChoiceSchema = z.object({
  items: z.array(z.object({ source: z.string().min(16).max(2048), thread_ref: z.string().min(1), unread: z.boolean() })).max(MAIL_CHOICE_MAX),
  /** The list holds more than were named. */
  more: z.boolean(),
});
export type MailChoice = z.infer<typeof mailChoiceSchema>;

const count = z.number().int().nonnegative();
/** What the menu of lists shows for one mailbox. Null is a part Gmail did not give. */
export const mailMenuSchema = z.object({
  receipts: z.object({ count, /** There are more than were counted. */ more: z.boolean() }).nullable(),
  labels: z.array(z.object({ id: z.string().regex(/^Label_[A-Za-z0-9_-]{1,190}$/), name: z.string().min(1), count: count.nullable() })).nullable(),
});
export type MailMenu = z.infer<typeof mailMenuSchema>;

export type MailInboxPage = z.infer<typeof mailInboxPageSchema>;

export const mailInboxActionResultSchema = z.object({
  action: z.enum(mailInboxActions),
  /** Conversations Gmail confirmed, by the `source` that was sent. */
  done: z.array(z.string()),
  /** Conversations Gmail refused. Nothing changed for these. */
  failed: z.array(z.string()),
});
export type MailInboxActionResult = z.infer<typeof mailInboxActionResultSchema>;
