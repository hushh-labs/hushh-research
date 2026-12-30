import type { MailFilters } from "./mail-filters";
import type { FollowupMailbox } from "./mail-followup-model";
import { MAIL_CHOICE_MAX, MAIL_PAGE_SIZE, type MailChoice, type MailFolder, type MailInboxRow } from "./mail-inbox-model";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import {
  MailInboxNotAvailableError,
  MailInboxService,
  MailPageExpiredError,
  type MailListAsked,
} from "@/lib/services/mail-inbox-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** A conversation and the mailbox it is in. `source` names it alone: it is sealed to one mailbox. */
export type InboxItem = MailInboxRow & { box: FollowupMailbox };

export type InboxListState = {
  status: "loading" | "ready" | "failed" | "offline" | "outdated";
  /** Every page read so far, the current one and maybe the one after it. */
  pages: readonly (readonly InboxItem[])[];
  page: number;
  hasNext: boolean;
  /** Exact, or null when a mailbox gave none (a search) or could not be read. */
  total: number | null;
  /** Unread conversations in the whole Inbox when it was read, or null when that is not known. */
  unreadTotal: number | null;
  /** The same for each mailbox, by its account. */
  unreadIn: Readonly<Record<string, number | null>>;
  /** When the read behind this list began. Null until there is one. */
  checkedAt: number | null;
  /** The first screenful is shown and the rest of its page is still on its way. */
  filling: boolean;
  /** Next was asked for and is still on its way, or did not come. */
  turning: boolean;
  turnFailed: boolean;
  /** Mailboxes that could not be read. The others are shown without them. */
  unread: readonly FollowupMailbox[];
  /** Conversations that arrived after this list was read. They wait until the owner asks for them. */
  waiting: number;
};

export type MailInboxStream = { box: FollowupMailbox; rows: InboxItem[]; cursor: string | null; started: boolean; total: number | null; unread: number | null; failed: boolean; at: number };
type Stream = MailInboxStream;
/** What a list has read of each mailbox, for the same list over another mix of them. */
export type KnownMail = readonly Readonly<Stream>[];
export type MailInboxListOptions = {
  /** True when `known` was seeded from a cached/restored display copy rather than a live mix switch. */
  fromCopy?: boolean;
  /** Invoked after a live read, reload, or check settles with verified rows. */
  onLiveSync?: (list: MailInboxList) => void;
};
// A previous Mail mount may still be waiting for a confirmed change.
let revision = 0;
export function invalidateMailReads() {
  revision += 1;
}

type Reading = { revision: number; epoch: number; streams: Stream[]; pages: InboxItem[][]; seen: Set<string>; startedAt: number; /** Rows wait in a mailbox until a page takes them. */ merged: boolean };

/** What fills a screen. The agent reads this many conversations at once, so they arrive together. */
const FIRST_ROWS = 12;

const sameBox = (a: FollowupMailbox, b: FollowupMailbox) => a.account === b.account && a.connection === b.connection;
const newestFirst = (a: InboxItem, b: InboxItem) => (Date.parse(b.received_at ?? "") || 0) - (Date.parse(a.received_at ?? "") || 0);

/**
 * One list of conversations, 50 to a page: a folder or a search, from one mailbox or several merged by
 * date. It lives in memory only. Pages already read stay, so Previous is instant, and the next page is
 * read quietly once the current one is on screen.
 */
export class MailInboxList {
  private reading: Reading;
  private newer: Reading | null = null;
  private ahead: Promise<boolean> | null = null;
  /** The first read has mail to go on from. */
  private seeded: boolean;
  /** A copy paints separately from the live reading, never as a cursor or an action source. */
  displayOnly = false;
  /** It was asked for, and not stopped since. */
  started = false;
  private checking = false;
  private controller = new AbortController();
  private listeners = new Set<() => void>();
  private state: InboxListState = {
    status: "loading", pages: [], page: 0, hasNext: false, total: null, unreadTotal: null, unreadIn: {}, checkedAt: null, filling: false, turning: false, turnFailed: false, unread: [], waiting: 0,
  };

