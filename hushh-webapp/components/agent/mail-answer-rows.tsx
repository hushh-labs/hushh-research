"use client";

import dynamic from "next/dynamic";
import { useContext, useMemo, useState, type ReactNode } from "react";

import { AgentChatActionContext } from "@/components/agent/chat-markdown-link";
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
  const [reading, setReading] = useState<number | null>(null);
  const value = useMemo<MailRows>(() => ({ rows: new Map(rows?.map((row) => [row.number, row])), open: setReading }), [rows]);
  const row = reading === null ? undefined : value.rows.get(reading);
  return (
    <MailRowsContext.Provider value={value}>
      {children}
      {row ? (
        <MailEmailDialog box={row} source={row.source} onClose={() => setReading(null)} footer={onChatAction ? (
          <Button type="button" size="compact" onClick={() => { setReading(null); onChatAction(replyPrompt(row.number)); }}>Draft a reply</Button>
        ) : undefined} />
      ) : null}
    </MailRowsContext.Provider>
  );
}

const replyPrompt = (number: number) => `Draft a reply to email #${number}.`;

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
        {act ? (
          <Button type="button" variant="muted" size="compact" className={styles.action} aria-label={`Reply to email ${number}`}
            onClick={() => act(replyPrompt(number))}>Reply</Button>
        ) : null}
      </div>
    </div>
  );
}
