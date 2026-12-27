"use client";

import { useRef, useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { Loader2, Plus } from "@/components/icons";
import { useMailBanner } from "./mail-hero";
import styles from "./mail-manage-mailboxes.module.css";
import mailStyles from "./mail-workspace.module.css";

export type ManagedMailbox = {
  id: string;
  email: string;
  /** Whether it is connected, whether it is the primary one, and what One may do with it. */
  detail: string;
  needsSignIn?: boolean;
};

/**
 * Where a mailbox is disconnected. The mailbox menu cannot hold this: with several
 * mailboxes a Disconnect row there would not say which one it removes. Here every
 * mailbox is listed by its address and removed one at a time, and the confirmation
 * names the address again before anything is deleted.
 */
export function MailManageMailboxes({
  open,
  onOpenChange,
  inMenu = false,
  bannerHere = true,
  mailboxes,
  busy,
  onDisconnect,
  onSignIn,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The mailbox menu opens this. Without that menu, a button here does. */
  inMenu?: boolean;
  /** Only the Overview has a banner to bring back. */
  bannerHere?: boolean;
  mailboxes: readonly ManagedMailbox[];
  busy: boolean;
  /** Resolves true once that one mailbox is disconnected. */
  onDisconnect: (id: string) => Promise<boolean>;
  /** Signs in again to a mailbox that cannot be read. */
  onSignIn?: (id: string) => void;
  /** Connects another mailbox. Absent when no more fit. */
  onAdd?: () => void;
}) {
  const [bannerOn, showBanner] = useMailBanner();
  const banner = bannerOn || !bannerHere;
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const disconnectTrigger = useRef<HTMLButtonElement | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const pending = mailboxes.find((box) => box.id === pendingId) ?? null;

  const close = () => {
    if (working) return;
    onOpenChange(false);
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
        if (mailboxes.length <= 1) onOpenChange(false);
      }
    } finally {
      setWorking(false);
    }
  };

  return (
    <>
      {inMenu && banner ? null : (
        <div className={styles.footer}>
          {inMenu ? null : <button type="button" className={styles.trigger} onClick={() => onOpenChange(true)}>Manage mailboxes</button>}
          {banner ? null : <button type="button" className={styles.trigger} onClick={() => showBanner(true)}>Show banner</button>}
        </div>
      )}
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
          <ul ref={list} className={styles.list}>
            {mailboxes.map((box) => (
              <li key={box.id} className={styles.row}>
                <span className={styles.mailbox}>
                  <span className={styles.address}>{box.email}</span>
                  <span className={styles.detail}>{box.detail}</span>
                </span>
                {box.needsSignIn && onSignIn ? (
                  <button type="button" className={styles.signIn} disabled={busy} aria-label={`Sign in to ${box.email}`}
                    onClick={() => { close(); onSignIn(box.id); }}>
                    Sign in
                  </button>
                ) : null}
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
            // The row is gone once its mailbox is disconnected.
            requestAnimationFrame(() => {
              const row = disconnectTrigger.current;
              if (row?.isConnected) row.focus();
              else list.current?.querySelector("button")?.focus();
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
