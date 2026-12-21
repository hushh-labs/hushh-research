"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronLeft, FilePenLine, Inbox, Pencil, Search, Send } from "@/components/icons";
import { mailboxSchema, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { MailEmailBody } from "./mail-email-body";
import styles from "./mail-workspace.module.css";

type Props = {
  mailbox?: FollowupMailbox | null;
  accountEmail?: string | null;
  onCompose?: () => void;
};

const shortcuts = [
  ["Inbox", Inbox],
  ["Sent", Send],
  ["Drafts", FilePenLine],
  ["Search", Search],
  ["Compose", Pencil],
] as const;

type View = Exclude<(typeof shortcuts)[number][0], "Compose">;
type Rows = Awaited<ReturnType<typeof MailFollowupsService.search>>["items"];

// A changed grant or vault session must drop even already-opened mail.
export function MailQuickActions(props: Props) {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const { mailbox, accountEmail } = props;
  const scope = JSON.stringify([mailbox?.account, mailbox?.connection, mailbox?.address, accountEmail, epoch]);
  return <ScopedActions key={scope} {...props} />;
}

function ScopedActions({ mailbox, accountEmail, onCompose }: Props) {
  const [view, setView] = useState<View | null>(null);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Rows | null>(null);
  const [message, setMessage] = useState<OpenedOverviewMessage | null>(null);
  const [attempt, setAttempt] = useState<{ query: string; source?: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const address = (mailbox ? mailbox.address : accountEmail)?.trim();
  const gmail = address && mailboxSchema.shape.address.safeParse(address).success ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}` : null;

  useEffect(() => () => request.current?.abort(), []);

  function resetRead() {
    request.current?.abort();
    setAttempt(null);
    setFailed(false);
    setMessage(null);
  }

  async function read(query: string, source?: string) {
    if (!mailbox) return;
    resetRead();
    if (!source) setRows(null);
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setAttempt({ query, source });
    try {
      if (source) {
        const mail = await MailFollowupsService.open(mailbox, source, signal);
        if (!signal.aborted) setMessage({
          sourceId: source,
          subject: mail.subject,
          sender: mail.sender,
          receivedAt: null,
          unread: false,
          body: mail.body,
          bodyTruncated: mail.body_truncated,
          files: mail.file_details ?? mail.files.map((name) => ({ name, size: null })),
        });
      } else {
        const result = await MailFollowupsService.search(mailbox, query, signal);
        if (!signal.aborted) setRows(result.items);
      }
      if (!signal.aborted) setAttempt(null);
    } catch {
      if (!signal.aborted) setFailed(true);
    }
  }

  function activate(label: View | "Compose") {
    if (label === "Compose") {
      if (!mailbox && onCompose) onCompose();
      else if (gmail) openExternalUrl(`${gmail}&view=cm&fs=1`);
      return;
    }
    if (label !== "Search" && !mailbox) {
      if (gmail) openExternalUrl(`${gmail}#${label.toLowerCase()}`);
      return;
    }
    setView(label);
    if (label !== "Search") void read(`in:${label.toLowerCase()}`);
  }

  const reading = Boolean(attempt?.source || message);
  return (
    <>
      <div role="group" aria-label="Mail shortcuts" className="mx-auto -my-3 grid w-full max-w-xl grid-cols-[1fr_1fr_1fr_1.1fr_1.35fr] rounded-2xl border border-border/60 bg-card p-1 sm:grid-cols-5">
        {shortcuts.map(([label, Icon]) => {
          const external = label === "Compose" ? Boolean(mailbox || !onCompose) : !mailbox;
          return (
            <Button
              key={label}
              type="button"
              variant="none"
              effect="fade"
              size="compact"
              disabled={external && !gmail}
              title={external && gmail ? `Open in Gmail for ${address}` : undefined}
              aria-haspopup={label === "Search" || (mailbox && label !== "Compose") ? "dialog" : undefined}
              className={`!h-auto !min-h-11 min-w-0 rounded-xl !px-0 hover:!bg-muted ${label === "Compose"
                ? "!bg-[color:var(--app-accent-tint)] !text-[color:var(--app-accent-deep)]"
                : "!bg-transparent"}`}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                activate(label);
              }}
            >
              <span className="inline-flex flex-col items-center gap-0.5 font-sans text-xs font-medium sm:flex-row sm:gap-1.5">
                <Icon aria-hidden="true" className="size-4" />
                {label}
              </span>
            </Button>
          );
        })}
      </div>
      <AdaptiveDetailSurface
        open={view !== null}
        title={view || "Mail"}
        description={address}
        mobilePresentation="fullscreen"
        surfaceClassName={`${styles.typography} ${styles.portal} ${styles.detailPortal}`}
        onOpenChange={(open) => {
          if (open) return;
          resetRead();
          setRows(null);
          setQuery("");
          setView(null);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }}
      >
        <div className="flex min-w-0 flex-col gap-3 font-sans text-sm">
          {reading ? (
            <Button type="button" variant="none" size="compact" className="!min-h-11 self-start" onClick={resetRead}>
              <ChevronLeft aria-hidden="true" className="size-4" /> Back to results
            </Button>
          ) : view === "Search" ? (
            <form role="search" className="flex gap-2" onSubmit={(event) => {
              event.preventDefault();
              if (!query.trim()) return;
              if (mailbox) void read(query.trim());
              else if (gmail) openExternalUrl(`${gmail}#search/${encodeURIComponent(query.trim())}`);
            }}>
              <input
                type="search"
                autoComplete="off"
                aria-label="Search mail"
                placeholder="Search mail"
                className="min-h-11 min-w-0 flex-1 rounded-xl border bg-background px-3"
                maxLength={512}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button type="submit" disabled={!query.trim()} className="!min-h-11">
                {mailbox ? "Search" : "Search in Gmail"}
              </Button>
            </form>
          ) : null}
          {attempt ? failed ? (
            <div role="alert">
              <p>Couldn’t load this mail.</p>
              <Button type="button" className="!min-h-11" onClick={() => void read(attempt.query, attempt.source)}>
                Try again
              </Button>
            </div>
          ) : <p role="status">Loading mail…</p> : message ? (
            <article className="break-words">
              <h3 className="text-base font-semibold">{message.subject || "No subject"}</h3>
              <p className="mb-3 text-xs text-muted-foreground">{message.sender}</p>
              <MailEmailBody message={message} quote="" summary="off" labelled={false} />
            </article>
          ) : rows ? (
            <div className="divide-y">
              <p role="status" className="pb-2 text-xs text-muted-foreground">
                {rows.length ? `Showing ${rows.length} recent ${rows.length === 1 ? "message" : "messages"}` : "No messages found."}
              </p>
              {rows.map((row) => (
                <button key={row.source} type="button" className="block min-h-11 w-full py-2 text-left hover:bg-muted" onClick={() => void read("", row.source)}>
                  <span className="block truncate font-medium">{row.subject || "No subject"}</span>
                  <span className="block truncate text-xs text-muted-foreground">{row.sender}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </AdaptiveDetailSurface>
    </>
  );
}
