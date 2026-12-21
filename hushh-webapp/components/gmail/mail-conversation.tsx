"use client";

import { useId, useState } from "react";
import { ChevronDown, Mail, Paperclip } from "@/components/icons";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import type { MailConversationPage } from "@/lib/services/mail-followups-service";
import { MailLinkedText } from "./mail-linked-text";
import styles from "./mail-review.module.css";

type Props = {
  page: MailConversationPage;
  address: string;
  title: string;
  source: string;
  busy: boolean;
  onDownload: (name: string, source: string) => void;
};

/** Start with the exact evidence open, even when another message arrived since the card was saved. */
export function MailConversation({ page, address, title, source, busy, onDownload }: Props) {
  const [expanded, setExpanded] = useState<string | null>(source);
  const prefix = useId();
  return (
    <article className={styles.conversation}>
      <p className={styles.address}><Mail size={14} aria-hidden="true" />{address}</p>
      <h3>{title}</h3>
      {page.truncated && <p role="status">Showing part of this conversation.</p>}
      {[...page.items].reverse().map((message, index) => {
        const open = expanded === message.source;
        const panelId = `${prefix}-${index}`;
        const date = formatLocalDateTime(message.received_at, {
          day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
        });
        return (
          <section key={message.source} className={styles.message}>
            <button className={styles.toggle} type="button" aria-expanded={open} aria-controls={panelId}
              onClick={() => setExpanded(open ? null : message.source)}>
              <span>
                <strong>{message.sender}</strong>
                {date && <time dateTime={message.received_at ?? undefined}>{date}</time>}
              </span>
              <ChevronDown size={16} aria-hidden="true" />
            </button>
            <div id={panelId} hidden={!open}>
              <h4>{message.subject}</h4>
              {message.to && <p className={styles.to}>To <bdi>{message.to}</bdi></p>}
              <div className={styles.letter}><MailLinkedText text={message.body} /></div>
              {message.body_truncated && <p>Showing part of this email.</p>}
              {message.files?.map((name, i) => (
                <button key={i} type="button" className={styles.file} disabled={busy}
                  onClick={() => onDownload(name, message.source)}>
                  <Paperclip size={16} aria-hidden="true" />{name}
                </button>
              ))}
            </div>
          </section>
        );
      })}
    </article>
  );
}
