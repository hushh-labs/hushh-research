import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { mailboxSchema } from "@/lib/mail/mail-followup-model";
import { EmailDeliveryError, EmailDeliveryService, type EmailDraft } from "@/lib/services/email-delivery-service";
import { privateGoogleAccounts } from "@/lib/services/private-google-connections";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import { civilDate, compactRange, dayLabel, organizerFirstName, type InvitationOpening } from "./calendar-invitation-model";
import { dayBounds } from "./calendar-schedule-model";
import { upperMeridiem, zoneAbbreviation } from "./calendar-insights-library-model";
import { ownerFirstName, type MailDraft, type ReplyContext } from "./calendar-invitation-replies";

export type MailContext = ReplyContext & { userId: string; getVaultOwnerToken?: () => string | null };
export type Sender = { address: string; mailbox?: EmailDraft["senderMailbox"] };
export type MailProblem = { action: "connect" | "reconnect" | "retry" | "stop"; message: string };
export type Proposal = {
  draft: MailDraft;
  opening: InvitationOpening;
  owner: string;
  sender?: Sender;
  problem?: MailProblem;
};

const addressOf = (value?: string | null) => value?.trim().toLowerCase() ?? "";
const connect = (address: string): MailProblem => ({ action: "connect", message: `Connect Mail to send from ${address}.` });
const reconnect: MailProblem = { action: "reconnect", message: "Reconnect Mail to allow sending." };
const unknown: MailProblem = { action: "stop", message: "Delivery is unconfirmed. Check Sent Mail before trying again." };
const changed: MailProblem = { action: "stop", message: "Your account changed. Open the invitation again." };
const retry: MailProblem = { action: "retry", message: "Mail couldn’t be checked. Try again." };

/** "Sun 3 Jan, 11:00–11:30 PM IST", as an email says it. */
export function timeWords(start: number, end: number, zone: string) {
  return `${dayLabel(start, zone)}, ${upperMeridiem(compactRange({ start, end }, zone))} ${zoneAbbreviation(zone, start)}`;
}

export function proposalBody(person: string, opening: InvitationOpening, zone: string, ownerName?: string | null) {
  const start = Date.parse(opening.start_at), end = Date.parse(opening.end_at);
  const day = dayBounds(civilDate(start, zone), zone);
  const when = start === day.start && end === day.end ? `${dayLabel(start, zone)} (all day)` : timeWords(start, end, zone);
  const first = ownerFirstName(person), owner = ownerFirstName(ownerName);
  return [first ? `Hi ${first},` : "Hello,", `Could we meet on ${when} instead?`, owner && `Best regards,\n${owner}`].filter(Boolean).join("\n\n");
}

/** The calendar address selects the mailbox. The default mailbox may belong to a different account. */
async function senderFor(ctx: MailContext, address: string): Promise<Sender | MailProblem> {
  if (ctx.custody === "shared") {
    const status = await GmailReceiptsService.getStatus({ userId: ctx.userId, idToken: await ctx.getIdToken(), force: true });
    if (status.needs_reauth || status.revoked || status.connection_state === "needs_reauth") return reconnect;
    if (status.status === "error" || status.connection_state === "error" || status.private_agent_required) return retry;
    if (!status.connected || addressOf(status.google_email) !== address) return connect(address);
    if (!status.send_permission_granted) return reconnect;
    return { address };
  }
  const accounts = await privateGoogleAccounts("gmail");
  const matching = accounts.find(row => addressOf(row.email) === address);
  if (matching) {
    if (!matching.credentialId || matching.status !== "connected" || !matching.capabilities.manage) return reconnect;
    return { address, mailbox: { account: matching.accountId, connection: matching.credentialId, address } };
  }
  // Older grants may only expose an address through the account-specific mailbox read.
  for (const row of accounts) {
    if (row.email || !row.credentialId || row.status !== "connected" || !row.capabilities.manage) continue;
    const { MailFollowupsService } = await import("@/lib/services/mail-followups-service");
    const box = await MailFollowupsService.account(row.accountId, row.credentialId, new AbortController().signal);
    if (box.account !== row.accountId || box.connection !== row.credentialId) return changed;
    if (addressOf(box.address) === address) return { address, mailbox: { account: box.account, connection: box.connection, address } };
  }
  return accounts.some(row => !row.email && (row.status === "needs_reauth" || !row.credentialId)) ? reconnect : connect(address);
}

function mailProblem(error: unknown, confirming = false): MailProblem {
  if (error instanceof EmailDeliveryError) {
    if (error.needsGmailConnect) return { action: "connect", message: "Connect Mail to send this email." };
    if (error.needsGmailReconnect || error.needsGmailSendingEnabled || error.code === "GMAIL_MODIFY_PERMISSION_REQUIRED") return reconnect;
    if (error.code === "EMAIL_ACTION_OUTCOME_UNKNOWN") return unknown;
    if (error.code === "IDEMPOTENCY_PAYLOAD_MISMATCH" || error.code === "ACTION_NOT_SENDABLE") {
      return { action: "stop", message: "This email can’t be sent again. Check Sent Mail first." };
    }
    if (error.code === "EMAIL_ACTION_ALREADY_USED") return { action: "stop", message: "This email was already submitted. Check Sent Mail." };
    if (error.code === "GMAIL_MAILBOX_CONNECTION_CHANGED") return changed;
    if (error.status === 429) return { action: "retry", message: "Mail is busy. Try again in a minute." };
  }
  return confirming ? unknown : retry;
}

