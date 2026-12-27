"use client";

import { useId, useRef, useState, type ReactNode } from "react";

import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";
import { AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { AlertTriangle, ArrowRightLeft, Check, FileText, Loader2, PenLine, X } from "@/components/icons";
import type { UpdateItem } from "@/lib/mail/mail-brief-client";
import { cardBadge, cardNotes, firstName } from "@/lib/mail/mail-card-badge";
import { formatMailMoment } from "@/lib/mail/mail-overview-copy";
import { localInstant, updateStamp } from "@/lib/mail/mail-reminder-model";
import { mailStamp } from "@/lib/mail/mail-time";
import type { DraftRequest } from "./mail-brief";
import { threadTarget, type WhyTarget } from "./mail-brief-why";
import { draftIntent } from "./mail-draft-intent";
import { MailOriginTag } from "./mail-origin-tag";
import { dismissWithUndo } from "./mail-undo";
import { LIST_FIRST, MailListFooter, MailListLine, useSpots } from "./mail-list";
import styles from "./mail-list.module.css";
import brief from "./mail-brief.module.css";
import mailStyles from "./mail-workspace.module.css";

const RECENT_DAYS = 7;

export type UpdateActions<T> = { remove: (items: T[]) => Promise<void>; restore: (items: T[]) => Promise<void> };

type Entry = {
  key: string;
  /** Changes when the same notice comes again, so a row the owner cleared can return. */
  version: string;
  title: string;
  on: string | null;
  at: string | null;
  mail: UpdateItem;
};

function mailEntry(item: UpdateItem): Entry {
  // The moment of the email the update is about. An agent that only sends the day leaves it out.
  const at = item.evidence.flatMap((row) => (row.at && row.on === item.on ? [row.at] : [])).sort().at(-1) ?? null;
  const key = `${item.origin?.account ?? ""}/${item.origin?.connection ?? ""}/${item.id}`;
  return { key, version: `${key}/${updateStamp(item) ?? ""}`, title: item.title, on: item.on, at, mail: item };
}

const instant = (entry: Entry) => (entry.at ? Date.parse(entry.at) : entry.on ? localInstant(entry.on, "12:00")?.getTime() : null) || 0;
const daysBefore = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);

/** Green only for a real yes from a person. A notice nobody can be thanked for is news, not a success. */
function lookOf(entry: Entry) {
  const { kind, action, priority } = entry.mail;
  if (kind === "approval" || (kind === "confirmation" && action.kind === "thank")) return { Icon: Check, tone: "done", kind } as const;
  if (priority?.level === "urgent") return { Icon: AlertTriangle, tone: "warning", kind } as const;
  if (kind === "change") return { Icon: ArrowRightLeft, tone: "accent", kind } as const;
  return { Icon: FileText, tone: "neutral", kind } as const;
}

type RowProps = {
  entry: Entry;
  now: Date;
  busy: boolean;
  failure: string | null;
  onWhy: (target: WhyTarget) => void;
  onDraft: (request: DraftRequest) => void;
  onDraftIntent?: (request: DraftRequest) => void;
  onDismiss?: () => void;
};

