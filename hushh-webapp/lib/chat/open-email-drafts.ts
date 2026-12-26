import type { GmailSendReadiness } from "@/lib/agent/email-draft-tool-result";
import type { GmailDraftSaveState } from "@/components/agent/email-draft-card";
import type { KeptEmailDraft } from "@/lib/chat/kept-email-draft";
import type { EmailDraft } from "@/lib/services/email-delivery-service";

/** Each one is kept on this device by its own place, so there is a limit to how many can wait. */
export const MAX_OPEN_EMAIL_DRAFTS = 8;

/**
 * One unsent email on screen. A chat can hold several, and each is edited, sent and closed by
 * its own record, so none of them can take another's place.
 */
export type OpenEmailDraft = {
  /** New when One rewrites the draft, so the card starts again from the new words. */
  key: string;
  /** Where this chat keeps the draft on this device. */
  slot: number;
  openedAt: number;
  /** The offer in the answer that opened it. */
  cardId: string | null;
  anchorMessageId: string | null;
  instruction: string;
  initialValue: EmailDraft | null;
  autoDraft: boolean;
  gmailSend: GmailSendReadiness | null;
  options: KeptEmailDraft["options"];
  /** The selected Mail request this answers, whose recipient the server fixes. */
  workflowId: string | null;
  envelope: { to: string; subject: string } | null;
  /** Opened from Mail's Overview, so it offers the way back. */
  fromMail: boolean;
  /** The failed send it came back from. */
  deliveryId?: string;
  drafting: boolean;
  saveState: GmailDraftSaveState;
  /** What changes while the owner types or a request runs. Read, never rendered. */
  live: {
    value: EmailDraft | null;
    saveState: GmailDraftSaveState;
    saveAttempt: string | null;
    /** A schedule whose end is not known. */
    schedule: string | null;
  };
};

export const EMAIL_DRAFT_SLOTS: readonly number[] = Array.from({ length: MAX_OPEN_EMAIL_DRAFTS }, (_, slot) => slot);

export function newEmailDraft(
  opened: Partial<Omit<OpenEmailDraft, "key" | "live">> &
    Pick<OpenEmailDraft, "slot" | "openedAt" | "instruction" | "initialValue">,
): OpenEmailDraft {
  return {
    cardId: null, anchorMessageId: null, autoDraft: false, gmailSend: null, options: {}, workflowId: null,
    envelope: null, fromMail: false, drafting: false, saveState: "idle",
    ...opened,
    key: crypto.randomUUID(),
    live: { value: opened.initialValue, saveState: "idle", saveAttempt: null, schedule: null },
  };
}

/** An email that One wrote for no fixed thread, so its recipient and subject can still change. */
export const isPersonalDraft = ({ workflowId, live }: OpenEmailDraft) =>
  !workflowId && !live.value?.sourceMailRef && !live.value?.sourceWorkflowId;

const addresses = (value: string | undefined) =>
  new Set((value ?? "").toLowerCase().match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []);
const sharesRecipient = (open: OpenEmailDraft, to: string) => {
  const held = addresses(open.live.value?.to);
  return [...addresses(to)].some((address) => held.has(address));
};
const sameSubject = (open: OpenEmailDraft, subject: string) =>
  (open.live.value?.subject ?? "").trim().toLowerCase() === subject.trim().toLowerCase();

/**
 * The open draft an email from One rewrites, or null when it is one more email. `another` is
 * what One said about it: true for one more, false when it takes the open one's place. Without
 * that, a draft is only rewritten when it is clearly the same one, so no email is ever lost.
 */
export function draftToRewrite(
  open: readonly OpenEmailDraft[],
  incoming: { to: string; subject: string; body: string },
  { messageId, another }: { messageId: string; another?: boolean },
): OpenEmailDraft | null {
  const drafts = open.filter(isPersonalDraft);
  const to = incoming.to.trim();
  // One answer that writes two emails means two emails. Only the same one again corrects itself.
  const sameAnswer = drafts.filter((draft) => draft.anchorMessageId === messageId);
  if (sameAnswer.length && incoming.body.trim()) {
    return sameAnswer.find((draft) => sameSubject(draft, incoming.subject) &&
      (to ? sharesRecipient(draft, to) : !draft.live.value?.to.trim())) ?? null;
  }
  if (another) return null;
  const forThem = to ? drafts.filter((draft) => sharesRecipient(draft, to)) : [];
  if (forThem.length) return forThem.findLast((draft) => sameSubject(draft, incoming.subject)) ?? forThem.at(-1)!;
  const newest = drafts.at(-1) ?? null;
  const isWholeEmailToSomeoneElse = Boolean(to && newest?.live.value?.to.trim() && incoming.body.trim());
  return isWholeEmailToSomeoneElse && another !== false ? null : newest;
}

/** The open reply that a newly prepared reply rewrites: same thread, as the owner sees it. */
export function replyToRewrite(open: readonly OpenEmailDraft[], reply: { to: string; subject: string }) {
  return open.findLast(({ initialValue }) => Boolean(initialValue?.sourceMailRef) &&
    initialValue!.to.trim().toLowerCase() === reply.to.trim().toLowerCase() &&
    initialValue!.subject === reply.subject) ?? null;
}
