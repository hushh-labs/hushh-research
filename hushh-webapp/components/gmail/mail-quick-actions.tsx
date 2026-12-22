"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronLeft, FilePenLine, Inbox, Loader2, Pencil, Search, Send } from "@/components/icons";
import { mailboxSchema, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { MailEmailBody } from "./mail-email-body";
import bar from "./mail-shortcuts.module.css";
import styles from "./mail-workspace.module.css";

export type ShortcutMailbox = FollowupMailbox & {
  windowDays?: number;
  historySince?: number | null;
  lastSyncedAt?: number | null;
};

type Props = {
  mailbox?: FollowupMailbox | null;
  mailboxes?: readonly ShortcutMailbox[];
  accountEmail?: string | null;
  onCompose?: () => void;
};

const folders = [
  ["Inbox", Inbox],
  ["Sent", Send],
  ["Drafts", Pencil],
] as const;

type View = (typeof folders)[number][0] | "Search" | "Compose";
type Result = Awaited<ReturnType<typeof MailFollowupsService.search>>["items"][number] & { box: FollowupMailbox };
type Counts = { inbox?: number; drafts: number; floors: Map<string, number> };

function historyFloor(box: ShortcutMailbox, proof?: number) {
  if (box.historySince) return box.historySince;
  if (!box.windowDays) return undefined;
  const rolling = Math.floor(Date.now() / 1000) - box.windowDays * 86400;
  // Use Gmail's exact cutoff through one refresh interval plus network and clock skew.
  return proof && Math.abs(proof - rolling) <= 120 ? proof : rolling;
}

function inboxQuery(box: ShortcutMailbox, counts: Counts | null) {
  const floor = historyFloor(box, counts?.floors.get(box.connection));
  if (!floor) throw new Error("Mail history is not available yet.");
  return `in:inbox after:${floor}`;
}

function gmailUrl(address?: string | null) {
  const email = address?.trim();
  return email && mailboxSchema.shape.address.safeParse(email).success
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}`
    : null;
}

/** Missing permissions or a single failed mailbox must never look like a zero or a total. */
function useFolderCounts(boxes: readonly ShortcutMailbox[], syncMinute: number) {
  const [counts, setCounts] = useState<Counts | null>(null);
  useEffect(() => {
    if (!boxes.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let next = 0;
    async function refresh() {
      if (document.hidden || Date.now() < next) return;
      next = Infinity;
      try {
        const parts = await Promise.all(boxes.map(async box => {
          const counts = await MailFollowupsService.folderCounts(box, signal);
          const matches = counts.inbox_days === (box.historySince ? null : box.windowDays)
            && counts.inbox_after === historyFloor(box, counts.inbox_after);
          return { box, counts, matches };
        }));
        if (signal.aborted) return;
        const floors = new Map<string, number>();
        let inbox: number | undefined = 0;
        let drafts = 0;
        for (const { box, counts, matches } of parts) {
          drafts += counts.drafts;
          if (matches && counts.inbox_after) floors.set(box.connection, counts.inbox_after);
          if (!matches || !counts.inbox_after || counts.inbox == null) inbox = undefined;
          else if (inbox !== undefined) inbox += counts.inbox;
        }
        setCounts({ inbox, drafts, floors });
      } catch {
        if (!signal.aborted) setCounts(null);
      } finally {
        next = Date.now() + 60_000;
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [boxes, syncMinute]);
  return counts;
}

// A changed grant or vault session must drop even already-opened mail.
export function MailQuickActions(props: Props) {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const { mailbox, accountEmail } = props;
  const scope = JSON.stringify([mailbox?.account, mailbox?.connection, mailbox?.address, props.mailboxes?.map(box => [box.account, box.connection, box.address, box.windowDays, box.historySince]), accountEmail, epoch]);
  return <ScopedActions key={scope} {...props} />;
}

function ScopedActions({ mailbox, mailboxes, accountEmail, onCompose }: Props) {
  // The scope key above remounts this component whenever any grant or its address changes.
  const [boxes] = useState<readonly ShortcutMailbox[]>(() => mailboxes ?? (mailbox ? [mailbox] : []));
  // Coalesce frequent sync frames without dismissing the current dialog.
  const syncMinute = Math.floor(Math.max(0, ...(mailboxes ?? []).map(box => box.lastSyncedAt ?? 0)) / 60);
  const counts = useFolderCounts(boxes, syncMinute);
  const prefix = useId();
  const [partial, setPartial] = useState(false);
  const [view, setView] = useState<View | null>(null);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Result[] | null>(null);
  const [message, setMessage] = useState<OpenedOverviewMessage | null>(null);
  const [attempt, setAttempt] = useState<{ query: string; row?: Result; inbox: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const address = (mailbox ? mailbox.address : accountEmail)?.trim();
  const gmail = gmailUrl(address);
  const search = useRef<HTMLInputElement | null>(null);
  const multi = boxes.length > 1;

  useEffect(() => () => request.current?.abort(), []);

  function resetRead() {
    request.current?.abort();
    setAttempt(null);
    setFailed(false);
    setMessage(null);
  }

  async function read(query: string, row?: Result, inbox = false) {
    if (!mailbox) return;
    resetRead();
    if (!row) { setRows(null); setPartial(false); }
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setAttempt({ query, row, inbox });
    let completed = 0;
    const timer = window.setTimeout(() => {
      controller.abort();
      if (completed) {
        setPartial(true);
        setAttempt(null);
      } else setFailed(true);
    }, 25_000);
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
    try {
      if (row) {
        const { source, box } = row;
        const mail = await MailFollowupsService.open(box, source, signal);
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
        const pages = await Promise.allSettled(boxes.map(async box => {
          const page = await MailFollowupsService.search(box, inbox ? inboxQuery(box, counts) : query, signal);
          const found = page.items.map(item => ({ ...item, box }));
          if (!signal.aborted) {
            completed++;
            setRows(previous => [...(previous ?? []), ...found]);
          }
        }));
        if (signal.aborted) return;
        if (!pages.some(page => page.status === "fulfilled")) throw new Error("Mail unavailable");
        setPartial(pages.some(page => page.status === "rejected"));
      }
      if (!signal.aborted) setAttempt(null);
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      window.clearTimeout(timer);
    }
  }

  function submitSearch() {
    if (!query.trim()) { search.current?.focus(); return; }
    if (mailbox) {
      trigger.current = search.current;
      setView("Search");
      void read(query.trim());
    } else if (gmail) openExternalUrl(`${gmail}#search/${encodeURIComponent(query.trim())}`);
  }

  const reading = Boolean(attempt?.row || message);
  return (
    <>
      <div role="group" aria-label="Mail shortcuts" className={bar.toolbar}>
        {folders.map(([label, Icon]) => {
          const count = label === "Inbox" ? counts?.inbox : label === "Drafts" ? counts?.drafts : undefined;
          return (
            <button
              key={label}
              type="button"
              aria-label={label}
              aria-describedby={count === undefined ? undefined : prefix + label}
              disabled={mailbox ? !boxes.length : !gmail}
              title={!mailbox && gmail ? `Open in Gmail for ${address}` : undefined}
              aria-haspopup={mailbox ? "dialog" : undefined}
              className={bar.folder}
              onClick={event => {
                trigger.current = event.currentTarget;
                if (!mailbox) {
                  if (gmail) openExternalUrl(`${gmail}#${label.toLowerCase()}`);
                  return;
                }
                setView(label);
                void read(`in:${label.toLowerCase()}`, undefined, label === "Inbox");
              }}
            >
              <Icon aria-hidden="true" className="size-4" />
              {label}
              {count !== undefined && (
                <>
                  <span aria-hidden="true" data-unread={label === "Inbox"}
                    title={label === "Inbox" ? `${count} unread within the selected history` : String(count)}>
                    {count > 999 ? "999+" : count}
                  </span>
                  <small id={prefix + label} className="sr-only">{count} {label === "Inbox" ? "unread messages within the selected history" : "drafts"}</small>
                </>
              )}
            </button>
          );
        })}
        <form className={bar.field} role="search" onSubmit={event => {
          event.preventDefault();
          submitSearch();
        }}>
          <button type="submit" aria-label="Search" disabled={mailbox ? !boxes.length : !gmail}>
            <Search aria-hidden="true" className="size-4" />
          </button>
          <input
            ref={search}
            type="search"
            autoComplete="off"
            aria-label="Search mail"
            placeholder="Search mail..."
            maxLength={512}
            disabled={mailbox ? !boxes.length : !gmail}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </form>
        <button
          type="button"
          className={bar.compose}
          disabled={mailbox ? !boxes.length || (!multi && !gmailUrl(boxes[0]?.address)) : !gmail && !onCompose}
          onClick={event => {
            trigger.current = event.currentTarget;
            if (multi) { setView("Compose"); return; }
            if (!mailbox && onCompose) { onCompose(); return; }
            const url = mailbox ? gmailUrl(boxes[0]?.address) : gmail;
            if (url) openExternalUrl(`${url}&view=cm&fs=1`);
          }}
        >
          <FilePenLine aria-hidden="true" className="size-4" />
          Compose
        </button>
      </div>
      <AdaptiveDetailSurface
        open={view !== null}
        title={view || "Mail"}
        description={multi ? "All Mail" : address}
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
        <div className="flex min-w-0 flex-col gap-3 font-sans text-xs">
          {view === "Compose" ? (
            <>
              <p>Which mailbox would you like to send from?</p>
              {boxes.map(box => {
                const url = gmailUrl(box.address);
                return <button type="button" className="min-h-11 break-all text-left" key={box.connection}
                  disabled={!url} onClick={() => {
                    if (url) openExternalUrl(`${url}&view=cm&fs=1`);
                    setView(null);
                  }}>{box.address}</button>;
              })}
            </>
          ) : reading ? (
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
              <Button type="submit" disabled={!query.trim()} className="!min-h-11 !rounded-[var(--app-radius-pill)]">
                {mailbox ? "Search" : "Search in Gmail"}
              </Button>
            </form>
          ) : null}
          {attempt ? failed ? (
            <div role="alert">
              <p>Couldn’t load this mail.</p>
              <Button type="button" className="!min-h-11 !rounded-[var(--app-radius-pill)]" onClick={() => void read(attempt.query, attempt.row, attempt.inbox)}>
                Try again
              </Button>
            </div>
          ) : (
            <p role="status" className="flex items-center gap-2">
              <Loader2 aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
              {!attempt.row && rows ? "Checking remaining mailboxes…" : "Loading mail…"}
            </p>
          ) : null}
          {message ? (
            <article className="break-words">
              <h3 className="text-sm font-semibold">{message.subject || "No subject"}</h3>
              <p className="mb-3 text-xs text-muted-foreground">{message.sender}</p>
              <MailEmailBody message={message} quote="" summary="off" labelled={false} />
            </article>
          ) : rows && !reading ? (
            <div className="divide-y">
              {partial && <p role="alert">Some mailboxes couldn’t be searched.</p>}
              {!attempt && <p role="status" className="pb-2 text-xs text-muted-foreground">
                {rows.length ? `Showing ${rows.length} recent ${rows.length === 1 ? "message" : "messages"}` : partial ? "No results in the available mailboxes." : "No messages found."}
              </p>}
              {rows.map((row) => (
                <button key={JSON.stringify([row.box.connection, row.source])} type="button" className="block min-h-11 w-full py-2 text-left hover:bg-muted" onClick={() => {
                  if (attempt) setPartial(true);
                  void read("", row);
                }}>
                  <span className="block truncate text-sm font-medium">{row.subject || "No subject"}</span>
                  <span className="block truncate text-xs text-muted-foreground">{row.sender}{multi && ` · ${row.box.address}`}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </AdaptiveDetailSurface>
    </>
  );
}
