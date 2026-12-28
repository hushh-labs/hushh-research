"use client";

import { FileText, Mail } from "@/components/icons";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import { MailboxFullName } from "./mailbox-name";
import styles from "./mail-followup-dialog.module.css";

/**
 * A document arrived for a completed follow-up. One step at a time, one primary action:
 * open it, confirm the review, then draft the reply.
 */
export function MailFollowupDocument({
  title,
  item,
  address,
  busy,
  opened,
  onOpen,
  onReviewed,
  onDraft,
  onEmail,
}: {
  title: string;
  item: MailFollowup;
  address: string;
  busy: boolean;
  opened: boolean;
  onOpen: () => void;
  onReviewed: () => void;
  onDraft: () => void;
  onEmail: () => void;
}) {
  // A file that was read and confirmed has `received`; one that could not be read is `arrived`
  // and the follow-up stays open until the owner confirms it.
  const unsettled = !item.received && Boolean(item.arrived);
  const filename = item.received?.filename ?? item.arrived?.filename ?? "";
  const reviewed = Boolean(item.reviewed);
  const step = reviewed
    ? { label: "Draft reply", run: onDraft, state: "Reviewed" }
    : opened
      ? { label: "I’ve reviewed it", run: onReviewed, state: "Opened" }
      : { label: `Open ${filename}`, run: onOpen, state: "Not opened" };
  return (
    <div className={styles.body}>
      <p className={styles.mailbox}>
        <Mail aria-hidden="true" className="size-4 shrink-0" />
        <MailboxFullName address={address} />
      </p>
      <h3 className={styles.heading}>{title}</h3>
      <p className={styles.sub}>
        {unsettled || item.received?.review
          ? `${item.participant} sent a file. One could not read it, so check it is the right one.`
          : `${item.participant} sent the document.`}
      </p>
      <div className={styles.file}>
        <FileText aria-hidden="true" size={22} />
        <span>
          <strong>{filename}</strong>
          <small>{step.state}</small>
        </span>
        <button type="button" className={styles.link} disabled={busy} onClick={onEmail}>
          Email
        </button>
      </div>
      <div className={styles.footer}>
        <button type="button" className={styles.cta} disabled={busy} onClick={step.run}>
          {busy ? "Working…" : step.label}
        </button>
      </div>
    </div>
  );
}