  constructor(
    private readonly boxes: readonly FollowupMailbox[],
    /** `labels` is the id one label has in each mailbox, by its account. */
    readonly input: { folder: MailFolder; query?: string; filters?: MailFilters; labels?: Readonly<Record<string, string>> },
    /** Told about the conversations each time some are put in the list, and when their read began. */
    private readonly onRead?: (items: readonly InboxItem[], startedAt: number) => void,
    /** Mailboxes already read. They are shown at once, and only the others are asked for. */
    private known: KnownMail = [],
    private readonly options: MailInboxListOptions = {},
  ) {
    if (options.fromCopy) {
      this.known = [];
      this.reading = this.fresh();
      this.seeded = false;
      this.hydrateFromCopy(known);
      return;
    }
    this.reading = this.fresh(known);
    this.seeded = this.reading.streams.some((stream) => stream.started);
    const rows = this.reading.streams.flatMap((stream) => stream.rows);
    if (rows.length) this.state = { ...this.state, status: "ready", pages: [rows.sort(newestFirst).slice(0, MAIL_PAGE_SIZE)], checkedAt: this.reading.startedAt, filling: true };
  }

  /** How one mailbox is asked for this list. */
  private asked(box: FollowupMailbox): MailListAsked {
    const { labels, ...input } = this.input;
    return { ...input, ...(labels && { label: labels[box.account] }) };
  }

  /** The newest conversations of the whole list by name, up to 500: as many of each mailbox as fit. */
  readonly choose = async (signal: AbortSignal) => {
    if (this.displayOnly) return [];
    const epoch = snapshotVaultSessionEpoch();
    const each = await Promise.all(this.boxes.map(async (box) =>
      (await MailInboxService.choose(box, this.asked(box), signal)).items.map((item) => ({ ...item, box }))));
    if (signal.aborted || !isVaultSessionEpochCurrent(epoch)) return [];
    const chosen: (MailChoice["items"][number] & { box: FollowupMailbox })[] = [];
    for (let at = 0; chosen.length < MAIL_CHOICE_MAX && each.some((items) => items.length > at); at += 1) {
      chosen.push(...each.flatMap((items) => items[at] ?? []));
    }
    return chosen.slice(0, MAIL_CHOICE_MAX);
  };

  /** Everything read so far by mailbox, with the ones this list was given but does not show. */
  readonly read = (): KnownMail => {
    if (this.displayOnly) return [];
    const { pages, streams } = this.reading;
    const shown = pages.flat();
    const mine = streams.filter((stream) => stream.started)
      .map((stream) => ({ ...stream, failed: false, rows: [...shown.filter((item) => sameBox(item.box, stream.box)), ...stream.rows] }));
    return [...mine, ...this.known.filter((stream) => !mine.some((other) => sameBox(other.box, stream.box)))];
  };

  /** Only the first page of each successful mailbox is eligible for a display copy. */
  readonly projectKnown = (transform: (item: InboxItem) => InboxItem | null): KnownMail => {
    if (this.reading.revision !== revision || !isVaultSessionEpochCurrent(this.reading.epoch)) return [];
    const { pages, streams } = this.reading;
    return streams.filter((stream) => stream.started && !stream.failed).map((stream) => {
      const shown = (pages[0] ?? []).filter((item) => sameBox(item.box, stream.box));
      const rows = [...shown, ...stream.rows.slice(0, MAIL_PAGE_SIZE - shown.length)];
      return { ...stream, rows: rows.flatMap((item) => transform(item) ?? []) };
    });
  };

  readonly hydrateFromCopy = (known: KnownMail): boolean => {
    const { status } = this.state;
    if (!this.displayOnly && (status === "ready" || !known.length)) return false;
    const rows = this.fresh(known).streams.flatMap((stream) => stream.rows);
    this.displayOnly = true;
    this.set({
      status: status === "loading" || status === "ready" ? (rows.length ? "ready" : "loading") : status,
      pages: [rows.sort(newestFirst).slice(0, MAIL_PAGE_SIZE)], filling: false,
    });
    return true;
  };

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.state;

