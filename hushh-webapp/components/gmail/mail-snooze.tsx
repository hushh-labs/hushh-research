"use client";

import { useState } from "react";

import { senderOf } from "@/lib/mail/mail-inbox-copy";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import type { Snoozed } from "@/lib/mail/mail-snooze-model";
import { BriefDialog, WhenChoices, snoozeOptions, whenLabel } from "./mail-brief-menu";
import styles from "./mail-inbox.module.css";

const TOLD_KEY = "hushh:mail-snooze-told";
const told = () => { try { return window.localStorage.getItem(TOLD_KEY) === "1"; } catch { return false; } };

/** Until when. The first time on a device it also says that Gmail is not changed. */
export function MailSnoozeDialog({ item, onClose, onPick }: { item: InboxItem | null; onClose: () => void; onPick: (item: InboxItem, until: Date) => void }) {
  return (
    <BriefDialog open={Boolean(item)} onOpenChange={(open) => { if (!open) onClose(); }} title="Snooze"
      description={told() ? undefined : "Hidden in One until then. Gmail still shows it."}>
      {item ? <Choices key={item.source} onPick={(until) => {
        try { window.localStorage.setItem(TOLD_KEY, "1"); } catch { /* It is said again next time. */ }
        onPick(item, until);
      }} /> : null}
    </BriefDialog>
  );
}

function Choices({ onPick }: { onPick: (until: Date) => void }) {
  const [now] = useState(() => new Date());
  return <WhenChoices options={snoozeOptions(now)} now={now} onPick={onPick} />;
}

/** What is snoozed now, soonest first. */
export function MailSnoozedDialog({ open, rows, onClose, onOpenMail, onWake }: {
  open: boolean;
  rows: readonly Snoozed[];
  onClose: () => void;
  onOpenMail: (item: InboxItem) => void;
  onWake: (item: InboxItem) => void;
}) {
  return (
    <BriefDialog open={open} onOpenChange={(next) => { if (!next) onClose(); }} title="Snoozed">
      {rows.length ? (
        <ul aria-label="Snoozed emails" className={styles.snoozed}>
          {rows.map(({ item, until }) => {
            const subject = item.subject.trim() || "No subject";
            return (
              <li key={item.source}>
                <button type="button" onClick={() => onOpenMail(item)}>
                  <b>{subject}</b>
                  <small>{senderOf(item)} · Back {whenLabel(until)}</small>
                </button>
                <button type="button" className={styles.link} aria-label={`Bring back ${subject}`} onClick={() => onWake(item)}>Bring back</button>
              </li>
            );
          })}
        </ul>
      ) : <p className={styles.empty}>Nothing is snoozed.</p>}
    </BriefDialog>
  );
}
