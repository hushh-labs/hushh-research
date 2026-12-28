"use client";

import { useState } from "react";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { Mail } from "@/components/icons";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";
import { MailDraftGuidance, type MailDraftGuidanceProps } from "./mail-draft-guidance";
import { MailboxName } from "./mailbox-name";
import styles from "./mail-review.module.css";
import mailStyles from "./mail-workspace.module.css";

type Props = Pick<MailDraftGuidanceProps, "address" | "mailbox" | "onClose" | "onSelect"> & {
  items: readonly AttentionItem[];
  guidance?: boolean;
};

export function MailReviewDialog({ items, address, mailbox, onClose, onSelect, guidance }: Props) {
  // Keep only the source key. A changed or disconnected lane cannot be selected from a stale snapshot.
  const [selected, setSelected] = useState<string>();
  const item = selected ? items.find(row => row.action.sourceId === selected) : undefined;
  if (item) {
    return <MailDraftGuidance item={item} mailbox={mailbox} address={address} onClose={onClose}
      onBack={() => setSelected(undefined)} onSelect={onSelect} />;
  }
  const allMail = items.some(row => row.origin);
  return (
    <AdaptiveDetailSurface
      open
      title="Emails to review"
      onOpenChange={open => { if (!open) onClose(); }}
      surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${styles.surface}`}
      desktopMaxWidthClassName="sm:!max-w-[560px]"
      mobilePresentation="sheet"
    >
      {address && !allMail && <p className={styles.address}><Mail size={14} aria-hidden="true" />{address}</p>}
      {!items.length && <p className={styles.address}>No emails to review here.</p>}
      <ul className={styles.reviews}>
        {items.map(row => (
          <li key={row.action.sourceId}>
            <button type="button" className={styles.review}
              onClick={() => guidance ? setSelected(row.action.sourceId) : onSelect(row)}>
              {row.origin?.address && <MailboxName className={styles.address} address={row.origin.address} />}
              <strong>{row.title}</strong>
              <span>{row.summary || row.reason}</span>
              <span>{row.kind === "follow_up" ? "Draft follow-up" : "Draft reply"}</span>
            </button>
          </li>
        ))}
      </ul>
    </AdaptiveDetailSurface>
  );
}
