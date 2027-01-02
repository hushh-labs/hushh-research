import { z } from "zod";
import { ownerUsesPrivateConnectorCustody } from '@/lib/one/connector-custody';
import { confirmPrivateGoogleAction, PrivateGoogleUnsupportedError } from './private-google-connections';
import { AuthService } from './auth-service';
import { ApiService } from "@/lib/services/api-service";
import {
  areScheduledTasksAvailable, formatLocalScheduleDateTime, isScheduledTaskId, MAIL_FOLLOWUP_TEMPLATE,
  PodScheduledTasksClient, PodScheduleError, scheduledRunBlockMessage, type ScheduledTask,
} from "@/lib/services/pod-scheduled-tasks";
import { mailReviewHash } from "@/lib/mail/mail-attachments";
import { deliverableEmailHtml, emailHtmlToText } from "@/lib/mail/email-html";
import { mailboxSchema, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { MissingPerson } from "@/lib/mail/mail-send-doubts";
import { sendFailure } from "@/lib/mail/mail-followup-send-error";

/**
 * The server owns normalization, confirmation hashes, and the send action.
 * Session storage retains only opaque action IDs for response-loss recovery;
 * drafts, auth credentials, provider IDs and send tokens never enter it.
 */
export type EmailDraft = {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  /** Gmail-safe rich representation derived from the owner-reviewed body. */
  htmlBody?: string;
  /** An untrusted selection hint; the server resolves and binds the exact file. */
  driveFileId?: string;
  /** Opaque Gmail information-request reference; the server derives the reply envelope. */
  sourceWorkflowId?: string;
  /**
   * Opaque reference to an email One showed, for a reply in its own thread.
   * The server derives recipient, subject and thread from it on every prepare
   * and send; only the body here is the person's.
   */
  sourceMailRef?: string;
  /**
   * The draft One prepared with this card. Typing "Confirm and send" sends the
   * same draft, so the private agent uses this to send only one copy.
   */
  proposalId?: string;
  /** The explicit Mail selection. An unavailable account must never fall back to the default. */
  senderMailbox?: FollowupMailbox;
};

export type DriveAttachmentPreview = {
  filename: string;
  mimeType: string;
  size: number;
  sourceAccountLabel: string;
};

export type EmailDraftResult = EmailDraft & {
  missingDetails: string[];
  /** Which of those ask for someone's address. An older agent does not say. */
  missingPeople?: MissingPerson[];
};

export type PreparedEmailSend = {
  actionId: string;
  expiresAt: string | null;
  senderToken?: string | null;
  senderLabel?: string | null;
  driveAttachment?: DriveAttachmentPreview | null;
  attachmentToken?: string | null;
};

export type SentEmailResult = {
  /** The send action the server recorded, which the voice relay can re-read. */
  actionId: string | null;
  messageId: string | null;
  threadId: string | null;
  outcomeUnknown: boolean;
};

export type EmailSendStatus = {
  actionId: string;
  state: "prepared" | "sending" | "sent" | "failed" | "outcome_unknown" | "expired" | "cancelled" | "scheduled";
};

export type RevealedEphemeralCode = {
  kind: "otp" | "credentials";
  codes: string[];
  sender: string;
  subject: string;
  receivedAt: string | null;
  autoClearSeconds: number;
};

export type ScheduledEmailSummary = {
  actionId: string;
  state: string;
  sendAt: string;
  sendAtDisplay?: string;
  recipientDisplay: string;
  subject: string;
  created?: boolean;
};

export type CancelledScheduledEmail = {
  actionId: string;
  cancelled: boolean;
  state: string | null;
  sentAt: string | null;
};

const PENDING_SEND_STORAGE_PREFIX = "one-email-pending-send-actions:v1:";
const PENDING_SEND_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_SEND_ACTIONS = 8;
const ACTION_ID_PATTERN = /^(?:[A-Za-z0-9-]{1,128}|gmod_[A-Za-z0-9_-]{16,64})$/;

type PendingSendSurface = "chat" | "voice";
type PendingSendAction = { actionId: string; createdAt: number; surface: PendingSendSurface };

function pendingSendStorageKey(ownerId: string): string {
  return `${PENDING_SEND_STORAGE_PREFIX}${ownerId}`;
}

function readPendingSendActions(ownerId: string): PendingSendAction[] {
  if (!ownerId || typeof sessionStorage === "undefined") return [];
  try {
    const raw = sessionStorage.getItem(pendingSendStorageKey(ownerId)) || "[]";
    if (raw.length > 4096) return [];
    const stored: unknown = JSON.parse(raw);
    if (!Array.isArray(stored)) return [];
    const now = Date.now();
    return stored.filter((value): value is PendingSendAction => {
      const row = asRecord(value);
      return Boolean(
        row && typeof row.actionId === "string" && ACTION_ID_PATTERN.test(row.actionId) &&
        typeof row.createdAt === "number" && Number.isFinite(row.createdAt) &&
        row.createdAt <= now && now - row.createdAt <= PENDING_SEND_TTL_MS &&
        (row.surface === "chat" || row.surface === "voice")
      );
    }).slice(-MAX_PENDING_SEND_ACTIONS);
  } catch {
    return [];
  }
}

function writePendingSendActions(ownerId: string, actions: PendingSendAction[]): void {
  if (!ownerId || typeof sessionStorage === "undefined") return;
  try {
    if (actions.length) {
      sessionStorage.setItem(pendingSendStorageKey(ownerId), JSON.stringify(actions));
    } else {
      sessionStorage.removeItem(pendingSendStorageKey(ownerId));
    }
  } catch {
    // Storage availability never changes the send result or authorizes a retry.
  }
}

export function pendingEmailSendActionIds(ownerId: string, surface: PendingSendSurface = "chat"): string[] {
  const actions = readPendingSendActions(ownerId);
  writePendingSendActions(ownerId, actions);
  return actions.filter((action) => action.surface === surface).map((action) => action.actionId);
}

export function rememberPendingEmailSendAction(
  ownerId: string, actionId: string, surface: PendingSendSurface = "chat",
): void {
  if (!ownerId || !ACTION_ID_PATTERN.test(actionId)) return;
  const actions = readPendingSendActions(ownerId).filter((action) => action.actionId !== actionId);
  actions.push({ actionId, createdAt: Date.now(), surface });
  writePendingSendActions(ownerId, actions.slice(-MAX_PENDING_SEND_ACTIONS));
}

export function forgetPendingEmailSendAction(ownerId: string, actionId: string): void {
  if (!ownerId || !ACTION_ID_PATTERN.test(actionId)) return;
  writePendingSendActions(ownerId, readPendingSendActions(ownerId).filter(
    (action) => action.actionId !== actionId,
  ));
}

/** These codes come from Gmail's connector, not the owner's vault credentials. */
function gmailAuthorizationFailed(code: string | null, status: number): boolean {
  return (code === "GMAIL_NOT_READY" || code === "GMAIL_SEND_NOT_READY") && (status === 401 || status === 403);
}

/** Gmail was never asked, so nothing changed and the same change can be tried again. */
export const mailboxChangeNotSent = () => new EmailDeliveryError(
  "This didn’t reach Gmail, so nothing changed. Ask One to prepare it again.", 503, "GMAIL_MAILBOX_NOT_SENT",
);

export class EmailDeliveryError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "EmailDeliveryError";
    this.status = status;
    this.code = code;
  }

  get needsGmailReconnect(): boolean {
    return (
      this.code === "GMAIL_SEND_PERMISSION_REQUIRED" || this.code === "GMAIL_REAUTH_REQUIRED" ||
      // A reply re-reads its original email, which needs the read grant.
      this.code === "GMAIL_READ_PERMISSION_REQUIRED" ||
      gmailAuthorizationFailed(this.code, this.status)
    );
  }

  /** Gmail was never connected: the fix is a first connection, not a reconnect. */
  get needsGmailConnect(): boolean {
    return this.code === "GMAIL_NOT_CONNECTED";
  }

  get needsGmailSendingEnabled(): boolean {
    return this.code === "GMAIL_SEND_DISABLED";
  }

  get needsGmailComposePermission(): boolean {
    return this.code === "GMAIL_COMPOSE_PERMISSION_REQUIRED";
  }
}

