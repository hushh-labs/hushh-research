import { Capacitor } from "@capacitor/core";

import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { buildGmailWorkspaceRoute } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { chosenFiles, replyReviewHash } from "./mail-attachments";
import type { FollowupMailbox, MailAttachment, MailFollowup } from "./mail-followup-model";
import { sendFailure } from "./mail-followup-send-error";
import { readOnlyReason, readSavedDraft, saveMailDraft, SaveUnconfirmed, type DraftNames, type SavedDraft } from "./mail-saved-drafts";
import { recallAttempt, SENDING, WAITING } from "./mail-send-attempts";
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
  /** Opened from Drafts, so sending it settles a notice about an email that stayed there. */
  fromDrafts?: boolean;
  /** Said once Gmail confirmed the email. */
  said: string;
  onSent?: (draft: Draft, source: string | null) => Promise<boolean>;
  /** The drafts in Gmail are not what a list may still show. */
  onDrafts?: () => void;
  /** It was scheduled before the owner sent it now, and is not any more. */
  unscheduled?: boolean;
  /** Why it was not sent, for the window it opens in again. */
  error?: string;
};

/**
 * A send whose outcome is not settled, by the words that were reviewed: writing the same reply again must
 * find that email and never make a second one. It holds the draft's sealed names, never mail text.
 */
const sending = {
  note(reviewed: string, names: DraftNames) {
    try { sessionStorage.setItem(SENDING + reviewed, JSON.stringify(names)); } catch { /* Then only this window knows. */ }
  },
  find(reviewed: string): DraftNames | null {
    try { return JSON.parse(sessionStorage.getItem(SENDING + reviewed) ?? "null") as DraftNames | null; } catch { return null; }
  },
  forget(reviewed: string) {
    try { sessionStorage.removeItem(SENDING + reviewed); } catch { /* Nothing to clear. */ }
  },
};
/** The email as its Gmail draft: that draft keeps the conversation, so everyone it goes to is named in it. */
const asDraft = ({ handOver: _handOver, replyAll: _replyAll, ...words }: Draft, names: DraftNames, attachments: Draft["attachments"]): Draft =>
  ({ ...words, ...(attachments?.length ? { attachments } : {}), delegate: true, saved: { draft: names.draft, source: names.source, tried: [] } });
const unsettled = async (owner: string, box: FollowupMailbox, draft: Draft) => {
  const source = draft.saved?.source ?? "";
  return recallAttempt(owner, box.connection, source, await replyReviewHash(owner, box, source, draft)) !== null;
};

/**
 * Saves the reviewed email as a Gmail draft and reads that same draft back. A failure sends nothing. When the
 * draft was made but not read, `SaveUnconfirmed` carries what names it, so a retry makes no second.
 * An email that may already be out is not saved again: sending it settles that first.
 * Null when the draft was saved by an older agent, which does not say which one it is. It then stays in Drafts.
 */
export async function keepForSending(
  { owner, box, draft, saved, made, answering, tried, allowed }: {
    owner: string; box: FollowupMailbox; draft: Draft; saved: SavedDraft | null;
    /** The draft an earlier try of this window made, when it could not be read. */
    made?: DraftNames | null;
    answering?: string; tried: readonly string[]; allowed: () => boolean;
  },
  signal: AbortSignal,
): Promise<Pick<HeldSend, "draft" | "kept" | "reviewed"> | null> {
  const reviewed = await replyReviewHash(owner, box, answering ?? "new", draft);
  const names = saved ?? made ?? sending.find(reviewed);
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
  const { content, names: named } = await saveMailDraft(box, { owner, draft, saved: saved ?? made, answering, tried, allowed }, signal);
  if (!named) return null;
  const kept = await readSavedDraft(box, draft, named, answering, signal).catch(() => null);
  if (!kept) throw new SaveUnconfirmed(content, NOT_FOUND, named);
  if (kept.read_only) throw new SaveUnconfirmed(content, `${readOnlyReason(kept)} Nothing was sent.`, named);
  // The draft's own copies of the files go out. What the owner chose stays at hand, in case the agent restarts.
  const before = draft.attachments ?? [];
  if (kept.attachments.some((file, index) => file.sha256 !== before[index]?.sha256)) throw new SaveUnconfirmed(content, NOT_FOUND, named);
  kept.attachments.forEach((file, index) => {
    const original = chosenFiles.find(before[index]!.id);
    if (original) chosenFiles.keep(file.id, original);
  });
  return { reviewed, kept, draft: asDraft(draft, kept, kept.attachments) };
}

/**
 * That an email waits, for when the app is closed first: only this browser sends it, so it then stays in
 * Drafts and the owner is told so. It holds whose it is, until when, and the sealed name of its draft, never mail text.
 */
