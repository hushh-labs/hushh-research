"use client";

import { useEffect, useState } from "react";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronLeft } from "@/components/icons";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";
import { draftTones, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { MailFollowupsService, type DraftTone, type DraftWriting } from "@/lib/services/mail-followups-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { MailboxFullName } from "./mailbox-name";
import styles from "./mail-review.module.css";
import mailStyles from "./mail-workspace.module.css";

type WritingProps = {
  mailbox?: FollowupMailbox;
  source: string;
  title: string;
  summary?: string;
  from?: string | null;
  to?: string;
  purpose: DraftWriting["purpose"];
  directions?: typeof MailFollowupsService.directions;
  submitLabel: string;
  onWrite: (writing: DraftWriting) => void;
};

/** A choice is a writing instruction. Only the subsequent review can authorize a send. */
export function MailWritingForm({ mailbox, source, title, summary, from, to, purpose, directions, submitLabel, onWrite }: WritingProps) {
  const [writing, setWriting] = useState<DraftWriting>({ tone: "Professional", purpose });
  const epoch = snapshotVaultSessionEpoch();
  return (
    <form className={styles.guidance} onSubmit={event => {
      event.preventDefault();
      if (!isVaultSessionEpochCurrent(epoch)) return;
      onWrite(writing);
    }}>
      <div className={styles.heading}>
        <span className={styles.mark}><HushhMark className="size-6" aria-hidden="true" /></span>
        <h3>{title}</h3>
      </div>
      {summary && <p>{summary}</p>}
      <div className={styles.addresses}>
        {from && <p>From <bdi><MailboxFullName address={from} /></bdi></p>}
        {to && <p>To <bdi>{to}</bdi></p>}
      </div>
      <MailWritingFields mailbox={mailbox} source={source} title={title} directions={directions}
        writing={writing} onChange={setWriting} onChoose={onWrite} />
      <button type="submit" className={styles.write}>{submitLabel}</button>
    </form>
  );
}

type FieldsProps = Pick<WritingProps, "mailbox" | "source" | "title" | "directions"> & {
  writing: DraftWriting;
  onChange: (value: DraftWriting) => void;
  /** Immediate drafts open review. A deferred plan keeps the choice editable until confirmed. */
  onChoose?: (value: DraftWriting) => void;
  busy?: boolean;
};

export function MailWritingFields({ mailbox, source, title, directions, writing, onChange, onChoose, busy }: FieldsProps) {
  const { tone, purpose, note = "" } = writing;
  const [previous, setPrevious] = useState<string>();
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ key: string; options: string[] }>();
  const epoch = snapshotVaultSessionEpoch();
  const account = mailbox?.account, connection = mailbox?.connection, address = mailbox?.address;
  const key = JSON.stringify([epoch, account, connection, source, title, purpose, tone, attempt]);
  const available = !!(directions && account && connection && address);
  const options = available ? result?.key === key ? result.options : undefined : [];

  useEffect(() => {
    if (!directions || !account || !connection || !address) return;
    const controller = new AbortController();
    const { signal } = controller;
    function show(choices: string[]) {
      if (!signal.aborted && isVaultSessionEpochCurrent(epoch)) setResult({ key, options: choices });
    }
    // An interrupted mount or rapid tone change must never populate a different request.
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return directions({ account, connection, address }, source, title, { tone, purpose }, signal);
    }).then(show, () => show([]));
    return () => controller.abort();
  }, [directions, account, connection, address, source, title, purpose, tone, key, epoch]);

  return (
    <div className={styles.guidance}>
      <label className={styles.prompt}>
        <strong>What would you like to say?</strong>
        <span>{onChoose
          ? "Choose a suggestion to open a draft for review, or write your own instruction."
          : "Choose a suggestion or add an instruction for your draft."}</span>
        <textarea rows={3} maxLength={240} aria-label="What would you like to say?"
          placeholder="Write your own instruction" value={note}
          onChange={event => { setPrevious(undefined); onChange({ ...writing, note: event.target.value }); }} />
      </label>
      <div className={styles.suggestions} aria-live="polite" aria-busy={!options}>
        {!options ? <p role="status">Reading the conversation for suggestions…</p> :
          options.length === 2 ? options.map(text => (
            <button key={text} type="button" disabled={busy} aria-pressed={onChoose ? undefined : note === text}
              onClick={() => {
                if (!isVaultSessionEpochCurrent(epoch)) return;
                if (onChoose) {
                  onChoose({ ...writing, note: text });
                  return;
                }
                const clear = note === text;
                onChange({ ...writing, note: clear ? previous ?? "" : text });
                setPrevious(clear ? undefined : previous ?? note);
              }}>{text}</button>
          )) : <>
            <p>Suggestions are unavailable. You can still write your own instruction.</p>
            {available && <button type="button" onClick={() => retry(value => value + 1)}>Try suggestions again</button>}
          </>}
      </div>
      <div role="group" aria-label="Style" className={styles.tones}>
        <span>Style</span>
        {draftTones.map(style => (
          <button key={style} type="button" aria-pressed={tone === style} onClick={() => {
            if (style === tone) return;
            onChange({ purpose, tone: style, note: previous ?? note });
            setPrevious(undefined);
          }}>
            {style}
          </button>
        ))}
      </div>
    </div>
  );
}

export type MailDraftGuidanceProps = {
  item: AttentionItem;
  mailbox?: FollowupMailbox;
  address?: string | null;
  onClose: () => void;
  onBack?: () => void;
  returnFocus?: HTMLButtonElement;
  onSelect: (item: AttentionItem, instructions?: string, tone?: DraftTone) => void;
};

export function MailDraftGuidance({ item, mailbox, address, onClose, onBack, returnFocus, onSelect }: MailDraftGuidanceProps) {
  const follow = item.kind === "follow_up";
  const origin = item.origin ?? mailbox;
  const source = item.evidence.find(row => row.sourceId === item.action.sourceId);
  const to = source?.direction === "sent" ? item.person : source?.senderAddress ?? source?.from;
  return (
    <AdaptiveDetailSurface
      open
      title={follow ? "Follow up with One" : "Reply with One"}
      onOpenChange={open => { if (!open) onClose(); }}
      onCloseAutoFocus={event => {
        if (!returnFocus?.isConnected) return;
        event.preventDefault();
        if (!document.activeElement?.closest('[role="dialog"][data-state="open"]')) {
          returnFocus.focus({ preventScroll: true });
        }
      }}
      leading={
        <button type="button" className={styles.back} aria-label="Back" onClick={onBack ?? onClose}>
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
      }
      surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${styles.surface}`}
      desktopMaxWidthClassName="sm:!max-w-[560px]"
      mobilePresentation="sheet"
      headerTextOverflow="wrap"
    >
      <MailWritingForm
        key={JSON.stringify([origin?.account, origin?.connection, item.action.sourceId, item.id])}
        mailbox={origin}
        source={item.action.sourceId}
        title={item.title}
        summary={item.summary || item.reason}
        from={origin?.address ?? address}
        to={to}
        purpose={follow ? "follow_up" : "reply"}
        directions={MailFollowupsService.directions}
        submitLabel={follow ? "Write my follow-up" : "Write my reply"}
        onWrite={({ tone, note }) => onSelect(item, note, tone)}
      />
    </AdaptiveDetailSurface>
  );
}