function UpdateRow({ entry, now, busy, failure, onWhy, onDraft, onDraftIntent, onDismiss }: RowProps) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const { Icon, tone, kind } = lookOf(entry);
  const { mail } = entry;
  const thank = mail.action.kind === "thank" ? { key: mail.id, sourceId: mail.action.sourceId, draft: mail.action.draft } : null;
  // A notice the owner can only read has no badge to act on, even when Gmail marked it important.
  const badge = thank ? cardBadge(mail.priority, mail.signals) : null;
  const source = mail.evidence[0];
  const stamp = mailStamp(entry.at, entry.on, now);
  const openThread = source ? () => onWhy(threadTarget(entry.title, source)) : undefined;
  const body = (
    <>
      <MailListLine
        Icon={Icon}
        tone={tone}
        kind={kind}
        title={entry.title}
        note={mail.person.replace(/\s*<[^>]*>/, "") || mail.person}
        end={stamp ? (
          <time className={styles.time} dateTime={entry.at ?? entry.on ?? undefined} title={formatMailMoment(entry.at) ?? undefined} data-testid="update-time">{stamp}</time>
        ) : null}
        onTitle={openThread}
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
        data-swipe-through=""
        data-testid="update-open"
      >
        {onDismiss ? (
          <button type="button" className={styles.dismiss} aria-label={`Dismiss ${entry.title}`} onClick={onDismiss} data-testid="update-dismiss">
            <X aria-hidden="true" className="size-4" />
          </button>
        ) : null}
      </MailListLine>
      <div id={detailId} hidden={!open} className={styles.detail}>
        {open ? (
          <>
            <p>{mail.line}</p>
            {mail.repeatCount ? <p data-testid="update-repeat">Repeated {mail.repeatCount} times</p> : null}
            <MailOriginTag origin={mail.origin} wrap />
            <div className={styles.actions}>
              {openThread ? (
                <button type="button" className={brief.link} onClick={openThread} data-testid="update-view-email">
                  View conversation
                </button>
              ) : null}
              {thank ? (
                <button type="button" className={brief.link} disabled={busy} aria-busy={busy} onClick={() => onDraft(thank)} {...draftIntent(onDraftIntent, thank)} data-testid="update-action">
                  {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <PenLine aria-hidden="true" className="size-4" />}
                  {busy ? "Preparing…" : `Thank ${firstName(mail.person)}`}
                </button>
              ) : null}
              {badge ? (
                <button type="button" className={brief.badge} onClick={() => onWhy({ title: entry.title, reason: mail.line, lines: cardNotes(mail.priority, mail.signals), evidence: mail.evidence })} aria-label={`${badge.label}. Why am I seeing this?`} data-testid="update-badge" data-badge={badge.kind}>
                  {badge.label}
                </button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {failure ? <p className={brief.fail} role="alert">{failure}</p> : null}
    </>
  );
  return onDismiss ? (
    // Swipe one way to remove, the other to keep, or hold to confirm: the Feed's gesture beside the visible button.
    <SwipeKeepRemoveRow region label={entry.title} confirmTitle="Dismiss this update?" className={styles.row} testId="update-row" onRemove={onDismiss}>
      {body}
    </SwipeKeepRemoveRow>
  ) : (
    <li className={styles.row} data-testid="update-row">{body}</li>
  );
}

/** What changed, without the noise. It is the last section, so it can fill from the first update on without moving a row. */
export function MailUpdates({
  updates, reserve, loading, away = false, ended, now, state,
  actions, draftBusy, draftFailure, ...rowProps
}: {
  updates: UpdateItem[];
  /** The first check still runs, see `useSpots`. */
  reserve: boolean;
  loading: boolean;
  /** There is no answer yet. */
  away?: boolean;
  /** The check finished and covered everything, so an empty list means there is nothing. */
  ended: boolean;
  now: Date;
  /** What to say instead of a list when the check failed. */
  state?: ReactNode;
  /** Hiding updates and bringing them back. Without it nothing can be dismissed. */
  actions?: UpdateActions<UpdateItem>;
  draftBusy: string | null;
  draftFailure: { key: string; message: string } | null;
} & Pick<RowProps, "onWhy" | "onDraft" | "onDraftIntent">) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState(LIST_FIRST);
  const [asking, setAsking] = useState(false);
  const cleared = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);

  const cutoff = daysBefore(now, RECENT_DAYS).getTime();
  const recent = (entry: Entry) => instant(entry) >= cutoff;
  const entries = updates.map(mailEntry)
    .filter((entry) => !hidden.has(entry.version))
    .sort((a, b) => instant(b) - instant(a));
  const spots = useSpots(entries.filter(recent).map((entry) => entry.key), { limit: LIST_FIRST, reserve, loading, away, grows: true, pressing: (key) =>
    entries.some((entry) => entry.key === key && entry.mail.priority?.level === "urgent") });
  const { waiting, release } = spots;
  const fresh = [...spots.shown, ...spots.rest].flatMap((key) => entries.find((entry) => entry.key === key) ?? []);
  // Something older only joins the end, behind "Show more", so it needs no button.
  const list = [...fresh, ...entries.filter((entry) => !recent(entry))];
  const visible = shown === LIST_FIRST ? fresh.slice(0, LIST_FIRST) : list.slice(0, shown);

  const hide = (rows: Entry[], on: boolean) =>
    setHidden((current) => {
      const next = new Set(current);
      for (const row of rows) if (on) next.add(row.version); else next.delete(row.version);
      return next;
    });
  const save = (rows: Entry[], change: "remove" | "restore") => actions![change](rows.map((row) => row.mail));
  const clear = (rows: Entry[]) =>
    dismissWithUndo(rows.length === 1 ? `Update dismissed: ${rows[0]!.title}` : `${rows.length} updates cleared`, {
      hide: () => hide(rows, true),
      show: () => hide(rows, false),
      remove: () => save(rows, "remove"),
      restore: () => save(rows, "restore"),
    });

  return (
    <section className={brief.section} aria-labelledby="brief-updates-title">
      <div className={brief.head}>
        <h2 id="brief-updates-title" ref={heading} tabIndex={-1} className={`${brief.h2} ${styles.heading}`}>Recent updates</h2>
        <div className={styles.tools}>
          <span aria-live="polite">
            {waiting.length ? (
              <button type="button" className={styles.fresh} data-testid="updates-new" onClick={() => {
                release();
                heading.current?.focus({ preventScroll: true });
              }}>
                {waiting.length} new
              </button>
            ) : null}
          </span>
          {actions && list.length > 1 ? (
            <button type="button" className={brief.link} data-testid="updates-clear" aria-haspopup="dialog" onClick={() => { cleared.current = false; setAsking(true); }}>
              Clear all
            </button>
          ) : null}
        </div>
      </div>
      {list.length ? (
        <div className={styles.panel}>
          {visible.length ? (
            <ul className={styles.list} data-testid="updates-list">
              {visible.map((entry) => (
                <UpdateRow
                  key={entry.key}
                  entry={entry}
                  now={now}
                  busy={draftBusy === entry.mail.id}
                  failure={draftFailure && draftFailure.key === entry.mail.id ? draftFailure.message : null}
                  {...rowProps}
                  onDismiss={actions ? () => {
                    clear([entry]);
                    heading.current?.focus({ preventScroll: true });
                  } : undefined}
                />
              ))}
            </ul>
          ) : <p className={styles.quiet} role="status">Nothing new in the last {RECENT_DAYS} days.</p>}
          <MailListFooter name="updates" visible={visible.length} total={list.length} shown={shown} onShow={(count) => {
            // The rows on screen came as they were found. Asked for more, the newest go first.
            if (spots.reserved) release();
            setShown(count);
          }} />
        </div>
      ) : state ?? (loading ? (
        <p className={brief.state} role="status" data-testid="updates-checking">Looking for changes</p>
      ) : ended && !entries.length ? (
        <p className={brief.state} role="status">No changes to report.</p>
      ) : null)}
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <TaskAlertDialogContent taskSize="confirm" className={`${mailStyles.typography} ${mailStyles.portal}`} onCloseAutoFocus={(event) => {
          // The button that asked is gone with the list.
          if (!cleared.current) return;
          event.preventDefault();
          heading.current?.focus({ preventScroll: true });
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear all {list.length} updates?</AlertDialogTitle>
            <AlertDialogDescription>
              This hides every update in this list, also those not on screen.{waiting.length ? ` The ${waiting.length} new ${waiting.length === 1 ? "one stays" : "ones stay"}.` : ""} Your emails stay where they are.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="action">Cancel</AlertDialogCancel>
            <Button type="button" size="flow" variant="destructive" onClick={() => { cleared.current = true; setAsking(false); clear(list); }}>Clear all</Button>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </section>
  );
}
