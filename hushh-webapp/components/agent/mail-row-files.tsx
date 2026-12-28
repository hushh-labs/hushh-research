"use client";

import { MailThreadFiles } from "@/components/gmail/mail-thread-files";
import { useMailFile } from "@/components/gmail/use-mail-file";
import type { MailRow } from "@/lib/agent/mail-rows";
import type { MailFile } from "@/lib/mail/mail-forward";

/** The files of a listed email, previewed and saved from the chat. */
export function MailRowFiles({ row, files }: { row: MailRow; files: readonly MailFile[] }) {
  const file = useMailFile(row);
  return <MailThreadFiles files={files} busy={file.busy} read={(item) => file.read(item, row.source)}
    onDownload={(item) => void file.download(item, row.source)} />;
}
