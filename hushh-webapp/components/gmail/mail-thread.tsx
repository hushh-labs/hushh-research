"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ChevronDown } from "@/components/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { emailPage } from "@/lib/mail/email-page";
import { splitQuotedHistory } from "@/lib/mail/email-quoted";
import { openIntent } from "@/lib/mail/open-intent";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { forwardOf, type MailFile, type MailForward } from "@/lib/mail/mail-forward";
import { onReplySent } from "@/lib/mail/mail-held-sends";
import { plainSubject, toLine } from "@/lib/mail/mail-inbox-copy";
import { formatMailMoment, formatMailTime } from "@/lib/mail/mail-overview-copy";
import { readableEmailText } from "@/lib/mail/readable-email-text";
import { MailFollowupsService, type MailConversationPage } from "@/lib/services/mail-followups-service";
import { MailEmailFrame } from "./mail-email-frame";
import { MailLinkedText } from "./mail-linked-text";
import { MailThreadFiles } from "./mail-thread-files";
import { useMailFile } from "./use-mail-file";
import styles from "./mail-thread.module.css";

type Props = {
  box: FollowupMailbox;
  source: string;
  /** What the list already knows about this email, shown at once while the conversation loads. */
  subject?: string;
  sender?: string;
  receivedAt?: string | null;
  /** How many emails the conversation holds, where the list knows it, so their space is held from the start. */
  count?: number;
  /** The email a card or a follow-up came from. */
  marked?: string | null;
  /** Opens the email that was asked for as well as the newest one, when it is not the newest. */
  keepOpen?: boolean;
  onReply?: (source: string) => void;
  onReplyAll?: (source: string) => void;
  /** Opens the compose window with this email in it. */
  onForward?: (prefill: MailForward) => void;
  /** Summarize is offered wherever an email opens, except on Spam and Trash. */
  canSummarize?: boolean;
  /** Where the emails are read from. It must stay the same object between renders. */
  mail?: Pick<typeof MailFollowupsService, "conversation" | "open" | "document" | "images">;
};

type Email = Pick<MailConversationPage["items"][number], "source" | "subject" | "sender" | "received_at"> &
  Partial<MailConversationPage["items"][number]> & { preview?: string };
/** One email's text read on its own: an older one, or the rest of one that was cut short. */
type Text = { state: "loading" | "failed" } | ({ state: "ready" } & Whole);
type Whole = { body: string; html?: string; body_truncated: boolean; files: MailFile[] };
/** Asked for by the owner, and kept, so showing it again asks for nothing. */
type Summary = { state: "loading" } | { state: "failed"; why: string } | { state: "ready"; text: string; partial: boolean; open: boolean };

/** A conversation longer than this folds its middle. */
const UNFOLDED = 5;
const NEWEST_SHOWN = 3;

/** The one view of an email conversation in Mail: oldest to newest, the newest open. */
export function MailThread(props: Props): ReactNode {
  // Another email is another conversation: nothing opened or read here carries over.
  return <Thread key={`${props.box.account}:${props.box.connection}:${props.source}`} {...props} />;
}

