import { z } from "zod";

import { isScheduledTaskId } from "@/lib/navigation/scheduled-run-link";
import { ApiService } from "@/lib/services/api-service";
import { attachmentSchema, type FollowupMailbox, type MailFollowup } from "./mail-followup-model";

type Draft = NonNullable<MailFollowup["draft"]>;
const sealed = z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/);
const READ_ONLY = {
  pictures: "This draft has pictures in its text.",
  files: "This draft has files that are too large or not allowed here.",
  long: "This draft is too long to change here.",
  sender: "This draft is sent from another address.",
  structure: "This draft has parts that cannot be shown here.",
} as const;
const savedDraftSchema = z.object({
  /** The draft itself, for as long as it exists. */
  draft: sealed,
  /** The draft as it was opened. Any change to it in Gmail gives it another one. */
  source: sealed,
  to: z.string(),
  cc: z.string(),
  bcc: z.string(),
  subject: z.string(),
  body: z.string(),
  /** It holds formatting the window cannot show. */
  formatted: z.boolean(),
  reply: z.boolean(),
  /** The email a reply draft answers. */
  answers: sealed.nullable(),
  /** The schedule this draft waits for, its time in seconds, and whether the draft changed since, so that it will not go out. Older agents do not say it. */
  scheduled: z.object({ id: z.string().refine(isScheduledTaskId), at: z.number().int().positive(), changed: z.boolean() }).nullish(),
}).and(z.union([
  z.object({ read_only: z.null(), attachments: z.array(attachmentSchema) }),
  z.object({
    read_only: z.enum(Object.keys(READ_ONLY) as [keyof typeof READ_ONLY]),
    attachments: z.array(z.object({ name: z.string(), mime: z.string(), size: z.number() })),
  }),
]));
export type SavedDraft = z.infer<typeof savedDraftSchema>;
/** The sealed names of one Gmail draft: the draft itself, and the message it is now. */
const namesSchema = z.object({ draft: sealed, source: sealed });
export type DraftNames = z.infer<typeof namesSchema>;

const REFUSALS: Readonly<Record<string, string>> = {
  GMAIL_DRAFT_GONE: "This draft was sent or deleted in Gmail.",
  GMAIL_DRAFT_CHANGED: "This draft changed in Gmail after you opened it. Nothing was saved.",
  GMAIL_DRAFT_READ_ONLY: "This draft changed in Gmail and cannot be changed here now. Nothing was saved.",
  GMAIL_DELIVERY_INVALID: "Review the recipients and try again. Nothing was saved.",
  INVALID_RECIPIENTS: "Review the recipients and try again. Nothing was saved.",
  GMAIL_ATTACHMENT_EXPIRED: "An attachment is no longer available. Remove it, attach it again and save. Nothing was saved.",
  GMAIL_ATTACHMENT_CHANGED: "An attachment is no longer available. Remove it, attach it again and save. Nothing was saved.",
  GMAIL_MODIFY_PERMISSION_REQUIRED: "Allow One to change mail in this Gmail account, then try again. Nothing was saved.",
};
const NOT_OPENED = "This draft could not be opened. Try again.";
const NOT_SAVED = "This draft could not be saved. Try again.";
const NOT_DELETED = "This draft could not be deleted. Nothing was deleted. Try again.";
const DELETE_REFUSALS: Readonly<Record<string, string>> = {
  GMAIL_DRAFT_GONE: REFUSALS.GMAIL_DRAFT_GONE!,
  GMAIL_DRAFT_CHANGED: "This draft changed in Gmail after you opened it. Nothing was deleted.",
  GMAIL_DRAFT_NOT_DELETED: "This draft was not deleted. It is still in Gmail Drafts.",
  // An agent from before drafts could be deleted refuses the request itself.
  GMAIL_DELIVERY_INVALID: "Your private agent cannot delete drafts yet. Nothing was deleted.",
  GMAIL_MODIFY_PERMISSION_REQUIRED: "Allow One to change mail in this Gmail account, then try again. Nothing was deleted.",
};
/** A delete whose answer was lost may still be running in the agent, so the draft is looked for more than once. */
const LOOK_PAUSES_MS = [0, 1500, 4000];
const SAVE_LOST = "We could not confirm this draft was saved. Check Gmail Drafts before you close this.";

/** What was asked did not happen. The code says why, for what the owner can do next. */
export class DraftRefused extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/**
 * What became of a save is not known here. `content` lets the next save find that draft instead of making a
 * second. `names` is that draft, when Gmail did say which one it is.
 */
