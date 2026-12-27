"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { PaginatedListFooter } from "@/components/app-ui/paginated-list-footer";
import { Archive, ArchiveRestore, CheckCircle2, MailOpen, Trash2 } from "@/components/icons";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { filterNames, filtersInAddress, isFiltered, mailListFilters, putFiltersInAddress, type MailFilters } from "@/lib/mail/mail-filters";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { MailForward } from "@/lib/mail/mail-forward";
import { MailInboxChanges, type ChangeOutcome } from "@/lib/mail/mail-inbox-changes";
import { changeCopy, changeFailureCopy, rangeCopy, sectionCopy } from "@/lib/mail/mail-inbox-copy";
import { MailInboxList, type InboxItem, type KnownMail } from "@/lib/mail/mail-inbox-list";
import { inInbox, mailList, mailSection, placeLabel, type MailSection, type MailPlace } from "@/lib/mail/mail-inbox-sections";
import type { ReceiptAnswerStore } from "@/lib/mail/mail-receipt-answers";
import { applyAdded, reminderItem } from "@/lib/mail/mail-receipt-added";
import type { RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { mailItemTaskId } from "@/lib/mail/mail-reminder-model";
import type { ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { inboxSource, savedSnoozes, snoozeKey, type Snoozed } from "@/lib/mail/mail-snooze-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { MAIL_PAGE_SIZE, undoOf, type MailInboxAction } from "@/lib/mail/mail-inbox-model";
import { dueSoon, recurringChecks, recurringHint } from "@/lib/mail/mail-receipt-checks";
import { isPlainSearch, MailPeople, mailSearchQuery, matchesFirst, type MailSearch } from "@/lib/mail/mail-search-model";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { getAppScrollRoot, restoreAppScroll, scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { whenLabel } from "./mail-brief-menu";
import { MailFilterRow } from "./mail-filter-row";
import type { MailboxUnread } from "./mail-header";
import { MailInboxBanner } from "./mail-inbox-frame";
import { MailControl, MailControls, MailTabs } from "./mail-sections";
import { openGmailInbox } from "./mail-inbox-gmail";
import { MailReceiptActions } from "./mail-receipt-actions";
import { MailReceiptMath } from "./mail-receipt-math";
import { MailReceiptRecurring } from "./mail-receipt-recurring";
import { monthName, monthStart } from "@/lib/mail/mail-receipt-month";
import { MailReceiptTotal } from "./mail-receipt-total";
import { MailSearchBox } from "./mail-search";
import { MailSnoozeDialog, MailSnoozedDialog } from "./mail-snooze";
import { MailComposeButton } from "./mail-compose-button";
import { MailInboxReader } from "./mail-inbox-reader";
import { MailMessageList, MailMessageListSkeleton, type MailRowHandlers, type MailRowKind } from "./mail-message-list";
import { MAIL_NOTICE, failedNotice, startTurn, undoNotice } from "./mail-undo";
import { useDraftCount } from "./use-mail-inbox-counts";
import { changeMailAddress, type LeaveMailPlace } from "./use-mail-workspace-place";
import { useReceiptMonth } from "./use-receipt-month";
import { useReceiptNotes, useReceiptRecurring } from "./use-receipt-recurring";
import { useMailListView } from "./mail-view-toggle";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import styles from "./mail-inbox.module.css";
import workspace from "./mail-workspace.module.css";

/** How long a list may sit on screen before it is checked for newer mail. */
const FRESH_MS = 2 * 60_000;
/** Deleting this many at once asks first. Fewer are one Undo away. */
const ASK_BEFORE_DELETING = 10;

export type MailInboxProps = {
  /** Every mailbox listed here. More than one is All Mail: merged by date, each row naming its own. */
  boxes: readonly FollowupMailbox[];
  /** Every mailbox One can read, switched on or not. */
  connected?: readonly FollowupMailbox[];
  /** Where the owner is in Mail. Overview and Follow-ups are drawn beside this. */
  section?: MailPlace;
  onSection?: (place: MailPlace, leave?: LeaveMailPlace) => void;
  /** Opens the reviewed reply. Nothing is sent from here. */
  onReply: (item: InboxItem, all?: boolean) => void;
  /** Opens the reviewed forward of an open email. */
  onForward?: (item: InboxItem, prefill: MailForward) => void;
  onCompose: () => void;
  /** Opens a draft in the mail window. `opener` gives what takes the focus back, though the draft may be gone. */
  onDraft?: (item: InboxItem, remove: boolean, opener: () => HTMLElement | null) => void;
  /** Goes up each time a draft was saved or sent. */
  draftsChanged?: number;
  /** Asks Google, in place, to let One change mail in this mailbox. */
  onAllowChanges: (box: FollowupMailbox) => void;
  /** The owner's saved Tasks, which hold the snoozes. */
  tasks?: readonly TodoItem[];
  /** Saves a snooze, or ends it with null, only while the session it was asked in lasts. Without it there is no Snooze. */
  onSnooze?: (item: InboxItem, until: Date | null, isCurrent: () => boolean) => Promise<void>;
  /** Where the owner's answers about unclear receipts are kept. Without it they are not asked. */
  answers?: ReceiptAnswerStore;
  /** Where the owner's categories, filed receipts and "not recurring" are kept. */
  receiptNotes?: ReceiptNoteStore;
  /** Sets, moves or takes away the reminder for a recurring payment. */
  onRemind?: (payment: RecurringPayment, box: FollowupMailbox, on: string, at: Date | null) => Promise<void>;
};

const NO_TASKS: readonly TodoItem[] = [];
const NO_FILTERS: MailFilters = {};
const KINDS: Partial<Record<MailPlace, MailRowKind>> = { sent: "sent", drafts: "draft", spam: "spam", trash: "trash" };

/** A changed grant or a locked vault drops every email held here, and every change laid over them. */
export function MailInbox(props: MailInboxProps) {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  return <ScopedInbox key={JSON.stringify([epoch, grantsOf(props.connected ?? props.boxes)])} {...props} />;
}

/** Whether the vault session of this moment still lasts: not locked, renewed or handed to another account. */
function sessionGuard() {
  const epoch = snapshotVaultSessionEpoch();
  return () => isVaultSessionEpochCurrent(epoch);
}
const grantsOf = (boxes: readonly FollowupMailbox[]) => JSON.stringify(boxes.map((box) => [box.account, box.connection, box.address]));
type ReadMail = (items: readonly InboxItem[], startedAt: number) => void;

/** Each section's own list, and its filtered one, so going back to it shows it as it was. */
function listsOf(boxes: readonly FollowupMailbox[], read: ReadMail, known = new Map<string, KnownMail>()) {
  const lists = new Map<string, MailInboxList>();
  const keyOf = (name: MailSection, filters: MailFilters) => (isFiltered(filters) ? `${name} ${JSON.stringify(filters)}` : name);
  return Object.assign((name: MailSection, filters: MailFilters = {}) => {
    const key = keyOf(name, filters);
    let list = lists.get(key);
    if (!list) lists.set(key, list = new MailInboxList(boxes, { ...mailSection(name)!.list!, filters }, read, known.get(key)));
    return list;
  }, {
    stop: () => lists.forEach((list) => list.stop()),
    /** What was read, for the same lists over another mix of mailboxes. */
    known: () => new Map([...known, ...[...lists].map(([key, list]) => [key, list.read()] as const)]),
    /** What was read of this section is out of date, so it is read when it is next opened. */
    forget: (name: MailSection) => {
      for (const key of [...known.keys(), ...lists.keys()]) {
        if (key !== name && !key.startsWith(`${name} `)) continue;
        lists.get(key)?.stop();
        lists.delete(key);
        known.delete(key);
      }
    },
    /** Another filter was chosen. The whole section stays; the narrowed list it replaces does not. */
    drop: (name: MailSection, filters: MailFilters) => {
      const key = keyOf(name, filters);
      if (key === name) return;
      lists.get(key)?.stop();
      lists.delete(key);
    },
  });
}

function ScopedInbox({ boxes: given, section = "inbox", onSection, onCompose, onDraft, draftsChanged = 0, onReply, onForward, onAllowChanges, tasks = NO_TASKS, onSnooze, answers, receiptNotes, onRemind }: MailInboxProps) {
  const { fullOf } = useMailboxNames();
  const [changes] = useState(() => new MailInboxChanges());
  const [people] = useState(() => new MailPeople());
  const [read] = useState(() => (items: readonly InboxItem[], startedAt: number) => { changes.settle(items, startedAt); people.add(items); });
  // Switching a mailbox on or off is another mix of the same mail, so nothing already read is asked for again.
  const [mix, setMix] = useState(() => ({ boxes: given, listOf: listsOf(given, read), found: null as { search: MailSearch; known: KnownMail } | null }));
  const { boxes, listOf } = mix;
  const listed = mailList(section) ?? "inbox";
  /** Overview or Follow-ups is on screen, and none of the lists. */
  const elsewhere = !mailList(section);
  const filterable = section === "sent" || section === "drafts" ? section : null;
  const [narrowed, setNarrowed] = useState<Partial<Record<MailPlace, MailFilters>>>(() =>
    (filterable ? { [filterable]: filtersInAddress(new URLSearchParams(window.location.search)) } : {}));
  const filters = (filterable && narrowed[filterable]) || NO_FILTERS;
  const inbox = listOf("inbox");
  // A search is another list over the same mail. The section stays as it was underneath it.
  const [search, setSearch] = useState<MailSearch | null>(null);
  const results = useMemo(() => search && new MailInboxList(boxes, { folder: "all", query: mailSearchQuery(search, people.rows(search.text)), filters: search.filters }, read, mix.found?.search === search ? mix.found.known : []), [boxes, people, read, search, mix.found]);
  const [searching, setSearching] = useState(false);
  /** Words in the search box that were not searched yet. */
  const typed = useRef<MailSearch | null>(null);
  const setTyped = useCallback((next: MailSearch | null) => { typed.current = next; }, []);
  const own = useMemo(() => listOf(listed, filters), [listOf, listed, filters]);
  const list = results ?? own;
  const kind = (!search && KINDS[section]) || "mail";
  const state = useSyncExternalStore(list.subscribe, list.snapshot, list.snapshot);
  const inboxState = useSyncExternalStore(inbox.subscribe, inbox.snapshot, inbox.snapshot);
  useSyncExternalStore(changes.subscribe, changes.snapshot, changes.snapshot);
  const [view, setView] = useMailListView("hushh:mail-inbox-view");
  const [now, setNow] = useState(() => new Date());
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
  const [deleting, setDeleting] = useState<readonly InboxItem[] | null>(null);
  const [opened, setOpened] = useState<InboxItem | null>(null);
  const [blocked, setBlocked] = useState<FollowupMailbox | null>(null);
  const [checking, setChecking] = useState(false);
  const frame = useRef<HTMLElement>(null);

  const receipts = useReceiptMonth(boxes, section === "receipts", answers);
  const notes = useReceiptNotes(boxes, section === "receipts", receiptNotes);
  const [showMath, setShowMath] = useState(false);
  /** Open at the list, or at one payment. */
  const [showRecurring, setShowRecurring] = useState<{ first: string | null } | null>(null);
  // After the month itself, so the total never waits for the year behind it.
  const recurring = useReceiptRecurring(boxes, section === "receipts" && (showRecurring !== null || !receipts.current || (receipts.state?.status === "ready" && !receipts.state.month.pending)), receipts.answers, notes.hidden, notes.bills);
  const { current } = receipts;
  const hint = useMemo(() => {
    const state = recurring.state;
    // Not while there are receipts to read, or choices of the owner's to learn: it would say too little or ask again.
    if (!current || !notes.ready || state.status !== "ready" || state.reading) return null;
    const now = new Date();
    return recurringHint(dueSoon(state.found, state.rows, now).length, recurringChecks(state.found, state.rows, now).filter(({ id }) => !notes.hidden.includes(id)).length);
  }, [recurring.state, current, notes.ready, notes.hidden]);
  const reminders = useMemo(() => onRemind && {
    of: (payment: RecurringPayment, box: FollowupMailbox) => {
      const id = mailItemTaskId({ account: box.account, connection: box.connection, subject: "reminder", item: reminderItem(payment.key) });
      const reminder = tasks.find((task) => task.id === id && task.status === "pending")?.personalReminder;
      return reminder?.state === "pending" ? new Date(reminder.dueAt) : null;
    },
    set: onRemind,
  }, [onRemind, tasks]);
  // The owner's own costs are part of what the month adds up to.
  const monthState = useMemo(() => {
    if (receipts.state?.status !== "ready") return receipts.state;
    const { start, month } = receipts.state;
    return { ...receipts.state, month: applyAdded(month, notes.bills.filter(({ bill }) => bill.source === "manual"), start, monthStart(start, 1), new Date(), recurring.state.status === "ready" ? recurring.state.rows : []) };
  }, [receipts.state, notes.bills, recurring.state]);
  const drafts = useDraftCount(boxes, true, draftsChanged);
  // The menu counts the Inbox, so that is always read. Another section is read when it is first opened.
  useEffect(() => {
    for (const each of new Set([inbox, own])) {
      if (!each.started || each.snapshot().status === "failed") void each.load();
    }
  }, [inbox, own]);
  const drafted = useRef(draftsChanged);
  useEffect(() => {
    if (drafted.current === draftsChanged) return;
    drafted.current = draftsChanged;
    // The whole list, and the narrowed one when that is what is on screen.
    if (section !== "drafts" && !listOf("drafts").started) listOf.forget("drafts");
    else for (const written of new Set([listOf("drafts"), ...(section === "drafts" ? [own] : [])])) {
      if (written.started) void written.reload();
    }
    void results?.reload();
  }, [draftsChanged, listOf, own, results, section]);
  useEffect(() => listOf.stop, [listOf]);
  useEffect(() => {
    if (!results) return;
    void results.load();
    return results.stop;
  }, [results]);
  // Another section starts from its own list, not from an email, a search or a choice made in the last one.
  const [shown, setShown] = useState(section);
  if (section !== shown) {
    setShown(section);
    setShowMath(false);
    setSearch(null);
    setOpened(null);
    setSearching(false);
    setChosen(null);
  }
  useEffect(() => changeMailAddress((address) => putFiltersInAddress(address, filters)), [filters, section]);

  // Coming back to a list that has been sitting looks for newer mail, and keeps what is on screen.
  useEffect(() => {
    const look = () => {
      if (document.visibilityState !== "visible") return;
      setNow(new Date());
      for (const each of new Set([inbox, own])) {
        const { checkedAt } = each.snapshot();
        if (checkedAt && Date.now() - checkedAt >= FRESH_MS) void each.check();
      }
    };
    const online = () => { if (list.snapshot().status === "offline") void list.load(); };
    look();
    const timer = window.setInterval(look, 60_000);
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    window.addEventListener("online", online);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("online", online);
    };
  }, [inbox, own, list]);

  // What was just snoozed or brought back here counts before its Task is read again.
  const [snoozedHere, setSnoozedHere] = useState<ReadonlyMap<string, Snoozed | null>>(new Map());
  const saved = useMemo(() => savedSnoozes(tasks, boxes), [tasks, boxes]);
  const [snoozing, setSnoozing] = useState<InboxItem | null>(null);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const snoozes = new Map([...saved, ...snoozedHere]);
  const { pages, page } = state;
  // Only the Inbox and its parts hide a snoozed email. A search still finds it.
  const inside = !search && inInbox(section);
  const hidden = (item: InboxItem) => {
    const snooze = inside ? snoozes.get(snoozeKey(item)) : null;
    return Boolean(snooze && snooze.item.source === inboxSource(item) && snooze.until > now);
  };
  const starred = !search && section === "starred";
  const visible = (rows: readonly InboxItem[] = []) => rows.flatMap((item) => (hidden(item) ? [] : changes.view(item, kind !== "mail" || starred, kind === "trash", starred) ?? []));
  const snoozed = [...snoozes.values()].filter((row): row is Snoozed => Boolean(row && row.until > now)).sort((a, b) => +a.until - +b.until);
  const rows = search ? matchesFirst(visible(pages[page]), search.text) : visible(pages[page]);
  const near = search && !search.person && state.status === "ready" && !rows.length && !state.hasNext && !page ? people.near(search.text) : [];
  const before = pages.slice(0, page).reduce((sum, earlier) => sum + visible(earlier).length, 0);
  const gone = pages.reduce((sum, read) => sum + read.length - visible(read).length, 0);
  const total = state.total === null ? null : Math.max(0, state.total - gone);
  // What was read or archived here counts before Gmail is asked again.
  const unreadNow = (counted: number | null | undefined, account?: string) => (counted == null ? null : Math.max(0, inboxState.pages.flat().reduce((sum, item) =>
    (account && item.box.account !== account ? sum : sum + Number(Boolean(changes.view(item)?.unread)) - Number(item.unread)), counted)));
  const unread = unreadNow(inboxState.unreadTotal);
  // Only the mailboxes listed are counted here. The others keep the number they had when they were.
  const [known, setKnown] = useState<MailboxUnread>({});
  const unreadIn: Record<string, number | null | undefined> = { ...known };
  for (const { account } of boxes) unreadIn[account] = unreadNow(inboxState.unreadIn[account], account) ?? known[account];
  if (grantsOf(given) !== grantsOf(boxes)) {
    setMix({ boxes: given, listOf: listsOf(given, read, listOf.known()), found: search && results && { search, known: results.read() } });
    setKnown(unreadIn);
    setOpened(null);
    setChosen(null);
    setSnoozing(null);
    setBlocked(null);
  }
  // A group change reaches the whole conversation, so a draft among the results would take its emails along.
  const pickable = rows.filter((item) => !item.draft);
  const picked = chosen ? pickable.filter((item) => chosen.has(item.source)) : [];

  const change = useCallback((action: MailInboxAction, items: readonly InboxItem[], quiet = false) => {
    if (!items.length) return;
    let id: string | undefined;
    const report = (made: MailInboxAction, outcome: ChangeOutcome) => {
      if (!outcome.why) return;
      if (outcome.why === "permission") {
        // The notice in the list says why and holds the one button that fixes it.
        if (id) toast.dismiss(id);
        setBlocked(outcome.failed[0]?.box ?? null);
        return;
      }
      // Gmail did not say which of them changed, so the list is read again rather than guessed at.
      if (outcome.why === "unknown") void list.reload();
      if (!quiet) failedNotice(changeFailureCopy(made, outcome.why, outcome.failed.length), id);
    };
    const run = changes.run(action, items);
    void run.then((outcome) => report(action, outcome));
    // In Starred the row leaves with its star. Everywhere else the star itself shows what changed.
    const said = quiet ? null : action === "unstar" && starred ? "Star removed" : changeCopy(action, items.length);
    if (said) id = undoNotice(said, () => {
      void changes.undo(action, items, run).then((outcome) => report(undoOf[action], outcome));
    });
  }, [changes, list, starred]);

  const snooze = useCallback((row: InboxItem, until: Date | null) => {
    if (!onSnooze) return;
    // The Inbox is where it hides, so it is tied to the message the Inbox shows, wherever it was snoozed.
    const item = { ...row, source: inboxSource(row) };
    const key = snoozeKey(item);
    const turn = startTurn(JSON.stringify(["snooze", item.box.account, item.box.connection, key]));
    // Undo keeps the credentials of the session that offered it, so it ends with that session.
    const isCurrent = sessionGuard();
    let id: string | undefined;
    const put = (value: Snoozed | null | undefined) => setSnoozedHere((old) => {
      const next = new Map(old);
      if (value === undefined) next.delete(key);
      else next.set(key, value);
      return next;
    });
    const save = async (to: Date | null) => {
      setNow(new Date());
      put(to && { item, until: to });
      try {
        await onSnooze(item, to, isCurrent);
        return true;
      } catch {
        // A newer snooze of this email, or bringing it back, already says what happens to it.
        // After a lock or an account change there is no list here to put it back in.
        if (!turn.current() || !isCurrent()) return false;
        put(undefined);
        failedNotice(to ? "Couldn’t snooze this email. Back in the list." : "Couldn’t bring this email back. Try again.", id);
        return false;
      }
    };
    const saving = save(until);
    // Undo waits for the save it takes back, and by then the email may have been snoozed again.
    if (until) {
      id = undoNotice(`Snoozed until ${whenLabel(until)}`, () => void saving.then((saved) => {
        if (!saved || !turn.current()) return;
        if (isCurrent()) void save(null);
        else failedNotice("Couldn’t bring this email back. Try again.", id);
      }));
      turn.offers(id);
    } else toast("Back in your inbox", MAIL_NOTICE);
  }, [onSnooze]);
  // A new message ends a snooze early, so its Task must not remind the owner later as well.
  const woken = useRef(new Set<string>());
  useEffect(() => {
    if (!inside || !onSnooze) return;
    for (const item of pages[page] ?? []) {
      const held = saved.get(snoozeKey(item));
      if (!held || held.item.source === inboxSource(item) || held.until <= now || woken.current.has(held.item.source)) continue;
      woken.current.add(held.item.source);
      setSnoozedHere((old) => (old.get(snoozeKey(item)) ? old : new Map(old).set(snoozeKey(item), null)));
      void onSnooze(held.item, null, sessionGuard()).catch(() => undefined);
    }
  }, [inside, onSnooze, pages, page, saved, now]);

  // Where the list was, so closing an email returns to the same place and row.
  const place = useRef({ section, top: 0 });
  // A draft that is deleted, sent or saved can leave the list before or after its window closes. Either way the
  // focus goes to the row that took its place, or to the heading when there is none.
  const heading = useRef<HTMLHeadingElement>(null);
  const writing = useRef<{ source: string; back: () => HTMLElement | null } | null>(null);
  const write = useCallback((item: InboxItem, remove = false) => {
    const from = document.activeElement;
    const listedRows = () => [...frame.current?.querySelectorAll<HTMLElement>("[data-mail-open]") ?? []];
    const at = listedRows().findIndex((row) => row.closest("li")?.dataset.source === item.source);
    const back = () => {
      if (from instanceof HTMLElement && from.isConnected && from !== document.body) return from;
      const left = listedRows();
      return at < 0 ? null : left[Math.min(at, left.length - 1)] ?? heading.current;
    };
    writing.current = { source: item.source, back };
    onDraft?.(item, remove, back);
  }, [onDraft]);
  useLayoutEffect(() => {
    if (!writing.current || state.status !== "ready" || rows.some((item) => item.source === writing.current?.source)) return;
    // The window is still open, and gives the focus back itself.
    if (document.activeElement?.closest('[role="dialog"]')) return;
    const { back } = writing.current;
    writing.current = null;
    if (document.activeElement === document.body) back()?.focus({ preventScroll: true });
  });
  const open = useCallback((item: InboxItem) => {
    // A search finds drafts too. They open in One like the ones in Drafts.
    if (item.draft || kind === "draft") return write(item);
    place.current = { section, top: getAppScrollRoot()?.scrollTop ?? 0 };
    setOpened(item);
    if (item.unread && !blocked) change("mark_read", [item], true);
  }, [kind, write, section, blocked, change]);
  const close = useCallback(() => setOpened(null), []);
  const last = useRef<InboxItem | null>(null);
  useLayoutEffect(() => {
    if (opened) {
      last.current = opened;
      scrollAppToTop();
    } else if (last.current) {
      const { source } = last.current;
      last.current = null;
      // Closed by going to another section, which has a place of its own.
      if (place.current.section !== section) return undefined;
      const back = frame.current?.querySelector<HTMLElement>(`[data-source="${CSS.escape(source)}"] [data-mail-open]`);
      (back ?? frame.current)?.focus({ preventScroll: true });
      return restoreAppScroll(place.current.top);
    }
    return undefined;
  }, [opened, section]);

  const on = useMemo<MailRowHandlers>(() => ({
    onOpen: open,
    onReply,
    onChange: change,
    onDeleteDraft: (item) => write(item, true),
    onSnooze: onSnooze && setSnoozing,
    onSelect: (item) => setChosen((old) => {
      const next = new Set(old);
      if (!next.delete(item.source)) next.add(item.source);
      return next;
    }),
  }), [open, onReply, write, change, onSnooze]);

  const find = (next: MailSearch | null) => {
    setChosen(null);
    setOpened(null);
    setSearch(next);
    last.current = null;
    if (!next && own.snapshot().status === "failed") void own.load();
    scrollAppToTop();
  };
  const narrow = (next: MailFilters) => {
    const words = typed.current;
    // A filter chosen while words wait in the search box is a search for those words.
    if (words?.text.trim() && isFiltered(next)) return find({ ...words, filters: { ...words.filters, ...next } });
    if (search) return find(mailSearchQuery(search) || isFiltered(next) ? { ...search, filters: next } : null);
    if (!filterable) return;
    listOf.drop(filterable, filters);
    setNarrowed((old) => ({ ...old, [filterable]: next }));
    setChosen(null);
    scrollAppToTop();
  };
  // The place already open is a way out of a choice or a search. For another one, the place to come back to is the list's, not the email's or the results' on screen now.
  const goTo = (next: MailPlace) => {
    // A star or a delete made in another list changes these, so they are read again each time they are opened.
    if (next !== section && (next === "starred" || next === "spam" || next === "trash")) listOf.forget(next);
    if (next !== section) return onSection?.(next, { place: search ? 0 : opened ? place.current.top : undefined });
    if (!search && !opened && !chosen) return;
    if (search && own.snapshot().status === "failed") void own.load();
    setSearch(null);
    setOpened(null);
    setChosen(null);
    if (search) scrollAppToTop();
  };
  // Back leaves the email or the choosing first, then the results, then the filters, then the place.
  const inner = Number(Boolean(opened || chosen)) + Number(Boolean(search)) + Number(isFiltered(filters));
  useBackLayer(ROUTES.GMAIL, inner ? inner + Number(section !== "overview") : 0, () => {
    if (opened) close();
    else if (chosen) setChosen(null);
    else if (search) find(null);
    else narrow({});
    return true;
  });

  const turn = (step: () => void | Promise<void>) => {
    setChosen((old) => old && new Set());
    void Promise.resolve(step()).then(() => {
      if (list.snapshot().page === page) return;
      scrollAppToTop();
      frame.current?.focus({ preventScroll: true });
    });
  };
  const refresh = async () => {
    if (checking) return;
    setChecking(true);
    if (list !== inbox) void inbox.check();
    if (section === "receipts" && !search) void receipts.read();
    if (!await list.reload()) toast.error("Couldn’t check for new mail. Try again.");
    setNow(new Date());
    setChecking(false);
  };
  const act = (action: MailInboxAction, items: readonly InboxItem[]) => {
    change(action, items);
    setChosen(null);
  };

  const allow = blocked ? (
    <div role="alert" className={styles.notice}>
      <p>One can read {boxes.length > 1 ? fullOf(blocked.address) : "your mail"}, but not change it.</p>
      <button type="button" className={styles.link} onClick={() => { setBlocked(null); onAllowChanges(blocked); }}>Allow changes</button>
    </div>
  ) : null;
  const openedNow = opened && (changes.view(opened, true) ?? opened);
  const openedReceipt = openedNow && section === "receipts" && receipts.state?.status === "ready"
    ? receipts.state.month.rows.find((row) => row.thread_ref === openedNow.thread_ref && row.box.connection === openedNow.box.connection) : undefined;
  const copy = sectionCopy(listed);
  const narrowing = search ? search.filters : filters;

  return (
    <>
      <MailTabs value={section} onChange={goTo} />
      {openedNow ? (
        <>
          {allow}
          <MailInboxReader key={openedNow.source} item={openedNow} kind={kind} showMailbox={boxes.length > 1} backLabel={search ? "Results" : placeLabel(section)} onBack={close} onReply={onReply} onSnooze={onSnooze && (() => setSnoozing(openedNow))}
            tools={openedReceipt ? <MailReceiptActions row={openedReceipt} notes={notes} /> : null}
            onChange={(action) => {
              change(action, [openedNow]);
              if (action === "archive" || action === "trash" || action === "untrash") close();
            }} onForward={onForward && ((prefill) => onForward(openedNow, prefill))} />
        </>
      ) : null}
      <section ref={frame} tabIndex={-1} aria-label={search ? "Results" : elsewhere ? undefined : placeLabel(listed)} className={styles.place}
        hidden={Boolean(opened) || elsewhere}
        onKeyDown={(event) => { if (event.key === "Escape" && chosen && !event.defaultPrevented) setChosen(null); }}>
        <MailInboxBanner place={search ? null : listed} heading={heading} unread={unread} checkedAt={inboxState.checkedAt} checking={checking} onCheck={state.status === "loading" ? undefined : () => void refresh()} />
        {elsewhere ? null : <>
        <MailControls value={search ? null : listed} onChange={goTo} counts={{ inbox: unread, drafts }}
          unreadIn={section === "inbox" && !search ? unreadIn : undefined}
          snoozed={{ count: snoozed.length, onOpen: () => setShowSnoozed(true) }}
          compact={{ on: view === "compact", onChange: (on) => setView(on ? "compact" : "expanded") }}
          compose={<MailComposeButton boxes={boxes} onCompose={onCompose} className={styles.compose} />}
          tools={kind === "draft" ? null : <MailControl label="Select" icon={CheckCircle2} disabled={!pickable.length} onClick={() => setChosen(new Set())} />}
          choosing={chosen ? <>
            <button type="button" className={styles.link} disabled={!pickable.length}
              onClick={() => setChosen(new Set(picked.length === pickable.length ? [] : pickable.map((item) => item.source)))}>
              {picked.length === pickable.length && pickable.length ? "Clear all" : `Select all ${pickable.length} on this page`}
            </button>
            <button type="button" className={styles.link} onClick={() => setChosen(null)}>Done</button>
          </> : null}>
          {/* Words typed and not searched stay with the list they were typed over. */}
          <MailSearchBox key={section} boxes={boxes} people={people} search={search} opened={searching} onOpenChange={setSearching}
            onSearch={find} onClear={() => find(null)} onOpenMail={open} onTyped={setTyped} />
        </MailControls>
        {search || filterable ? (
          <div className={styles.bar}>
            <MailFilterRow offered={mailListFilters[search ? "results" : filterable!]} filters={narrowing} people={people} backDepth={opened ? 0 : inner + 2} onChange={narrow} />
          </div>
        ) : null}
        {section === "receipts" && !search ? <MailReceiptTotal state={monthState} hint={hint} withoutAdded={notes.failed} addedRead={!receiptNotes || notes.ready} onEarlier={receipts.earlier} onLater={receipts.later} onRetry={() => void receipts.read()} onShowMath={() => setShowMath(true)} onShowRecurring={() => setShowRecurring({ first: null })} /> : null}
        <div className={styles.browse}>
        {allow}
        {state.unread.length ? (
          <div role="alert" className={styles.notice}>
            <p>Couldn’t load {state.unread.map((box) => fullOf(box.address)).join(" or ")}.</p>
            <button type="button" className={styles.link} onClick={() => void list.load()}>Try again</button>
          </div>
        ) : null}
        {state.waiting ? (
          <button type="button" className={styles.waiting} onClick={() => { list.showWaiting(); scrollAppToTop(); }}>
            {state.waiting === 1 ? "1 new email" : `${state.waiting} new emails`}
          </button>
        ) : null}
        <div className={styles.card}>
          {state.status === "loading" ? <MailMessageListSkeleton message={search ? "Searching your mail" : copy.loading} view={view} /> : null}
          {state.status === "failed" || state.status === "offline" ? (
            <div role="alert" className={styles.empty}>
              <p>{state.status === "offline" ? "You’re offline. Your mail loads when you’re back." : search ? "Couldn’t search your mail." : copy.failed}</p>
              <button type="button" className={styles.link} onClick={() => void list.load()}>Try again</button>
            </div>
          ) : null}
          {state.status === "outdated" ? (
            <div role="alert" className={styles.empty}>
              <p>{copy.outdated}</p>
              <button type="button" className={styles.link} onClick={() => openGmailInbox(boxes[0]?.address, mailSection(listed)!.gmail)}>Open Gmail</button>
            </div>
          ) : null}
          {state.status === "ready" ? (rows.length ? (
            <MailMessageList items={rows} label="Conversations" view={view} now={now} multiple={boxes.length > 1} kind={kind} selected={chosen} on={on} />
          ) : (
            <div role="status" className={styles.empty}>
              <p>{state.hasNext || page > 0 ? "Nothing left on this page." : search ? state.unread.length ? "No emails match in the mailboxes that loaded." : "No emails match." : copy.empty}{isFiltered(narrowing) ? ` Filters on: ${filterNames(narrowing).join(", ")}.` : ""}</p>
              {search && isPlainSearch(search) && !state.hasNext && !page ? <p>Search looks for whole words, and not in Spam or Trash.</p> : null}
              {near.map((person) => (
                <button key={person.address} type="button" className={styles.link} onClick={() => find({ text: "", person, filters: search!.filters })}>Did you mean {person.name}?</button>
              ))}
              {isFiltered(narrowing) && !state.hasNext && !page ? <button type="button" className={styles.link} onClick={() => narrow({})}>Clear filters</button> : null}
            </div>
          )) : null}
          {state.filling ? (
            <MailMessageListSkeleton message="Loading more emails" view={view} rows={Math.max(0, Math.min(MAIL_PAGE_SIZE, state.total ?? MAIL_PAGE_SIZE) - rows.length)} />
          ) : state.status === "ready" ? (
            <PaginatedListFooter page={page + 1} limit={MAIL_PAGE_SIZE} total={total} hasMore={state.hasNext} pending={state.turning}
              range={rangeCopy(before, rows.length, total)} buttonSize="action" className={styles.pages}
              onPrevious={() => turn(list.previous)} onNext={() => turn(list.next)} />
          ) : null}
        </div>
        {state.turnFailed ? (
          <div role="alert" className={styles.notice}>
            <p>Couldn’t load the next page.</p>
            <button type="button" className={styles.link} onClick={() => turn(list.next)}>Try again</button>
          </div>
        ) : null}
        </div>
        </>}
        {chosen ? (
          <div role="group" aria-label="Selected emails" className={styles.selection}>
            <p role="status">{picked.length} selected</p>
            {kind !== "mail" ? null : <button type="button" disabled={!picked.length} onClick={() => act("archive", picked)}><Archive aria-hidden="true" />Archive</button>}
            {kind === "sent" || kind === "trash" ? null : picked.length && picked.every((item) => !item.unread) ? (
              <button type="button" onClick={() => act("mark_unread", picked)}><MailOpen aria-hidden="true" />Unread</button>
            ) : (
              <button type="button" disabled={!picked.length} onClick={() => act("mark_read", picked.filter((item) => item.unread))}><MailOpen aria-hidden="true" />Read</button>
            )}
            {kind === "trash" ? (
              <button type="button" disabled={!picked.length} onClick={() => act("untrash", picked)}><ArchiveRestore aria-hidden="true" />Restore</button>
            ) : (
              <button type="button" disabled={!picked.length} onClick={() => (picked.length < ASK_BEFORE_DELETING ? act("trash", picked) : setDeleting(picked))}><Trash2 aria-hidden="true" />Delete</button>
            )}
          </div>
        ) : null}
      </section>
      <AlertDialog open={deleting !== null} onOpenChange={(next) => { if (!next) setDeleting(null); }}>
        <TaskAlertDialogContent taskSize="confirm" className={`${workspace.typography} ${workspace.portal}`}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.length} emails?</AlertDialogTitle>
            <AlertDialogDescription>
              They move to Trash in {[...new Set(deleting?.map((item) => fullOf(item.box.address)))].join(" and ")}. You can restore them from there.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="action">Cancel</AlertDialogCancel>
            <AlertDialogAction size="flow" variant="destructive" onClick={() => { if (deleting) act("trash", deleting); }}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
      <MailSnoozeDialog item={snoozing} onClose={() => setSnoozing(null)} onPick={(item, until) => {
        setSnoozing(null);
        if (opened && !search) close();
        snooze(item, until);
      }} />
      {showRecurring ? <MailReceiptRecurring state={recurring.state} notes={notes} box={boxes[0]!} first={showRecurring.first} reminders={reminders}
        currency={(monthState?.status === "ready" && monthState.month.net[0]?.currency) || "USD"} onRetry={recurring.retry} onClose={() => setShowRecurring(null)} /> : null}
      {showMath && monthState?.status === "ready" ? (
        <MailReceiptMath title={`${monthName(monthState.start)} spending`} month={monthState.month} notes={notes} onAdded={(first) => { setShowMath(false); setShowRecurring({ first }); }} onAnswer={receipts.answer} unsaved={receipts.unsaved} onClose={() => setShowMath(false)} />
      ) : null}
      <MailSnoozedDialog open={showSnoozed} rows={snoozed} onClose={() => setShowSnoozed(false)}
        onOpenMail={(item) => { setShowSnoozed(false); open(pages.flat().find((row) => row.source === item.source) ?? item); }}
        onWake={(item) => { if (snoozed.length === 1) setShowSnoozed(false); snooze(item, null); }} />
    </>
  );
}
