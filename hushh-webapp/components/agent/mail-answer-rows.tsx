"use client";

import dynamic from "next/dynamic";
import { useContext, useMemo, useState, type ReactNode } from "react";

import { AgentChatActionContext, useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { MailRowsContext, useMailRows, type MailRows } from "@/components/agent/mail-rows-context";
import { Button } from "@hushh/morphy/ui/button";
import type { AgentStructuredExperience } from "@/lib/agent/agui-structured-experiences";
import type { MailRow } from "@/lib/agent/mail-rows";
import styles from "./mail-answer-rows.module.css";

const MailEmailDialog = dynamic(() => import("@/components/gmail/mail-email-dialog").then((part) => part.MailEmailDialog), { ssr: false });
const MailRowFiles = dynamic(() => import("./mail-row-files").then((part) => part.MailRowFiles), { ssr: false });

/** Numbers belong to the last list of an answer, so an earlier read in the same turn gives none. */
export function mailRowsOf(items: readonly { experience: AgentStructuredExperience }[]): readonly MailRow[] | undefined {
  const last = items.findLast(({ experience }) => experience.type === "one.connector_read.v1" && experience.connector === "mail" && experience.mailRows);
  return last?.experience.type === "one.connector_read.v1" ? last.experience.mailRows : undefined;
}

/** Lets the emails of one answer open over the chat. The chat stays where it is. */
export function MailRowsProvider({ rows, onChatAction, children }: {
  rows?: readonly MailRow[]; onChatAction?: (prompt: string) => void; children: ReactNode;
}) {
  const [reading, setReading] = useState<MailRow | null>(null);
  const value = useMemo<MailRows>(() => {
    const listed = new Map(rows?.map((row) => [row.number, row]));
    return { rows: listed, open: (number) => setReading(listed.get(number) ?? null) };
  }, [rows]);
  const selected = reading && value.rows.get(reading.number);
  const row = reading && selected && selected.source === reading.source &&
    selected.connection === reading.connection && selected.account === reading.account ? selected : null;
  return (
    <MailRowsContext.Provider value={value}>
      {children}
      {row ? (
        <MailEmailDialog box={row} source={row.source} onClose={() => setReading(null)} footer={onChatAction && row.can_reply !== false ? (
          <Button type="button" size="compact" onClick={() => { setReading(null); onChatAction(replyPrompt(row.number)); }}>Draft a reply</Button>
        ) : undefined} />
      ) : null}
    </MailRowsContext.Provider>
  );
}

const replyPrompt = (number: number) => `Draft a reply to email #${number}.`;

/** A local suggestion. The text never enters an action prompt or send control. */
function PreparedReply({ draft, number }: { draft: string; number: number }) {
  const [visible, setVisible] = useState(false);
  const { copied, copy } = useCopyConfirmation(draft);
  return (
    <>
      <Button type="button" variant="muted" size="compact" className={styles.action}
        aria-expanded={visible} aria-label={`${visible ? "Hide" : "Preview"} draft for email ${number}`}
        onClick={() => setVisible(!visible)}>{visible ? "Hide draft" : "Preview draft"}</Button>
      {visible ? (
        <div className="w-full">
          <p className="whitespace-pre-wrap">{draft}</p>
          <Button type="button" variant="muted" size="compact" className={styles.action}
            onClick={() => void copy()}>{copied ? "Copied" : "Copy draft"}</Button>
        </div>
      ) : null}
    </>
  );
}

/** What can be done with one listed email, without leaving One. */
export function MailRowActions({ number, onAction }: { number: number; onAction?: (prompt: string) => void }) {
  const mail = useMailRows();
  const fromAnswer = useContext(AgentChatActionContext);
  const act = onAction ?? fromAnswer;
  const row = mail?.rows.get(number);
  if (!mail || (!row && !act)) return null;
  return (
    <div className={styles.row} data-mail-row={number}>
      {row?.files?.length ? <MailRowFiles row={row} files={row.files} /> : null}
      <div className={styles.actions}>
        <Button type="button" variant="muted" size="compact" className={styles.action} aria-label={`Open email ${number}`}
          onClick={() => (row ? mail.open(number) : act?.(`Read email #${number} in full.`))}>Open</Button>
        {act && row?.can_reply && row.draft ? (
          <PreparedReply key={`${row.connection}:${row.source}`} number={number} draft={row.draft} />
        ) : act && row && row.can_reply !== false ? (
          <Button type="button" variant="muted" size="compact" className={styles.action} aria-label={`Reply to email ${number}`}
            onClick={() => act(replyPrompt(number))}>Reply</Button>
        ) : null}
      </div>
    </div>
  );
}