export class SaveUnconfirmed extends Error {
  readonly content: string;
  readonly names: DraftNames | null;
  constructor(content: string, message = SAVE_LOST, names: DraftNames | null = null) {
    super(message);
    this.content = content;
    this.names = names;
  }
}

export const readOnlyReason = (draft: SavedDraft | null) => (draft?.read_only ? `${READ_ONLY[draft.read_only]} You can read it here and change it in Gmail.` : "");

const post = (path: string, body: unknown, signal?: AbortSignal) => ApiService.ownerPodRequest(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
});
const refusal = (reasons: Readonly<Record<string, string>>, code: string, other: string) => new DraftRefused(reasons[code] ?? other, code);
const codeOf = async (response: Response) => String((await response.json().catch(() => null))?.detail?.code);

/**
 * A Gmail draft, as the mail window shows it. Its files wait in the owner's own agent. `source` is the
 * message a list showed, and an edit in Gmail replaces it. With `draft`, the draft's own handle, it is
 * read as it is now.
 */
export async function openSavedDraft(box: FollowupMailbox, source: string, signal: AbortSignal, draft?: string): Promise<SavedDraft> {
  const response = await post("actions/gmail/draft", { account: box.account, connection: box.connection, source, ...(draft ? { draft } : {}) }, signal)
    .catch(() => { throw new Error(NOT_OPENED); });
  if (response.status === 405 || (response.status === 404 && (await codeOf(response.clone())) === "undefined"))
    throw new Error("Your private agent cannot open drafts yet.");
  if (!response.ok) {
    const code = await codeOf(response);
    if (code !== "GMAIL_DRAFT_GONE") throw new Error(NOT_OPENED);
    throw new DraftRefused(draft ? REFUSALS[code]! : "This draft was changed, sent or deleted in Gmail. Open it again from Drafts.", code);
  }
  const found = savedDraftSchema.safeParse(await response.json().catch(() => null));
  if (!found.success) throw new Error(NOT_OPENED);
  return found.data;
}

/**
 * Saves the mail window as one Gmail draft: the one it was opened from, or a new one, in the thread of
 * `answering` when it is a reply. Resolves only when Gmail confirmed it, with the mark that finds this
 * same draft again and the names of the draft. An older agent does not name a new one.
 */
export async function saveMailDraft(box: FollowupMailbox, { owner, draft, saved, answering, tried, allowed }: {
  owner: string;
  draft: Draft;
  saved?: DraftNames | null;
  answering?: string;
  tried: readonly string[];
  /** False once the vault was locked. Nothing is saved then. */
  allowed: () => boolean;
}, signal: AbortSignal): Promise<{ content: string; names: DraftNames | null }> {
  const prepared = await post("actions/gmail/proposals", {
    action: "save_draft",
    mailbox: { owner, account: box.account, connection: box.connection, address: box.address },
    draft: {
      to: draft.to, cc: (draft.cc ?? []).join(", "), bcc: (draft.bcc ?? []).join(", "), subject: draft.subject, body: draft.body,
      attachments: (draft.attachments ?? []).map(({ id, sha256, size }) => ({ id, sha256, size })),
    },
    saved: { ...(saved ? { draft: saved.draft, source: saved.source } : {}), tried },
    ...(answering && !saved ? { reply: { account: box.account, connection: box.connection, source: answering, ...(draft.handOver ? { hand_over: true } : {}) } } : {}),
  }, signal).catch(() => { throw new Error(NOT_SAVED); });
  if (!prepared.ok) throw refusal(REFUSALS, await codeOf(prepared), NOT_SAVED);
  const review = await prepared.json().catch(() => null);
  const id = String(review?.proposal_id ?? "");
  if (
    review?.status !== "confirmation_required" || review.action !== "save_draft" || review.preview?.body !== draft.body ||
    !/^gmod_[A-Za-z0-9_-]{16,64}$/.test(id) || !/^[a-f0-9]{64}$/.test(review.content) || !allowed()
  ) throw new Error(NOT_SAVED);
  signal.throwIfAborted();
  const lost = () => new SaveUnconfirmed(review.content);
  // Not abortable from here: once Gmail may be asked, the answer is waited for.
  const done = await post(`actions/${id}/confirm`, { review_hash: review.review_hash }).catch(() => { throw lost(); });
  if (!done.ok) {
    const code = await codeOf(done);
    if (done.status >= 500 || code.startsWith("GMAIL_MAILBOX_")) throw lost();
    throw refusal(REFUSALS, code, NOT_SAVED);
  }
  const result = (await done.json().catch(() => null))?.result;
  if (result?.status !== "saved") throw lost();
  // A draft keeps its own name when it is saved again, so the one it was opened from is known on any agent.
  const names = namesSchema.safeParse(result.saved).data ?? (saved ? { draft: saved.draft, source: saved.source } : null);
  return { content: review.content, names };
}