type EmailDeliveryAuth = {
  firebaseIdToken: string;
  vaultOwnerToken: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function stringValue(record: Record<string, unknown> | null, ...keys: string[]): string {
  if (!record) return "";
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function stringList(record: Record<string, unknown> | null, ...keys: string[]): string[] {
  if (!record) return [];
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
    }
  }
  return [];
}

function recipientString(record: Record<string, unknown> | null, ...keys: string[]): string {
  const direct = stringValue(record, ...keys);
  if (direct) return direct;
  return stringList(record, ...keys).join(", ");
}

function emailHeaders(auth: EmailDeliveryAuth): HeadersInit {
  return {
    Authorization: `Bearer ${auth.firebaseIdToken}`,
    "X-Hushh-Consent": `Bearer ${auth.vaultOwnerToken}`,
    "Content-Type": "application/json",
  };
}

function safeErrorMessage(code: string | null, status: number): string {
  if (code === "GMAIL_SEND_PERMISSION_REQUIRED") {
    return "Reconnect Gmail to grant mail sending permission.";
  }
  if (code === "GMAIL_SEND_DISABLED" || code === "GMAIL_REAUTH_REQUIRED") {
    return "Reconnect Gmail to continue. Your draft is still here.";
  }
  if (code === "GMAIL_COMPOSE_PERMISSION_REQUIRED") {
    return "Enable Gmail drafts to save drafts directly to Gmail.";
  }
  if (code === "EPHEMERAL_CODE_UNAVAILABLE" || code === "EPHEMERAL_CODE_EXPIRED") {
    return "This verification code expired or was already viewed. Ask One to check again.";
  }
  if (code === "SCHEDULE_TIME_UNPARSEABLE" || code === "SCHEDULE_TIME_TOO_SOON" || code === "SCHEDULE_TIME_TOO_FAR" || code === "INVALID_SEND_AT") {
    return "Choose a future time at least 2 minutes from now (up to 30 days ahead).";
  }
  if (code === "GMAIL_NOT_CONNECTED") {
    return "Connect Gmail to continue. Your draft is still here.";
  }
  if (code === "MISSING_RECIPIENT" || code === "INVALID_RECIPIENTS") {
    return code === "MISSING_RECIPIENT" ? "Add a recipient before sending." : "Use a full email address for each recipient.";
  }
  if (code === "DRAFT_INVALID") {
    return "One could not make a usable draft. Try drafting again or edit it yourself.";
  }
  if (code === "DRAFT_UNAVAILABLE" || code === "GMAIL_DELIVERY_UNAVAILABLE" || status === 504) {
    return "One could not finish the draft right now. Please try again.";
  }
  if (code === "EMAIL_ACTION_EXPIRED") {
    return "This mail review expired. Review the unchanged draft again.";
  }
  if (code === "EMAIL_ACTION_ALREADY_USED") {
    return "This mail action was already used. Check Sent Mail before trying again.";
  }
  if (code === "EMAIL_ACTION_SCHEDULED") {
    return "This email is already scheduled, so nothing was sent now. Cancel the scheduled email first to send it another way.";
  }
  if (code === "EMAIL_ACTION_OUTCOME_UNKNOWN") {
    return "We could not confirm delivery. Check Sent Mail before trying again.";
  }
  if (code === "DRIVE_ATTACHMENT_UNAVAILABLE" || code === "DRIVE_ATTACHMENT_CHANGED" ||
      code === "IDEMPOTENCY_PAYLOAD_MISMATCH") {
    return "The selected Drive file or connection changed. Review the attachment again.";
  }
  if (code === "GMAIL_BUSY") {
    return "Gmail is busy, so nothing was changed or sent. Try again in a minute.";
  }
  if (code === "GMAIL_MODIFY_PERMISSION_REQUIRED") {
    return "Allow Gmail changes, then ask One to prepare this change again.";
  }
  if (code === "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE") {
    return "That mailbox change is no longer available. Check Gmail before preparing another change.";
  }
  if (code === "GMAIL_MAILBOX_CONNECTION_CHANGED" || code === "GMAIL_MAILBOX_SOURCE_CHANGED") {
    return "Your mail changed since this review. Ask One to prepare the change again.";
  }
  if (code === "GMAIL_MAILBOX_UNAVAILABLE" || code === "GMAIL_MAILBOX_OUTCOME_UNKNOWN") {
    return "Gmail may have applied some or all of this change. Check Gmail before preparing another change.";
  }
  if (code === "REPLY_SOURCE_CHANGED" || code === "REPLY_ACCOUNT_CHANGED") {
    return "The original email or your Gmail connection changed. Ask One to prepare the reply again.";
  }
  if (code === "REPLY_SOURCE_REF_EXPIRED" || code === "REPLY_SOURCE_REF_INVALID") {
    return "This reply expired. Ask One to prepare it again.";
  }
  if (code === "REPLY_SOURCE_UNAVAILABLE") {
    return "The original email can't be found now, so this reply wasn't sent.";
  }
  if (
    code === "REPLY_TARGET_IS_OWNER" ||
    code === "REPLY_TARGET_AMBIGUOUS" ||
    code === "REPLY_RECIPIENT_INVALID" ||
    code === "REPLY_HEADERS_INVALID"
  ) {
    return "This email can't be replied to from here. Write a new email instead.";
  }
  if (code === "REPLY_SOURCE_RETRYABLE") {
    return "Mail couldn't check the original email just now. Nothing was sent. Try again.";
  }
  if (code === "MAIL_REPLY_UNAVAILABLE") {
    return "Replying from One is switched off right now. Nothing was sent.";
  }
  if (code === "GMAIL_READ_PERMISSION_REQUIRED") {
    return "Reconnect Gmail to continue. Nothing was sent.";
  }
  if (code === "SOURCE_BOUND_ATTACHMENT_UNSUPPORTED") {
    return "A reply can't include an attachment. Nothing was sent.";
  }
  if (gmailAuthorizationFailed(code, status)) {
    return "Reconnect Gmail to continue.";
  }
  if (status === 401 || status === 403) {
    return "Unlock your vault and try again.";
  }
  return "Mail could not be completed. Please review the draft and try again.";
}

