import { LEGACY_BRIEF_WINDOW, legacyBriefNeedsWindow, parseMailBrief, type MailHistoryChoice } from "@/lib/mail/mail-brief-client";
import { AI_CREDIT_EXHAUSTED, MailOverviewError } from "@/lib/mail/mail-overview-client";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import { z } from "zod";
import { notifyMailGrantsChanged, readOwnerConnectorWithWake } from "./private-google-connections";
import { ApiService } from "./api-service";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";
import { forgetConversations, heldConversation, newerConversation, readConversationAhead, readConversationInTurn } from "@/lib/mail/prepared-conversation";
import type { MissingPerson } from "@/lib/mail/mail-send-doubts";
import { chosenFiles, fileToBase64, recipientsOf, replyReviewHash } from "@/lib/mail/mail-attachments";
import {
  attachmentSchema,
  type draftTones,
  type MailAttachment,
  evidenceSchema,
  followupSchema,
  nextActionSchema,
  mailboxSchema,
  sourceListSchema,
  type FollowupMailbox,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";

export type DraftTone = (typeof draftTones)[number];
export type DraftWriting = { tone: DraftTone; purpose: "reply" | "follow_up"; note?: string };

/** What One already worked out about a conversation, handed to the reply writer as context. */
export type DraftObligation = {
  reschedule_missed?: boolean;
  title: string;
  reason?: string;
  due?: string;
  status: "open" | "resolved";
};
/** One short ready reply the owner can choose instead of the default. Choosing it asks for nothing more. */
export type SmartReply = { label: string; body: string };
/** What the writer and the mailbox want the owner to see beside a draft. */
export type DraftNotes = {
  missing: string[];
  /** Which of those ask for someone's address. */
  missingPeople?: MissingPerson[];
  /** The other people on the email, whom Reply all would add. Never added without the owner's choice. */
  replyAllCc: string[];
  /** Alternative replies, only when the email asks the owner a question or for a decision. */
  suggestions: SmartReply[];
};

/**
 * A reply that was not sent: Gmail was never asked, or refused. Safe to try again.
 * `message` is a sentence for the owner, never a code.
 */
export class SendRefused extends Error {
  /** The pod's reason, when it gave one. Used only to decide whether a send can be put right and tried again. */
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}
/** A reply whose outcome is not known: it may have gone out. It must be settled before it is sent again. */
export class SendUnconfirmed extends Error {}

/**
 * What became of a send whose answer was lost. "open" may still go out, so nothing new is sent.
 * "waiting" was never started: confirming the same review again is safe, because it runs at most once.
 */
export type SendSettlement = { state: "sent"; source: string | null } | { state: "not_sent" | "waiting" | "open" };
/** Only shorten polling for older requests. Time does not establish an outcome. */
const SEND_OPEN_MS = 12 * 60_000;
const SETTLE_PAUSES_MS = [0, 3_000, 6_000, 12_000];

const SEND_REFUSALS: Readonly<Record<string, string>> = {
  GMAIL_MODIFY_PERMISSION_REQUIRED: "Allow One to send from this Gmail account, then try again.",
  GMAIL_MAILBOX_CONNECTION_CHANGED: "This email changed. Open the follow-up again.",
  MAIL_CONNECTION_CHANGED: "This email changed. Open the follow-up again.",
  MAIL_SOURCE_CHANGED: "This email changed. Open the follow-up again.",
  GMAIL_BUSY: "Gmail is busy. Nothing was sent. Try again in a minute.",
  GMAIL_SEND_EXPIRED: "This took too long, so it was not sent. You can send it again.",
  GMAIL_DELIVERY_INVALID: "Review the recipients and try again.",
  GMAIL_DRAFT_GONE: "This draft was sent or deleted in Gmail. Nothing was sent now.",
  GMAIL_DRAFT_CHANGED: "This draft changed in Gmail after you opened it. Nothing was sent. Copy your changes, then open it again.",
  GMAIL_DRAFT_READ_ONLY: "This draft changed in Gmail and cannot be sent from here now. Nothing was sent.",
  GMAIL_DELIVERY_REFUSED: "Gmail did not accept this email. Review it and try again.",
  GMAIL_ATTACHMENT_EXPIRED: "An attachment is no longer available. Remove it, attach it again and send. Nothing was sent.",
  GMAIL_ATTACHMENT_CHANGED: "An attachment is no longer available. Remove it, attach it again and send. Nothing was sent.",
  GMAIL_ATTACHMENT_TOO_LARGE: "The attachments are too large to send. Remove one and try again. Nothing was sent.",
  GMAIL_ATTACHMENT_TOO_MANY: "There are too many attachments. Remove one and try again. Nothing was sent.",
  GMAIL_ATTACHMENT_INVALID: "Review the attachments and try again. Nothing was sent.",
  EMAIL_ACTION_SCHEDULED: "This email is already scheduled, so nothing was sent now. Cancel the scheduled email first to send it another way.",
  EMAIL_ACTION_ALREADY_USED: "This email was already sent. Nothing was sent again.",
  EMAIL_ACTION_OUTCOME_UNKNOWN: "This email may already have been sent. Check Gmail before you send it again.",
};
/** Why a file was not attached, in the owner's words. Nothing was kept. */
const ATTACH_REFUSALS: Readonly<Record<string, string>> = {
  GMAIL_ATTACHMENT_TOO_LARGE: "This file is too large to attach.",
  GMAIL_ATTACHMENT_TYPE_REFUSED: "Gmail does not accept this type of file.",
  GMAIL_ATTACHMENT_EMPTY: "This file is empty.",
  GMAIL_ATTACHMENT_STORE_FULL: "Too many files are waiting to be sent. Send or remove some, then try again.",
  GMAIL_ATTACHMENT_INVALID: "This file could not be attached.",
};
const ATTACH_FAILED = "This file could not be attached. Try again.";
const ATTACH_OLDER_POD = "Attachments are not available on your private agent yet. Nothing was attached.";
const sendReceiptSchema = z.enum(["prepared", "sent", "expired", "outcome_unknown"]);
type SendReceipt = z.infer<typeof sendReceiptSchema>;
const NOT_SENT = "This email could not be sent. Nothing was sent. Try again.";

/** The prepared review lists exactly the files that were reviewed: same ids, digests, sizes and names. */
function sameFiles(prepared: unknown, reviewed: readonly MailAttachment[]): boolean {
  const list = Array.isArray(prepared) ? prepared : [];
  return (
    list.length === reviewed.length &&
    reviewed.every((file, index) => {
      const item = list[index];
      return item && item.id === file.id && item.sha256 === file.sha256 && item.size === file.size && item.name === file.name && item.mime === file.mime;
    })
  );
}

/** The pod answered that it does not know a field this build sent: it is an older revision. */
class OlderPodRefusedRequest extends Error {
  override name = "OlderPodRefusedRequest";
}
/** While a pod is known to be older, drafts are asked for in the shape it knows. */
let olderPodUntil = 0;
/**
 * A check that says nothing for this long has lost its connection. The agent speaks every few seconds while
 * it reads; the longest it can be silent is one AI answer, four minutes. What it did is saved on its side.
 */
const CHECK_SILENCE_MS = 5 * 60_000;

/** What an Overview card already established and quoted, so recording it never needs a model. */
export type KnownPromise = {
  kind: "reply" | "follow_up";
  title: string;
  reason: string;
  quote: string;
  due_date?: string;
};

/**
 * A draft written a moment ago for the same email and the same ask is reused rather than written
 * again, so reopening a card costs no model call. It lives only in memory, for ten minutes, and is
 * dropped once a reply to that email goes out.
 */
/**
 * What a draft writer returns, as the screen holds it. `delegate` marks a message for the person who
 * must act (not a reply to the sender): it is composed to that person, never bound to the original email.
 */
type DraftShape = { to: string; subject: string; body: string; cc?: string[]; replyAll?: boolean; handOver?: boolean; delegate?: boolean };
const DRAFT_MEMORY_MS = 10 * 60_000;
const DRAFT_MEMORY_MAX = 24;
const draftMemory = (() => {
  const held = new Map<string, { at: number; source: string; value: { draft: DraftShape; notes: DraftNotes } }>();
  return {
    recall(key: string) {
      const entry = held.get(key);
      if (!entry) return undefined;
      if (Date.now() - entry.at > DRAFT_MEMORY_MS) { held.delete(key); return undefined; }
      return { draft: { ...entry.value.draft }, notes: { ...entry.value.notes } };
    },
    remember(key: string, source: string, value: { draft: DraftShape; notes: DraftNotes }) {
      held.delete(key);
      held.set(key, { at: Date.now(), source, value });
      while (held.size > DRAFT_MEMORY_MAX) held.delete(held.keys().next().value as string);
    },
    forget(source: string) {
      for (const [key, entry] of held) if (entry.source === source) held.delete(key);
    },
  };
})();
/**
 * What the pod really did so far for one draft: the stage it is in, the words the writer has produced
 * (replaced, never appended, when a repair writes again), and, once ready, where the pod's time went.
 */
export type DraftProgress = {
  stage: "reading" | "writing" | "reviewing" | "ready";
  /** The writer is writing again after the first attempt broke a rule. */
  again: boolean;
  text: string;
  ms?: { reading?: number; firstWords?: number; firstWrite?: number; total?: number };
};
type DraftExtra = {
  writing?: DraftWriting;
  obligations?: DraftObligation[];
  onNotes?: (notes: DraftNotes) => void;
  /** Hears each real stage and the words so far. Only ever informs the screen. */
  onProgress?: (progress: DraftProgress) => void;
  replyAll?: boolean;
  /** The owner's own account name, for the sign-off. The pod uses it only if it is a real name. */
  signer?: string;
  /** Ask the writer again even if the same draft was written a moment ago. */
  fresh?: boolean;
  /** The owner chose whom to answer: never a hand-over, never a message for someone else. */
  direct?: boolean;
};
type WrittenDraft = { draft: DraftShape; notes: DraftNotes };

function draftKey(box: FollowupMailbox, source: string, expectation: string, extra: DraftExtra): string {
  return JSON.stringify([box.account, box.connection, source, expectation, extra.obligations ?? [], extra.replyAll === true, extra.signer ?? "", extra.writing, extra.direct === true]);
}

/**
 * Drafts the owner's reaching for a Draft button started early, by the same key a click uses. A click
 * that lands while one is being written listens to the same progress, so it sees the words appear
 * from where they are, not from the start.
 */
type DraftAhead = { work: Promise<WrittenDraft>; last?: DraftProgress; listeners: Set<(progress: DraftProgress) => void> };
const draftsAhead = new Map<string, DraftAhead>();
const MAX_DRAFTS_AHEAD = 2;

const imagesSchema = z.object({ images: z.record(z.string(), z.string().regex(/^data:image\/(png|jpeg|gif|webp);base64,/)) });

/** The answer of a shared request, or this caller's own cancellation, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", stop); resolve(value); },
      (error) => { signal.removeEventListener("abort", stop); reject(error); },
    );
  });
}
const OLDER_POD_MEMORY_MS = 10 * 60_000;
const DRAFT_FAILED = "Couldn’t prepare this draft. Try again.";

const sealedSource = z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/);
const conversationSchema = z.object({
  truncated: z.boolean(),
  /** The older emails that did not fit, oldest first, without their text. Absent from older pods. */
  earlier: z.array(z.object({
    source: sealedSource, subject: z.string(), sender: z.string(), received_at: z.string().nullish(), preview: z.string(),
  })).optional(),
  items: z.array(
    evidenceSchema.extend({
      source: sealedSource,
      /** Its text could not be decoded. The rest of the conversation could. */
      unreadable: z.boolean().optional(),
      /** Reply all would reach someone a reply does not. Absent when it would not, and from older pods. */
      reply_all: z.boolean().optional(),
      to: z.string().nullish(),
      received_at: z.string().nullish(),
      files: z.array(z.string()).optional(),
    }),
  ).min(1),
});
export type MailConversationPage = z.infer<typeof conversationSchema>;
export type MailEvidence = z.infer<typeof evidenceSchema>;

