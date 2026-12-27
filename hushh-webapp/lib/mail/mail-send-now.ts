import { MailFollowupsService, SendRefused, SendUnconfirmed } from "@/lib/services/mail-followups-service";
import { chosenFiles, replyReviewHash, sentFiles } from "./mail-attachments";
import type { FollowupMailbox, MailAttachment, MailFollowup } from "./mail-followup-model";
import { forgetAttempt, recallAttempt, rememberAttempt, type SendAttempt } from "./mail-send-attempts";

export const SEND_LOST = "We could not confirm this email was sent. Check Gmail before you send it again.";

/**
 * Sends exactly this reviewed email, once. Words sent before whose answer was lost are settled first and
 * never sent over them. Resolves only when Gmail confirmed the email. Throws `SendRefused` when nothing
 * was sent, and `SendUnconfirmed` when it may have been. `onSent` runs once the email is out. While it
 * answers false the send stays on record, so pressing Send again finds that email and never repeats it.
 */
export async function sendReviewedMail(
  box: FollowupMailbox,
  { owner, source, draft, allowed, onRestaged, onSent, mail = MailFollowupsService }: {
    owner: string;
    source: string;
    draft: NonNullable<MailFollowup["draft"]>;
    /** False once the vault was locked: the email is then not confirmed. */
    allowed: () => boolean;
    onRestaged: (files: MailAttachment[]) => void;
    onSent?: (source: string | null) => Promise<boolean>;
    mail?: Pick<typeof MailFollowupsService, "sendReply" | "settleSend" | "forgetDrafts">;
  },
  signal: AbortSignal,
): Promise<void> {
  const reviewHash = await replyReviewHash(owner, box, source, draft);
  const forget = () => forgetAttempt(owner, box.connection, source, reviewHash);
  const settle = (attempt: SendAttempt) =>
    mail.settleSend(box, {
      ...attempt, reviewHash, source, body: draft.body, files: sentFiles(draft.attachments), inThread: !draft.delegate,
    }, new AbortController().signal).catch(() => ({ state: "open" as const }));
  const done = async (sent: string | null) => {
    mail.forgetDrafts(source);
    chosenFiles.forget((draft.attachments ?? []).map((file) => file.id));
    if (!onSent || await onSent(sent)) forget();
  };

  const earlier = recallAttempt(owner, box.connection, source, reviewHash);
  const found = earlier ? await settle(earlier) : null;
  if (found?.state === "sent") return done(found.source);
  if (found?.state === "open") throw new SendUnconfirmed(SEND_LOST);
  const resume = found?.state === "waiting" ? earlier : null;
  const attempt: SendAttempt = resume ?? { since: Math.floor(Date.now() / 1000) };
  const remember = () => rememberAttempt(owner, box.connection, source, reviewHash, attempt.since, attempt.proposalId);
  let sent: string | null;
  try {
    const delivered = await mail.sendReply(box, {
      owner, source, draft, onRestaged, resume: resume?.proposalId,
      onPrepared: (proposalId) => {
        if (!allowed()) throw new SendRefused("Unlock Mail and review the email again. Nothing was sent.");
        attempt.proposalId = proposalId;
        remember();
      },
    }, signal);
    sent = delivered.source;
    attempt.proposalId = delivered.proposalId;
    remember();
  } catch (cause) {
    if (!(cause instanceof SendUnconfirmed)) {
      // Refused, or stopped before Gmail was asked.
      forget();
      throw cause;
    }
    remember();
    const settled = await settle(attempt);
    if (settled.state === "not_sent") {
      forget();
      throw new SendRefused("This took too long, so it was not sent. You can send it again.");
    }
    if (settled.state !== "sent") throw new SendUnconfirmed(SEND_LOST);
    sent = settled.source;
  }
  await done(sent);
}
