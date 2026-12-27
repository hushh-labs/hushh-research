/** An email passed on: its words and its files, laid out for the compose window. Nothing is sent from here. */
import type { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { admit, chosenFiles } from "./mail-attachments";
import type { FollowupMailbox, MailAttachment } from "./mail-followup-model";
import { formatMailMoment } from "./mail-overview-copy";
import { readableEmailText } from "./readable-email-text";

/** A file on an email that is open. */
export type MailFile = { name: string; size: number | null; type?: string | null; index?: number | null };
/** What the compose window starts with. `quote` goes under the owner's own words and signature. */
export type MailForward = { title: string; to: string; subject: string; body: string; quote: string; about?: string; attachments: MailAttachment[] };
type Original = {
  source: string; subject: string; sender: string; to?: string | null; received_at?: string | null;
  body: string; body_truncated: boolean; html?: string; files: readonly MailFile[];
};

/** The compose window holds 12,000 characters. The rest is for the owner's own words. */
const QUOTE_CHARS = 10_000;
const TO_CHARS = 1_000;

export const bytesOf = (content: string) => Uint8Array.from(atob(content), (char) => char.charCodeAt(0));

/** The files of a forward that will not be sent. */
export function dropFiles(files: readonly MailAttachment[], mail: Pick<typeof MailFollowupsService, "discardAttachments">) {
  const ids = files.map(({ id }) => id);
  chosenFiles.forget(ids);
  void mail.discardAttachments(ids);
}

/** Whatever could not come along is named in `about`, never dropped in silence. */
export async function forwardOf(
  box: FollowupMailbox,
  email: Original,
  mail: Pick<typeof MailFollowupsService, "document" | "attach" | "discardAttachments">,
  signal: AbortSignal,
): Promise<MailForward> {
  const attachments: MailAttachment[] = [];
  const left: string[] = [];
  /** Says why a file does not fit beside the ones already here. */
  const refused = (file: Pick<File, "name" | "size">) => {
    const [found] = admit(attachments, [file as File]).refused;
    if (found) left.push(`${file.name} was not attached. ${found.reason}`);
    return Boolean(found);
  };
  try {
    for (const file of email.files) {
      // A file that cannot fit is not fetched at all.
      if (file.size && refused({ name: file.name, size: file.size })) continue;
      try {
        const { content } = await mail.document(box, email.source, file.name, signal, file.index);
        const chosen = new File([bytesOf(content)], file.name, { type: file.type ?? "" });
        if (refused(chosen)) continue;
        const held = await mail.attach(chosen, signal);
        chosenFiles.keep(held.id, chosen);
        attachments.push(held);
      } catch {
        signal.throwIfAborted();
        left.push(`${file.name} could not be attached.`);
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    dropFiles(attachments, mail);
    throw error;
  }
  const words = readableEmailText(email.body).trim();
  const subject = email.subject.trim();
  const head = [
    // The compose window knows the forwarded part by this line, so its checks read only the owner's words.
    "---------- Forwarded message ---------",
    `From: ${email.sender}`,
    ...(email.received_at ? [`Date: ${formatMailMoment(email.received_at)}`] : []),
    `Subject: ${subject}`,
    // A long list of people would leave no room for the words.
    ...(email.to ? [`To: ${email.to.length > TO_CHARS ? `${email.to.slice(0, TO_CHARS)}…` : email.to}`] : []),
    "",
    "",
  ].join("\n");
  const room = QUOTE_CHARS - head.length;
  const about = [
    ...left,
    email.body_truncated || words.length > room ? "This email is too long to forward whole, so its end is missing." : "",
    email.html ? "It is forwarded as plain text." : "",
  ].filter(Boolean).join(" ");
  return {
    title: "Forward",
    to: "",
    subject: /^\s*fwd?\s*:/i.test(subject) ? subject : `Fwd: ${subject}`.trim(),
    body: "",
    quote: head + words.slice(0, room),
    ...(about ? { about } : {}),
    attachments,
  };
}