class MailAccessChanged extends Error {}
/** The email itself cannot be answered from here, so asking again would not help. Its message says why. */
export class ReplyRefused extends Error {}
const REPLY_REFUSALS: Record<string, string> = {
  REPLY_TARGET_IS_OWNER: "This email is from you. Write a new email instead.",
  REPLY_TARGET_AMBIGUOUS: "One can’t tell who this should go to. Reply in Gmail.",
};
const SUMMARY_NEEDS_UPDATE = "Your agent can’t summarize emails yet. Check for an update.";
const SUMMARY_FAILED = "Couldn’t summarize this email. Try again.";
const QUIET_RETRY_MS = 400;
const conversationKey = (box: FollowupMailbox, source: string) => JSON.stringify([box.account, box.connection, source]);

function mailFollowupsClient() {
  async function responseFor(
    path: string,
    body: object,
    signal: AbortSignal,
    stream = false,
  ) {
    signal.throwIfAborted();
    const init = {
      method: "POST",
      cache: "no-store" as const,
      signal,
      headers: { "Content-Type": "application/json", ...(stream && { Accept: "text/event-stream" }) },
      body: JSON.stringify(body),
    };
    const request = () => ApiService.ownerPodRequest(
      "gmail/followups/" + path,
      init,
      stream,
      undefined,
      undefined,
      () => !signal.aborted,
    );
    const response = ["brief", "recent", "people", "search", "open", "thread", "check", "draft"].includes(path)
      ? await readOwnerConnectorWithWake(request, signal, true)
      : await request();
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const code = error?.detail?.code;
      if (response.status === 409 && ["MAIL_CONNECTION_CHANGED", "MAIL_RECONNECT_REQUIRED", "MAIL_CONNECT_REQUIRED"].includes(code)) {
        if (!signal.aborted) notifyMailGrantsChanged("recheck");
        throw new MailAccessChanged("Mailbox access changed. Check your connection.");
      }
      // Earlier agents reject these options before reading Gmail. Never remove a
      // restriction to retry: even a summary-only request could become a full scan.
      if (path === "brief" && response.status === 422 && ["INVALID_MAIL_REQUEST", "INVALID_MAIL_RANGE"].includes(code) &&
          ["summary_only", "background", "read_now", "history_days", "history_since", "extend_since"]
            .some(field => Object.hasOwn(body, field))) {
        signal.throwIfAborted();
        throw new OlderPodRefusedRequest("Your agent couldn’t use these mail options. Check for an update.");
      }
      if (["draft", "track", "check"].includes(path) && response.status === 422 && code === "INVALID_MAIL_REQUEST")
        throw new OlderPodRefusedRequest("older pod");
      if (path === "open" && Object.hasOwn(body, "summarize")) {
        if (response.status === 422) throw new OlderPodRefusedRequest(SUMMARY_NEEDS_UPDATE);
        throw new Error(SUMMARY_FAILED);
      }
      if (["thread", "people"].includes(path) && [404, 405, 422].includes(response.status))
        throw new OlderPodRefusedRequest("older pod");
      if (path === "track" && code === "MAIL_ATTACHMENT_MISSING")
        throw new Error("No file is attached to this email. Describe what you’re waiting for.");
      if (path === "track" && response.status === 422)
        throw new Error("One found no promise in this email. Choose another email, or say what you’re waiting for.");
      if (code === "MAIL_DRAFT_MODEL_ACCESS_UNAVAILABLE")
        throw new Error("The AI service couldn’t authorize this draft. Try again.");
      if (path === "draft" && REPLY_REFUSALS[code]) throw new ReplyRefused(REPLY_REFUSALS[code]);
      if (path === "draft")
        throw new Error("Couldn’t prepare this draft. Try again.");
      if (path === "check" || path === "track")
        throw new Error("Mail could not finish checking this email. Try again.");
      throw new Error("Couldn’t load this email. Try again.");
    }
    return response;
  }
  async function read<T>(path: string, body: object, schema: z.ZodType<T>, signal: AbortSignal) {
    const response = await responseFor(path, body, signal);
    const result = schema.parse(await response.json());
    signal.throwIfAborted();
    return result;
  }
  const selection = ({ account, connection }: FollowupMailbox) => ({
    account,
    connection,
  });
  /** Has no reader of its own to be cancelled by: whoever opens the email next can still use it. */
  async function readConversation(box: FollowupMailbox, source: string): Promise<MailConversationPage> {
    const { signal } = new AbortController();
    const ask = () => read("thread", { ...selection(box), source }, conversationSchema, signal);
    const page = await ask().catch(async (error) => {
      if (error instanceof OlderPodRefusedRequest || error instanceof MailAccessChanged) throw error;
      await new Promise((resolve) => setTimeout(resolve, QUIET_RETRY_MS));
      return ask();
    }).catch(async (error) => {
      if (!(error instanceof OlderPodRefusedRequest)) throw error;
      // An agent that cannot read conversations still reads the one email.
      const only = await read("open", { ...selection(box), source }, evidenceSchema, signal);
      return { truncated: true, items: [{ ...only, source }] } satisfies MailConversationPage;
    });
    if (!page.items.some(item => item.source === source)) {
      throw new Error("The selected email is no longer in this conversation.");
    }
    return page;
  }
  /**
   * One draft request. A pod that streams answers with stages and words as they happen, ending with the
   * same answer a plain request returns; an older pod answers plainly and the wait shows no words.
   */
  async function readDraft<T>(
    body: object,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    onProgress?: (progress: DraftProgress) => void,
  ): Promise<T> {
    const response = await responseFor("draft", body, signal, true);
    if (!response.headers?.get("content-type")?.startsWith("text/event-stream")) {
      const plain = schema.parse(await response.json());
      signal.throwIfAborted();
      return plain;
    }
    if (!response.body) throw new Error(DRAFT_FAILED);
    const reader = response.body.getReader();
    const cancelRead = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", cancelRead, { once: true });
    const decoder = new TextDecoder();
    let tail = "";
    let progress: DraftProgress = { stage: "reading", again: false, text: "" };
    try {
      signal.throwIfAborted();
      for (;;) {
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) throw new Error(DRAFT_FAILED);
        const parsed = parseSSEBlocks(decoder.decode(part.value, { stream: true }), tail);
        tail = parsed.remainder;
        for (const frame of parsed.events) {
          const wire = JSON.parse(frame.data);
          if (frame.event === "error") {
            if (["MAIL_CONNECTION_CHANGED", "MAIL_RECONNECT_REQUIRED", "MAIL_CONNECT_REQUIRED"].includes(wire.code)) {
              notifyMailGrantsChanged("recheck");
              throw new Error("Mailbox access changed. Check your connection.");
            }
            if (wire.code === "MAIL_DRAFT_MODEL_ACCESS_UNAVAILABLE") throw new Error("The AI service couldn’t authorize this draft. Try again.");
            throw new Error(DRAFT_FAILED);
          }
          if (frame.event === "stage" && ["reading", "writing", "reviewing", "ready"].includes(wire.stage)) {
            progress = {
              ...progress,
              stage: wire.stage,
              again: wire.stage === "writing" ? wire.again === true : progress.again,
              ...(wire.stage === "ready" && wire.ms && typeof wire.ms === "object" ? { ms: wire.ms } : {}),
            };
            onProgress?.(progress);
          } else if (frame.event === "text" && typeof wire.text === "string") {
            progress = { ...progress, text: wire.text };
            onProgress?.(progress);
          } else if (frame.event === "draft") {
            const answer = schema.parse(wire);
            signal.throwIfAborted();
            return answer;
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", cancelRead);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  /** Asks the writer for one draft and remembers it; the same for a click and for reaching ahead. */
  async function produceDraft(
    box: FollowupMailbox,
    source: string,
    expectation: string,
    signal: AbortSignal,
    extra: DraftExtra,
    memoKey: string,
  ): Promise<WrittenDraft> {
    const full = {
      ...selection(box),
      source,
      expectation,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(extra.obligations?.length ? { obligations: extra.obligations } : {}),
      ...(extra.writing ? {
        tone: extra.writing.tone,
        purpose: extra.writing.purpose,
        ...(extra.writing.note ? { owner_note: extra.writing.note } : {}),
      } : {}),
      ...(extra.replyAll ? { reply_all: true } : {}),
      ...(extra.signer?.trim() ? { signer: extra.signer.trim().slice(0, 80) } : {}),
      // "Write a new draft": the pod keeps what it wrote for a conversation and ask, and this replaces it.
      ...(extra.fresh ? { fresh: true } : {}),
      ...(extra.direct ? { direct: true } : {}),
    };
    const answer = z.object({
      // Empty only for a message to the person who must act whose address could not be found; the
      // pod then says so in `missing` and nothing can be sent until the owner has an address.
      to: z.string().email().or(z.literal("")),
      from: z.string().email().optional(),
      subject: z.string().max(998),
      body: z.string().max(12000),
      cc: z.array(z.string().email()).max(20).optional(),
      reply_all_cc: z.array(z.string().email()).max(20).optional(),
      hand_over: z.boolean().optional(),
      delegate: z.object({ name: z.string().max(80), found: z.boolean() }).optional(),
      suggestions: z.array(z.object({ label: z.string().min(1).max(40), body: z.string().min(1).max(12000) })).max(3).optional(),
      missing: z.array(z.string().max(240)).max(3).optional(),
    });
    let result;
    try {
      // An older pod refuses fields it does not know; the draft is then asked for as it always was,
      // and that is remembered for a while so mixed revisions never cost the owner a failed draft.
      result = await readDraft(!extra.writing && Date.now() < olderPodUntil ? { ...selection(box), source, expectation } : full, answer, signal, extra.onProgress);
    } catch (error) {
      if (extra.writing && error instanceof OlderPodRefusedRequest) throw new Error(DRAFT_FAILED);
      if (!(error instanceof OlderPodRefusedRequest) || Date.now() < olderPodUntil) throw error;
      olderPodUntil = Date.now() + OLDER_POD_MEMORY_MS;
      result = await readDraft({ ...selection(box), source, expectation }, answer, signal, extra.onProgress);
    }
    // The agent's first note says that this person's address was not found.
    const nobody = result.delegate?.found === false && result.missing?.[0];
    const notes: DraftNotes = {
      missing: result.missing ?? [],
      ...(nobody ? { missingPeople: [{ field: "to", name: result.delegate!.name, question: nobody }] } : {}),
      replyAllCc: result.reply_all_cc ?? [], suggestions: result.suggestions ?? [],
    };
    // The email asked the owner to pass this on: the message is for that person, composed to the address
    // the pod found, and never a reply (so neither Reply all nor a hand-over applies to it).
    const written: DraftShape = result.delegate
      ? { to: result.to, subject: result.subject, body: result.body, cc: [], delegate: true }
      : {
          to: result.to,
          subject: result.subject,
          body: result.body,
          ...(extra.replyAll ? { cc: result.cc ?? [], replyAll: true } : {}),
          // The pod found that the owner is taking over: the reply goes to the person waiting, with the
          // people already on the email, and is sent the same way.
          ...(result.hand_over ? { cc: result.cc ?? [], handOver: true } : {}),
          // The owner's own email went to more than one person, and so does its reply.
          ...(!extra.replyAll && !result.hand_over && result.cc?.length ? { cc: result.cc } : {}),
        };
    // Revalidate free time on reopen. The pod reuses the text if the options
    // still match. An intent and the immediate click still share one request.
    if (!extra.obligations?.some(item => item.reschedule_missed)) {
      draftMemory.remember(memoKey, source, { draft: written, notes });
    }
    return { draft: written, notes };
  }
  async function attachFile(file: File, signal: AbortSignal): Promise<MailAttachment> {
    const content = await fileToBase64(file);
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await ApiService.ownerPodRequest("actions/gmail/attachments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({ name: file.name, mime: file.type || "", content }),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(ATTACH_FAILED);
    }
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) throw new Error(ATTACH_OLDER_POD);
      const code = (await response.json().catch(() => null))?.detail?.code;
      throw new Error(ATTACH_REFUSALS[String(code)] ?? ATTACH_FAILED);
    }
    const held = attachmentSchema.safeParse((await response.json().catch(() => null))?.attachment);
    if (!held.success) throw new Error(ATTACH_FAILED);
    return held.data;
  }
  async function discardFiles(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try {
      await ApiService.ownerPodRequest("actions/gmail/attachments/discard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ids.slice(0, 10) }),
      });
    } catch { /* The files expire by themselves. */ }
  }
  /** Did a reply with these words go out after `since`? Reads the owner's own sent mail; never sends. */
  function reconcileSend(
    box: FollowupMailbox,
    input: { source: string; body: string; since: number; files?: { name: string; size: number }[] },
    signal: AbortSignal,
  ) {
    return read(
      "reconcile",
      {
        ...selection(box),
        source: input.source,
        body: input.body,
        since: input.since,
        ...(input.files?.length ? { files: input.files } : {}),
      },
      z.object({ state: z.enum(["sent", "not_found"]), source: z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/).optional() }),
      signal,
    );
  }
  /** The pod's own record of one confirmed review, or null when it cannot be read now. */
  async function sendReceipt(proposalId: string, signal: AbortSignal, hash: string): Promise<{ state: SendReceipt; source: string | null } | null> {
    if (!/^gmod_[A-Za-z0-9_-]{16,64}$/.test(proposalId)) return null;
    try {
      const response = await ApiService.ownerPodRequest(`actions/${proposalId}/status`, { method: "GET", signal });
      const value = response.ok ? await response.json() : null;
      if (value?.proposalId !== proposalId || value.kind !== "gmail_mailbox" || !hash || value.review_hash !== hash) return null;
      const state = sendReceiptSchema.safeParse(value.state).data;
      const source = typeof value.source === "string" && /^ms1\.[A-Za-z0-9_-]{16,2044}$/.test(value.source) ? value.source : null;
      return state ? { state, source } : null;
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  }
  /** One try at sending exactly this reply: prepare, check it is what was reviewed, confirm. */
  async function sendOnce(
    box: FollowupMailbox,
    input: { owner: string; source: string; draft: NonNullable<MailFollowup["draft"]>; onPrepared?: (proposalId: string) => void; resume?: string },
    signal: AbortSignal,
  ): Promise<{ proposalId: string; source: string | null }> {
    if (input.resume) {
      const hash = await replyReviewHash(input.owner, box, input.source, input.draft);
      const status = await sendReceipt(input.resume, signal, hash);
      if (status?.state !== "prepared") throw new SendUnconfirmed("Review this message again and check Sent mail.");
      signal.throwIfAborted();
      input.onPrepared?.(input.resume);
      return confirmReview(input.resume, hash);
    }
    const { proposalId, reviewHash } = await prepareReply(box, input, signal);
    return confirmReview(proposalId, reviewHash);
  }
  function dropFiles(files: readonly MailAttachment[]) {
    if (!files.length) return;
    const ids = files.map((file) => file.id);
    chosenFiles.forget(ids);
    void discardFiles(ids);
  }
  /**
   * The pod holds files in memory only, so a restart loses them. Nothing has been sent in that case;
   * with every file still in this tab they are put back once, checked by digest, and `run` is asked
   * again with the same reply. Anything else is the owner's to decide.
   */
  async function withFilesBack<T>(
    draft: NonNullable<MailFollowup["draft"]>,
    signal: AbortSignal,
    run: (draft: NonNullable<MailFollowup["draft"]>, again: boolean) => Promise<T>,
    onRestaged?: (files: MailAttachment[]) => void,
  ): Promise<T> {
    try {
      return await run(draft, false);
    } catch (cause) {
      const files = draft.attachments ?? [];
      if (
        !(cause instanceof SendRefused) ||
        (cause.code !== "GMAIL_ATTACHMENT_EXPIRED" && cause.code !== "GMAIL_ATTACHMENT_CHANGED") ||
        !files.length ||
        files.some((file) => !chosenFiles.find(file.id))
      ) throw cause;
      const restored: MailAttachment[] = [];
      for (const file of files) {
        const original = chosenFiles.find(file.id) as File;
        const again = await attachFile(original, signal).catch(() => null);
        if (!again || again.sha256 !== file.sha256 || again.size !== file.size) {
          dropFiles(again ? [...restored, again] : restored);
          throw cause;
        }
        chosenFiles.keep(again.id, original);
        restored.push(again);
      }
      onRestaged?.(restored);
      return run({ ...draft, attachments: restored }, true);
    }
  }
  /** Has the pod prepare exactly this reply, and checks that it is what was reviewed. Sends nothing. */
  async function prepareReply(
    box: FollowupMailbox,
    input: { owner: string; source: string; draft: NonNullable<MailFollowup["draft"]>; onPrepared?: (proposalId: string) => void },
    signal: AbortSignal,
  ): Promise<{ proposalId: string; reviewHash: string }> {
    const { draft } = input;
    const hash = await replyReviewHash(input.owner, box, input.source, draft);
    const files = draft.attachments ?? [];
    const attachments = files.length ? { attachments: files.map(({ id, sha256, size }) => ({ id, sha256, size })) } : {};
    // A new email, or a message for the person who must act, goes to the addresses the owner reviewed. It
    // is never bound to another email, so it can never reach that email's sender.
    if (draft.delegate && !draft.to) throw new SendRefused("There is no address to send this to. Nothing was sent.");
    const prepared = await ApiService.ownerPodRequest("actions/gmail/proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify(
        draft.delegate
          ? {
              action: "send_email",
              mailbox: { owner: input.owner, account: box.account, connection: box.connection, address: box.address },
              draft: { to: draft.to, cc: (draft.cc ?? []).join(", "), bcc: (draft.bcc ?? []).join(", "), subject: draft.subject, body: draft.body, ...(draft.saved ? {} : { html_body: "" }), ...attachments },
              ...(draft.saved ? { saved: draft.saved } : {}),
            }
          : {
              action: "send_email",
              mailbox: { owner: input.owner, account: box.account, connection: box.connection, address: box.address },
              draft: {
                body: draft.body,
                ...(draft.cc?.length ? { cc: draft.cc } : {}),
                ...(draft.bcc?.length ? { bcc: draft.bcc } : {}),
                ...attachments,
              },
              reply: {
                account: box.account,
                connection: box.connection,
                source: input.source,
                ...(draft.replyAll ? { reply_all: true } : {}),
                ...(draft.handOver ? { hand_over: true } : {}),
              },
            },
      ),
    }).catch(() => { throw new SendRefused(NOT_SENT); });
    if (!prepared.ok) {
      const code = (await prepared.json().catch(() => null))?.detail?.code;
      throw new SendRefused(SEND_REFUSALS[String(code)] ?? NOT_SENT, String(code));
    }
    const review = await prepared.json().catch(() => null);
    const preview = review?.preview;
    const proposalId = String(review?.proposal_id ?? "");
    const list = (value: unknown) => (Array.isArray(value) ? value.map((v) => String(v).toLowerCase()) : []);
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);
    if (
      !["confirmation_required", "outcome_unknown"].includes(review?.status) || review.action !== "send_email" ||
      review.review_hash !== hash || review.mailbox?.owner !== input.owner ||
      review.mailbox.account !== box.account || review.mailbox.connection !== box.connection ||
      review.mailbox.address !== box.address || (preview?.html_body ?? "") !== "" ||
      !/^gmod_[A-Za-z0-9_-]{16,64}$/.test(proposalId) ||
      !preview ||
      !same(list(preview.to), recipientsOf(draft).map((a) => a.toLowerCase())) ||
      !same(list(preview.cc), (draft.cc ?? []).map((a) => a.toLowerCase())) ||
      !same(list(preview.bcc), (draft.bcc ?? []).map((a) => a.toLowerCase())) ||
      preview.body !== draft.body ||
      !sameFiles(preview.attachments, files)
    ) throw new SendRefused("The prepared email differs from what you reviewed. Review it and try again.");
    if (preview.subject !== draft.subject)
      throw new SendRefused("The subject follows the conversation and cannot be changed here.");
    signal.throwIfAborted();
    input.onPrepared?.(proposalId);
    if (review.status === "outcome_unknown") throw new SendUnconfirmed("Checking your Sent mail.");
    return { proposalId, reviewHash: hash };
  }
  async function confirmReview(proposalId: string, hash: string): Promise<{ proposalId: string; source: string | null }> {
    let confirmed: Response;
    try {
      forgetConversations();
      // Not abortable from here: once confirmation is asked for, the answer is waited for.
      confirmed = await ApiService.ownerPodRequest(`actions/${proposalId}/confirm`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ review_hash: hash }) });
    } catch {
      throw new SendUnconfirmed("We could not confirm this reply went out. Checking your Sent mail.");
    }
    if (!confirmed.ok) {
      const code = (await confirmed.json().catch(() => null))?.detail?.code;
      // Already claimed means another copy of this confirmation is, or was, sending it.
      if (confirmed.status >= 500 || code === "GMAIL_MAILBOX_OUTCOME_UNKNOWN" || code === "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE")
        throw new SendUnconfirmed("We could not confirm this reply went out. Checking your Sent mail.");
      throw new SendRefused(SEND_REFUSALS[String(code)] ?? NOT_SENT, String(code));
    }
    const value = await confirmed.json().catch(() => null);
    const result = value?.result;
    if (value?.proposalId !== proposalId || value.kind !== "gmail_mailbox" || result?.status !== "sent" || result.action !== "send_email" || !result.message_id)
      throw new SendUnconfirmed("We could not confirm this reply went out. Checking your Sent mail.");
    const sealed = typeof result.source === "string" && /^ms1\.[A-Za-z0-9_-]{16,2044}$/.test(result.source) ? result.source : null;
    return { proposalId, source: sealed };
  }
  return {
    overviewBanner: async (box: FollowupMailbox, signal: AbortSignal) => {
      const seconds = z.number().int().positive().nullable();
      const saved = await read("brief", { ...selection(box), summary_only: true }, z.object({
        account: z.literal(box.account),
        overviewBanner: z.object({ needsInput: z.number().int().nonnegative() }).nullable(),
        last_synced_at: seconds,
        coverage: z.object({ initial_bootstrap_completed: z.boolean(), covered_since: seconds }),
      }), signal).catch(error => {
        if (error instanceof OlderPodRefusedRequest) return null;
        throw error;
      });
      if (!saved?.overviewBanner) return null;
      return {
        needsInput: saved.overviewBanner.needsInput,
        initialBootstrapCompleted: saved.coverage.initial_bootstrap_completed,
        coveredSince: saved.coverage.covered_since,
        lastSyncedAt: saved.last_synced_at,
      };
    },
    brief: async (
      box: FollowupMailbox,
      signal: AbortSignal,
      onVerified?: (wire: unknown, partial?: boolean) => void,
      history?: number | MailHistoryChoice,
      options?: { readNow?: boolean; background?: boolean },
    ) => {
      const fetchBrief = async (fields: ReturnType<typeof selection> & Partial<typeof LEGACY_BRIEF_WINDOW>) => {
        signal.throwIfAborted();
        const response = await responseFor("brief", fields, signal, true);
        let accepted = false;
        const accept = (wire: unknown, partial: boolean) => {
          signal.throwIfAborted();
          const brief = parseMailBrief(wire);
          if (brief.account !== box.account) throw new Error("Mailbox changed.");
          if (legacyBriefNeedsWindow(wire)) {
            if (accepted) throw new Error("Invalid mail scan.");
            return null;
          }
          accepted = true;
          onVerified?.(wire, partial);
          return brief;
        };
        if (!response.headers?.get("content-type")?.startsWith("text/event-stream"))
          return accept(await response.json(), false);
        if (!response.body) throw new Error("Mail scan could not start.");
        const reader = response.body.getReader();
        // Web fetch releases its header timeout after admission. Close the body promptly
        // if the owner switches mailboxes while the model is still assessing a batch.
        const cancelRead = () => { void reader.cancel().catch(() => undefined); };
        signal.addEventListener("abort", cancelRead, {once: true});
        const decoder = new TextDecoder();
        let tail = "";
        let silence: ReturnType<typeof setTimeout> | undefined;
        try {
          signal.throwIfAborted();
          for (;;) {
            const part = await Promise.race([reader.read(), new Promise<never>((_, lost) => {
              silence = setTimeout(() => lost(new MailOverviewError("retryable")), CHECK_SILENCE_MS);
            })]);
            clearTimeout(silence);
            signal.throwIfAborted();
            if (part.done) throw new Error("Mail scan stopped before it finished.");
            const parsed = parseSSEBlocks(decoder.decode(part.value, {stream: true}), tail);
            tail = parsed.remainder;
            for (const frame of parsed.events) {
              const wire = JSON.parse(frame.data);
              if (frame.event === "error") {
                if (["MAIL_CONNECTION_CHANGED", "MAIL_RECONNECT_REQUIRED", "MAIL_CONNECT_REQUIRED"].includes(wire.code))
                  notifyMailGrantsChanged("recheck");
                throw wire.code === AI_CREDIT_EXHAUSTED
                  ? new MailOverviewError("no_credit", { code: wire.code })
                  : new Error("Mail could not finish this scan.");
              }
              if (frame.event !== "brief" || typeof wire.scan?.complete !== "boolean") throw new Error("Invalid mail scan.");
              const brief = accept(wire, !wire.scan.complete);
              // A paused scan ends its stream on purpose, with its place saved: the caller asks again.
              if (!brief || wire.scan.complete || wire.scan.paused === true) {
                forgetConversations(); // What it found may be a newer email in one of them.
                return brief;
              }
            }
          }
        } finally {
          clearTimeout(silence);
          signal.removeEventListener("abort", cancelRead);
          // Not waited for: a connection that is gone may never answer this either.
          void reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      };

      const since = typeof history === "number" ? history : history && "since" in history ? history.since : undefined;
      if (since !== undefined && (!Number.isSafeInteger(since) || since <= 0 || since >= Date.now() / 1000))
        throw new Error("Choose an earlier date.");
      const fields = {
        ...selection(box),
        ...(typeof history === "number" ? { extend_since: history }
          : history && "days" in history ? {
              history_days: history.days,
              ...(history.days === 1 && { history_zone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
            }
          : history ? { history_since: history.since } : {}),
        // Sent only when the owner asks: read the mail that is waiting.
        ...(options?.readNow ? { read_now: true } : {}),
        // No Mail screen is showing: the agent reads nothing with AI on its own for this check.
        ...(options?.background ? { background: true } : {}),
      };
      const first = await fetchBrief(fields);
      if (first) return first;
      if (history !== undefined) throw new Error("Mail history could not be changed.");
      if (options?.readNow || options?.background)
        throw new Error("Mail scan could not start with these options.");
      // A predecessor asks for one choice and closes before reading Gmail. Keep the retry
      // scoped to this mailbox until all supported owner pod images auto-start the scan.
      const retried = await fetchBrief({ ...fields, ...LEGACY_BRIEF_WINDOW });
      if (!retried) throw new Error("Mail scan could not start.");
      return retried;
    },
    recent: (box: FollowupMailbox, signal: AbortSignal) =>
      read("recent", selection(box), sourceListSchema, signal),
    /** Names and addresses from recent Sent and Inbox mail, headers only. Null from an agent that cannot say. */
    recentPeople: (box: FollowupMailbox, signal: AbortSignal) =>
      read("people", selection(box), z.object({ people: z.array(z.object({ name: z.string(), address: z.string() })) }), signal).then(
        ({ people }) => people,
        (error) => {
          if (error instanceof OlderPodRefusedRequest) return null;
          throw error;
        },
      ),
    /** Who wrote and about what, for conversations the agent itself named. Asks nothing of the AI. */
    conversationRows: (box: FollowupMailbox, conversations: readonly string[], signal: AbortSignal) =>
      read("recent", { ...selection(box), conversations }, z.object({
        items: z.array(z.object({
          source: sealedSource, conversation: sealedSource, subject: z.string(), sender: z.string(), received_at: z.string().nullish(),
        })),
      }), signal),
    folderCounts: async (box: FollowupMailbox, signal: AbortSignal) => {
      const count = z.number().int().nonnegative().safe();
      const result = await read("account", { ...selection(box), folder_counts: true }, z.object({
        account: z.literal(box.account),
        connection: z.literal(box.connection),
        counts: z.object({
          inbox: count.nullable(),
          drafts: count,
          /** Conversations with sent mail. An older agent does not say. */
          sent: count.nullish(),
          inbox_after: count.positive().optional(),
          inbox_days: count.positive().nullish(),
        }),
      }), signal);
      // Older pods returned lifetime unread totals without a range. Keep only their drafts.
      const counts = result.counts;
      return counts.inbox_after ? counts : { ...counts, inbox: null };
    },
    account: (account: string, connection: string, signal: AbortSignal) =>
      read("account", { account, connection }, mailboxSchema, signal),
    search: (box: FollowupMailbox, query: string, signal: AbortSignal) =>
      read("search", { ...selection(box), query }, sourceListSchema, signal),
    /**
     * The whole conversation an email is in. `onFirst` hears that email's own text as soon as it is
     * read, when the conversation is not here yet: one email arrives well before all of them.
     * `onNewer` hears the conversation again when it was here and its emails have changed since.
     */
    conversation: async (
      box: FollowupMailbox,
      source: string,
      signal: AbortSignal,
      onFirst?: (email: MailEvidence) => void,
      onNewer?: (page: MailConversationPage) => void,
    ): Promise<MailConversationPage> => {
      signal.throwIfAborted();
      const entry = heldConversation(conversationKey(box, source), () => readConversation(box, source));
      if (onFirst && !entry.here) {
        void read("open", { ...selection(box), source }, evidenceSchema, signal).then(
          (email) => { if (!entry.here) onFirst(email); },
          () => undefined, // The conversation says whether it could be read.
        );
      }
      const page = await untilAborted(entry.work, signal);
      if (onNewer) {
        void newerConversation(conversationKey(box, source), () => readConversation(box, source)).then(
          (newer) => { if (newer && !signal.aborted) onNewer(newer); },
          () => undefined, // What is on screen stays.
        );
      }
      return page;
    },
    /** The owner is reaching for this email, or it is in turn on screen. Reading never marks it read, and a failure is silent. */
    conversationAhead: (box: FollowupMailbox, source: string, inTurn = false) =>
      (inTurn ? readConversationInTurn : readConversationAhead)(conversationKey(box, source), () => readConversation(box, source)),
    /**
     * The pictures of an email that is open, fetched by the owner's agent so the sender never sees the
     * owner's device. A few at a time, one request after another, shown as they arrive. One that cannot be fetched keeps its description.
     */
    images: async (urls: string[], arrived: (images: Record<string, string>) => void, signal: AbortSignal): Promise<void> => {
      for (let at = 0; at < urls.length && !signal.aborted; at += 8) {
        await read("images", { urls: urls.slice(at, at + 8) }, imagesSchema, signal).then(({ images }) => arrived(images), () => undefined);
      }
    },
    open: (box: FollowupMailbox, source: string, signal: AbortSignal) =>
      read("open", { ...selection(box), source }, evidenceSchema, signal),
    /** Written with AI, so only when the owner asks for it. `partial` when the email was too long to read whole. */
    summary: async (box: FollowupMailbox, source: string, signal: AbortSignal) => {
      const { summary, body_truncated } = await read("open", { ...selection(box), source, summarize: true }, z.object({ summary: z.string().optional(), body_truncated: z.boolean() }), signal);
      if (!summary) throw new OlderPodRefusedRequest(SUMMARY_NEEDS_UPDATE);
      return { text: summary, partial: body_truncated };
    },
    check: (box: FollowupMailbox, item: MailFollowup, signal: AbortSignal, askedNow = false) => {
      const ask = (now: boolean) => read(
        "check",
        {
          ...selection(box),
          source: item.source,
          fulfilment: item.fulfilment,
          quote: item.quote,
          document: item.document,
          debtor: item.debtor,
          // The owner's own check is judged at once; the watch's is judged with the next group.
          ...(now ? { now: true } : {}),
        },
        z.object({
          source: z
            .string()
            .regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/)
            .nullable(),
          next: nextActionSchema.nullish(),
          asks: z.array(followupSchema).max(64).optional(),
          filename: z.string().max(255).nullable(),
          review: z.boolean().optional(),
          /** A later email in another conversation settled or withdrew the request. */
          outcome: z.enum(["completed", "cancelled"]).optional(),
          /** A later email moved the date the request is due. */
          due: z
            .object({
              due: z.string().date(),
              source: z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/),
            })
            .optional(),
          /** A file arrived that this agent could not read: the promise stays open for the owner to review. */
          arrived: z
            .object({ source: z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/), filename: z.string().min(1).max(255) })
            .optional(),
        }),
        signal,
      );
      // An agent from before this choice refuses the field and judges at once anyway.
      return askedNow
        ? ask(true).catch((error) => {
            if (!(error instanceof OlderPodRefusedRequest)) throw error;
            signal.throwIfAborted();
            return ask(false);
          })
        : ask(false);
    },
    document: (
      box: FollowupMailbox,
      source: string,
      filename: string,
      signal: AbortSignal,
      /** Its place on the email, where the agent gave one: names can repeat. */
      index?: number | null,
    ) =>
      read(
        "document",
        { ...selection(box), source, filename, ...(index ? { index } : {}) },
        z.object({ content: z.string().min(1) }),
        signal,
      ),
    /** Read-only choices for the selected thread. A missing pair never becomes canned suggestions. */
    directions: async (
      box: FollowupMailbox,
      source: string,
      expectation: string,
      writing: Pick<DraftWriting, "tone" | "purpose">,
      signal: AbortSignal,
    ): Promise<string[]> => {
      const option = z.string().trim().min(5).max(140);
      const { directions } = await read("draft", {
        ...selection(box), source, expectation: expectation.slice(0, 500), guidance: true,
        tone: writing.tone, purpose: writing.purpose, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, z.object({ directions: z.tuple([option, option]) }), signal);
      if (directions[0].toLowerCase() === directions[1].toLowerCase()) throw new Error(DRAFT_FAILED);
      return directions;
    },
    /** Who a reply goes to and its subject, read from the email. No words are written and no model is asked. */
    blankReply: async (box: FollowupMailbox, source: string, signal: AbortSignal) => {
      const found = await read("draft", { ...selection(box), source, expectation: "Reply", blank: true }, z.object({
        to: z.string().email(), subject: z.string().max(998), reply_all_cc: z.array(z.string().email()),
        cc: z.array(z.string().email()).optional(),
      }), signal);
      // A reply to the owner's own email goes to everyone in its To. Those after the first are in Cc.
      return { to: found.to, subject: found.subject, replyAllCc: found.reply_all_cc, ...(found.cc?.length ? { cc: found.cc } : {}) };
    },
    /**
     * A reply written from the whole conversation, today's date in the owner's time zone, and what One
     * already worked out. `onNotes` hears anything the writer wants the owner to see beside the draft,
     * so it never has to travel inside a stored draft.
     */
    draft: async (
      box: FollowupMailbox,
      source: string,
      expectation: string,
      signal: AbortSignal,
      extra: DraftExtra = {},
    ) => {
      const memoKey = draftKey(box, source, expectation, extra);
      const remembered = extra.fresh || extra.writing ? undefined : draftMemory.recall(memoKey);
      if (remembered) {
        extra.onProgress?.({ stage: "ready", again: false, text: remembered.draft.body });
        extra.onNotes?.(remembered.notes);
        return remembered.draft;
      }
      // The owner reached for Draft a moment ago and the writer is already working on it: wait for that
      // one instead of asking again. Cancelling this click never cancels it; the next click can still use it.
      const ahead = extra.fresh ? undefined : draftsAhead.get(memoKey);
      if (ahead) {
        const listener = extra.onProgress;
        if (listener) {
          if (ahead.last) listener(ahead.last);
          ahead.listeners.add(listener);
        }
        try {
          const value = await untilAborted(ahead.work, signal);
          extra.onNotes?.(value.notes);
          return { ...value.draft };
        } finally {
          if (listener) ahead.listeners.delete(listener);
        }
      }
      const value = await produceDraft(box, source, expectation, signal, extra, memoKey);
      extra.onNotes?.(value.notes);
      return { ...value.draft };
    },
    /**
     * Starts writing the draft when the owner reaches for a Draft button, so the click finds it ready.
     * It only ever writes a draft (nothing is sent or saved), asks for at most two at once, never asks
     * twice for the same email and ask, and its failure is silent: the click asks again as it always did.
     */
    draftAhead: (box: FollowupMailbox, source: string, expectation: string, extra: Omit<DraftExtra, "onNotes" | "onProgress" | "fresh"> = {}) => {
      const memoKey = draftKey(box, source, expectation, extra);
      if (draftMemory.recall(memoKey) || draftsAhead.has(memoKey) || draftsAhead.size >= MAX_DRAFTS_AHEAD) return;
      const controller = new AbortController();
      const entry: DraftAhead = { work: undefined as unknown as Promise<WrittenDraft>, listeners: new Set() };
      entry.work = produceDraft(box, source, expectation, controller.signal, {
        ...extra,
        onProgress: (progress) => {
          entry.last = progress;
          for (const listen of entry.listeners) listen(progress);
        },
      }, memoKey);
      draftsAhead.set(memoKey, entry);
      const finish = () => { if (draftsAhead.get(memoKey) === entry) draftsAhead.delete(memoKey); };
      entry.work.then(finish, finish);
    },
    /** Forget what was written for this email, so the next draft asks the writer again (after a send). */
    forgetDrafts: (source: string) => draftMemory.forget(source),
    /**
     * Sends exactly this reply now, through the pod's own prepare and confirm (the owner's approval is
     * the click). The recipients are the email's own plus any Cc, Bcc or Reply all the owner chose, and
     * the prepared message must match what was reviewed or nothing is confirmed. Resolves only once
     * Gmail has confirmed the send.
     */
    /**
     * Hands one chosen file to the owner's own pod to hold until the reply goes out. The pod keeps
     * it in memory only; what comes back names it by digest. An agent that does not know the door is
     * said to be too old for attachments, and nothing is kept anywhere else.
     */
    attach: attachFile,
    /** Lets the pod drop files the owner removed. Best effort: they also expire on their own. */
    discardAttachments: discardFiles,
    /** Sends this reviewed reply once, at the chosen time. The approval is the same as for sending it now. */
    scheduleReply: async (
      box: FollowupMailbox,
      input: { owner: string; source: string; draft: NonNullable<MailFollowup["draft"]>; sendAt: Date },
      signal: AbortSignal,
    ) => {
      let restored: MailAttachment[] = [];
      try {
        return await EmailDeliveryService.schedulePrepared({
          sendAt: input.sendAt.toISOString(), recipient: input.draft.to, subject: input.draft.subject,
          files: Boolean(input.draft.attachments?.length),
          prepare: () => withFilesBack(input.draft, signal, (draft) => prepareReply(box, { ...input, draft }, signal), (files) => { restored = files; }),
        });
      } finally {
        // Once scheduled the agent keeps its own copy. Otherwise the window still has the files it can put back.
        dropFiles(restored);
      }
    },
    sendReply: async (
      box: FollowupMailbox,
      input: {
        owner: string;
        source: string;
        draft: NonNullable<MailFollowup["draft"]>;
        /** Told when the pod had lost the files and they were put back, so the draft carries the new ids. */
        onRestaged?: (files: MailAttachment[]) => void;
        /** Told the review's id just before it is confirmed, so a lost answer can be settled by it. */
        onPrepared?: (proposalId: string) => void;
        /** A review of these same words that was prepared and never started. */
        resume?: string;
      },
      signal: AbortSignal,
    ): Promise<{ proposalId: string; source: string | null }> => {
      return withFilesBack(input.draft, signal,
        (draft, again) => sendOnce(box, { ...input, draft, ...(again ? { resume: undefined } : {}) }, signal),
        input.onRestaged);
    },
    reconcileSend,
    /**
     * Only a provider receipt or a verified pre-dispatch expiry settles a lost response.
     * An empty Sent folder leaves the attempt open regardless of age.
     */
    settleSend: async (
      _box: FollowupMailbox,
      input: { reviewHash: string; proposalId?: string; source: string; body: string; since: number; files?: { name: string; size: number }[]; inThread: boolean },
      signal: AbortSignal,
    ): Promise<SendSettlement> => {
      if (!input.proposalId) return { state: "open" };
      for (const pause of SETTLE_PAUSES_MS) {
        if (pause) await untilAborted(new Promise((resolve) => setTimeout(resolve, pause)), signal);
        const receipt = await sendReceipt(input.proposalId, signal, input.reviewHash);
        if (receipt?.state === "expired") return { state: "not_sent" };
        if (receipt?.state === "prepared") return { state: "waiting" };
        if (receipt?.state === "sent") return { state: "sent", source: receipt.source };
        if (Date.now() - input.since * 1000 > SEND_OPEN_MS) break;
      }
      return { state: "open" };
    },
    /**
     * The follow-up for this email. With `known`, the card's own verified finding, the pod builds it
     * from the email without asking a model; without it (or on a pod that does not know the field) the
     * email is read for the promise as before.
     */
    track: async (
      box: FollowupMailbox,
      source: string,
      expectation: string,
      signal: AbortSignal,
      trackedQuotes: string[] = [],
      known?: KnownPromise,
      requireKnown = false,
    ) => {
      const plain = { ...selection(box), source, expectation, tracked_quotes: trackedQuotes };
      // Reading the email for its promise. A refusal of the request itself here is the email not
      // holding one, not an older pod, so it reads as that.
      const reading = async () => {
        try {
          return await read("track", plain, followupSchema, signal);
        } catch (error) {
          if (error instanceof OlderPodRefusedRequest)
            throw new Error("One found no promise in this email. Choose another email, or say what you’re waiting for.");
          throw error;
        }
      };
      if (requireKnown && known) return read("track", { ...plain, known }, followupSchema, signal);
      if (!known || Date.now() < olderPodUntil) return reading();
      try {
        return await read("track", { ...plain, known }, followupSchema, signal);
      } catch (error) {
        if (!(error instanceof OlderPodRefusedRequest)) throw error;
        olderPodUntil = Date.now() + OLDER_POD_MEMORY_MS;
        return reading();
      }
    },
  };
}
export const MailFollowupsService = mailFollowupsClient();
