import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** Whether the vault session of this moment still lasts: not locked, renewed or handed to another account. */
export function sessionGuard() {
  const epoch = snapshotVaultSessionEpoch();
  return () => isVaultSessionEpochCurrent(epoch);
}
export const NOT_UNDONE = "Couldn’t undo that. Your session changed in between.";

/** Long enough to read what changed and press Undo. */
export const UNDO_MS = 10_000;
/** Above the bar at the bottom, so a message from a Mail list never sits on the tabs and the heading. */
export const MAIL_NOTICE = { position: "bottom-center" } as const;

/** Says what changed, with Undo beside it. The iPhone app shows its own notice, which knows this one Undo by its token. */
export function undoNotice(text: string, onUndo: () => void): string {
  const id = `mail-${crypto.randomUUID()}`;
  toast.noticeText(text, { id, ...MAIL_NOTICE, duration: UNDO_MS, action: { token: "undo-feed-removal", label: "Undo", onClick: onUndo } });
  return id;
}

/** Says what did not save, in place of the notice that offered to undo it. */
export function failedNotice(text: string, instead?: string) {
  if (instead) toast.dismiss(instead);
  toast.noticeText(text, { id: `mail-${crypto.randomUUID()}`, ...MAIL_NOTICE }, "error");
}

/**
 * Puts something out of sight at once, saves that, and offers Undo. A save that fails brings it back and
 * says so. Only the newest notice shows. Each is its own: one that replaced another would take over the
 * time that one had left, and could close before it is read. Undo keeps the credentials of the session that
 * offered it, so it ends with that session. `restore` gets the check, to stop a save that has begun too.
 */
export function dismissWithUndo(text: string, act: { hide: () => void; show: () => void; remove: () => Promise<void>; restore: (isCurrent: () => boolean) => Promise<void> }) {
  const failed = (error: unknown, instead?: string) =>
    failedNotice(error instanceof Error && error.message ? error.message : "That did not save. Try again.", instead);
  const isCurrent = sessionGuard();
  act.hide();
  const saved = act.remove().then(() => true, (error: unknown) => { act.show(); failed(error, id); return false; });
  const id = undoNotice(text, () => void saved.then(async (done) => {
    if (!done) return;
    if (!isCurrent()) return failedNotice(NOT_UNDONE);
    try { await act.restore(isCurrent); act.show(); } catch (error) { failed(error); }
  }));
}

const turns = new Map<string, { turn: number; notice?: string }>();

/**
 * Starts the newest change of one thing, such as the snooze of one conversation. An earlier change may still
 * be saving or offering Undo, also from before the list was opened again: it asks `current` first, so it
 * never takes a newer one back. Its notice closes, because its Undo no longer applies.
 */
export function startTurn(key: string) {
  const last = turns.get(key);
  if (last?.notice) toast.dismiss(last.notice);
  const own: { turn: number; notice?: string } = { turn: (last?.turn ?? 0) + 1 };
  turns.set(key, own);
  return { current: () => turns.get(key) === own, offers: (notice: string) => { own.notice = notice; } };
}
