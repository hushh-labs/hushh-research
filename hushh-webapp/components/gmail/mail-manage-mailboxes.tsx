"use client";

import { useRef, useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { Loader2, Plus } from "@/components/icons";
import { useMailBanner } from "./mail-hero";
import styles from "./mail-manage-mailboxes.module.css";
import mailStyles from "./mail-workspace.module.css";

export type ManagedMailbox = { id: string; email: string };

/**
 * Where a mailbox is disconnected. The mailbox menu cannot hold this: with several
 * mailboxes a Disconnect row there would not say which one it removes. Here every
 * mailbox is listed by its address and removed one at a time, and the confirmation
 * names the address again before anything is deleted.
 */
export function MailManageMailboxes({
  mailboxes,
  busy,
  onDisconnect,
  onAdd,
}: {
  mailboxes: readonly ManagedMailbox[];
  busy: boolean;
  /** Resolves true once that one mailbox is disconnected. */
  onDisconnect: (id: string) => Promise<boolean>;
  /** Connects another mailbox. Absent when no more fit. */
  onAdd?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [banner, showBanner] = useMailBanner();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const disconnectTrigger = useRef<HTMLButtonElement | null>(null);
  const managerTrigger = useRef<HTMLButtonElement | null>(null);
  const pending = mailboxes.find((box) => box.id === pendingId) ?? null;

  const close = () => {
    if (working) return;
    setOpen(false);
    setPendingId(null);
  };
  const confirm = async () => {
    if (!pending || working) return;
    setWorking(true);
    try {
      const done = await onDisconnect(pending.id);
      if (done) {
        setPendingId(null);
        // The last mailbox is gone: there is nothing left to manage.
        if (mailboxes.length <= 1) setOpen(false);
      }
    } finally {
      setWorking(false);
    }
  };

  return (
    <>
      <div className={styles.footer}>
        <button ref={managerTrigger} type="button" className={styles.trigger} onClick={() => setOpen(true)} data-testid="mail-manage-mailboxes">
          Manage mailboxes
        </button>
        {banner ? null : <button type="button" className={styles.trigger} onClick={() => showBanner(true)}>Show banner</button>}
      </div>
      <AdaptiveDetailSurface
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        title="Mailboxes"
        mobilePresentation="sheet"
        desktopMaxWidthClassName="sm:!max-w-[560px]"
        surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`}
        bodyClassName={styles.body}
      >
          <ul className={styles.list}>
            {mailboxes.map((box) => (
              <li key={box.id} className={styles.row}>
                <span className={styles.address}>{box.email}</span>
                <button
                  type="button"
                  className={styles.disconnect}
                  disabled={busy}
                  aria-label={`Disconnect ${box.email}`}
                  onClick={event => { disconnectTrigger.current = event.currentTarget; setPendingId(box.id); }}
                  data-testid="mail-disconnect-mailbox"
                >
                  Disconnect
                </button>
              </li>
            ))}
          </ul>
          {onAdd ? (
            <button type="button" className={styles.add} disabled={busy} onClick={() => { close(); onAdd(); }} data-testid="mail-manage-add">
              <Plus aria-hidden="true" className="size-4" />
              Add account
            </button>
          ) : null}
      </AdaptiveDetailSurface>
      <AlertDialog open={pending !== null} onOpenChange={next => { if (!next && !working) setPendingId(null); }}>
        <TaskAlertDialogContent
          taskSize="confirm"
          data-testid="mail-disconnect-confirm"
          className={`${mailStyles.typography} ${mailStyles.portal}`}
          onCloseAutoFocus={event => {
            event.preventDefault();
            // The last mailbox may have removed the manager and its row.
            requestAnimationFrame(() => {
              const row = disconnectTrigger.current;
              if (row?.isConnected) row.focus();
              else managerTrigger.current?.focus();
              disconnectTrigger.current = null;
            });
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {pending?.email}?</AlertDialogTitle>
            <AlertDialogDescription>
              One stops reading it and deletes its receipts and summaries. Other mailboxes and private memory stay.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="action" disabled={working}>Keep connected</AlertDialogCancel>
            <AlertDialogAction size="flow" variant="destructive" disabled={working}
              onClick={event => { event.preventDefault(); void confirm(); }}
              data-testid="mail-disconnect-confirm-action">
              {working ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </>
  );
}
