"use client";

import { useState } from "react";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronLeft } from "@/components/icons";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";
import styles from "./mail-review.module.css";

const tones = ["Professional", "Friendly", "Firm", "Brief"] as const;

export type MailDraftGuidanceProps = {
  item: AttentionItem;
  address?: string | null;
  onClose: () => void;
  onBack?: () => void;
  returnFocus?: HTMLButtonElement;
  onSelect: (item: AttentionItem, instructions?: string) => void;
};

/** Only the writing instructions leave this view. The mailbox determines all recipients at review. */
export function MailDraftGuidance({ item, address, onClose, onBack, returnFocus, onSelect }: MailDraftGuidanceProps) {
  const [line, setLine] = useState("");
  const [tone, setTone] = useState<(typeof tones)[number]>("Professional");
  const follow = item.kind === "follow_up";
  const from = item.origin?.address || address;
  const source = item.evidence.find(row => row.sourceId === item.action.sourceId);
  const to = source?.direction === "sent" ? item.person : source?.senderAddress ?? source?.from;
  const suggestions = follow
    ? ["Ask for an update on this request", "Ask when we can expect it"]
    : ["Acknowledge the request without making a commitment", "Ask for more details"];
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
      surfaceClassName={styles.surface}
      desktopMaxWidthClassName="sm:!max-w-[560px]"
      mobilePresentation="sheet"
      headerTextOverflow="wrap"
    >
      <form
        className={styles.guidance}
        onSubmit={event => {
          event.preventDefault();
          const note = line.trim();
          onSelect(item, `Style: ${tone}.${note ? ` Owner instruction: ${note}` : ""}`);
        }}
      >
        <div className={styles.heading}>
          <span className={styles.mark}><HushhMark className="size-6" aria-hidden="true" /></span>
          <h3>{item.title}</h3>
        </div>
        <p>{item.summary || item.reason}</p>
        <div className={styles.addresses}>
          {from && <p>From <bdi>{from}</bdi></p>}
          {to && <p>To <bdi>{to}</bdi></p>}
        </div>
        <label className={styles.prompt}>
          <strong>What would you like to say?</strong>
          <span>One will draft the email for your review.</span>
          <textarea rows={3} maxLength={240} placeholder="Write your own instruction" value={line}
            onChange={event => setLine(event.target.value)} />
        </label>
        <div className={styles.suggestions}>
          {suggestions.map(text => (
            <button key={text} type="button" aria-pressed={line === text}
              onClick={() => setLine(line === text ? "" : text)}>{text}</button>
          ))}
        </div>
        <div role="group" aria-label="Style" className={styles.tones}>
          <span>Style</span>
          {tones.map(style => (
            <button key={style} type="button" aria-pressed={tone === style} onClick={() => setTone(style)}>
              {style}
            </button>
          ))}
        </div>
        <button type="submit" className={styles.write}>
          {follow ? "Write my follow-up" : "Write my reply"}
        </button>
      </form>
    </AdaptiveDetailSurface>
  );
}
