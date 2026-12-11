"use client";

import { useEffect, useMemo, useState } from "react";

import { splitQuotedHistory, isLongMail, type SplitEmail } from "@/lib/mail/email-quoted";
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

/** What the reader shows of an email: what the sender wrote, the history under it, and whether it is long. */
export function readEmail(message: OpenedOverviewMessage): SplitEmail & { long: boolean } {
  const split = splitQuotedHistory(readableEmailText(message.body));
  return { ...split, long: isLongMail(split.fresh) };
}

/** How the summary stands: not asked for, on its way, here, or not possible. */
export type SummaryState = "off" | "loading" | "ready" | "none";

/**
 * An opened email, read like a mail app shows it: the sender's own words in full with every link
 * clickable, the quoted history folded under "Show earlier messages", the attachments listed by name
 * and size. A long mail leads with its short summary and one tap, "Show full mail", opens the rest; a
 * mail whose summary cannot be made is simply shown in full, so a model that is down hides nothing.
 */
export function MailEmailBody({
  message,
  quote,
  summary,
  labelled,
}: {
  message: OpenedOverviewMessage;
  quote: string;
  summary: SummaryState;
  /** Names the email section when a summary section sits above it. */
  labelled: boolean;
}) {
  const view = useMemo(() => readEmail(message), [message]);
  const [full, setFull] = useState(false);
  const [history, setHistory] = useState(false);
  useEffect(() => {
    setFull(false);
    setHistory(false);
  }, [message.sourceId]);

  // The summary stands in for a long mail only while one is on its way or here.
  const folded = view.long && !full && (summary === "loading" || summary === "ready");
  // A card's quote that lives in the history opens the history, so the marked words are never hidden.
  const quoteInHistory = Boolean(view.quoted && quote && quoteRange(view.quoted, quote) && !quoteRange(view.fresh, quote));
  const historyOpen = history || quoteInHistory;
  const files = message.files ?? [];

  return (
    <>
      {folded ? (
        <button
          type="button"
          className={styles.link}
          aria-expanded={false}
          onClick={() => setFull(true)}
          data-testid="brief-show-full"
        >
          Show full mail
        </button>
      ) : (
        <section className={styles.whySection} aria-label="Email">
          {labelled ? <p className={styles.whyLabel}>Email</p> : null}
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
          {view.long && full ? (
            <button
              type="button"
              className={styles.link}
              aria-expanded
              onClick={() => setFull(false)}
              data-testid="brief-show-less"
            >
              Show less
            </button>
          ) : null}
        </section>
      )}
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
