import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { buildGmailWorkspaceRoute } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { chosenFiles, replyReviewHash } from "./mail-attachments";
import type { FollowupMailbox, MailAttachment, MailFollowup } from "./mail-followup-model";
import { sendFailure } from "./mail-followup-send-error";
import { findSavedDraft, readOnlyReason, saveMailDraft, SaveUnconfirmed, type SavedDraft } from "./mail-saved-drafts";
import { recallAttempt } from "./mail-send-attempts";
import { sendReviewedMail } from "./mail-send-now";

type Draft = NonNullable<MailFollowup["draft"]>;

/** How long an email waits after the owner pressed Send, so it can still be taken back. */
export const HOLD_MS = 30_000;
/** A device that slept through the wait must not send an email long after the owner pressed Send. */
const LATE_MS = 60_000;
const IN_DRAFTS = "It is in your Gmail Drafts.";
const NOT_FOUND = `Nothing was sent. This email could not be made ready. ${IN_DRAFTS} Try again.`;

/**
 * An email the owner sent that still waits. It is already a draft in Gmail, and sending it sends that
 * draft: closing the app loses nothing, and Gmail can send one draft only once.
 */
export type HeldSend = {
  owner: string;
  box: FollowupMailbox;
  /** The reviewed email, bound to its Gmail draft. */
  draft: Draft;
  kept: SavedDraft;
  /** The email this answers, when it is a reply. */
  answering?: string;
  /** The reviewed words before they were a draft. The same words sent again find this send by it. */
  reviewed: string;
  /** Said once Gmail confirmed the email. */
  said: string;
  onSent?: (draft: Draft, source: string | null) => Promise<boolean>;
  /** The drafts in Gmail are not what a list may still show. */
  onDrafts?: () => void;
  /** Why it was not sent, for the window it opens in again. */
  error?: string;
};

/**
 * A send whose outcome is not settled, by the words that were reviewed: writing the same reply again must
 * find that email and never make a second one. It holds the draft's sealed names, never mail text.
 */
const SENDING = "mail_held_send:";
type Names = { draft: string; source: string };
const sending = {
  note(reviewed: string, names: Names) {
    try { sessionStorage.setItem(SENDING + reviewed, JSON.stringify(names)); } catch { /* Then only this window knows. */ }
  },
  find(reviewed: string): Names | null {
    try { return JSON.parse(sessionStorage.getItem(SENDING + reviewed) ?? "null") as Names | null; } catch { return null; }
  },
  forget(reviewed: string) {
    try { sessionStorage.removeItem(SENDING + reviewed); } catch { /* Nothing to clear. */ }
  },
};
/** The email as its Gmail draft: that draft keeps the conversation, so everyone it goes to is named in it. */
const asDraft = ({ handOver: _handOver, replyAll: _replyAll, ...words }: Draft, names: Names, attachments: Draft["attachments"]): Draft =>
  ({ ...words, ...(attachments?.length ? { attachments } : {}), delegate: true, saved: { draft: names.draft, source: names.source, tried: [] } });
const unsettled = async (owner: string, box: FollowupMailbox, draft: Draft) => {
  const source = draft.saved?.source ?? "";
  return recallAttempt(owner, box.connection, source, await replyReviewHash(owner, box, source, draft)) !== null;
};

/**
 * Saves the reviewed email as a Gmail draft and finds that draft. A failure sends nothing. When the
 * draft was made but not found, `SaveUnconfirmed` carries what finds it again, so a retry makes no second.
 * An email that may already be out is not saved again: sending it settles that first.
 */
export async function keepForSending(
  { owner, box, draft, saved, answering, tried, allowed }: {
    owner: string; box: FollowupMailbox; draft: Draft; saved: SavedDraft | null; answering?: string; tried: readonly string[]; allowed: () => boolean;
  },
  signal: AbortSignal,
): Promise<Pick<HeldSend, "draft" | "kept" | "reviewed">> {
  const reviewed = await replyReviewHash(owner, box, answering ?? "new", draft);
  const names = saved ?? sending.find(reviewed);
  if (names) {
    const again = asDraft(draft, names, draft.attachments);
    if (await unsettled(owner, box, again)) return {
      reviewed, draft: again,
      kept: saved ?? {
        ...names, to: draft.to, cc: (draft.cc ?? []).join(", "), bcc: (draft.bcc ?? []).join(", "), subject: draft.subject, body: draft.body,
        formatted: false, reply: Boolean(answering), answers: answering ?? null, read_only: null, attachments: draft.attachments ?? [],
      },
    };
    sending.forget(reviewed);
  }
  const content = await saveMailDraft(box, { owner, draft, saved, answering: saved ? undefined : answering, tried, allowed }, signal);
  const kept = await findSavedDraft(box, draft, { answering, saved }, signal).catch(() => null);
  if (!kept) throw new SaveUnconfirmed(content, NOT_FOUND);
  if (kept.read_only) throw new Error(`${readOnlyReason(kept)} Nothing was sent.`);
  // The draft's own copies of the files go out. What the owner chose stays at hand, in case the agent restarts.
  const before = draft.attachments ?? [];
  if (kept.attachments.some((file, index) => file.sha256 !== before[index]?.sha256)) throw new SaveUnconfirmed(content, NOT_FOUND);
  kept.attachments.forEach((file, index) => {
    const original = chosenFiles.find(before[index]!.id);
    if (original) chosenFiles.keep(file.id, original);
  });
  return { reviewed, kept, draft: asDraft(draft, kept, kept.attachments) };
}