const waits = {
  note(id: string, owner: string, due: number, draft: string) {
    try { localStorage.setItem(WAITING + id, JSON.stringify({ owner, due, draft })); } catch { /* Then a closed app cannot say it. */ }
  },
  forget(id: string) {
    try { localStorage.removeItem(WAITING + id); } catch { /* Nothing to clear. */ }
  },
  /** The drafts of this owner's emails nobody waits for any more, and when to look again for the others. */
  left(owner: string): { lost: (string | undefined)[]; again: number | null } {
    const lost: (string | undefined)[] = [];
    let again: number | null = null;
    try {
      for (const key of Object.keys(localStorage).filter((name) => name.startsWith(WAITING))) {
        const row = JSON.parse(localStorage.getItem(key) ?? "null") as { owner?: string; due?: number; draft?: string } | null;
        if (row && row.owner !== owner) continue;
        // Another tab may still be about to send it.
        const rest = (row?.due ?? 0) + LATE_MS - Date.now();
        if (rest > 0) { again = Math.min(again ?? rest, rest); continue; }
        localStorage.removeItem(key);
        lost.push(row?.draft);
      }
    } catch { /* Nothing can be said. */ }
    return { lost, again };
  },
};
/** Why an email did not go out has to be readable to its end, so these notices are not cut at two lines. */
const WHOLE = { title: "line-clamp-none!" };
/** Finds an email whose draft the private agent did not name, in its own mailbox. A hash, so a notice that stays holds no mail text. */
export async function wordsOf({ connection }: Pick<FollowupMailbox, "connection">, { to, subject, body }: Pick<Draft, "to" | "subject" | "body">) {
  const words = [connection, to, subject, body].map((text) => text.replace(/\s+/g, " ").trim().toLowerCase()).join("\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(words));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** The emails the notices below still speak of, by notice: the draft's sealed name, or a hash of its words. */
const inDrafts = new Map<string, (string | undefined)[]>();
/** This email went out from Drafts. When it was the last one a notice spoke of, that notice is no longer true. */
async function sentFromDrafts(email: HeldSend) {
  const names = [email.kept.draft, await wordsOf(email.box, email.draft)];
  for (const [id, emails] of inDrafts) {
    const at = emails.findIndex((one) => one !== undefined && names.includes(one));
    if (at < 0) continue;
    const left = emails.toSpliced(at, 1);
    if (left.length) return void inDrafts.set(id, left);
    inDrafts.delete(id);
    return void toast.dismiss(id);
  }
}
/** Says that emails stay in Gmail Drafts, until the owner has read it or sent them from there. */
export const stayedInDrafts = (message: string, id: string, emails: (string | undefined)[]) => afterUndo(() => {
  inDrafts.set(id, [...(inDrafts.get(id) ?? []), ...emails]);
  showStayed(message, id);
});
const showStayed = (message: string, id: string) => toast.noticeText(message, {
  id, duration: Infinity, classNames: WHOLE,
  onDismiss: () => { inDrafts.delete(id); },
  action: { token: "open-conversation", label: "Open Drafts", onClick: () => requestInternalAppNavigation({ href: buildGmailWorkspaceRoute("drafts"), source: "tap" }) },
}, "error");
/** Says once which emails were still waiting when the app was closed. Returns what stops looking. */
export function tellUnsent(owner: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    const { lost, again } = waits.left(owner);
    if (lost.length) stayedInDrafts(lost.length === 1 ? `An email was not sent, because the app was closed first. ${IN_DRAFTS}` : `${lost.length} emails were not sent, because the app was closed first. They are in your Gmail Drafts.`, "mail-unsent", lost);
    if (again !== null) timer = setTimeout(look, again + 1000);
  };
  look();
  return () => clearTimeout(timer);
}

const held = new Map<string, HeldSend>();
/** The emails that can still be taken back, first one first. */
const waiting = new Map<string, { due: number; takeBack: () => void; send: () => void }>();
const NOTICE = "mail-send-waiting";
let showing: ReturnType<typeof setInterval> | undefined;
let unsaid: (() => void)[] = [];
/** Another notice that stays would cover the Undo of an email that still waits, so it is said after that. */
const afterUndo = (say: () => void) => { if (waiting.size) unsaid.push(say); else say(); };
/** One notice for every email that waits: only one is seen at a time, and none may go out with its Undo covered. */
function showWaiting() {
  clearInterval(showing);
  const rows = [...waiting.values()];
  if (!rows.length) {
    toast.dismiss(NOTICE);
    for (const say of unsaid.splice(0)) say();
    return;
  }
  const seconds = Math.max(1, Math.round((rows[0]!.due - Date.now()) / 1000));
  // The iPhone and Android apps send at once when the owner leaves, so only a browser has to stay open.
  const stay = Capacitor.isNativePlatform() ? "" : " Keep the app open.";
  toast.noticeText(rows.length === 1 ? `Sending in ${seconds} seconds.${stay}` : `Sending ${rows.length} emails.${stay}`, {
    id: NOTICE, duration: Infinity, dismissible: false, closeButton: false,
    // The one Undo the native notice knows. It only names the kind of button. The email sent last opens first.
    action: { token: "undo-feed-removal", label: rows.length === 1 ? "Undo" : "Undo all", onClick: () => { for (const row of [...rows].reverse()) row.takeBack(); } },
    ...(writing && wide() ? ABOVE : { position: "bottom-center" as const }),
  });
  // Any other notice takes this one away. Undo comes back when that one ends.
  showing = setInterval(() => { if (!toast.getToasts().length) showWaiting(); }, 1000);
}
let writing = 0;
const wide = () => Boolean(globalThis.matchMedia?.("(min-width: 768px)").matches);
/** At the very top: the window covers the app's top bar, so the notice does not have to stay below it. */
const ABOVE = { position: "top-center" as const, className: "mt-[calc(-1*var(--notice-top,0px))]" };
/** On a wide screen an open mail window has its buttons where this notice is, so the notice goes above them. Call the result when the window closes. */
export function noticeAbove() {
  const move = (by: number) => { writing += by; if (waiting.size && wide()) showWaiting(); };
  move(1);
  return () => move(-1);
}
let watching = false;
/** A phone may pause the app soon after the owner leaves it, so what waits is sent then instead of after the wait. */
function sendOnLeaving() {
  if (watching || !Capacitor.isNativePlatform()) return;
  watching = true;
  // "pause" is the app going to the background. Control Center or a call banner over it does not count.
  void import("@capacitor/app").then(({ App }) => App.addListener("pause", () => {
    for (const row of [...waiting.values()]) row.send();
  })).catch(() => { watching = false; });
}
/** The iPhone app reads this when the owner leaves, and keeps the page awake while it is above zero: see SceneDelegate.swift. */
const page = globalThis as { mailOnItsWay?: number };
/** The browser asks before it closes the page in that time. */
const leaving = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
/** Marks an email being sent, scheduled, saved or deleted, until Gmail has the answer. Call the result when it is done. */
export function onItsWay() {
  page.mailOnItsWay = (page.mailOnItsWay ?? 0) + 1;
  window.addEventListener("beforeunload", leaving);
  return () => {
    page.mailOnItsWay! -= 1;
    if (!page.mailOnItsWay) window.removeEventListener("beforeunload", leaving);
  };
}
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
  const mark = crypto.randomUUID();
  held.set(id, email);
  waits.note(mark, email.owner, due, email.kept.draft);
  const left = onItsWay();
  /** Ends the wait. Only the first caller gets true, so an email is either sent or taken back. */
  const end = () => {
    if (!waiting.delete(id)) return false;
    clearTimeout(timer);
    unwatch();
    waits.forget(mark);
    showWaiting();
    return true;
  };
  const notSent = (now: HeldSend, message: string) => afterUndo(() => {
    toast.noticeText(message, {
      id: `${id}-not-sent`, duration: Infinity, classNames: WHOLE,
      action: { token: "open-conversation", label: "Open", onClick: () => reopen({ ...now, error: message }, allowed) },
    }, "error");
  });
  const unwatch = subscribeVaultSessionEpoch(() => {
    if (allowed() || !end()) return;
    left();
    held.delete(id);
    toast(`Your email was not sent. ${IN_DRAFTS}`);
  });
  const send = async () => {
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
      if (email.fromDrafts) void sentFromDrafts(email);
      toast(email.said);
      if (email.answering) for (const tell of replied) tell(email.box, email.answering);
    } catch (cause) {
      notSent(now, sendFailure(cause));
    } finally {
      left(); // The browser also asks while the email is on its way.
      if (!await unsettled(email.owner, email.box, email.draft)) sending.forget(email.reviewed);
      held.delete(id);
      email.onDrafts?.();
    }
  };
  const timer = setTimeout(send, HOLD_MS);
  sendOnLeaving();
  waiting.set(id, { due, send: () => void send(), takeBack: () => { if (end()) { left(); held.delete(id); reopen(email, allowed); } } });
  showWaiting();
  // The owner left while this email was made ready, so "pause" has already passed.
  if (Capacitor.isNativePlatform() && document.hidden) void send();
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
  /** An email that came back is in its window now. */
  any: () => back.length > 0,
  /** This email needs its window no more. */
  close(email: HeldSend) {
    back = back.filter((row) => row.email !== email);
    changed();
  },
};

const replied = new Set<(box: FollowupMailbox, answering: string) => void>();
/** Tells an open conversation that a reply to one of its emails has just been sent. */
export function onReplySent(listener: (box: FollowupMailbox, answering: string) => void): () => void {
  replied.add(listener);
  return () => { replied.delete(listener); };
}
