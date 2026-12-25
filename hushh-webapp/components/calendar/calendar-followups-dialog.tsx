"use client";

import { useState, type ReactNode } from "react";
import { ChevronRight, Mail } from "@/components/icons";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { DialogTitle } from "@/components/ui/dialog";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { MailThread } from "@/components/gmail/mail-thread";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { InsightsFrame } from "./calendar-insights-sheets";
import sheet from "./calendar-insights-sheets.module.css";
import styles from "./calendar-followups-dialog.module.css";

export type FollowupTab = "all" | "you" | "waiting";

/** One open step, from a meeting or from an email, as the Follow-ups list shows it. */
export type FollowupEntry = {
  id: string;
  title: string;
  waiting: boolean;
  /** "You · Due today", or the person the owner is waiting on. */
  eyebrow: string;
  /** Where it came from: "Weekly review · 11 Dec 2026". */
  source: string;
  onOpenSource?: () => void;
  action: { label: "View request" | "Draft mail"; run: () => void };
  canMarkDone: boolean;
};

const pill = (tone: "primary" | "soft") => `${sheet.pill} ${tone === "primary" ? sheet.primary : sheet.soft}`;

/** Every open step, on one list: all of them, the owner's, or the ones waiting on someone else. */
export function FollowupsDialog({ entries, initialTab, checking, busy, onMarkDone, onClose, emailLink, failed }: {
  entries: FollowupEntry[]; initialTab: FollowupTab; checking: boolean; busy: string | null;
  onMarkDone: (id: string) => void; onClose: () => void; emailLink?: () => void; failed?: string;
}) {
  const [tab, setTab] = useState<FollowupTab>(initialTab);
  const counts = { all: entries.length, you: entries.filter(item => !item.waiting).length, waiting: entries.filter(item => item.waiting).length };
  const shown = entries.filter(item => tab === "all" || (tab === "waiting") === item.waiting);
  return <InsightsFrame title="Follow-ups" onClose={onClose} library>
    <SegmentedTabs ariaLabel="Follow-ups" variant="filter" value={tab} onValueChange={value => setTab(value as FollowupTab)} options={[
      { value: "all", label: `All (${counts.all})` },
      { value: "you", label: `For you (${counts.you})` },
      { value: "waiting", label: `Waiting on others (${counts.waiting})` },
    ]} />
    {failed ? <p className={sheet.problem} role="alert">{failed}</p> : null}
    {shown.length ? <ul className={styles.tasks}>{shown.map(entry => <li key={entry.id} className={styles.task}>
      <p className={styles.eyebrow}>{entry.eyebrow}</p>
      <p className={styles.title}>{entry.title}</p>
      {entry.source ? entry.onOpenSource
        ? <button type="button" className={styles.link} onClick={entry.onOpenSource}>{entry.source}<ChevronRight aria-hidden size={14} strokeWidth={2} /></button>
        : <p className={styles.source}>{entry.source}</p> : null}
      <div className={styles.actions}>
        <MorphyButton type="button" variant="none" effect="fade" size="compact" className={pill("primary")} disabled={busy === entry.id} onClick={entry.action.run}>{entry.action.label}</MorphyButton>
        {entry.canMarkDone ? <MorphyButton type="button" variant="none" effect="fade" size="compact" className={pill("soft")} disabled={busy === entry.id} onClick={() => onMarkDone(entry.id)}>{busy === entry.id ? "Saving…" : "Mark done"}</MorphyButton> : null}
      </div>
    </li>)}</ul> : <p className={sheet.empty} role="status">{checking ? "Checking your follow-ups…"
      : tab === "waiting" ? "You are not waiting on anyone." : "Nothing open. When a meeting or an email leaves you a next step, it shows here."}</p>}
    {emailLink ? <button type="button" className={sheet.emailRow} onClick={emailLink}><Mail aria-hidden size={18} strokeWidth={1.75} />Follow-ups from email</button> : null}
  </InsightsFrame>;
}

/** One request, in its own words: who asked, what they wrote, when it is due and what to do next. */
export function RequestDetail({ title, from, quote, note, sendBy, links, children, actions, failed }: {
  title: string; from: string; quote?: string; note?: string; sendBy?: string;
  links?: { label: string; run: () => void }[]; children?: ReactNode; actions: ReactNode; failed?: string;
}) {
  return <div className={styles.detail}>
    <DialogTitle className={styles.detailTitle}>{title}</DialogTitle>
    <p className={styles.source}>{from}</p>
    {quote ? <blockquote className={styles.quote}>{quote}</blockquote> : null}
    {note && note !== quote ? <p className={styles.note}>{note}</p> : null}
    {sendBy ? <p className={styles.sendBy}>{sendBy}</p> : null}
    {links?.length ? <div className={styles.links}>{links.map(link => <button key={link.label} type="button" className={styles.link} onClick={link.run}>
      {link.label}<ChevronRight aria-hidden size={14} strokeWidth={2} />
    </button>)}</div> : null}
    {children}
    {failed ? <p className={sheet.problem} role="alert">{failed}</p> : null}
    {actions ? <div className={styles.detailActions}>{actions}</div> : null}
  </div>;
}

/** The email itself, as Mail shows it: the whole conversation, its links, pictures and files. */
export function RequestEmail({ box, source, subject, sender, onReply, onClose }: {
  box: FollowupMailbox; source: string; subject?: string; sender?: string; onReply?: (source: string) => void; onClose: () => void;
}) {
  return <AdaptiveDetailSurface open title="Email" onOpenChange={open => { if (!open) onClose(); }} mobilePresentation="dialog"
    desktopMaxWidthClassName="sm:!max-w-[720px]" surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`}>
    <MailThread box={box} source={source} subject={subject} sender={sender} marked={source} keepOpen onReply={onReply} />
  </AdaptiveDetailSurface>;
}
