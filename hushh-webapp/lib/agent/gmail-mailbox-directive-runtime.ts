import { EmailDeliveryError, EmailDeliveryService, mailboxChangeNotSent } from "@/lib/services/email-delivery-service";
import { formatMailMoment } from "@/lib/mail/mail-overview-copy";
import type { DelegateResult, SpecialistDirective } from "@/lib/agent/specialist-directive-runtime";
import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";

export type GmailMailboxAction =
  | "archive"
  | "add_label"
  | "remove_label"
  | "mark_read"
  | "mark_unread"
  | "trash";

function emails(count: number): string {
  return count === 1 ? "1 email" : `${count} emails`;
}

/** Per-action copy for the pending and completed chat messages. */
export const GMAIL_MAILBOX_ACTION_COPY: Record<
  GmailMailboxAction,
  { pending: string; done: (count: number, label: string) => string }
> = {
  archive: { pending: "Archiving", done: (n) => `Archived ${emails(n)}.` },
  add_label: {
    pending: "Adding label",
    done: (n, label) => `Added the label “${label}” to ${emails(n)}.`,
  },
  remove_label: {
    pending: "Removing label",
    done: (n, label) => `Removed the label “${label}” from ${emails(n)}.`,
  },
  mark_read: { pending: "Marking as read", done: (n) => `Marked ${emails(n)} as read.` },
  mark_unread: { pending: "Marking as unread", done: (n) => `Marked ${emails(n)} as unread.` },
  trash: { pending: "Moving to Trash", done: (n) => `Moved ${emails(n)} to Trash.` },
};

export function gmailMailboxAction(payload: Record<string, unknown>): GmailMailboxAction | null {
  const action = String(payload.action ?? "");
  return action in GMAIL_MAILBOX_ACTION_COPY ? (action as GmailMailboxAction) : null;
}

/** The agent's ready-made way back from one mailbox change. It works once, for a few minutes. */
export type GmailUndo = { proposalId: string; expiresAt: string; title: string };

function readGmailUndo(value: unknown, title: string): GmailUndo | null {
  const { proposal_id: proposalId, expires_at: expiresAt } =
    (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return typeof proposalId === "string" && proposalId && typeof expiresAt === "string" &&
    Date.parse(expiresAt) > Date.now() ? { proposalId, expiresAt, title } : null;
}

export async function runGmailUndo(
  undo: GmailUndo,
  authorize: () => Promise<{ firebaseIdToken: string; vaultOwnerToken: string }>,
  stillAsked: () => boolean,
): Promise<string> {
  // Signing in again can fail with no connection, before anything is asked of Gmail.
  const auth = await authorize().catch((): never => { throw mailboxChangeNotSent(); });
  // It can also take long enough for the owner to leave this chat or lock the app.
  if (!stillAsked()) throw mailboxChangeNotSent();
  const { count } = await EmailDeliveryService.executeMailboxProposal({ ...auth, proposalId: undo.proposalId }, stillAsked);
  return `Undone. ${count === 1 ? "1 email is back as it was" : `${count} emails are back as they were`}.`;
}

/** Why an Undo did not go through, and whether tapping it again could still help. */
export function gmailUndoFailure(error: unknown): { text: string; over: boolean } {
  if ((error as { reasonCode?: string } | null)?.reasonCode === "vault_locked") {
    return { text: vaultUnlockPrompt("and try again."), over: false };
  }
  if (error instanceof EmailDeliveryError && error.code === "GMAIL_MAILBOX_NOT_SENT") {
    return { text: "This didn’t reach Gmail, so nothing changed. Try again.", over: false };
  }
  if (error instanceof EmailDeliveryError && error.code !== "GMAIL_MAILBOX_OUTCOME_UNKNOWN" && error.status < 500) {
    return { text: "This can’t be undone any more. You can change these emails in Mail.", over: true };
  }
  // It may still have gone through, so a second tap must not be the next step.
  return { text: "Gmail didn’t confirm this. Check Mail before trying again.", over: true };
}

/** One review line per exact message the change touches. */
export function gmailMailboxDetails(payload: Record<string, unknown>): { title: string; note: string }[] {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  return messages.slice(0, 25).map((raw) => {
    const message = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const subject = String(message.subject || "(no subject)");
    const sender = String(message.sender || "Unknown sender");
    // Two emails can share a sender and a subject. The time says which is which.
    const when = typeof message.receivedAt === "string" ? formatMailMoment(message.receivedAt) : null;
    return { title: subject, note: when ? `${sender} · ${when}` : sender };
  });
}

/** Execute the exact, server-persisted mailbox change shown in the chat card. */
export async function runGmailMailboxDirective(
  directive: SpecialistDirective,
  auth: { firebaseIdToken: string; vaultOwnerToken: string },
): Promise<DelegateResult> {
  const payload = directive.payload as Record<string, unknown>;
  const proposalId = String(payload.proposalId ?? "");
  const action = gmailMailboxAction(payload);
  if (payload.type !== "gmail.execute_mailbox_proposal" || !proposalId || !action) {
    throw new Error("Mailbox confirmation is invalid.");
  }
  const result = await EmailDeliveryService.executeMailboxProposal({ ...auth, proposalId });
  const detail = GMAIL_MAILBOX_ACTION_COPY[action].done(result.count, String(payload.label ?? ""));
  const gmailUndo = readGmailUndo(result.undo, detail);
  return {
    ...(gmailUndo ? { gmailUndo } : {}),
    delegate_agent_id: "agent_email",
    kind: "action",
    id: proposalId,
    type: `gmail.${action}`,
    status: "completed",
    detail,
  };
}