  /** Reads the first page again and shows it from the top. */
  readonly load = async (): Promise<void> => {
    if (this.displayOnly) {
      this.started = true;
      await this.reload(0);
      return;
    }
    this.stop();
    this.started = true;
    const requestEpoch = snapshotVaultSessionEpoch();
    const { signal } = this.controller;
    // The first read goes on from what is known. A later one is the owner asking for all of it again.
    const seeded = this.seeded && this.reading.revision === revision && !this.reading.pages.length;
    this.seeded = seeded;
    if (!seeded) this.reading = this.fresh();
    if (!seeded) this.set({ status: "loading", pages: [], page: 0, hasNext: false, total: null, unreadTotal: null, unreadIn: {}, checkedAt: null, filling: false, turning: false, turnFailed: false, unread: [], waiting: 0 });
    const { reading } = this;
    const current = () => !signal.aborted && reading === this.reading && isVaultSessionEpochCurrent(requestEpoch);
    const stale = () => this.options.onLiveSync && reading.revision !== revision;
    try {
      // What is on screen stays whole until the mailboxes that joined are among it.
      await this.pull(reading, signal, seeded ? undefined : () => {
        if (current() && !stale()) {
          this.displayOnly = false;
          this.publish({ status: "ready", checkedAt: reading.startedAt, filling: this.more() });
        }
      });
      if (!current()) return;
      if (stale()) {
        if (this.displayOnly || this.state.status === "loading") return this.load();
        this.set({ filling: false });
        await this.reload(0);
        return;
      }
      this.displayOnly = false;
      this.publish({ status: "ready", filling: false });
      this.options.onLiveSync?.(this);
      this.readAhead();
    } catch (error) {
      if (!current()) return;
      if (seeded) {
        this.seeded = false;
        return this.load();
      }
      // What is shown stays, and Next goes on from where it ends.
      if (reading.pages.length) return this.publish({ filling: false });
      this.readFailed(error);
    }
  };

  private readFailed(error: unknown) {
    this.started = false;
    this.set({ status: error instanceof MailInboxNotAvailableError ? "outdated" : !isNetworkOnline() ? "offline" : "failed" });
  }

  readonly next = async () => {
    const epoch = snapshotVaultSessionEpoch();
    const { page, filling, turning, hasNext } = this.state;
    if (filling || turning || !hasNext) return;
    if (!this.reading.pages[page + 1]) {
      const { signal } = this.controller;
      const { reading } = this;
      this.set({ turning: true, turnFailed: false });
      const arrived = await (this.ahead ?? this.readAhead(true));
      if (signal.aborted || reading !== this.reading || !isVaultSessionEpochCurrent(epoch)) return;
      this.set({ turning: false });
      if (!arrived) {
        // Nothing more to show is the end of the list; a read that did not come can be asked for again.
        this.publish({ turnFailed: this.more() });
        return;
      }
    }
    this.publish({ page: page + 1, turnFailed: false });
    this.readAhead();
  };

  readonly previous = () => {
    if (this.state.page > 0) this.publish({ page: this.state.page - 1, turnFailed: false });
  };

  /** Looks for newer mail without touching what is on screen. */
  readonly check = async () => {
    if (this.displayOnly) return this.load();
    if (this.state.status !== "ready" || this.state.page > 0 || this.state.filling || this.checking) return;
    const requestEpoch = snapshotVaultSessionEpoch();
    const { signal } = this.controller;
    const current = this.reading;
    const candidate = this.fresh();
    this.checking = true;
    try {
      await this.pull(candidate, signal);
    } catch {
      return; // The list on screen is still good. The next check tries again.
    } finally {
      this.checking = false;
    }
    if (signal.aborted || current !== this.reading || this.state.page > 0 || candidate.revision !== revision || !isVaultSessionEpochCurrent(requestEpoch)) return;
    this.set({ checkedAt: candidate.startedAt });
    const waiting = (candidate.pages[0] ?? []).filter((item) => !current.seen.has(item.source)).length;
    if (waiting) {
      this.newer = candidate;
      this.set({ waiting });
      return;
    }
    // The same conversations in the same places: only what was read or starred elsewhere can differ.
    const places = (rows: readonly InboxItem[] = []) => rows.map((item) => item.source).join();
    if (places(candidate.pages[0]) !== places(current.pages[0])) return;
    current.pages[0] = candidate.pages[0] ?? [];
    current.streams.forEach((stream, index) => { stream.unread = candidate.streams[index]!.unread; });
    this.onRead?.(current.pages[0], candidate.startedAt);
    this.publish({});
    this.options.onLiveSync?.(this);
  };