export async function reviewProposal(ctx: MailContext, opening: InvitationOpening): Promise<Proposal> {
  const recipient = addressOf(ctx.event.organizer?.email);
  const address = addressOf(ctx.expectedAccountEmail);
  const draft = {
    subject: Array.from(`Propose new time: ${ctx.event.title.trim() || "Meeting"}`).slice(0, 256).join("").trim(), recipient,
    body: proposalBody(organizerFirstName(ctx.event.organizer), opening, ctx.zone, ctx.ownerName),
    senderLabel: null,
  };
  const base = { draft, opening, owner: ctx.userId };
  const found = await organizerMail(ctx);
  return "problem" in found ? { ...base, problem: found.problem } : { ...base, sender: found.sender, draft: { ...draft, senderLabel: found.sender.address } };
}

export type OrganizerMail = { sender: Sender } | { problem: MailProblem };
/** The mailbox an email to the organizer leaves from, or why none can. It sends nothing. */
export async function organizerMail(ctx: MailContext): Promise<OrganizerMail> {
  const address = addressOf(ctx.expectedAccountEmail);
  if (![ctx.event.organizer?.email, address].every(value => mailboxSchema.shape.address.safeParse(addressOf(value)).success)) {
    return { problem: { action: "stop", message: "Check the sender and organizer addresses on this invitation." } };
  }
  try {
    const sender = await senderFor(ctx, address);
    return "action" in sender ? { problem: sender } : { sender };
  } catch (error) { return { problem: mailProblem(error) }; }
}

/** An email Mail has accepted and locked. Nothing leaves until `send`. */
export type PreparedMail = { send: () => Promise<MailProblem | null> };
/**
 * Locks the exact email, which proves Mail can send it. `key` names what the email is for: the same key
 * is the same email, so a repeated tap or a lost answer can never send a second copy.
 */
export async function prepareOrganizerMail(ctx: MailContext, sender: Sender, email: { subject: string; body: string }, purpose: "offer" | "answer", key: unknown[]): Promise<MailProblem | PreparedMail> {
  const recipient = addressOf(ctx.event.organizer?.email), body = email.body.trim();
  if (sender.address !== addressOf(ctx.expectedAccountEmail) || !ctx.event.id || !recipient || !body) return changed;
  const session = snapshotValidatedAuthSessionOwner();
  const current = () => (!session || (session.userId === ctx.userId && isValidatedAuthSessionOwnerCurrent(session))) && ctx.isEffectCurrent?.() !== false;
  try {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([ctx.userId, sender.address, recipient, ctx.event.calendar_id, ctx.event.id, ...key])));
    const hash = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
    const auth = { firebaseIdToken: await ctx.getIdToken(), vaultOwnerToken: ctx.getVaultOwnerToken?.() ?? "" };
    if (!sender.mailbox && !auth.vaultOwnerToken) return { action: "retry", message: "Unlock your vault to send this email." };
    const draft: EmailDraft = {
      to: recipient, cc: "", bcc: "", subject: email.subject, body,
      ...(sender.mailbox ? { senderMailbox: sender.mailbox, proposalId: `gmod_${hash.slice(0, 40)}` } : {}),
    };
    if (!current()) return changed;
    const prepared = await EmailDeliveryService.prepare({ ...auth, draft, idempotencyKey: `calendar-${purpose}-${hash.slice(0, 48)}`, requireDraftKey: true });
    if (!current() || !prepared.actionId || addressOf(prepared.senderLabel) !== sender.address || (!sender.mailbox && !prepared.senderToken)) return changed;
    return {
      send: async () => {
        try {
          const result = await EmailDeliveryService.send({ ...auth, draft, actionId: prepared.actionId, senderToken: prepared.senderToken });
          return result.outcomeUnknown || result.actionId !== prepared.actionId ? unknown : null;
        } catch (error) { return mailProblem(error, true); }
      },
    };
  } catch (error) { return mailProblem(error); }
}

/** Called only on the Send proposal tap. The Gmail review locks the envelope and the exact edited body.
 * The key stays the same across retries, edits, and changes of default mailbox. No Calendar writes. */
export async function sendProposal(ctx: MailContext, proposal: Proposal, body: string): Promise<MailProblem | null> {
  const { sender, draft, opening } = proposal;
  if (!sender || proposal.problem || proposal.owner !== ctx.userId || draft.recipient !== addressOf(ctx.event.organizer?.email)) return changed;
  const start = Date.parse(opening.start_at), end = Date.parse(opening.end_at);
  if (!(start > Date.now() && end > start)) return { action: "stop", message: "Choose a future time for your proposal." };
  const prepared = await prepareOrganizerMail(ctx, sender, { subject: draft.subject, body }, "offer", [start, end]);
  return "action" in prepared ? prepared : prepared.send();
}
