"use client";

import { useEffect, useMemo, useState } from "react";

import { splitQuotedHistory } from "@/lib/mail/email-quoted";
import { formatBytes } from "@/lib/mail/mail-attachments";
import type { OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
import { readableEmailText } from "@/lib/mail/readable-email-text";
import { MailLinkedText } from "./mail-linked-text";
import styles from "./mail-brief.module.css";

/** The words a card quotes, found in a text whatever whitespace separates them. */
function quoteRange(text: string, quote: string): { start: number; end: number } | null {
  const words = quote.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const match = new RegExp(escaped.join("\\s+"), "i").exec(text);
  return match ? { start: match.index, end: match.index + match[0].length } : null;
}

/** The quote marked inside the message text. */
function Marked({ text, quote }: { text: string; quote: string }) {
  const range = useMemo(() => quoteRange(text, quote), [text, quote]);
  return (
    <MailLinkedText
      text={text}
      mark={range}
      renderMark={(children) => (
        <mark className={styles.mark} data-testid="brief-quote-mark">
          {children}
        </mark>
      )}
    />
  );
}

/**
 * An opened email, read like a mail app shows it: the sender's own words in full with every link
 * clickable, the quoted history folded under "Show earlier messages", the attachments listed by name
 * and size.
 */
export function MailEmailBody({
  message,
  quote,
}: {
  message: OpenedOverviewMessage;
  quote: string;
}) {
  const view = useMemo(() => splitQuotedHistory(readableEmailText(message.body)), [message.body]);
  const [history, setHistory] = useState(false);
  useEffect(() => setHistory(false), [message.sourceId]);

  // A card's quote that lives in the history opens the history, so the marked words are never hidden.
  const quoteInHistory = Boolean(view.quoted && quote && quoteRange(view.quoted, quote) && !quoteRange(view.fresh, quote));
  const historyOpen = history || quoteInHistory;
  const files = message.files ?? [];

  return (
    <>
      <section className={styles.whySection} aria-label="Email">
        <p className={styles.whyBody} data-testid="brief-message-body">
          <Marked text={view.fresh} quote={quote} />
        </p>
        {message.bodyTruncated ? <p className={styles.whyFrom}>Showing the available portion of this email.</p> : null}
        {view.quoted ? (
          <div className={styles.quotedRegion}>
            <button
              type="button"
              className={styles.link}
              aria-expanded={historyOpen}
              onClick={() => setHistory(!historyOpen)}
              data-testid="brief-toggle-history"
            >
              {historyOpen ? "Hide earlier messages" : "Show earlier messages"}
            </button>
            {historyOpen ? (
              <div className={styles.quotedBlock} data-testid="brief-quoted-history">
                <MailLinkedText text={view.quoted} />
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
      {files.length ? (
        <section className={styles.whySection} aria-label="Attachments" data-testid="brief-attachments">
          <p className={styles.whyLabel}>Attachments</p>
          <ul className={styles.fileList}>
            {files.map((file, index) => (
              <li key={`${file.name}:${index}`} className={styles.fileRow}>
                <span className={styles.fileName}>{file.name}</span>
                {file.size !== null ? <span className={styles.fileSize}>{formatBytes(file.size)}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
