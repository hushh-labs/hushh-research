"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { bulkMinutes, changeMany, type BulkOutcome } from "@/lib/mail/mail-bulk-change";
import type { ChangeOutcome, ChangeTarget, MailInboxChanges } from "@/lib/mail/mail-inbox-changes";
import { undoOf, type MailInboxAction } from "@/lib/mail/mail-inbox-model";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { failedNotice } from "./mail-undo";
import styles from "./mail-inbox.module.css";
import workspace from "./mail-workspace.module.css";

/** Changing conversations: as asked, while it runs, and once it ran. */
const WORDS: Partial<Record<MailInboxAction, { ask: (what: string) => string; button: string; doing: string; done: string }>> = {
  archive: { ask: (what) => `Archive ${what}?`, button: "Archive", doing: "Archiving", done: "archived" },
  trash: { ask: (what) => `Delete ${what}?`, button: "Delete", doing: "Deleting", done: "moved to Trash" },
  untrash: { ask: (what) => `Restore ${what}?`, button: "Restore", doing: "Restoring", done: "restored" },
  mark_read: { ask: (what) => `Mark ${what} read?`, button: "Mark read", doing: "Marking read", done: "marked read" },
  mark_unread: { ask: (what) => `Mark ${what} unread?`, button: "Mark unread", doing: "Marking unread", done: "marked unread" },
};

type Bulk = { action: MailInboxAction; undoing: boolean; total: number; done: number; stopping: boolean; outcome: BulkOutcome | null };

/** What a change to many came to. Never more than Gmail confirmed. */
function outcomeCopy(action: MailInboxAction, undoing: boolean, { done, failed, left, why }: BulkOutcome): string {
  const lost = why === "unknown" ? failed.length : 0;
  const same = failed.length + left.length - lost;
  return [
    `${done.length.toLocaleString()} ${undoing ? "put back" : WORDS[action]!.done}.`,
    lost ? `${lost.toLocaleString()} not confirmed. Check Gmail.` : "",
    same ? `${same.toLocaleString()} not changed.` : "",
    why === "outdated" ? "Your agent needs an update." : "",
  ].filter(Boolean).join(" ");
}

/** One change to many conversations at a time. Leaving Mail stops it after the group on its way, and says so. */
export function useMailBulk(
  changes: MailInboxChanges,
  onDone: (outcome: BulkOutcome) => void,
  onBatch: (action: MailInboxAction, batch: ChangeOutcome) => void,
) {
  const [bulk, setBulk] = useState<Bulk | null>(null);
  const job = useRef<AbortController | null>(null);
  const here = useRef(true);
  const finished = useRef(onDone);
  useEffect(() => { finished.current = onDone; }, [onDone]);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; job.current?.abort(); };
  }, []);
  const start = useCallback((action: MailInboxAction, items: readonly ChangeTarget[], undoing = false) => {
    if (job.current || !items.length) return;
    const controller = new AbortController();
    const generation = snapshotVaultUnlockGeneration();
    const release = subscribeVaultSessionEpoch(() => {
      if (!isVaultUnlockGenerationCurrent(generation)) controller.abort();
    });
    job.current = controller;
    setBulk({ action, undoing, total: items.length, done: 0, stopping: false, outcome: null });
    void changeMany(changes, action, items, controller.signal, (done, batch) => {
      onBatch(action, batch);
      if (here.current && isVaultUnlockGenerationCurrent(generation)) setBulk((now) => now && { ...now, done });
    }, undoing).then((outcome) => {
      release();
      job.current = null;
      if (!isVaultUnlockGenerationCurrent(generation)) {
        if (here.current) setBulk(null);
        return;
      }
      if (!here.current) return void (outcome.left.length && failedNotice(outcomeCopy(action, undoing, outcome)));
      setBulk((now) => now && { ...now, done: outcome.done.length, outcome });
      finished.current(outcome);
    });
  }, [changes, onBatch]);
  const stop = useCallback(() => { job.current?.abort(); setBulk((now) => now && { ...now, stopping: true }); }, []);
  const close = useCallback(() => setBulk(null), []);
  return { bulk, running: Boolean(bulk && !bulk.outcome), start, stop, close };
}

/** Where the choice was: how far a change to many is, then what it came to, with its Undo. */
export function MailBulkBar({ bulk, onStop, onUndo, onClose }: {
  bulk: Bulk;
  onStop: () => void;
  onUndo: (action: MailInboxAction, items: readonly ChangeTarget[]) => void;
  onClose: () => void;
}) {
  const { action, undoing, total, done, stopping, outcome } = bulk;
  return (
    <div role="group" aria-label="Changing many emails" className={styles.selection}>
      <div className={styles.progress}>
        <p role="status">{outcome ? outcomeCopy(action, undoing, outcome)
          : `${stopping ? "Stopping" : undoing ? "Putting back" : WORDS[action]!.doing}. ${done.toLocaleString()} of ${total.toLocaleString()} done.`}</p>
        {outcome ? null : <progress aria-label="Done so far" max={total} value={done} />}
      </div>
      {outcome ? (
        <>
          {outcome.done.length && !undoing ? <button type="button" onClick={() => onUndo(undoOf[action], outcome.done)}>Undo</button> : null}
          <button type="button" onClick={onClose}>Close</button>
        </>
      ) : <button type="button" disabled={stopping} onClick={onStop}>Stop</button>}
    </div>
  );
}

export type BulkAsked = { action: MailInboxAction; items: readonly ChangeTarget[]; /** More than one page, so it takes a while. */ many: boolean };

/** Asks before many conversations change, with exactly how many. */
export function MailBulkQuestion({ asked, onClose, onYes }: { asked: BulkAsked | null; onClose: () => void; onYes: (asked: BulkAsked) => void }) {
  const { fullOf } = useMailboxNames();
  // Its words stay while it closes.
  const [shown, setShown] = useState(asked);
  if (asked && asked !== shown) setShown(asked);
  if (!shown) return null;
  const { action, items, many } = shown;
  const words = WORDS[action]!;
  const where = [...new Set(items.map((item) => fullOf(item.box.address)))].join(" and ");
  const minutes = many ? bulkMinutes(action, items) : 0;
  return (
    <AlertDialog open={asked !== null} onOpenChange={(next) => { if (!next) onClose(); }}>
      <TaskAlertDialogContent taskSize="confirm" className={`${workspace.typography} ${workspace.portal}`}>
        <AlertDialogHeader>
          <AlertDialogTitle>{words.ask(items.length === 1 ? "1 email" : `${items.length.toLocaleString()} emails`)}</AlertDialogTitle>
          <AlertDialogDescription>
            {action === "trash" ? `They move to Trash in ${where}. You can restore them from there.` : `This changes them in ${where}.`}
            {many ? ` ${minutes > 1 ? `It takes about ${minutes} minutes. ` : ""}Keep Mail open until it is done. You can undo it then.` : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="action">Cancel</AlertDialogCancel>
          <AlertDialogAction size="flow" variant={action === "trash" ? "destructive" : undefined} onClick={() => onYes(shown)}>{words.button}</AlertDialogAction>
        </AlertDialogFooter>
      </TaskAlertDialogContent>
    </AlertDialog>
  );
}
