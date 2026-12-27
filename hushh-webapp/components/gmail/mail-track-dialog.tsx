"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { z } from "zod";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { Mail, Search as SearchIcon } from "@/components/icons";
import {
  type FollowupMailbox,
  type MailFollowup,
  sourceListSchema,
} from "@/lib/mail/mail-followup-model";
import { formatMailTime } from "@/lib/mail/mail-overview-copy";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import {
  TodoListPkmService as tasks,
  type TodoItem,
  type TodoListState,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import connectType from "@hushh/morphy/ui/connect-type-scale.module.css";
import { MailFollowupFacts } from "./mail-followup-facts";
import { MailThread } from "./mail-thread";
import styles from "./mail-track-dialog.module.css";
import { failedNotice, undoNotice } from "./mail-undo";
import { MailboxFullName } from "./mailbox-name";
import mailStyles from "./mail-workspace.module.css";

type Rows = z.infer<typeof sourceListSchema>["items"];
type Row = Rows[number];

function conversations(rows: Rows): Rows[] {
  const threads = new Map<string, Rows>();
  for (const row of rows) {
    const thread = row.thread_ref ?? row.source;
    threads.set(thread, [...(threads.get(thread) ?? []), row]);
  }
  return [...threads.values()];
}

function Byline({ row, tracked }: { row: Row; tracked: boolean }) {
  return (
    <span className={styles.byline}>
      <span className={styles.sender}>{row.sender}</span>
      <span className={styles.date}>{[tracked && "Tracked", row.received_at && formatMailTime(row.received_at)].filter(Boolean).join(" · ")}</span>
    </span>
  );
}

/** Typing waits this long for a pause before it asks the mailbox. */
export const TRACK_SEARCH_DELAY_MS = 250;

const aborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

/** The first read asks for nothing extra: One finds what the email asks for or promises. */
const OPEN_EXPECTATION = "Whatever this email asks for or promises.";

/**
 * Track a conversation: pick one email from this mailbox, say what is expected,
 * check it, then confirm. Opening the dialog and searching only read mail; the one
 * shared Task is created or reused at the final confirmation, linked to the exact
 * source. The list belongs to the query that asked for it, so a late answer for an
 * earlier query is never shown.
 */
export function MailTrackDialog({
  open,
  onClose,
  mail = MailFollowupsService,
  box,
  session,
  existing,
  onTracked,
  onReply,
  initialMessage,
}: {
  open: boolean;
  onClose: () => void;
  mail?: typeof MailFollowupsService;
  box: FollowupMailbox;
  session: TodoWriteParams;
  existing: readonly TodoItem[];
  onTracked: (saved: TodoListState) => void;
  onReply: (source: string) => void;
  initialMessage?: Row;
}) {
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [list, setList] = useState<{ key: string; rows: Rows }>();
  const [listFailed, setListFailed] = useState(false);
  const [picked, setPicked] = useState<Row | undefined>(initialMessage);
  const [expectation, setExpectation] = useState("");
  const [promise, setPromise] = useState<MailFollowup>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const formId = useId();
  const flight = useRef<AbortController | null>(null);
  const epoch = useRef(snapshotVaultSessionEpoch());
  const { account, connection } = box;

  // The mailbox, the query and a retry together name one read. Anything else is stale.
  const key = JSON.stringify([account, connection, applied, attempt]);

  // A dialog that closes forgets everything; reopening starts from recent conversations.
  useEffect(() => {
    if (open) {
      epoch.current = snapshotVaultSessionEpoch();
      return;
    }
    flight.current?.abort();
    setQuery("");
    setApplied("");
    setAttempt(0);
    setList(undefined);
    setListFailed(false);
    setPicked(undefined);
    setExpectation("");
    setPromise(undefined);
    setBusy(false);
    setError("");
  }, [open]);

  // Typing settles into one query after a pause; clearing it is immediate and restores recent mail.
  useEffect(() => {
    const next = query.trim();
    if (next === applied) return;
    if (!next) {
      setApplied("");
      return;
    }
    const timer = window.setTimeout(() => setApplied(next), TRACK_SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query, applied]);

  useEffect(() => {
    if (!open || picked) return;
    const controller = new AbortController();
    setListFailed(false);
    const read = applied ? mail.search(box, applied, controller.signal) : mail.recent(box, controller.signal);
    read
      .then((result) => {
        if (!controller.signal.aborted && isVaultSessionEpochCurrent(epoch.current)) setList({ key, rows: result.items });
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted && !aborted(failure)) setListFailed(true);
      });
    return () => controller.abort();
    // `key` already names the mailbox, the query and the retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, mail, picked]);

  const rows = list?.key === key ? list.rows : undefined;
  const tracked = useMemo(() => new Set(existing.flatMap(({ status, mailFollowup: item }) =>
    status === "pending" && item?.account === account && item.connection === connection
      ? [item.source, item.next?.source] : [])), [existing, account, connection]);
  const priorQuotes = useMemo(
    () =>
      picked
        ? existing.flatMap((task) =>
            task.mailFollowup?.source === picked.source && task.mailFollowup.connection === connection
              ? [task.mailFollowup.quote]
              : [],
          )
        : [],
    [existing, picked, connection],
  );
  const quotesFor = (source: string) =>
    existing.flatMap((task) =>
      task.mailFollowup?.source === source && task.mailFollowup.connection === connection
        ? [task.mailFollowup.quote]
        : [],
    );

  async function run<T>(read: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    setError("");
    try {
      const value = await read(controller.signal);
      if (!controller.signal.aborted && isVaultSessionEpochCurrent(epoch.current)) accept(value);
    } catch (failure) {
      if (!controller.signal.aborted && !aborted(failure)) {
        setError(
          (failure instanceof DOMException || failure instanceof Error) && failure.name === "TimeoutError" && !promise
            ? "Mail took too long to check this email. Try the check again."
            : failure instanceof Error ? failure.message : "Mail could not complete this request.",
        );
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  /** Read the email as soon as it is chosen; the owner only types when One needs more. */
  function analyze(row: Row, note: string, quotes: string[]) {
    void run(
      (signal) => mail.track(box, row.source, note || OPEN_EXPECTATION, signal, quotes),
      (finding) => {
        if (finding.account === account && finding.connection === connection && finding.source === row.source) setPromise(finding);
        else setError("The mailbox changed. Search again.");
      },
    );
  }

  function pick(row: Row) {
    flight.current?.abort();
    setPicked(row);
    setExpectation("");
    setError("");
    analyze(row, "", quotesFor(row.source));
  }

  const step = promise ? "review" : picked ? "expect" : "pick";
  const chooseAnother = () => { flight.current?.abort(); setBusy(false); setPicked(undefined); setPromise(undefined); setError(""); };

  /** Tracks it, closes, and offers Undo, unless it was on the list already and this changed nothing. */
  function track(finding: MailFollowup) {
    const matches = ({ mailFollowup: item }: TodoItem) =>
      item?.key === finding.key && item.account === finding.account && item.connection === finding.connection;
    const known = existing.some((task) => task.status !== "deleted" && matches(task));
    const at = epoch.current;
    void run(
      async (signal) => {
        const result = await tasks.trackMail(session, finding);
        if (!result.success) throw new Error("The shared task could not be saved.");
        signal.throwIfAborted();
        return tasks.load(session);
      },
      (saved) => {
        onTracked(saved);
        onClose();
        const task = saved.tasks.find(matches);
        if (known || !task) return;
        const notice = undoNotice(`Tracking “${finding.title}”.`, () => void tasks.remove({ ...session, task, isCurrent: () => isVaultSessionEpochCurrent(at) })
          .then(async ({ success }) => {
            if (!success) throw new Error("Not saved.");
            onTracked(await tasks.load(session));
          })
          .catch(() => failedNotice("It is still tracked. Try again from its menu.", notice)));
      },
    );
  }

  return (
    <AdaptiveDetailSurface
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Track a conversation"
      mobilePresentation="sheet"
      desktopMaxWidthClassName="sm:!max-w-[560px]"
      surfaceClassName={`${connectType.surface} ${mailStyles.typography} ${mailStyles.portal}`}
      bodyClassName={styles.body}
      footer={
        <div className={styles.actions}>
          {picked && (
            <button type="button" className={styles.secondary} disabled={busy && step === "review"} onClick={chooseAnother}>
              Choose another
            </button>
          )}
          {!picked ? (
            <button type="button" className={styles.primary} disabled>Track</button>
          ) : promise || busy ? (
            <button type="button" className={styles.primary} disabled={busy} onClick={() => promise && track(promise)}>
              {promise && busy ? "Saving…" : "Track"}
            </button>
          ) : (
            <button type="submit" form={formId} className={styles.primary} disabled={!expectation.trim()}>
              Check email
            </button>
          )}
        </div>
      }
    >
      {step === "pick" ? (
        <>
          <div className={styles.mailbox} data-testid="track-mailbox">
            <Mail aria-hidden="true" className="size-4 shrink-0" />
            <MailboxFullName className={styles.mailboxAddress} address={box.address} />
          </div>
          <label className={styles.search}>
            <SearchIcon aria-hidden="true" className="size-5 shrink-0" />
            <span className="sr-only">Person or topic</span>
            <input
              className={styles.searchInput}
              type="search"
              placeholder="Person or topic"
              maxLength={512}
              autoComplete="off"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className={styles.list} data-testid="track-list">
            {listFailed ? (
              <div className={styles.state} role="alert">
                <p>Couldn’t load this mailbox. Try again.</p>
                <button type="button" className={styles.link} onClick={() => setAttempt((value) => value + 1)}>
                  Try again
                </button>
              </div>
            ) : !rows ? (
              <p className={styles.state} role="status">
                {applied || query.trim() ? "Searching…" : "Loading recent conversations…"}
              </p>
            ) : rows.length === 0 ? (
              <p className={styles.state} role="status">
                {applied ? "No emails matched this search." : "No recent emails from people. Search to find any email."}
              </p>
            ) : (
              <ul className={styles.rows}>
                {conversations(rows).map((messages) => {
                  const subject = messages[0]?.subject || "(No subject)";
                  const [only] = messages.length === 1 ? messages : [];
                  return (
                    <li key={messages[0]?.source}>
                      {only ? (
                        <button type="button" className={styles.row} onClick={() => pick(only)}>
                          <span className={styles.subject}>{subject}</span>
                          <Byline row={only} tracked={tracked.has(only.source)} />
                        </button>
                      ) : (
                        <>
                          <p className={styles.thread}>
                            <span className={styles.subject}>{subject}</span>
                            <span className={styles.count}>{messages.length} emails</span>
                          </p>
                          <div role="group" aria-label={subject} className={styles.messages}>
                            {messages.map((row) => (
                              <button key={row.source} type="button" className={`${styles.row} ${styles.message}`} onClick={() => pick(row)}>
                                <Byline row={row} tracked={tracked.has(row.source)} />
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      ) : null}

      {picked ? (
        // A card names what is asked, not the subject, so that one waits for the email itself.
        <MailThread box={box} source={picked.source} subject={picked === initialMessage ? undefined : picked.subject} sender={picked.sender}
          receivedAt={picked.received_at} marked={picked.source} mail={mail} onReply={onReply} />
      ) : null}

      {step === "expect" && picked ? (
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            analyze(picked, expectation.trim(), priorQuotes);
          }}
        >
          {busy && !error ? (
            <p className={styles.state} role="status">
              Working out what to watch for…
            </p>
          ) : (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>What are you waiting for?</span>
              <textarea
                className={styles.textarea}
                required
                disabled={busy}
                maxLength={500}
                rows={3}
                value={expectation}
                onChange={(event) => setExpectation(event.target.value)}
              />
            </label>
          )}
        </form>
      ) : null}

      {step === "review" && promise ? (
        <div>
          <MailFollowupFacts item={promise} />
          <button type="button" className={styles.link} disabled={busy} onClick={() => setPromise(undefined)}>
            Watch for something else
          </button>
        </div>
      ) : null}

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </AdaptiveDetailSurface>
  );
}
