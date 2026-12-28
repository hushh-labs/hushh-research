"use client";

import { useId, useRef, useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { Loader2, PencilLine, Plus } from "@/components/icons";
import { cleanMailboxName, MAX_MAILBOX_NAME, startingMailboxName } from "@/lib/mail/mailbox-names";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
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
 * Where a mailbox is renamed and disconnected. The mailbox menu cannot hold this: with several
 * mailboxes a Disconnect row there would not say which one it removes. Here every
 * mailbox is listed by its name and address and removed one at a time, and the confirmation
 * says both again before anything is deleted.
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
  onRename,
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
  /** Rejects with what to tell the owner. An empty name gives the mailbox its starting one back. */
  onRename?: (id: string, name: string) => Promise<void>;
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
  const { nameOf, fullOf } = useMailboxNames();
  const field = useId();
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);
  /** The mailbox whose Rename button gets the focus back. */
  const renamed = useRef<string | null>(null);

  const stopRenaming = () => {
    renamed.current = renaming?.id ?? null;
    setRenaming(null);
    setProblem(null);
  };
  const rename = (box: ManagedMailbox) => {
    if (renaming?.name === nameOf(box.email)) return stopRenaming();
    const name = cleanMailboxName(renaming?.name ?? "");
    if (name && mailboxes.some((other) => other.id !== box.id && nameOf(other.email).toLowerCase() === name.toLowerCase())) {
      setProblem({ id: box.id, text: `Another mailbox is called ${name}.` });
      return;
    }
    stopRenaming();
    onRename?.(box.id, name).catch((error: Error) => setProblem({ id: box.id, text: error.message }));
  };

  const close = () => {
    if (working) return;
    onOpenChange(false);
    setPendingId(null);
    setRenaming(null);
    setProblem(null);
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
                {renaming?.id === box.id ? (
                  <form className={styles.rename} onSubmit={(event) => { event.preventDefault(); rename(box); }}>
                    <label htmlFor={field}>Name for {box.email}</label>
                    <input id={field} autoFocus autoComplete="off" enterKeyHint="done" maxLength={MAX_MAILBOX_NAME} value={renaming.name} placeholder={startingMailboxName(box.email)}
                      aria-invalid={problem?.id === box.id || undefined} aria-describedby={problem?.id === box.id ? `${field}-problem` : undefined}
                      onFocus={(event) => event.currentTarget.select()} onChange={(event) => { setRenaming({ id: box.id, name: event.target.value }); setProblem(null); }} />
                    <span className={styles.actions}>
                      <button type="button" className={styles.quiet} onClick={stopRenaming}>Cancel</button>
                      <button type="submit" className={styles.signIn}>Save</button>
                    </span>
                    {problem?.id === box.id ? <p id={`${field}-problem`} role="alert" className={styles.problem}>{problem.text}</p> : null}
                  </form>
                ) : (
                  <>
                    <span className={styles.mailbox}>
                      {nameOf(box.email) === box.email ? null : <span className={styles.name} title={nameOf(box.email)}>{nameOf(box.email)}</span>}
                      <span className={styles.address} title={box.email}>{box.email}</span>
                      <span className={styles.detail}>{box.detail}</span>
                      {problem?.id === box.id ? <span role="alert" className={styles.problem}>{problem.text}</span> : null}
                    </span>
                    <span className={styles.actions}>
                      {onRename && box.email.includes("@") ? (
                        <button type="button" className={styles.quiet} title="Rename" aria-label={`Rename ${fullOf(box.email)}`}
                          ref={(button) => { if (button && renamed.current === box.id) { renamed.current = null; button.focus(); } }}
                          onClick={() => { setProblem(null); setRenaming({ id: box.id, name: nameOf(box.email) }); }}>
                          <PencilLine aria-hidden="true" className="size-4" />
                        </button>
                      ) : null}
                      {box.needsSignIn && onSignIn ? (
                        <button type="button" className={styles.signIn} disabled={busy} aria-label={`Sign in to ${fullOf(box.email)}`}
                          onClick={() => { close(); onSignIn(box.id); }}>
                          Sign in
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={styles.disconnect}
                        disabled={busy}
                        aria-label={`Disconnect ${fullOf(box.email)}`}
                        onClick={event => { disconnectTrigger.current = event.currentTarget; setPendingId(box.id); }}
                        data-testid="mail-disconnect-mailbox"
                      >
                        Disconnect
                      </button>
                    </span>
                  </>
                )}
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
            <AlertDialogTitle>Disconnect {pending ? fullOf(pending.email) : ""}?</AlertDialogTitle>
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
