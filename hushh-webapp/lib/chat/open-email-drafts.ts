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
  /** The card's own id, which One is told and answers with. It stays through every rewrite. */
  cardRef: string;
  /** Where this chat keeps the draft on this device. */
  slot: number;
  openedAt: number;
  /** The offer in the answer that opened it. */
  cardId: string | null;
  /** What the answer that opened it is called, so deleting that answer finds it after a reload too. */
  from: readonly string[];
  /** Its answer was being deleted when this was last kept, so it is shown only beside that answer. */
  leaving: boolean;
  /** The email a reply answers. Two references to one email never look alike. This always does. */
  replySource: string | null;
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
  opened: Partial<Omit<OpenEmailDraft, "key" | "cardRef" | "live">> & { cardRef?: string | null } &
    Pick<OpenEmailDraft, "slot" | "openedAt" | "instruction" | "initialValue">,
): OpenEmailDraft {
  return {
    cardId: null, from: [], leaving: false, replySource: null, anchorMessageId: null, autoDraft: false, gmailSend: null, options: {}, workflowId: null,
    envelope: null, fromMail: false, drafting: false, saveState: "idle",
    ...opened,
    key: crypto.randomUUID(),
    cardRef: opened.cardRef || `card_${crypto.randomUUID().replaceAll("-", "")}`,
    live: { value: opened.initialValue, saveState: "idle", saveAttempt: null, schedule: null },
  };
}

/** A rewrite of a draft the owner said not to send stays unsendable until they ask to send or schedule it. */
export const keepUnsent = (
  rewrites: OpenEmailDraft | null, options: OpenEmailDraft["options"] = {},
): OpenEmailDraft["options"] => !options.primaryAction && rewrites?.options.primaryAction === "save_draft"
  ? { ...options, primaryAction: "save_draft" } : options;

/** The order they were opened in, whichever was read first. Older ones can share a time, never a place. */
export const byOpened = (a: OpenEmailDraft, b: OpenEmailDraft) => a.openedAt - b.openedAt || a.slot - b.slot;

/** Later than every email already open, even when two open in the same millisecond. */
export const openedNow = (open: readonly OpenEmailDraft[]) =>
  Math.max(Date.now(), ...open.map(({ openedAt }) => openedAt + 1));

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
 * The open draft an email from One rewrites, or null when it is one more email. An agent that
 * answers with `cardRef` has decided. From an older one, `another` is what it said: true for one
 * more, false when it takes the open one's place. Without that, a draft is only rewritten when
 * it is clearly the same one, so no email is ever lost.
 */
export function draftToRewrite(
  open: readonly OpenEmailDraft[],
  incoming: { to: string; subject: string; body: string },
  { messageId, another, cardRef }: { messageId: string; another?: boolean; cardRef?: string },
): OpenEmailDraft | null {
  const drafts = open.filter(isPersonalDraft);
  if (cardRef) return drafts.find((draft) => draft.cardRef === cardRef) ?? null;
  if (another) return null;
  const to = incoming.to.trim();
  // One answer that writes two emails means two emails. Only the same one again corrects itself.
  const sameAnswer = drafts.filter((draft) => draft.anchorMessageId === messageId);
  if (sameAnswer.length && incoming.body.trim()) {
    return sameAnswer.find((draft) => sameSubject(draft, incoming.subject) &&
      (to ? sharesRecipient(draft, to) : !draft.live.value?.to.trim())) ?? null;
  }
  const forThem = to ? drafts.filter((draft) => sharesRecipient(draft, to)) : [];
  if (forThem.length) return forThem.findLast((draft) => sameSubject(draft, incoming.subject)) ?? forThem.at(-1)!;
  const newest = drafts.at(-1) ?? null;
  const isWholeEmailToSomeoneElse = Boolean(to && newest?.live.value?.to.trim() && incoming.body.trim());
  return isWholeEmailToSomeoneElse && another !== false ? null : newest;
}

/**
 * The open reply that a newly prepared reply rewrites, or null when it answers another email. Two
 * emails can share a sender and a subject, so only the server's word for which email it answers
 * counts. `revises` is the one open reply the agent was told about: it can only prepare that again.
 */
export function replyToRewrite(
  open: readonly OpenEmailDraft[],
  reply: { sourceMailRef?: string; sourceId?: string | null; revises?: string | null },
): OpenEmailDraft | null {
  return open.findLast(({ key, initialValue, replySource }) => Boolean(initialValue?.sourceMailRef) &&
    (key === reply.revises || initialValue!.sourceMailRef === reply.sourceMailRef ||
      Boolean(reply.sourceId && replySource === reply.sourceId))) ?? null;
}