async function readFailure(response: Response): Promise<EmailDeliveryError> {
  const payload = (await response.json().catch(() => null)) as unknown;
  const record = asRecord(payload);
  const detail = asRecord(record?.detail) || record;
  const code = stringValue(detail, "code") || null;
  // Provider responses can include mail content. Never reflect them into chat,
  // toasts, or error logs; show only a locally selected safe message.
  return new EmailDeliveryError(safeErrorMessage(code, response.status), response.status, code);
}

/**
 * The draft as it leaves the app: the HTML delivery keeps, and words in the plain part. An edit
 * in the rich editor stores the same markup as both `body` and `htmlBody`.
 */
function outgoing<T extends { draft: EmailDraft }>(input: T): T {
  const { draft } = input;
  if (!draft.htmlBody) return input;
  const edited = draft.body === draft.htmlBody && draft.body.trimStart().startsWith("<");
  return { ...input, draft: {
    ...draft, htmlBody: deliverableEmailHtml(draft.htmlBody), body: edited ? emailHtmlToText(draft.body) : draft.body,
  } };
}

// A reviewed-draft fingerprint is held only in memory, never mail contents.
const privateSends = new Map<string, { owner: string; draftHash: string; expiresAt: number; reviewHash?: string }>();
function privateEmailBody(draft: EmailDraft): Record<string, unknown> {
  if (draft.driveFileId || draft.sourceWorkflowId || (draft.sourceMailRef && (!draft.to.trim() || !/^rs1\.[A-Za-z0-9_-]{16,2044}$/.test(draft.sourceMailRef)))) throw new PrivateGoogleUnsupportedError('Attachments and source-bound Gmail replies');
  return { to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, body: draft.body, html_body: draft.htmlBody ?? '' };
}
async function reviewedDraftHash(draft: EmailDraft): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([privateEmailBody(draft), draft.sourceMailRef ?? "", draft.senderMailbox ?? null])));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}
async function preparePrivateEmail(draft: EmailDraft, action: 'save_draft' | 'send_email', requireDraftKey = false): Promise<{ proposalId: string; expiresAt: string; owner: string; reviewHash?: string; sender?: string }> {
  const owner = AuthService.getCurrentUser()?.uid;
  if (!owner) throw new Error('Sign in to connect your private agent.');
  const body = privateEmailBody(draft);
  const draftKey = action === 'send_email' && !draft.sourceMailRef ? draft.proposalId : undefined;
  const propose = (key?: string) => ApiService.ownerPodRequest('actions/gmail/proposals', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      action, draft: body,
      ...sourceBinding(draft),
      ...(key ? { draft_key: key } : {}),
      ...(draft.senderMailbox ? { mailbox: { ...draft.senderMailbox, owner } } : {}),
    }),
  });
  let response = await propose(draftKey);
  // An agent that is not updated yet refuses the field before it prepares anything.
  if (response.status === 422 && draftKey && !requireDraftKey) response = await propose();
  if (!response.ok) throw await readFailure(response);
  const value = asRecord(await response.json());
  const preview = asRecord(value?.preview);
  // Only plain address lists whose exact envelope was already displayed are
  // supported here. Rich normalization requires a new explicit preview UI.
  const addresses = (raw: string) => raw.trim() ? raw.split(',').map(item => item.trim().toLowerCase()).filter(Boolean) : [];
  const exact = preview && ['to', 'cc', 'bcc'].every(field => JSON.stringify(preview[field]) === JSON.stringify(addresses(String(body[field])))) &&
    preview.subject === draft.subject && preview.body === draft.body && (preview.html_body ?? '') === (draft.htmlBody ?? '');
  const proposalId = stringValue(value, 'proposal_id');
  const expiresAt = stringValue(value, 'expires_at');
  if (AuthService.getCurrentUser()?.uid !== owner) throw new Error('Your signed-in account changed. Review again.');
  if (value?.status === "outcome_unknown") {
    throw new EmailDeliveryError("Check Sent Mail before trying again.", 409, "EMAIL_ACTION_OUTCOME_UNKNOWN");
  }
  if (value?.status !== 'confirmation_required' || value.action !== action || !/^gmod_[A-Za-z0-9_-]{16,64}$/.test(proposalId) || !exact || !(Date.parse(expiresAt) > Date.now()))
    throw new EmailDeliveryError('The prepared message differs from your review. Use plain email addresses and review again.', 409, 'PRIVATE_EMAIL_REVIEW_REQUIRED');
  if (draft.sourceMailRef || draft.senderMailbox) {
    const raw = asRecord(value.mailbox);
    const box = mailboxSchema.safeParse(raw).data;
    const expected = draft.senderMailbox;
    if (!box || raw?.owner !== owner || (expected && (box.account !== expected.account ||
        box.connection !== expected.connection || box.address !== expected.address))) {
      throw new EmailDeliveryError("Review the sending mailbox again.", 409, "PRIVATE_EMAIL_REVIEW_REQUIRED");
    }
    const reviewHash = await mailReviewHash({
      owner, box, source: draft.sourceMailRef ?? "", to: addresses(draft.to), cc: addresses(draft.cc),
      bcc: addresses(draft.bcc), subject: draft.subject, body: draft.body, htmlBody: draft.htmlBody,
    });
    if (value.review_hash !== reviewHash) {
      throw new EmailDeliveryError("Review the original email again.", 409, "PRIVATE_EMAIL_REVIEW_REQUIRED");
    }
    return { proposalId, expiresAt, owner, reviewHash, sender: box.address };
  }
  return { proposalId, expiresAt, owner };
}