function Thread({ box, source, subject, sender, receivedAt, count = 1, marked, keepOpen = false, onReply, onReplyAll, onForward, canSummarize = true, mail = MailFollowupsService }: Props) {
  const { account, connection, address } = box;
  const mailbox = useMemo(() => ({ account, connection, address }), [account, connection, address]);
  const [read, setRead] = useState<{ page?: MailConversationPage; failed?: boolean }>({});
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [unfolded, setUnfolded] = useState(false);
  const [texts, setTexts] = useState<Record<string, Text>>({});
  const files = useMailFile(mailbox, mail);
  const [summaries, setSummaries] = useState<Record<string, Summary>>({});
  const [forwarding, setForwarding] = useState<string | null>(null);
  const lifetime = useRef<AbortSignal | null>(null);
  const prefix = useId();
  const view = useRef<HTMLElement>(null);
  /** The email that was opened: its row while loading, then its row in the conversation. */
  const known = useRef<HTMLElement>(null);
  const seenAt = useRef<number | null>(null);
  const [heights] = useState(() => new Map<string, number>());
  const [pictures] = useState(() => new Map<string, string>());
  const onPictures = useCallback<Pictures["onPictures"]>((urls, arrived, signal) => void mail.images(urls, arrived, signal), [mail]);

  const readText = useCallback((from: string, signal: AbortSignal | null) => {
    if (!signal) return;
    const keep = (text: Text) => { if (!signal.aborted) setTexts((now) => ({ ...now, [from]: text })); };
    keep({ state: "loading" });
    mail.open(mailbox, from, signal).then(
      (email) => keep({ state: "ready", ...wholeOf(email, email.body) }),
      () => keep({ state: "failed" }),
    );
  }, [mailbox, mail]);

  // An email that came since joins the conversation, open. What is open and read stays.
  const join = useCallback((page: MailConversationPage) => {
    const newest = page.items.at(-1)!;
    setRead({ page });
    setOpened((now) => new Set([...now, newest.source]));
    if (newest.body_truncated) readText(newest.source, lifetime.current);
  }, [readText]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = signal;
    setRead({});
    let early = false;
    mail.conversation(mailbox, source, signal, (email) => {
      early = true;
      setTexts((now) => ({ ...now, [source]: { state: "ready", ...wholeOf(email, email.body) } }));
    }, join).then(
      (page) => {
        if (signal.aborted) return;
        const newest = page.items.at(-1)!;
        // Only an email that was already named on screen has a place to keep.
        seenAt.current = known.current?.firstElementChild?.getBoundingClientRect().top ?? null;
        setRead({ page });
        // Words already on screen stay there.
        setOpened(new Set(early || keepOpen ? [newest.source, source] : [newest.source]));
        if (newest.body_truncated && !(early && newest.source === source)) readText(newest.source, signal);
        const asked = page.items.find((item) => item.source === source);
        const named = asked ?? page.earlier?.find((head) => head.source === source);
        if (keepOpen && !early && source !== newest.source && named && (!asked || asked.body_truncated)) readText(source, signal);
      },
      () => { if (!signal.aborted) setRead({ failed: true }); },
    );
    return () => controller.abort();
  }, [mailbox, source, attempt, keepOpen, readText, mail, join]);

  // Rows that arrive above the opened email must not move it, so the page scrolls by what they added.
  useLayoutEffect(() => {
    if (read.page && seenAt.current !== null) holdInPlace(view.current, known.current, seenAt.current);
    seenAt.current = null;
  }, [read.page]);

  const emails = useMemo<Email[]>(() => {
    const items = read.page?.items ?? [];
    const earlier = read.page?.earlier ?? [];
    const whole = new Map(items.map((item) => [item.source, item]));
    const named = new Set(earlier.map((head) => head.source));
    return [...earlier.map((head) => whole.get(head.source) ?? head), ...items.filter((item) => !named.has(item.source))];
  }, [read.page]);

  // The reply joins the conversation it was written in. A failed read changes nothing.
  useEffect(() => onReplySent((to, answering) => {
    const signal = lifetime.current;
    if (!signal || to.connection !== connection || (answering !== source && !emails.some((email) => email.source === answering))) return;
    mail.conversation(mailbox, source, signal).then((page) => {
      if (!signal.aborted) join(page);
    }, () => undefined);
  }), [connection, emails, join, mail, mailbox, source]);

  function toggle(email: Email) {
    const next = new Set(opened);
    if (!next.delete(email.source)) {
      next.add(email.source);
      const state = texts[email.source]?.state;
      if ((email.body === undefined || email.body_truncated) && (!state || state === "failed")) readText(email.source, lifetime.current);
    }
    setOpened(next);
  }

  /** Reads an older email while the owner reaches for it, at most two at once. */
  function reach(email: Email) {
    const busy = Object.values(texts).filter(({ state }) => state === "loading").length;
    if (email.body === undefined && !texts[email.source] && busy < 2) readText(email.source, lifetime.current);
  }

  function summarize(from: string) {
    const signal = lifetime.current;
    const now = summaries[from];
    if (!signal || now?.state === "loading") return;
    const keep = (summary: Summary) => { if (!signal.aborted) setSummaries((all) => ({ ...all, [from]: summary })); };
    if (now?.state === "ready") return keep({ ...now, open: !now.open });
    keep({ state: "loading" });
    MailFollowupsService.summary(mailbox, from, signal).then(
      (found) => keep({ state: "ready", ...found, open: true }),
      (error: unknown) => keep({ state: "failed", why: error instanceof Error ? error.message : "Couldn’t summarize this email. Try again." }),
    );
  }

  /** Its files are fetched first, so the window opens with everything it will send. */
  async function forward(email: Email, whole: Whole) {
    const signal = lifetime.current;
    if (!signal || forwarding) return;
    setForwarding(email.source);
    try {
      onForward?.(await forwardOf(mailbox, { ...email, ...whole }, MailFollowupsService, signal));
    } catch {
      if (!signal.aborted) toast.error("Couldn’t forward this email. Try again.");
    } finally {
      setForwarding(null);
    }
  }

  const first = texts[source];
  const title = subject?.trim() || emails[0]?.subject.trim() || (read.page || read.failed ? "No subject" : "");
  const single = emails.length === 1;
  const held = read.page ? emails.length : read.failed ? 1 : Math.max(1, count);
  // The newest are never hidden, so a hidden email always has one after it.
  const hidden = (email: Email, index: number) =>
    !unfolded && emails.length > UNFOLDED && index > 0 && index < emails.length - NEWEST_SHOWN &&
    email.source !== source && email.source !== marked;

  const rows: ReactNode[] = [];
  for (let index = 0; index < emails.length; index += 1) {
    const email = emails[index]!;
    if (hidden(email, index)) {
      const first = index;
      while (hidden(emails[index + 1]!, index + 1)) index += 1;
      const count = index - first + 1;
      rows.push(
        <li key={`fold-${first}`}>
          <button type="button" className={styles.fold} onClick={() => {
            setUnfolded(true);
            requestAnimationFrame(() => document.getElementById(`${prefix}-${first}`)?.focus());
          }}>{count === 1 ? "1 earlier email" : `${count} earlier emails`}</button>
        </li>,
      );
      continue;
    }
    const open = single || opened.has(email.source);
    const text = texts[email.source];
    /** What was read of it. Null while it is not here or could not be read. */
    const whole = text?.state === "ready" ? text : email.body === undefined || email.unreadable ? null : wholeOf(email, email.body);
    const body = whole?.body ?? email.body;
    /** The rest of a long email is still on its way. */
    const partly = Boolean(email.body_truncated && text?.state === "loading");
    const summary = summaries[email.source];
    const about = (
      <span className={styles.head}>
        <Byline sender={email.sender} at={email.received_at} />
        {email.source === marked ? <span className={styles.marked}>The email this came from</span> : null}
        {open ? null : <span className={styles.preview}>{email.preview || firstWords(body ?? "") || (email.unreadable ? "Couldn’t read this email" : "No text")}</span>}
      </span>
    );
    rows.push(
      <li key={email.source} ref={email.source === source ? (node) => { known.current = node; } : undefined}>
        {single ? <div className={styles.row}>{about}</div> : (
          <button type="button" id={`${prefix}-${index}`} className={styles.row} aria-expanded={open}
            aria-controls={open ? `${prefix}-${index}-text` : undefined} onClick={() => toggle(email)} {...openIntent(() => reach(email))}>
            {about}<ChevronDown size={16} aria-hidden="true" />
          </button>
        )}
        {open ? (
          <div id={`${prefix}-${index}-text`} className={styles.message}>
            <p className={styles.quiet}>
              {[email.to ? `To ${toLine(email.to, address)}` : "", formatMailMoment(email.received_at ?? null)].filter(Boolean).join(" · ")}
            </p>
            {plainSubject(email.subject) !== plainSubject(title) ? <p className={styles.renamed}>{email.subject}</p> : null}
            {canSummarize && whole?.body.trim() ? (
              <button type="button" className={styles.link} aria-expanded={summary?.state === "ready" ? summary.open : undefined}
                aria-busy={summary?.state === "loading"} onClick={() => summarize(email.source)}>
                {summary?.state === "loading" ? "Summarizing…" : summary?.state !== "ready" ? "Summarize" : summary.open ? "Hide summary" : "Show summary"}
              </button>
            ) : null}
            {summary?.state === "failed" ? <p role="alert">{summary.why}</p> : null}
            {summary?.state === "ready" && summary.open ? (
              <div role="status" className={styles.summary}>
                <MailLinkedText text={summary.text} />
                {summary.partial ? <p className={styles.quiet}>This email is long, so only its first part was summarized.</p> : null}
              </div>
            ) : null}
            <Words source={email.source} heights={heights} pictures={pictures} onPictures={onPictures} body={body} html={text?.state === "ready" ? text.html : email.html} state={text?.state} unreadable={email.unreadable}
              cut={text?.state === "ready" ? text.body_truncated : email.body_truncated}
              onRead={() => readText(email.source, lifetime.current)} />
            <MailThreadFiles files={whole?.files ?? filesOf(email)} busy={files.busy} read={(file) => files.read(file, email.source)}
              onDownload={(file) => void files.download(file, email.source)} />
            {onReply || onForward ? (
              <div className={styles.answers}>
                {onReply ? (
                  <button type="button" className={styles.reply} aria-label={`Reply to ${email.sender}`} onClick={() => onReply(email.source)}>Reply</button>
                ) : null}
                {onReplyAll && email.reply_all ? (
                  <button type="button" className={styles.reply} onClick={() => onReplyAll(email.source)}>Reply all</button>
                ) : null}
                {onForward ? (
                  <button type="button" className={styles.reply} disabled={!whole || partly || forwarding !== null} aria-busy={forwarding === email.source}
                    onClick={() => { if (whole) void forward(email, whole); }}>
                    {forwarding === email.source && whole?.files.length ? "Adding files…" : "Forward"}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </li>,
    );
  }

  return (
    <article ref={view} className={styles.thread} aria-label={title || "Conversation"} aria-busy={!read.page && !read.failed}>
      <header className={styles.title}>
        {title ? <h2>{title}</h2> : <Skeleton className="h-5 w-1/2" />}
        {held > 1 ? <span className={styles.count}>{held} emails</span> : null}
      </header>
      {read.failed ? (
        <>
          {sender ? <div className={styles.row}><Byline sender={sender} at={receivedAt} /></div> : null}
          <Problem text="Couldn’t load this conversation." onRetry={() => setAttempt((value) => value + 1)} />
        </>
      ) : read.page ? (
        <>
          {read.page.truncated && !read.page.earlier ? <p className={styles.quiet}>Some of this conversation may not be shown.</p> : null}
          <ol className={single ? styles.only : styles.rail} aria-label="Emails in this conversation">{rows}</ol>
        </>
      ) : (
        <div className={held > 1 ? styles.rail : undefined}>
          {/* The shape the conversation will have: the first email, the fold, then the newest. */}
          {Array.from({ length: held > UNFOLDED ? NEWEST_SHOWN + 1 : held - 1 }, (_, index) =>
            held > UNFOLDED && index === 1 ? <div key={index} className={styles.fold} /> : <HeldRow key={index} />)}
          <div ref={(node) => { known.current = node; }}>
            {sender ? <div className={styles.row}><Byline sender={sender} at={receivedAt} /></div> : null}
          </div>
          {first?.state === "ready" ? (
            <div className={styles.message}>
              <p className={styles.quiet}>{formatMailMoment(receivedAt ?? null) ?? "\u00a0"}</p>
              <Words source={source} heights={heights} pictures={pictures} onPictures={onPictures} body={first.body} html={first.html} state="ready" cut={first.body_truncated} onRead={() => undefined} />
            </div>
          ) : <Waiting label="Loading conversation" />}
        </div>
      )}
    </article>
  );
}

/** Scrolls so that `row` stays at `top` on screen, before the browser paints. */
function holdInPlace(view: HTMLElement | null, row: HTMLElement | null, top: number) {
  if (!view || !row) return;
  const scrollers: Element[] = [];
  let parent: HTMLElement | null = view;
  while ((parent = parent.parentElement)) {
    const { overflowY, position } = getComputedStyle(parent);
    if (/auto|scroll/.test(overflowY)) scrollers.push(parent);
    // The page behind a dialog is not what moves this view.
    if (position === "fixed") break;
  }
  if (!parent && document.scrollingElement) scrollers.push(document.scrollingElement);
  const moved = () => row.getBoundingClientRect().top - top;
  const scroll = () => { for (const scroller of scrollers) if (moved() >= 1) scroller.scrollTop += moved(); };
  scroll();
  if (moved() < 1 || !scrollers[0]) return;
  // A short conversation has nothing to scroll: the missing room goes under it, if that helps.
  const below = Math.max(0, scrollers[0].getBoundingClientRect().bottom - view.getBoundingClientRect().bottom);
  view.style.paddingBottom = `${below + moved()}px`;
  scroll();
  if (moved() >= 1) view.style.paddingBottom = "";
}

type Read = { html?: string; body_truncated?: boolean; files?: string[]; file_details?: MailFile[] };
/** An older agent gives only the names. */
const filesOf = ({ files = [], file_details }: Read): MailFile[] => file_details ?? files.map((name) => ({ name, size: null }));
const wholeOf = (email: Read, body: string): Whole => ({ body, html: email.html, body_truncated: Boolean(email.body_truncated), files: filesOf(email) });

const firstWords = (body: string) => splitQuotedHistory(readableEmailText(body)).fresh.replace(/\s+/g, " ").slice(0, 160);

function Byline({ sender, at }: { sender: string; at?: string | null }) {
  const short = formatMailTime(at ?? null);
  return (
    <span className={styles.byline}>
      <span className={styles.sender}>{sender}</span>
      {short ? <> <time className={styles.date} dateTime={at!} title={formatMailMoment(at!) ?? undefined}>{short}</time></> : null}
    </span>
  );
}

/** The space of one folded email that is still on its way. */
function HeldRow() {
  return (
    <div className={styles.row} aria-hidden="true">
      <div className={styles.head}>
        <div className={styles.byline}><Skeleton className="h-3 w-28" /><span className={styles.sender}>&nbsp;</span><span className={styles.date}>&nbsp;</span></div>
        <div className={styles.preview}><Skeleton className="inline-block h-3 w-3/4" /></div>
      </div>
    </div>
  );
}

function Waiting({ label }: { label: string }) {
  return (
    <div className={styles.waiting}>
      <p role="status" className="sr-only">{label}</p>
      <Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-11/12" /><Skeleton className="h-3 w-3/5" />
    </div>
  );
}

function Problem({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div role="alert">
      <p>{text}</p>
      <button type="button" className={styles.link} onClick={onRetry}>Try again</button>
    </div>
  );
}

type Pictures = Pick<Parameters<typeof MailEmailFrame>[0], "pictures" | "onPictures">;

/** What the sender wrote, formatted as they sent it, with the history they quoted behind a button. */
function Words({ source, heights, pictures, onPictures, body, html, state, unreadable, cut, onRead }: {
  source: string;
  heights: Map<string, number>;
  body?: string;
  html?: string;
  /** How reading this one email on its own stands, when that was needed. */
  state?: Text["state"];
  unreadable?: boolean;
  cut?: boolean;
  onRead: () => void;
} & Pictures) {
  const [quotedOpen, setQuotedOpen] = useState(false);
  const { fresh, quoted } = useMemo(() => splitQuotedHistory(readableEmailText(body ?? "")), [body]);
  const page = useMemo(() => (html ? emailPage(html, !quoted || quotedOpen) : null), [html, quoted, quotedOpen]);
  if (state !== "ready" && (unreadable || body === undefined)) {
    return state === "failed" || (unreadable && !state)
      ? <Problem text="Couldn’t read this email." onRetry={onRead} />
      : <Waiting label="Loading email" />;
  }
  return (
    <>
      {page ? <MailEmailFrame key={page.document} page={page.document} source={source} heights={heights} pictures={pictures} onPictures={onPictures} /> : fresh ? <div className={styles.words}><MailLinkedText text={fresh} /></div> : <p className={styles.quiet}>This email has no text.</p>}
      {quoted && (!page || page.quotes) ? (
        <button type="button" className={styles.link} aria-expanded={quotedOpen} onClick={() => setQuotedOpen(!quotedOpen)}>
          {quotedOpen ? "Hide quoted text" : "Show quoted text"}
        </button>
      ) : null}
      {quoted && quotedOpen && !page ? <div className={styles.quoted}><MailLinkedText text={quoted} /></div> : null}
      {cut && !page && state !== "loading" ? <p className={styles.quiet}>Showing part of this email.</p> : null}
      {cut && !page && state === "failed" ? <button type="button" className={styles.link} onClick={onRead}>Show the rest</button> : null}
    </>
  );
}