const held = new Map<string, HeldSend>();
let count = 0;

/** Whether this reply, or this Gmail draft, is already on its way out. */
export const isHeld = (box: FollowupMailbox, email: { answering?: string; draft?: string }) =>
  [...held.values()].some((row) => row.box.connection === box.connection &&
    ((email.answering && row.answering === email.answering) || (email.draft && row.kept.draft === email.draft)));

/** Sends this email when the wait is over, unless the owner takes it back or the vault locks first. */
export function holdSend(email: HeldSend): void {
  const id = `mail-send-${++count}`;
  const unlocked = snapshotVaultUnlockGeneration();
  const allowed = () => isVaultUnlockGenerationCurrent(unlocked);
  const due = Date.now() + HOLD_MS;
  held.set(id, email);
  let waiting = true;
  /** Ends the wait. Only the first caller gets true, so an email is either sent or taken back. */
  const end = () => {
    if (!waiting) return false;
    waiting = false;
    clearTimeout(timer);
    unwatch();
    toast.dismiss(id);
    return true;
  };
  const notSent = (now: HeldSend, message: string) => {
    toast.noticeText(message, {
      id: `${id}-not-sent`, duration: Infinity,
      action: { token: "open-conversation", label: "Open", onClick: () => reopen({ ...now, error: message }, allowed) },
    }, "error");
  };
  const unwatch = subscribeVaultSessionEpoch(() => {
    if (allowed() || !end()) return;
    held.delete(id);
    toast(`Your email was not sent. ${IN_DRAFTS}`);
  });
  const timer = setTimeout(async () => {
    if (!end()) return;
    let now = email;
    try {
      if (Date.now() - due > LATE_MS) return notSent(now, `Your email was not sent while the app was asleep. ${IN_DRAFTS}`);
      sending.note(email.reviewed, { draft: email.kept.draft, source: email.kept.source });
      await sendReviewedMail(email.box, {
        owner: email.owner, source: email.answering ?? email.kept.source, draft: email.draft, allowed,
        onRestaged: (attachments: MailAttachment[]) => { now = { ...now, draft: { ...now.draft, attachments }, kept: { ...now.kept, attachments } as SavedDraft }; },
        onSent: email.onSent && ((source) => email.onSent!(email.draft, source)),
      }, new AbortController().signal);
      toast(email.said);
    } catch (cause) {
      notSent(now, sendFailure(cause));
    } finally {
      if (!await unsettled(email.owner, email.box, email.draft)) sending.forget(email.reviewed);
      held.delete(id);
      email.onDrafts?.();
    }
  }, HOLD_MS);
  toast.noticeText("Sending in 30 seconds.", {
    id, duration: Infinity, dismissible: false, closeButton: false,
    // The one Undo the native notice knows. It only names the kind of button.
    action: { token: "undo-feed-removal", label: "Undo", onClick: () => { if (end()) { held.delete(id); reopen(email, allowed); } } },
  });
}

/** Emails to open again, first one first, and the mail windows on screen that can show one. */
let back: { email: HeldSend; allowed: () => boolean }[] = [];
const windows: object[] = [];
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

function reopen(email: HeldSend, allowed: () => boolean) {
  if (!allowed()) return void toast(`Your email was not sent. ${IN_DRAFTS}`);
  back = [...back, { email, allowed }];
  changed();
  // The owner has moved to a screen without a mail window: Mail has one.
  if (!windows.length) requestInternalAppNavigation({ href: buildGmailWorkspaceRoute("drafts"), source: "tap" });
}
subscribeVaultSessionEpoch(() => {
  if (!back.some((row) => !row.allowed())) return;
  back = back.filter((row) => row.allowed());
  changed();
});
export const reopened = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  /** The email this window should show. Only the newest window on screen shows one. */
  first: (window: object) => (windows.at(-1) === window ? back[0]?.email ?? null : null),
  join(window: object) {
    windows.push(window);
    changed();
    return () => { windows.splice(windows.indexOf(window), 1); changed(); };
  },
  /** This email needs its window no more. */
  close(email: HeldSend) {
    back = back.filter((row) => row.email !== email);
    changed();
  },
};
