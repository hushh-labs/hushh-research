import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { mailboxSchema } from "@/lib/mail/mail-followup-model";
import { EmailDeliveryError, EmailDeliveryService, type EmailDraft } from "@/lib/services/email-delivery-service";
import { privateGoogleAccounts } from "@/lib/services/private-google-connections";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import { civilDate, compactRange, dayLabel, organizerFirstName, type InvitationOpening } from "./calendar-invitation-model";
import { dayBounds } from "./calendar-schedule-model";
import { upperMeridiem, zoneAbbreviation } from "./calendar-insights-library-model";
import { ownerFirstName, type MailDraft, type ReplyContext } from "./calendar-invitation-replies";

type Context = ReplyContext & { userId: string; getVaultOwnerToken?: () => string | null };
type Sender = { address: string; mailbox?: EmailDraft["senderMailbox"] };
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

export function proposalBody(person: string, opening: InvitationOpening, zone: string, ownerName?: string | null) {
  const start = Date.parse(opening.start_at), end = Date.parse(opening.end_at);
  const day = dayBounds(civilDate(start, zone), zone);
  const date = dayLabel(start, zone);
  const when = start === day.start && end === day.end
    ? `${date} (all day)`
    : `${date}, ${upperMeridiem(compactRange({ start, end }, zone))} ${zoneAbbreviation(zone, start)}`;
  const first = ownerFirstName(person), owner = ownerFirstName(ownerName);
  return [first ? `Hi ${first},` : "Hello,", `Could we meet on ${when} instead?`, owner && `Best regards,\n${owner}`].filter(Boolean).join("\n\n");
}

/** The calendar address selects the mailbox. The default mailbox may belong to a different account. */
async function senderFor(ctx: Context, address: string): Promise<Sender | MailProblem> {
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
    if (error.needsGmailConnect) return { action: "connect", message: "Connect Mail to send your proposal." };
    if (error.needsGmailReconnect || error.needsGmailSendingEnabled || error.code === "GMAIL_MODIFY_PERMISSION_REQUIRED") return reconnect;
    if (error.code === "EMAIL_ACTION_OUTCOME_UNKNOWN") return unknown;
    if (error.code === "IDEMPOTENCY_PAYLOAD_MISMATCH" || error.code === "ACTION_NOT_SENDABLE") {
      return { action: "stop", message: "This proposal can’t be resent. Check Sent Mail before choosing another time." };
    }
    if (error.code === "EMAIL_ACTION_ALREADY_USED") return { action: "stop", message: "This proposal was already submitted. Check Sent Mail." };
    if (error.code === "GMAIL_MAILBOX_CONNECTION_CHANGED") return changed;
    if (error.status === 429) return { action: "retry", message: "Mail is busy. Try again in a minute." };
  }
  return confirming ? unknown : retry;
}

export async function reviewProposal(ctx: Context, opening: InvitationOpening): Promise<Proposal> {
  const recipient = addressOf(ctx.event.organizer?.email);
  const address = addressOf(ctx.expectedAccountEmail);
  const draft = {
    subject: Array.from(`Propose new time: ${ctx.event.title.trim() || "Meeting"}`).slice(0, 256).join("").trim(), recipient,
    body: proposalBody(organizerFirstName(ctx.event.organizer), opening, ctx.zone, ctx.ownerName),
    senderLabel: null,
  };
  const base = { draft, opening, owner: ctx.userId };
  if (!mailboxSchema.shape.address.safeParse(recipient).success || !mailboxSchema.shape.address.safeParse(address).success) {
    return { ...base, problem: { action: "stop", message: "Check the sender and organizer addresses on this invitation." } };
  }
  try {
    const sender = await senderFor(ctx, address);
    if ("action" in sender) return { ...base, problem: sender };
    return { ...base, sender, draft: { ...draft, senderLabel: sender.address } };
  } catch (error) { return { ...base, problem: mailProblem(error) }; }
}

/** Called only on the Send proposal tap. The Gmail review locks the envelope and the exact edited body.
 * The key stays the same across retries, edits, and changes of default mailbox. No Calendar writes. */
export async function sendProposal(ctx: Context, proposal: Proposal, body: string): Promise<MailProblem | null> {
  const { sender, draft, opening } = proposal;
  if (!sender || proposal.problem || proposal.owner !== ctx.userId || sender.address !== addressOf(ctx.expectedAccountEmail)
      || !ctx.event.id || draft.recipient !== addressOf(ctx.event.organizer?.email) || !body.trim()) return changed;
  const start = Date.parse(opening.start_at), end = Date.parse(opening.end_at);
  if (!(start > Date.now() && end > start)) return { action: "stop", message: "Choose a future time for your proposal." };
  const session = snapshotValidatedAuthSessionOwner();
  const current = () => (!session || (session.userId === ctx.userId && isValidatedAuthSessionOwnerCurrent(session))) && ctx.isEffectCurrent?.() !== false;
  let confirming = false;
  try {
    const key = JSON.stringify([ctx.userId, sender.address, draft.recipient, ctx.event.calendar_id, ctx.event.id, start, end]);
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const hash = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
    const auth = { firebaseIdToken: await ctx.getIdToken(), vaultOwnerToken: ctx.getVaultOwnerToken?.() ?? "" };
    if (!sender.mailbox && !auth.vaultOwnerToken) return { action: "retry", message: "Unlock your vault to send this proposal." };
    const message: EmailDraft = {
      to: draft.recipient, cc: "", bcc: "", subject: draft.subject, body: body.trim(),
      ...(sender.mailbox ? { senderMailbox: sender.mailbox, proposalId: `gmod_${hash.slice(0, 40)}` } : {}),
    };
    if (!current()) return changed;
    const prepared = await EmailDeliveryService.prepare({ ...auth, draft: message, idempotencyKey: `calendar-offer-${hash.slice(0, 48)}`, requireDraftKey: true });
    if (!current() || !prepared.actionId || addressOf(prepared.senderLabel) !== sender.address || (!sender.mailbox && !prepared.senderToken)) return changed;
    confirming = true;
    const result = await EmailDeliveryService.send({ ...auth, draft: message, actionId: prepared.actionId, senderToken: prepared.senderToken });
    return result.outcomeUnknown || result.actionId !== prepared.actionId ? unknown : null;
  } catch (error) { return mailProblem(error, confirming); }
}