async function confirmPrivateMail(proposalId: string, hash?: string): Promise<Record<string, unknown>> {
  if (!hash) return confirmPrivateGoogleAction(proposalId, "gmail_mailbox");
  const response = await ApiService.ownerPodRequest(`actions/${proposalId}/confirm`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ review_hash: hash }),
  });
  if (!response.ok) throw await readFailure(response);
  const receipt = asRecord(await response.json());
  const result = asRecord(receipt?.result);
  if (!result || receipt?.proposalId !== proposalId || receipt.kind !== "gmail_mailbox") {
    throw new EmailDeliveryError("Check Sent Mail before trying again.", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN");
  }
  return result;
}

async function postJson<T>(
  path: string,
  auth: EmailDeliveryAuth,
  body: Record<string, unknown>,
): Promise<T> {
  if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('This shared email operation');
  const response = await ApiService.apiFetch(path, {
    method: "POST",
    headers: emailHeaders(auth),
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await readFailure(response);
  return (await response.json()) as T;
}

/** A reply is bound to exactly one original email; two bindings is a caller bug. */
function sourceBinding(draft: EmailDraft): Record<string, string> {
  if (draft.sourceWorkflowId && draft.sourceMailRef) {
    throw new EmailDeliveryError("A reply can have only one original email.", 400);
  }
  if (draft.sourceWorkflowId) return { source_workflow_id: draft.sourceWorkflowId };
  if (draft.sourceMailRef) return { source_mail_ref: draft.sourceMailRef };
  return {};
}

const missingPeopleSchema = z.array(z.object({ field: z.enum(["to", "cc", "bcc"]), name: z.string(), question: z.string() }));
function draftFromPayload(payload: unknown): EmailDraftResult {
  const record = asRecord(payload);
  return {
    to: recipientString(record, "to"),
    cc: recipientString(record, "cc"),
    bcc: recipientString(record, "bcc"),
    subject: stringValue(record, "subject"),
    body: stringValue(record, "body"),
    missingDetails: stringList(record, "missing_details", "missingDetails"),
    missingPeople: missingPeopleSchema.safeParse(record?.missing_recipients).data,
  };
}

function privateScheduler(): PodScheduledTasksClient {
  const owner = AuthService.getCurrentUser()?.uid;
  if (!owner) throw new Error("Sign in to connect your private agent.");
  return new PodScheduledTasksClient(owner);
}

function scheduleUnavailable(message?: string | null): EmailDeliveryError {
  return new EmailDeliveryError(
    message || "Scheduled send is not available on your private agent yet. Send now or save a draft instead.",
    422,
    "SCHEDULE_SEND_UNAVAILABLE_ON_PRIVATE_AGENT",
  );
}

/** Only a finished run proves the email went out, even when the owner cancelled during the send. */
function scheduledSendState(task: ScheduledTask): EmailSendStatus["state"] {
  if (task.state === "completed" || task.last_run?.state === "completed") return "sent";
  if (task.last_run?.state === "outcome_uncertain") return "outcome_unknown";
  if (task.state === "cancelled") return "cancelled";
  if (task.state === "running" || task.state === "cancelling") return "sending";
  return task.state === "needs_review" ? "failed" : "prepared";
}

async function privateScheduledSend(client: PodScheduledTasksClient, id: string): Promise<ScheduledTask> {
  const task = (await client.status()).tasks.find((row) => row.id === id && row.capability === MAIL_FOLLOWUP_TEMPLATE);
  if (!task) throw new EmailDeliveryError("That scheduled email is unavailable.", 404, "ACTION_NOT_FOUND");
  return task;
}

const EMAIL_SCHEDULE_REFUSALS: Readonly<Record<string, string>> = {
  SCHEDULE_AUTHORIZATION_HORIZON_REFUSED: "That is further ahead than your private agent is allowed to act. Choose an earlier time.",
  SCHEDULE_LIMIT_REACHED: "You have too many scheduled tasks. Remove one, then try again.",
  SCHEDULE_DRAFT_ALREADY_SCHEDULED: "This email is already scheduled. Cancel the scheduled email first to choose another time.",
  SCHEDULE_DRAFT_ALREADY_SENT: "This email was already sent, so it was not scheduled.",
  SCHEDULE_OUTCOME_UNCERTAIN: "We could not confirm the last send. Check Sent Mail before trying again.",
  SCHEDULE_MAIL_FILES_EXPIRED: "An attachment is no longer available, so nothing was scheduled. Remove it, attach it again and try again.",
  SCHEDULE_MAIL_FILES_NOT_KEPT: "Your files could not be stored until that time, so nothing was scheduled. Try again, or send it now.",
};

/** The agent named its reason and kept nothing. Any other failure may still have been scheduled. */
function scheduleRefusal(cause: unknown): EmailDeliveryError | null {
  if (!(cause instanceof PodScheduleError) || /UNCONFIRMED|FAILED|UNAVAILABLE|CALLER_CHANGED/.test(cause.code)) return null;
  const message = EMAIL_SCHEDULE_REFUSALS[cause.code] ?? scheduledRunBlockMessage(cause.code) ??
    "This email could not be scheduled. Review it and try again.";
  return new EmailDeliveryError(message, 409, cause.code);
}

/** An agent from before files could wait holds them in memory only. */
export const FILES_NEED_NEWER_AGENT = "Your private agent needs an update to schedule an email with files. Remove them, or send it now.";

/** Schedules exactly the email `prepare` returns for review. Nothing is prepared when it cannot be scheduled. */
async function schedulePrepared(input: {
  sendAt: string; recipient: string; subject: string; files?: boolean; prepare: () => Promise<{ proposalId: string; reviewHash?: string }>;
}): Promise<ScheduledEmailSummary> {
  const { recipient, subject } = input;
  const due = Math.floor(Date.parse(input.sendAt) / 1000);
  if (!(due > Date.now() / 1000)) throw new EmailDeliveryError("Choose a time in the future.", 400, "SCHEDULE_TIME_REFUSED");
  if (!areScheduledTasksAvailable()) throw scheduleUnavailable();
  const client = privateScheduler();
  // Only a read so far. The scheduler names its reason by a code, which is never shown as it is.
  const status = await client.status().catch((cause: unknown) => {
    throw new EmailDeliveryError(sendFailure(cause), 409, cause instanceof Error ? cause.message : null);
  });
  if (!status.available || !status.mail_send_later) throw scheduleUnavailable(scheduledRunBlockMessage(status.code));
  if (input.files && !status.mail_send_later_files) throw scheduleUnavailable(FILES_NEED_NEWER_AGENT);
  const prepared = await input.prepare();
  const terms = {
    proposal: prepared.proposalId, reviewHash: prepared.reviewHash, due,
    title: Array.from(`Email to ${recipient}: ${subject || "(no subject)"}`).slice(0, 80).join("").trim(),
  };
  let task: ScheduledTask;
  try {
    task = await client.sendMailLater(terms);
  } catch (cause) {
    const refused = scheduleRefusal(cause);
    if (refused) throw refused;
    // The answer was lost. The same request returns the schedule it already made, never a second one.
    // A refusal now may only mean the first request got through, so it proves nothing.
    task = await client.sendMailLater(terms).catch(() => {
      throw new EmailDeliveryError(
        "We could not confirm that this was scheduled. Check Scheduled tasks before trying again.",
        502, "SCHEDULE_SEND_UNCONFIRMED",
      );
    });
  }
  return {
    actionId: task.id, state: "scheduled", sendAt: new Date(task.next_run_at * 1000).toISOString(),
    sendAtDisplay: formatLocalScheduleDateTime(task.next_run_at), recipientDisplay: recipient,
    subject, created: true,
  };
}

export type MailboxUndo = { proposalId: string; expiresAt: string; count: number; action?: "trash" };

export class EmailDeliveryService {
  /** A Mail reply, which its own service prepares, sent later the same way as any other email. */
  static readonly schedulePrepared = schedulePrepared;

  /** Reconcile the same reviewed attempt after a lost response; this never sends. */
  static async sendStatus(input: EmailDeliveryAuth & { actionId: string }): Promise<EmailSendStatus> {
    if (await ownerUsesPrivateConnectorCustody()) {
      if (isScheduledTaskId(input.actionId)) {
        const task = await privateScheduledSend(privateScheduler(), input.actionId);
        return { actionId: input.actionId, state: scheduledSendState(task) };
      }
      if (/^[0-9a-f-]{36}$/.test(input.actionId)) {
        // An ID this app made for a schedule. The private agent never learned it, so it cannot say no.
        throw new EmailDeliveryError("We could not confirm that this email was scheduled.", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN");
      }
      if (!/^gmod_[A-Za-z0-9_-]{16,64}$/.test(input.actionId)) {
        throw new EmailDeliveryError("That mail review is unavailable.", 404, "ACTION_NOT_FOUND");
      }
      const response = await ApiService.ownerPodRequest(`actions/${encodeURIComponent(input.actionId)}/status`, { method: "GET" });
      if (!response.ok) throw await readFailure(response);
      const record = asRecord(await response.json().catch(() => null));
      const state = stringValue(record, "state");
      if (stringValue(record, "proposalId") !== input.actionId || record?.kind !== "gmail_mailbox" ||
          !["prepared", "sent", "expired", "outcome_unknown", "scheduled"].includes(state)) {
        throw new EmailDeliveryError("We could not confirm delivery. Check Sent Mail before trying again.", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN");
      }
      return { actionId: input.actionId, state: state as EmailSendStatus["state"] };
    }
    if (!/^[A-Za-z0-9-]{1,128}$/.test(input.actionId)) {
      throw new EmailDeliveryError("That mail review is unavailable.", 404, "ACTION_NOT_FOUND");
    }
    const response = await ApiService.apiFetch(
      `/api/one/email/send/status/${encodeURIComponent(input.actionId)}`,
      { method: "POST", headers: emailHeaders(input) },
    );
    if (!response.ok) throw await readFailure(response);
    const record = asRecord(await response.json().catch(() => null));
    const state = stringValue(record, "state");
    if (stringValue(record, "action_id") !== input.actionId || ![
      "prepared", "sending", "sent", "failed", "outcome_unknown", "expired", "cancelled", "scheduled",
    ].includes(state)) {
      throw new EmailDeliveryError(
        "We could not confirm delivery. Check Sent Mail before trying again.",
        502,
        "EMAIL_ACTION_OUTCOME_UNKNOWN",
      );
    }
    return { actionId: stringValue(record, "stored_action_id") || input.actionId, state: state as EmailSendStatus["state"] };
  }

  static async saveGmailDraft(input: EmailDeliveryAuth & {
    draft: EmailDraft;
    idempotencyKey?: string;
  }): Promise<void> {
    input = outgoing(input);
    if (await ownerUsesPrivateConnectorCustody()) {
      const prepared = await preparePrivateEmail(input.draft, 'save_draft');
      const result = await confirmPrivateMail(prepared.proposalId, prepared.reviewHash);
      if (result.status !== 'saved' || result.action !== 'save_draft' || typeof result.draft_id !== 'string') throw new EmailDeliveryError('Check Gmail Drafts before trying again.', 502);
      return;
    }
    if (input.draft.driveFileId) {
      throw new EmailDeliveryError("Gmail draft attachments are not available yet.", 400);
    }
    const idempotencyKey =
      input.idempotencyKey ||
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `draft-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);
    const prepared = await EmailDeliveryService.prepare({
      firebaseIdToken: input.firebaseIdToken,
      vaultOwnerToken: input.vaultOwnerToken,
      draft: input.draft,
      idempotencyKey,
      intent: "save_draft",
    });
    const payload = await postJson<unknown>("/api/one/email/draft/save", input, {
      action_id: prepared.actionId,
      ...(prepared.senderToken ? { sender_token: prepared.senderToken } : {}),
      to: input.draft.to,
      cc: input.draft.cc,
      bcc: input.draft.bcc,
      subject: input.draft.subject,
      body: input.draft.body,
      html_body: input.draft.htmlBody,
      ...sourceBinding(input.draft),
    });
    const record = asRecord(payload);
    const draftId = stringValue(record, "draft_id");
    if (record?.status !== "saved" || !draftId) {
      throw new EmailDeliveryError(
        "Gmail may have saved this draft. Check Gmail Drafts before trying again.", 502,
      );
    }
  }

  static async revealEphemeralCode(
    input: EmailDeliveryAuth & { revealRef: string },
  ): Promise<RevealedEphemeralCode> {
    // The code was held back by whichever runtime read the mail, and lives only in
    // that runtime's memory: a private agent answers for its own codes.
    let payload: unknown;
    if (await ownerUsesPrivateConnectorCustody()) {
      const response = await ApiService.ownerPodRequest("gmail/reveal-ephemeral", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reveal_ref: input.revealRef }),
        cache: "no-store",
      });
      if (!response.ok) throw await readFailure(response);
      payload = await response.json();
    } else {
      payload = await postJson<unknown>("/api/one/email/reveal-ephemeral", input, {
        reveal_ref: input.revealRef,
      });
    }
    const record = asRecord(payload);
    const codes = stringList(record, "codes");
    if (!record || !codes.length) {
      throw new EmailDeliveryError(
        safeErrorMessage("EPHEMERAL_CODE_UNAVAILABLE", 404),
        404,
        "EPHEMERAL_CODE_UNAVAILABLE",
      );
    }
    return {
      kind: record.kind === "credentials" ? "credentials" : "otp",
      codes,
      sender: stringValue(record, "sender"),
      subject: stringValue(record, "subject"),
      receivedAt: stringValue(record, "received_at") || null,
      autoClearSeconds:
        typeof record.auto_clear_seconds === "number" && Number.isFinite(record.auto_clear_seconds)
          ? record.auto_clear_seconds
          : 60,
    };
  }

  static async scheduleSend(
    input: EmailDeliveryAuth & {
      /** Made by the caller, so a lost answer can be looked up and one attempt is stored once. */
      actionId?: string;
      draft: EmailDraft;
      sendAt: string;
      timezone?: string;
      recipientDisplay?: string;
    },
  ): Promise<ScheduledEmailSummary> {
    input = outgoing(input);
    if (await ownerUsesPrivateConnectorCustody()) return schedulePrepared({
      sendAt: input.sendAt, recipient: input.recipientDisplay || input.draft.to, subject: input.draft.subject,
      prepare: () => preparePrivateEmail(input.draft, "send_email"),
    });
    const payload = await postJson<unknown>("/api/one/email/schedule", input, {
      to: input.draft.to,
      cc: input.draft.cc,
      bcc: input.draft.bcc,
      subject: input.draft.subject,
      body: input.draft.body,
      html_body: input.draft.htmlBody,
      send_at: input.sendAt,
      ...(input.actionId ? { action_id: input.actionId } : {}),
      ...(input.timezone ? { timezone: input.timezone } : {}),
      ...(input.recipientDisplay ? { recipient_display: input.recipientDisplay } : {}),
      ...sourceBinding(input.draft),
    });
    const record = asRecord(payload);
    const actionId = stringValue(record, "action_id");
    if (!record || !actionId) {
      throw new EmailDeliveryError("Could not confirm scheduled email. Try again.", 502);
    }
    return {
      actionId,
      state: stringValue(record, "state") || "scheduled",
      sendAt: stringValue(record, "send_at") || input.sendAt,
      sendAtDisplay: stringValue(record, "send_at_display") || undefined,
      recipientDisplay: stringValue(record, "recipient_display") || input.draft.to,
      subject: stringValue(record, "subject") || input.draft.subject,
      created: record.created === true,
    };
  }

  static async listScheduledSends(
    input: EmailDeliveryAuth & { limit?: number },
  ): Promise<ScheduledEmailSummary[]> {
    const limit = Math.max(1, Math.min(input.limit ?? 10, 25));
    if (await ownerUsesPrivateConnectorCustody()) {
      if (!areScheduledTasksAvailable()) return [];
      return (await privateScheduler().status()).tasks
        .filter((task) => task.capability === MAIL_FOLLOWUP_TEMPLATE &&
          ["prepared", "sending"].includes(scheduledSendState(task)))
        .sort((a, b) => a.next_run_at - b.next_run_at)
        .slice(0, limit)
        // The agent lists a title, never the recipient or the text it holds.
        .map((task) => ({
          actionId: task.id, state: "scheduled", sendAt: new Date(task.next_run_at * 1000).toISOString(),
          recipientDisplay: "", subject: task.title,
        }));
    }
    const response = await ApiService.apiFetch(`/api/one/email/scheduled?limit=${limit}`, {
      method: "GET",
      headers: emailHeaders(input),
    });
    if (!response.ok) throw await readFailure(response);
    const payload = asRecord(await response.json().catch(() => null));
    const rawItems = Array.isArray(payload?.items) ? payload.items : [];
    return rawItems
      .map((entry) => {
        const row = asRecord(entry);
        const actionId = stringValue(row, "action_id");
        if (!row || !actionId) return null;
        return {
          actionId,
          state: "scheduled",
          sendAt: stringValue(row, "send_at"),
          recipientDisplay: stringValue(row, "recipient_display"),
          subject: stringValue(row, "subject"),
        };
      })
      .filter((item): item is ScheduledEmailSummary => item !== null);
  }

  static async cancelScheduledSend(
    input: EmailDeliveryAuth & { actionId: string },
  ): Promise<CancelledScheduledEmail> {
    if (await ownerUsesPrivateConnectorCustody()) {
      const client = privateScheduler();
      let task = await privateScheduledSend(client, input.actionId);
      if (!["cancelled", "completed", "cancelling"].includes(task.state)) task = await client.control(task, "cancel");
      const state = scheduledSendState(task);
      if (state === "sending" || state === "outcome_unknown") {
        throw new EmailDeliveryError(
          "This email may already be on its way. Check Sent Mail.", 409, "SCHEDULE_SEND_STARTED",
        );
      }
      return { actionId: task.id, cancelled: state === "cancelled", state, sentAt: null };
    }
    if (!/^[A-Za-z0-9-]{1,128}$/.test(input.actionId)) {
      throw new EmailDeliveryError("That scheduled email is unavailable.", 404, "ACTION_NOT_FOUND");
    }
    const payload = await postJson<unknown>(
      `/api/one/email/scheduled/${encodeURIComponent(input.actionId)}/cancel`,
      input,
      {},
    );
    const record = asRecord(payload);
    return {
      actionId: stringValue(record, "action_id") || input.actionId,
      cancelled: record?.cancelled === true,
      state: stringValue(record, "state") || null,
      sentAt: stringValue(record, "sent_at") || null,
    };
  }
  /** Review and apply one sealed Overview message through the owner's mailbox ledger. */
  static async trashOverviewMessage(input: {
    userId: string;
    account: string;
    connection: string;
    source: string;
    isCurrent: () => boolean;
  }): Promise<void> {
    const message = { account: input.account, connection: input.connection, source: input.source };
    const response = await ApiService.ownerPodRequest('actions/gmail/proposals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'trash', draft: {}, message }),
    }, false, undefined, input.userId, input.isCurrent);
    if (!response.ok) throw await readFailure(response);
    const value = asRecord(await response.json());
    const preview = asRecord(value?.preview);
    const proposal = stringValue(value, 'proposal_id');
    if (!input.isCurrent()) throw new DOMException("The Mail account changed.", "AbortError");
    if (value?.status !== "confirmation_required" || value.action !== "trash" ||
        !/^gmod_[A-Za-z0-9_-]{16,64}$/.test(proposal) ||
        !(Date.parse(stringValue(value, 'expires_at')) > Date.now()) ||
        !preview || !Object.entries(message).every(([field, fieldValue]) => preview[field] === fieldValue)) {
      throw new EmailDeliveryError("The message changed. Open Mail and review it again.", 409);
    }
    try {
      const confirmation = await ApiService.ownerPodRequest(
        `actions/${proposal}/confirm`,
        { method: "POST" },
        false,
        undefined,
        input.userId,
        input.isCurrent,
      );
      if (confirmation.ok) {
        const receipt = asRecord(await confirmation.json());
        const result = asRecord(receipt?.result);
        if (receipt?.proposalId === proposal && receipt.kind === "gmail_mailbox" &&
            result?.status === "executed" && result.action === "trash" && result.count === 1) return;
      }
    } catch {
      // The provider might have accepted the write before the response was lost.
    }
    throw new EmailDeliveryError(safeErrorMessage("GMAIL_MAILBOX_OUTCOME_UNKNOWN", 502), 502, "GMAIL_MAILBOX_OUTCOME_UNKNOWN");
  }

  /** Apply the exact reviewed mailbox change; the server holds its messages and labels. */
  static async executeMailboxProposal(
    input: EmailDeliveryAuth & { proposalId: string },
    /** Asked in the step that sends. False means Gmail is never asked. */
    isCurrent?: () => boolean,
  ): Promise<{ action: string; count: number; undo?: MailboxUndo }> {
    let payload: Record<string, unknown> | null;
    let sent = false;
    const onDispatch = () => { sent = true; };
    try {
      if (await ownerUsesPrivateConnectorCustody()) {
        payload = await confirmPrivateGoogleAction(
          input.proposalId, 'gmail_mailbox', undefined, undefined, isCurrent, onDispatch,
        );
      } else {
        if (isCurrent?.() === false) throw mailboxChangeNotSent();
        onDispatch();
        payload = asRecord(await postJson<unknown>("/api/one/email/mailbox/execute", input, {
          proposal_id: input.proposalId,
        }));
      }
    } catch (error) {
      if (error instanceof EmailDeliveryError && error.code) throw error;
      if (!sent) throw mailboxChangeNotSent();
      throw new EmailDeliveryError(
        safeErrorMessage("GMAIL_MAILBOX_OUTCOME_UNKNOWN", 502),
        502,
        "GMAIL_MAILBOX_OUTCOME_UNKNOWN",
      );
    }
    const count = payload?.count;
    const total = payload?.total;
    if (payload?.status === "partially_executed" || payload?.status === "outcome_unknown") {
      const confirmed = typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : 0;
      const reviewed = typeof total === "number" && Number.isInteger(total) && total >= confirmed
        ? total : null;
      const progress = reviewed !== null && confirmed > 0
        ? `Gmail confirmed ${confirmed} of ${reviewed} changes. `
        : "";
      throw new EmailDeliveryError(
        `${progress}The remaining result is uncertain. Check Gmail before making this change again.`,
        409,
        "GMAIL_MAILBOX_OUTCOME_UNKNOWN",
      );
    }
    if (payload?.status !== "executed" || typeof count !== "number" || !Number.isInteger(count) || count < 0 || !stringValue(payload, "action")) {
      throw new EmailDeliveryError(
        safeErrorMessage("GMAIL_MAILBOX_OUTCOME_UNKNOWN", 502), 502, "GMAIL_MAILBOX_OUTCOME_UNKNOWN",
      );
    }
    const action = stringValue(payload, "action");
    const undo = asRecord(payload.undo);
    if ((action === "archive" || action === "trash") && count > 0 && count <= 25 && undo &&
        typeof undo.proposal_id === "string" && /^gmod_[A-Za-z0-9_-]{8,128}$/.test(undo.proposal_id) &&
        undo.proposal_id !== input.proposalId && typeof undo.expires_at === "string" &&
        Date.parse(undo.expires_at) > Date.now()) {
      // Emails that were already in Trash stay there, so Undo can cover fewer than were changed.
      const restores = Number.isInteger(undo.count) ? undo.count as number : count;
      if (restores > 0 && restores <= count) {
        return { action, count, undo: {
          proposalId: undo.proposal_id, expiresAt: undo.expires_at, count: restores,
          ...(action === "trash" ? { action } : {}),
        } };
      }
    }
    return { action, count };
  }
  static async draft(input: EmailDeliveryAuth & {
    instruction: string;
    /** The Mail window: a body without Markdown, signed with this name when it is a real one. */
    plain?: { signer?: string };
    signal?: AbortSignal;
  }): Promise<EmailDraftResult> {
    if (await ownerUsesPrivateConnectorCustody()) {
      const ask = (extra: object) => ApiService.ownerPodRequest("gmail/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: input.instruction, ...extra }),
        cache: "no-store",
        ...(input.signal ? { signal: input.signal } : {}),
      });
      let response = await ask(input.plain ? { plain: true, ...input.plain } : {});
      // An agent that is not updated yet refuses the fields before it writes anything.
      if (response.status === 422 && input.plain) response = await ask({});
      if (!response.ok) throw await readFailure(response);
      return draftFromPayload(await response.json());
    }
    const payload = await postJson<unknown>("/api/one/email/draft", input, {
      instruction: input.instruction,
    });
    return draftFromPayload(payload);
  }

  static async prepare(input: EmailDeliveryAuth & {
    draft: EmailDraft;
    idempotencyKey: string;
    /** A retry must stay bound to the same reviewed action, even on an older Pod. */
    requireDraftKey?: boolean;
    intent?: "send" | "save_draft";
    draftRef?: string;
    revision?: number;
  }): Promise<PreparedEmailSend> {
    input = outgoing(input);
    if (await ownerUsesPrivateConnectorCustody()) {
      const prepared = await preparePrivateEmail(input.draft, input.intent === "save_draft" ? "save_draft" : "send_email", input.requireDraftKey);
      for (const [id, held] of privateSends) if (held.expiresAt <= Date.now() || held.owner !== prepared.owner) privateSends.delete(id);
      privateSends.set(prepared.proposalId, { owner: prepared.owner, draftHash: await reviewedDraftHash(input.draft), expiresAt: Date.parse(prepared.expiresAt), reviewHash: prepared.reviewHash });
      return { actionId: prepared.proposalId, expiresAt: prepared.expiresAt, ...(prepared.sender ? { senderLabel: prepared.sender } : {}), driveAttachment: null, attachmentToken: null };
    }
    if (input.draft.senderMailbox) throw new PrivateGoogleUnsupportedError("This mailbox requires private delivery");
    const payload = await postJson<unknown>("/api/one/email/prepare", input, {
      to: input.draft.to,
      cc: input.draft.cc,
      bcc: input.draft.bcc,
      subject: input.draft.subject,
      body: input.draft.body,
      html_body: input.draft.htmlBody,
      idempotency_key: input.idempotencyKey,
      ...(input.intent && input.intent !== "send" ? { intent: input.intent } : {}),
      ...(input.draftRef ? { draft_ref: input.draftRef, revision: input.revision } : {}),
      ...(input.draft.driveFileId
        ? { drive_attachment: { file_id: input.draft.driveFileId } }
        : {}),
      ...sourceBinding(input.draft),
    });
    const record = asRecord(payload);
    const attachment = asRecord(record?.drive_attachment);
    return {
      actionId: stringValue(record, "action_id", "actionId"),
      expiresAt: stringValue(record, "expires_at", "expiresAt") || null,
      senderToken: stringValue(record, "sender_token") || null,
      senderLabel: stringValue(record, "sender_label") || null,
      driveAttachment: attachment
        ? {
            filename: stringValue(attachment, "filename"),
            mimeType: stringValue(attachment, "mime_type"),
            size: typeof attachment.size === "number" ? attachment.size : 0,
            sourceAccountLabel: stringValue(attachment, "source_account_label"),
          }
        : null,
      attachmentToken: stringValue(record, "attachment_token") || null,
    };
  }

  static async send(input: EmailDeliveryAuth & {
    actionId: string;
    draft: EmailDraft;
    attachmentToken?: string | null;
    senderToken?: string | null;
    draftRef?: string;
    revision?: number;
  }): Promise<SentEmailResult> {
    input = outgoing(input);
    if (await ownerUsesPrivateConnectorCustody()) {
      const held = privateSends.get(input.actionId);
      if (!held || held.owner !== AuthService.getCurrentUser()?.uid || held.expiresAt <= Date.now() || input.attachmentToken || held.draftHash !== await reviewedDraftHash(input.draft)) throw new EmailDeliveryError('This message needs a new review before sending.', 409, 'PRIVATE_EMAIL_REVIEW_REQUIRED');
      privateSends.delete(input.actionId);
      const result = await confirmPrivateMail(input.actionId, held.reviewHash);
      if (result.status !== 'sent' || result.action !== 'send_email' || typeof result.message_id !== 'string') throw new EmailDeliveryError('Check Sent Mail before trying again.', 502, 'EMAIL_ACTION_OUTCOME_UNKNOWN');
      return { actionId: input.actionId, messageId: result.message_id, threadId: null, outcomeUnknown: false };
    }
    if (input.draft.senderMailbox) throw new PrivateGoogleUnsupportedError("This mailbox requires private delivery");
    const payload = await postJson<unknown>("/api/one/email/send", input, {
      action_id: input.actionId,
      ...(input.senderToken ? { sender_token: input.senderToken } : {}),
      ...(input.draftRef ? { draft_ref: input.draftRef, revision: input.revision } : {}),
      to: input.draft.to,
      cc: input.draft.cc,
      bcc: input.draft.bcc,
      subject: input.draft.subject,
      body: input.draft.body,
      html_body: input.draft.htmlBody,
      ...(input.attachmentToken
        ? { attachment_token: input.attachmentToken }
        : {}),
      ...sourceBinding(input.draft),
    });
    const record = asRecord(payload);
    const actionId = stringValue(record, "action_id", "actionId");
    const state = stringValue(record, "state");
    const outcomeUnknown = record?.outcome_unknown === true || record?.outcomeUnknown === true;
    if (actionId !== input.actionId || (state !== "sent" && state !== "outcome_unknown") ||
        (state === "sent" && outcomeUnknown)) {
      throw new EmailDeliveryError(
        "We could not confirm delivery. Check Sent Mail before trying again.",
        502,
        "EMAIL_ACTION_OUTCOME_UNKNOWN",
      );
    }
    return {
      actionId,
      messageId: stringValue(record, "message_id", "messageId") || null,
      threadId: stringValue(record, "thread_id", "threadId") || null,
      outcomeUnknown: state === "outcome_unknown",
    };
  }
}