  /** Shows the mail that was waiting, from the top. */
  readonly showWaiting = () => {
    if (!this.newer || this.newer.revision !== revision || !isVaultSessionEpochCurrent(this.newer.epoch)) {
      void this.reload(0);
      return;
    }
    this.adopt(this.newer, 0);
    this.options.onLiveSync?.(this);
  };

  /** Reads the list again up to this page, and leaves what is on screen until that has arrived. */
  readonly reload = async (page = this.state.page): Promise<boolean> => {
    const requestEpoch = snapshotVaultSessionEpoch();
    const { signal } = this.controller;
    const current = this.reading;
    const candidate = this.fresh();
    try {
      while (candidate.pages.length <= page && await this.pull(candidate, signal));
    } catch (error) {
      if (signal.aborted || current !== this.reading || !isVaultSessionEpochCurrent(requestEpoch)) return true;
      if (this.displayOnly) this.readFailed(error);
      return false;
    }
    if (signal.aborted || current !== this.reading || !isVaultSessionEpochCurrent(requestEpoch)) return true;
    if (this.options.onLiveSync && candidate.revision !== revision) return this.reload(page);
    this.adopt(candidate, Math.min(page, candidate.pages.length - 1));
    this.options.onLiveSync?.(this);
    return true;
  };

  readonly stop = () => {
    this.started = false;
    this.controller.abort();
    this.controller = new AbortController();
    this.ahead = null;
    this.newer = null;
  };

  private adopt(reading: Reading, page: number) {
    this.displayOnly = false;
    this.reading = reading;
    this.newer = null;
    this.ahead = null;
    this.onRead?.(reading.pages.flat(), reading.startedAt);
    this.publish({ status: "ready", checkedAt: reading.startedAt, page, waiting: 0, filling: false, turning: false, turnFailed: false });
    this.readAhead();
  }

  private fresh(known: KnownMail = []): Reading {
    const at = Date.now();
    const streams = this.boxes.map((box): Stream => {
      const before = known.find((stream) => sameBox(stream.box, box));
      return before ? { ...before, rows: [...before.rows] } : { box, rows: [], cursor: null, started: false, total: null, unread: null, failed: false, at };
    });
    return {
      revision, epoch: snapshotVaultSessionEpoch(), streams, pages: [], seen: new Set(streams.flatMap((stream) => stream.rows.map((item) => item.source))),
      startedAt: Math.min(at, ...streams.map((stream) => stream.at)), merged: streams.length > 1 || streams.some((stream) => stream.started),
    };
  }

  private more() {
    return this.reading.streams.some((stream) => !stream.failed && (stream.rows.length > 0 || stream.cursor !== null));
  }