/** Reading a draft that was just saved can fail for a moment. */
const READ_PAUSES_MS = [0, 1000, 2000];
const people = (addresses: string | readonly string[] | undefined) =>
  (typeof addresses === "string" ? addresses.split(",") : addresses ?? []).map((address) => address.trim().toLowerCase()).filter(Boolean).sort().join();
const plain = (text: string) => text.replace(/\s+/g, " ").trim();
const holds = (found: SavedDraft, draft: Draft) =>
  people(found.to) === people(draft.to) && people(found.cc) === people(draft.cc) && people(found.bcc) === people(draft.bcc) &&
  plain(found.subject) === plain(draft.subject) && plain(found.body) === plain(draft.body) &&
  found.attachments.map((file) => `${file.name} ${file.size}`).join() === (draft.attachments ?? []).map((file) => `${file.name} ${file.size}`).join();

/**
 * The draft that was just saved, read again by its own name. Null when it cannot be read, does not hold
 * these words, or answers another email. No other draft is ever looked at.
 */
export async function readSavedDraft(
  box: FollowupMailbox, draft: Draft, names: DraftNames, answering: string | undefined, signal: AbortSignal,
): Promise<SavedDraft | null> {
  for (const pause of READ_PAUSES_MS) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    signal.throwIfAborted();
    const found = await openSavedDraft(box, names.source, signal, names.draft).catch(() => null);
    if (!found) continue;
    // The agent cannot always tell which email a draft answers. It then says nothing, never another one.
    if (found.draft === names.draft && holds(found, draft) && (!answering || !found.answers || found.answers === answering)) return found;
    const held = found.read_only ? [] : found.attachments.map((file) => file.id);
    if (held.length) void post("actions/gmail/attachments/discard", { ids: held }).catch(() => undefined);
    return null;
  }
  return null;
}

/**
 * Deletes one Gmail draft, still as it was opened. Gmail has no Trash for drafts, so the owner was asked
 * first. Resolves only when the draft is gone. When the answer is lost it is looked for, never asked again.
 */
export async function deleteMailDraft(box: FollowupMailbox, { owner, saved, tried, allowed }: {
  owner: string;
  saved: SavedDraft;
  tried: readonly string[];
  /** False once the vault was locked. Nothing is deleted then. */
  allowed: () => boolean;
}, signal: AbortSignal): Promise<void> {
  const prepared = await post("actions/gmail/proposals", {
    action: "delete_draft",
    mailbox: { owner, account: box.account, connection: box.connection, address: box.address },
    draft: {},
    saved: { draft: saved.draft, source: saved.source, tried },
  }, signal).catch(() => { throw new Error(NOT_DELETED); });
  if (!prepared.ok) throw refusal(DELETE_REFUSALS, await codeOf(prepared), NOT_DELETED);
  const review = await prepared.json().catch(() => null);
  const id = String(review?.proposal_id ?? "");
  if (review?.status !== "confirmation_required" || review.action !== "delete_draft" || !/^gmod_[A-Za-z0-9_-]{16,64}$/.test(id) || !allowed())
    throw new Error(NOT_DELETED);
  signal.throwIfAborted();
  // Not abortable from here: once Gmail may be asked, what happened is found out.
  const done = await post(`actions/${id}/confirm`, {}).catch(() => null);
  if (done?.ok && (await done.json().catch(() => null))?.result?.status === "executed") return;
  const code = done && !done.ok && done.status < 500 ? await codeOf(done) : "";
  if (code && !code.startsWith("GMAIL_MAILBOX_")) throw refusal(DELETE_REFUSALS, code, NOT_DELETED);
  let there = false;
  for (const pause of LOOK_PAUSES_MS) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    try {
      const found = await openSavedDraft(box, saved.source, new AbortController().signal, saved.draft);
      there = true;
      const held = found.read_only ? [] : found.attachments.map((file) => file.id);
      if (held.length) void post("actions/gmail/attachments/discard", { ids: held }).catch(() => undefined);
    } catch (cause) {
      if (cause instanceof DraftRefused) return;
      there = false;
    }
  }
  throw new Error(there ? DELETE_REFUSALS.GMAIL_DRAFT_NOT_DELETED : "We could not confirm this draft was deleted. Check Gmail Drafts.");
}