  private set(change: Partial<InboxListState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private publish(change: Partial<InboxListState>) {
    const { streams, pages } = this.reading;
    const page = change.page ?? this.state.page;
    // One mailbox that gave no number leaves the sum unknown.
    const sum = (counts: (number | null)[]) => (counts.some((count) => count === null) ? null : counts.reduce<number>((all, count) => all + count!, 0));
    this.set({
      ...change,
      pages: [...pages],
      hasNext: Boolean(pages[page + 1]) || this.more(),
      total: sum(streams.map((stream) => (stream.failed ? null : stream.total))),
      unreadTotal: sum(streams.map((stream) => (stream.failed ? null : stream.unread))),
      unreadIn: Object.fromEntries(streams.map((stream) => [stream.box.account, stream.failed ? null : stream.unread])),
      unread: streams.filter((stream) => stream.failed).map((stream) => stream.box),
    });
  }

  /** Reads the page after the current one, once. Resolves to whether there is one. */
  private readAhead(asked = false): Promise<boolean> {
    if (this.reading.pages[this.state.page + 1] || !this.more()) return Promise.resolve(Boolean(this.reading.pages[this.state.page + 1]));
    const requestEpoch = snapshotVaultSessionEpoch();
    const { signal } = this.controller;
    const { reading } = this;
    const run = this.pull(reading, signal).then(
      (found) => found,
      async (error: unknown) => {
        // The place in the mailbox lapsed: only the first page can be read again.
        if (asked && error instanceof MailPageExpiredError && !signal.aborted && isVaultSessionEpochCurrent(requestEpoch)) await this.reload(0);
        return false;
      },
    ).then((found) => {
      if (this.ahead === run) this.ahead = null;
      if (!signal.aborted && reading === this.reading && isVaultSessionEpochCurrent(requestEpoch) && !this.state.turning) this.publish({});
      return found;
    });
    this.ahead = run;
    return run;
  }

  /** Adds one page to a reading, the first one in two parts. False when the mailboxes hold nothing more. */
  private async pull(reading: Reading, signal: AbortSignal, shown?: () => void): Promise<boolean> {
    if (reading.pages.length) return this.take(reading, MAIL_PAGE_SIZE, signal);
    await this.take(reading, FIRST_ROWS, signal);
    shown?.();
    await this.take(reading, MAIL_PAGE_SIZE - reading.pages[0]!.length, signal, true);
    return true;
  }

  /** Puts up to `size` conversations on a new page, or under those of the last one. */
  private async take(reading: Reading, size: number, signal: AbortSignal, under = false): Promise<boolean> {
    const epoch = snapshotVaultSessionEpoch();
    const { merged } = reading;
    // A merged page is right only when every mailbox has enough waiting to fill it, or has no more.
    const enough = merged ? size : 1;
    const behind = reading.streams.filter((stream) => !stream.failed && stream.rows.length < enough && (!stream.started || stream.cursor !== null));
    const results = await Promise.allSettled(behind.map((stream) => this.fill(reading, stream, enough, size, signal)));
    signal.throwIfAborted();
    if (!isVaultSessionEpochCurrent(epoch)) throw new Error("Mail session changed");
    const errors = results.flatMap((result, index) => {
      if (result.status === "fulfilled") return [];
      behind[index]!.failed = true;
      return [result.reason as unknown];
    });
    const whole = errors.find((error) => error instanceof MailInboxNotAvailableError || error instanceof MailPageExpiredError);
    const rows = reading.streams.flatMap((stream) => stream.rows);
    if (whole || (!rows.length && errors.length && errors.length === behind.length)) {
      // Nothing was shown from this read, so the same read can be asked for again.
      for (const stream of behind) stream.failed = false;
      throw whole ?? errors[0];
    }
    const page = (merged ? rows.sort(newestFirst) : rows).slice(0, size);
    const used = new Set(page);
    for (const stream of reading.streams) stream.rows = stream.rows.filter((item) => !used.has(item));
    if (!page.length && reading.pages.length) return false;
    // Gmail orders by the message that matched, which is not always the one shown, so the two parts are put in one order.
    if (under) reading.pages.push([...reading.pages.pop()!, ...page].sort(newestFirst));
    else reading.pages.push(page);
    if (reading === this.reading) this.onRead?.(page, reading.startedAt);
    return true;
  }

  private async fill(reading: Reading, stream: Stream, enough: number, size: number, signal: AbortSignal) {
    const epoch = snapshotVaultSessionEpoch();
    do {
      const page = await MailInboxService.page(stream.box, { ...this.asked(stream.box), cursor: stream.cursor, ...(size < MAIL_PAGE_SIZE && { limit: size }) }, signal);
      signal.throwIfAborted();
      if (!isVaultSessionEpochCurrent(epoch)) throw new Error("Mail session changed");
      const items = page.items.filter((row) => !reading.seen.has(row.source)).map((row) => ({ ...row, box: stream.box }));
      for (const item of items) reading.seen.add(item.source);
      stream.rows.push(...items);
      stream.cursor = page.next_cursor;
      if (!stream.started) { stream.total = page.total; stream.unread = page.unread ?? null; }
      stream.started = true;
    } while (stream.rows.length < enough && stream.cursor !== null);
  }
}
