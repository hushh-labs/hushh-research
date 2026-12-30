"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { PaginatedListFooter } from "@/components/app-ui/paginated-list-footer";
import { Archive, ArchiveRestore, CheckCircle2, MailOpen, Trash2 } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { filterNames, filtersInAddress, isFiltered, mailListFilters, putFiltersInAddress, type MailFilters } from "@/lib/mail/mail-filters";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { MailForward } from "@/lib/mail/mail-forward";
import { MailInboxChanges, type ChangeOutcome, type ChangeTarget } from "@/lib/mail/mail-inbox-changes";
import { changeCopy, changeFailureCopy, rangeCopy, sectionCopy } from "@/lib/mail/mail-inbox-copy";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  CACHEABLE_MAIL_SECTIONS,
  snapshotMailRevision,
  subscribeMailRevision,
  isCacheableMailSection,
  MAIL_OVERVIEW_CACHE_PREFIX,
  useVaultUnlockGeneration,
  type CacheableMailSection,
} from "@/lib/mail/mail-cache-lifecycle";
import { invalidateMailReads, MailInboxList, type InboxItem, type InboxListState, type KnownMail, type MailInboxStream } from "@/lib/mail/mail-inbox-list";
import { inInbox, mailList, mailSection, placeLabel, type MailSection, type MailPlace } from "@/lib/mail/mail-inbox-sections";
import { CacheService } from "@/lib/services/cache-service";
import type { ReceiptAnswerStore } from "@/lib/mail/mail-receipt-answers";
import { applyAdded, reminderItem } from "@/lib/mail/mail-receipt-added";
import type { RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { mailItemTaskId } from "@/lib/mail/mail-reminder-model";
import type { ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { inboxSource, savedSnoozes, snoozeKey, type Snoozed } from "@/lib/mail/mail-snooze-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { MAIL_CHOICE_MAX, MAIL_PAGE_SIZE, undoOf, type MailInboxAction } from "@/lib/mail/mail-inbox-model";
import { dueSoon, recurringChecks, recurringHint } from "@/lib/mail/mail-receipt-checks";
import { isPlainSearch, MailPeople, mailSearchQuery, matchesFirst, searchWords, type MailSearch } from "@/lib/mail/mail-search-model";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { getAppScrollRoot, restoreAppScroll, scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import { isVaultSessionEpochCurrent, isVaultUnlockGenerationCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { MailInboxNotAvailableError } from "@/lib/services/mail-inbox-service";
import { whenLabel } from "./mail-brief-menu";
import { MailBulkBar, MailBulkQuestion, useMailBulk, type BulkAsked } from "./mail-bulk";
import { MailFilterRow } from "./mail-filter-row";
import type { MailboxUnread } from "./mail-header";
import { MailFrame, MailInboxBanner, MailInboxLoading } from "./mail-inbox-frame";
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
import { MailInvitation } from "./mail-invitation";
import { MailMessageList, MailMessageListSkeleton, type MailRowHandlers, type MailRowKind } from "./mail-message-list";
import { MAIL_NOTICE, failedNotice, sessionGuard, startTurn, undoNotice } from "./mail-undo";
import { useFolderCounts, useMailMenu, type OwnLabel } from "./use-mail-inbox-counts";
import { useMailInvitations } from "./use-mail-invitations";
import { changeMailAddress, type LeaveMailPlace } from "./use-mail-workspace-place";
import { useReceiptMonth } from "./use-receipt-month";
import { useReceiptNotes, useReceiptRecurring } from "./use-receipt-recurring";
import { useHiddenPreviews, useMailListView } from "./mail-view-toggle";
import { useSpellingHelp } from "./use-spelling-help";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import styles from "./mail-inbox.module.css";

/** How long a list may sit on screen before it is checked for newer mail. */
const FRESH_MS = 2 * 60_000;
const INBOX_CACHE_TTL_MS = 10 * 60_000;
/** Deleting this many at once asks first. Fewer are one Undo away. */
const ASK_BEFORE_DELETING = 10;

function inboxSectionCacheKey(
  owner: string,
  box: Pick<FollowupMailbox, "account" | "connection">,
  section: CacheableMailSection,
): string {
  return `${MAIL_OVERVIEW_CACHE_PREFIX}${owner}_inbox_${box.account}:${box.connection}:${section}`;
}

type SavedInboxStream = Pick<MailInboxStream, "box" | "started"> & {
  checkedAt: number;
  rows: Omit<InboxItem, "preview">[];
};
type InboxStreamInput = Pick<MailInboxStream, "box" | "started"> & {
  checkedAt?: number;
  at?: number;
  rows: Omit<InboxItem, "preview">[];
};

function savedStream(stream: InboxStreamInput): SavedInboxStream {
  const { account, connection, address } = stream.box;
  const box = { account, connection, address };
  const rows = stream.rows.slice(0, MAIL_PAGE_SIZE).filter(row => !row.draft).map(row => ({
    box, source: row.source, thread_ref: row.thread_ref, subject: row.subject, sender: row.sender,
    received_at: row.received_at, unread: row.unread, starred: row.starred,
    has_attachment: row.has_attachment, message_count: row.message_count,
  }));
  return { box, rows, checkedAt: stream.checkedAt ?? stream.at ?? 0, started: true };
}

function displayStream(stream: SavedInboxStream): MailInboxStream {
  const { box, rows, checkedAt } = savedStream(stream);
  return { box, rows: rows.map(row => ({ ...row, preview: "" })), at: checkedAt, started: true, cursor: null, total: null, unread: null, failed: false };
}

function isPlainInboxStream(value: unknown, box: FollowupMailbox): value is SavedInboxStream {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<InboxStreamInput>;
  const checkedAt = candidate.checkedAt ?? candidate.at;
  return (
    Boolean(candidate.box) &&
    candidate.box?.account === box.account &&
    candidate.box?.connection === box.connection &&
    Array.isArray(candidate.rows) &&
    typeof candidate.started === "boolean" &&
    typeof checkedAt === "number"
  );
}

function sectionViewFlags(section: MailSection | CacheableMailSection): { keeps: boolean; inTrash: boolean; onlyStarred: boolean } {
  const kind = (section !== "all" && KINDS[section]) || "mail";
  const onlyStarred = section === "starred";
  const keeps = kind !== "mail" || onlyStarred || section === "label" || section === "all";
  return { keeps, inTrash: kind === "trash", onlyStarred };
}

function writeSectionStreamsToCache(
  owner: string,
  section: CacheableMailSection,
  known: KnownMail,
): void {
  const cache = CacheService.getInstance();
  for (const stream of known) {
    if (!stream.started || stream.failed) continue;
    cache.set(inboxSectionCacheKey(owner, stream.box, section), savedStream(stream), INBOX_CACHE_TTL_MS);
  }
}

function reconcileCachedSectionsAfterAction(owner: string, action: MailInboxAction | null, targets: readonly ChangeTarget[]) {
  const cache = CacheService.getInstance();
  const boxes = new Map<string, { box: FollowupMailbox; threads: Set<string> }>();
  for (const item of targets) {
    const key = JSON.stringify([item.box.account, item.box.connection]);
    const group = boxes.get(key) ?? { box: item.box, threads: new Set<string>() };
    group.threads.add(item.thread_ref);
    boxes.set(key, group);
  }
  for (const { box, threads } of boxes.values()) {
    for (const section of CACHEABLE_MAIL_SECTIONS) {
      const key = inboxSectionCacheKey(owner, box, section);
      const stream = cache.peek<SavedInboxStream>(key)?.data;
      if (!action || !isPlainInboxStream(stream, box)) {
        // Also exclude any matching entry still being restored from disk.
        cache.invalidate(key);
        continue;
      }
      const archived = section === "inbox" || section === "receipts";
      if ((action === "untrash" && section !== "trash") || (action === "unarchive" && archived) ||
          (action === "star" && section === "starred") || (action === "trash" && section === "trash")) {
        cache.invalidate(key);
        continue;
      }
      if (!stream.rows.some(row => threads.has(row.thread_ref))) continue;
      const rows = stream.rows.flatMap(row => {
        if (!threads.has(row.thread_ref)) return [row];
        if (action === "trash" || action === "untrash" || (action === "archive" && archived) ||
            (action === "unstar" && section === "starred")) return [];
        if (action === "mark_read" || action === "mark_unread") return [{ ...row, unread: action === "mark_unread" }];
        if (action === "star" || action === "unstar") return [{ ...row, starred: action === "star" }];
        return [row];
      });
      cache.set(key, savedStream({ ...stream, rows }), INBOX_CACHE_TTL_MS);
    }
  }
}

export type MailInboxProps = {
  /** Validated owner id for sealed/memory cache scoping. */
  owner?: string | null;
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
const NO_ROWS: readonly InboxItem[] = [];
const NO_FILTERS: MailFilters = {};
/** One of the owner's labels, as the address names it. Its name is Gmail's, and known once the labels were read. */
type LabelAt = { account: string; id: string; name?: string };
const labelInAddress = (address: URLSearchParams): LabelAt | null => {
  // A label's own id never has a dot, so the last one ends the mailbox.
  const [, account, id] = /^(.+)\.([^.]+)$/.exec(address.get("label") ?? "") ?? [];
  return account && id ? { account, id } : null;
};
/** A label whose mailboxes are still to be read, and one that none of them has. */
const NOT_READ: InboxListState = {
  status: "loading", pages: [], page: 0, hasNext: false, total: null, unreadTotal: null, unreadIn: {}, checkedAt: null, filling: false, turning: false, turnFailed: false, unread: [], waiting: 0,
};
const NO_LABEL: InboxListState = { ...NOT_READ, status: "ready", pages: [[]] };
/** Picked in the list: rows of the page by their source, and conversations beyond it, which were never read. */
type Choice = ChangeTarget & { unread: boolean };
type Chosen = { sources: ReadonlySet<string>; beyond: readonly Choice[] };
const NONE_CHOSEN: Chosen = { sources: new Set(), beyond: [] };

const KINDS: Partial<Record<MailPlace, MailRowKind>> = { sent: "sent", drafts: "draft", spam: "spam", trash: "trash" };

/** During the inventory check there is no authorized mailbox to mount or prefetch. */
export function MailInboxCopy({ owner, boxes, place, onPlace }: {
  owner: string | null;
  boxes: readonly FollowupMailbox[];
  place: MailPlace;
  onPlace: (place: MailPlace) => void;
}) {
  const [view] = useMailListView("hushh:mail-inbox-view");
  const [hidden] = useHiddenPreviews("hushh:mail-hide-previews");
  const [, redraw] = useState(0);
  const cache = CacheService.getInstance();
  useLayoutEffect(() => {
    if (!owner || !isCacheableMailSection(place)) return;
    const keys = new Set(boxes.map(box => inboxSectionCacheKey(owner, box, place)));
    return cache.subscribe(event => {
      if (event.type === "set" ? keys.has(event.key) : event.type !== "invalidate" || event.keys.some(key => keys.has(key))) {
        redraw(value => value + 1);
      }
    });
  }, [owner, boxes, cache, place]);
  const rows = owner && snapshotValidatedAuthSessionOwner()?.userId === owner && isCacheableMailSection(place) ? boxes.flatMap(box => {
    const stream = cache.peek<SavedInboxStream>(inboxSectionCacheKey(owner, box, place))?.data;
    return isPlainInboxStream(stream, box) ? displayStream(stream).rows : [];
  }) : [];
  if (!rows.length) return <MailInboxLoading place={place} onPlace={onPlace} />;
  rows.sort((a, b) => Date.parse(b.received_at ?? "") - Date.parse(a.received_at ?? ""));
  return (
    <MailFrame place={place} onPlace={onPlace}>
      <MailInboxBanner place={place} />
      <div className={styles.card}>
        <MailMessageList items={rows.slice(0, MAIL_PAGE_SIZE)} label="Conversations" view={view} now={new Date()}
          multiple={boxes.length > 1} kind={KINDS[place]} selected={null} previews={!hidden} on={null} />
      </div>
    </MailFrame>
  );
}

/** A changed grant or a locked vault drops every email held here, and every change laid over them. */
export function MailInbox(props: MailInboxProps) {
  const unlockGen = useVaultUnlockGeneration();
  const revision = useSyncExternalStore(subscribeMailRevision, snapshotMailRevision, snapshotMailRevision);
  const validated = snapshotValidatedAuthSessionOwner()?.userId ?? null;
  if (props.owner && props.owner !== validated) return null;
  const owner = props.owner === undefined ? validated : props.owner;
  return <ScopedInbox key={JSON.stringify([owner, unlockGen, revision, grantsOf(props.connected ?? props.boxes)])} {...props} owner={owner} unlockGen={unlockGen} revision={revision} />;
}

const grantsOf = (boxes: readonly FollowupMailbox[]) => JSON.stringify(boxes.map((box) => [box.account, box.connection, box.address]));
type ReadMail = (items: readonly InboxItem[], startedAt: number) => void;

/** Each section's own list, and its filtered one, so going back to it shows it as it was. */
function listsOf(
  boxes: readonly FollowupMailbox[],
  read: ReadMail,
  known = new Map<string, KnownMail>(),
  owner: string | null = null,
  changes?: MailInboxChanges,
  unlockGen = 0,
) {
  const revision = snapshotMailRevision();
  const lists = new Map<string, MailInboxList>();
  const keyOf = (name: MailSection, filters: MailFilters, label?: OwnLabel | null) => [name, label && label.name.toLowerCase(), isFiltered(filters) && JSON.stringify(filters)].filter(Boolean).join(" ");
  const persistSection = (name: CacheableMailSection, list: MailInboxList) => {
    if (!owner || owner !== snapshotValidatedAuthSessionOwner()?.userId || list.displayOnly || revision !== snapshotMailRevision() || !isVaultUnlockGenerationCurrent(unlockGen)) return;
    const { keeps, inTrash, onlyStarred } = sectionViewFlags(name);
    const projected = changes
      ? list.projectKnown((item) => changes.view(item, keeps, inTrash, onlyStarred))
      : list.read();
    writeSectionStreamsToCache(owner, name, projected);
  };
  return Object.assign((name: MailSection, filters: MailFilters = {}, label?: OwnLabel | null) => {
    const key = keyOf(name, filters, label);
    let list = lists.get(key);
    // Another mailbox turned out to have this label too. What was read of the others stays.
    if (list && label && JSON.stringify(list.input.labels) !== JSON.stringify(label.ids)) {
      known.set(key, list.read());
      list.stop();
      list = undefined;
    }
    if (!list) {
      const cacheableSection = !label && !isFiltered(filters) && isCacheableMailSection(name) ? name : null;
      const inMemory = known.get(key) ?? [];
      let seed: KnownMail = inMemory;
      let fromCopy = false;
      if (cacheableSection && owner) {
        const cache = CacheService.getInstance();
        const combined = [...inMemory];
        for (const box of boxes) {
          if (combined.some((stream) => stream.box.account === box.account && stream.box.connection === box.connection)) continue;
          const snap = cache.peek<SavedInboxStream>(inboxSectionCacheKey(owner, box, cacheableSection));
          if (snap && isPlainInboxStream(snap.data, box)) {
            combined.push(displayStream(snap.data));
            fromCopy = true;
          }
        }
        if (fromCopy) seed = combined;
      }
      list = new MailInboxList(
        label ? boxes.filter(({ account }) => label.ids[account]) : boxes,
        { ...mailSection(name)!.list!, filters, ...(label && { labels: label.ids }) },
        read,
        seed,
        cacheableSection && owner
          ? {
              fromCopy,
              onLiveSync: (synced) => persistSection(cacheableSection, synced),
            }
          : undefined,
      );
      lists.set(key, list);
    }
    return list;
  }, {
    stop: () => lists.forEach((list) => list.stop()),
    /** What was read, for the same lists over another mix of mailboxes. */
    known: () => new Map([...known, ...[...lists].map(([key, list]) => [key, list.read()] as const)]),
    /** Paints any open unfiltered section list that is still loading when a late sealed restore arrives. */
    hydrateFromCacheKey: (cacheKey: string) => {
      if (!owner) return;
      const cache = CacheService.getInstance();
      for (const [key, list] of lists) {
        if (!isCacheableMailSection(key) || list.input.labels || isFiltered(list.input.filters ?? NO_FILTERS)) continue;
        const matches = boxes.some((box) => inboxSectionCacheKey(owner, box, key) === cacheKey);
        if (!matches) continue;
        const restored: MailInboxStream[] = [];
        for (const box of boxes) {
          const snap = cache.peek<SavedInboxStream>(inboxSectionCacheKey(owner, box, key));
          if (snap && isPlainInboxStream(snap.data, box)) restored.push(displayStream(snap.data));
        }
        list.hydrateFromCopy(restored);
      }
    },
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
    drop: (name: MailSection, filters: MailFilters, label?: OwnLabel | null) => {
      if (!isFiltered(filters)) return;
      const key = keyOf(name, filters, label);
      lists.get(key)?.stop();
      lists.delete(key);
    },
  });
}

function ScopedInbox({ owner = null, unlockGen, revision, boxes: given, section = "inbox", onSection, onCompose, onDraft, draftsChanged = 0, onReply, onForward, onAllowChanges, tasks = NO_TASKS, onSnooze, answers, receiptNotes, onRemind }: MailInboxProps & { unlockGen: number; revision: number }) {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const { fullOf } = useMailboxNames();
  const [changes] = useState(() => new MailInboxChanges());
  const [people] = useState(() => new MailPeople());
  const [read] = useState(() => (items: readonly InboxItem[], startedAt: number) => { changes.settle(items, startedAt); people.add(items); });
  // Switching a mailbox on or off is another mix of the same mail, so nothing already read is asked for again.
  const [mix, setMix] = useState(() => ({ boxes: given, listOf: listsOf(given, read, new Map(), owner, changes, unlockGen), found: null as { search: MailSearch; known: KnownMail } | null }));
  const { boxes, listOf } = mix;
  const listed = mailList(section) ?? "inbox";
  /** Overview or Follow-ups is on screen, and none of the lists. */
  const elsewhere = !mailList(section);
  const filterable = section === "sent" || section === "drafts" || section === "label" ? section : null;
  const [labelAt, setLabelAt] = useState(() => (section === "label" ? labelInAddress(new URLSearchParams(window.location.search)) : null));
  const menu = useMailMenu(boxes, section === "label");
  const label = section !== "label" || !labelAt ? null
    : menu.labels.find(({ name, ids }) => (labelAt.name ? name.toLowerCase() === labelAt.name.toLowerCase() : ids[labelAt.account] === labelAt.id)) ?? null;
  // Its name stays known when the mailbox it was found in is switched off.
  if (label && labelAt && !labelAt.name) setLabelAt({ ...labelAt, name: label.name });
  const [narrowed, setNarrowed] = useState<Partial<Record<MailPlace, MailFilters>>>(() =>
    (filterable ? { [filterable]: filtersInAddress(new URLSearchParams(window.location.search)) } : {}));
  const filters = (filterable && narrowed[filterable]) || NO_FILTERS;
  const inbox = listOf("inbox");
  // A search is another list over the same mail. The section stays as it was underneath it.
  const [search, setSearch] = useState<MailSearch | null>(null);
  const results = useMemo(() => search && new MailInboxList(boxes, { folder: "all", query: mailSearchQuery(search, people.rows(search.text)), filters: search.filters }, read, mix.found?.search === search ? mix.found.known : []), [boxes, people, read, search, mix.found]);
  const [searching, setSearching] = useState(false);
  /** Words in the search box that were not searched yet. */
  const [typed, setTyped] = useState<MailSearch | null>(null);
  const unlisted = section === "label" && !label ? (menu.settled ? NO_LABEL : NOT_READ) : null;
  const own = useMemo(() => (unlisted ? inbox : listOf(listed, filters, label)), [listOf, listed, filters, label, unlisted, inbox]);
  const list = results ?? own;
  const kind = (!search && KINDS[section]) || "mail";
  const listState = useSyncExternalStore(list.subscribe, list.snapshot, list.snapshot);
  const state = (!results && unlisted) || listState;
  const inboxState = useSyncExternalStore(inbox.subscribe, inbox.snapshot, inbox.snapshot);
  useSyncExternalStore(changes.subscribe, changes.snapshot, changes.snapshot);
  const [view, setView] = useMailListView("hushh:mail-inbox-view");
  const [now, setNow] = useState(() => new Date());
  const [hidePreviews, setHidePreviews] = useHiddenPreviews("hushh:mail-hide-previews");
  const [chosen, setChosen] = useState<Chosen | null>(null);
  /** Reading what is beyond the page: under way, or not something this agent can do. */
  const [reaching, setReaching] = useState<"reading" | "unable" | null>(null);
  const reachJob = useRef<AbortController | null>(null);
  const [asking, setAsking] = useState<BulkAsked | null>(null);
  const [opened, setOpened] = useState<InboxItem | null>(null);
  const [blocked, setBlocked] = useState<FollowupMailbox | null>(null);
  const [checking, setChecking] = useState(false);
  const frame = useRef<HTMLElement>(null);

  const receiptDisplay = useMemo(() => owner && section === "receipts"
    ? { owner, key: JSON.stringify([revision, grantsOf(boxes)]) } : undefined, [owner, section, revision, boxes]);
  const receipts = useReceiptMonth(boxes, section === "receipts", answers, receiptDisplay);
  const notes = useReceiptNotes(boxes, section === "receipts", receiptNotes);
  const [showMath, setShowMath] = useState(false);
  /** Open at the list, or at one payment. */
  const [showRecurring, setShowRecurring] = useState<{ first: string | null } | null>(null);
  // After the month itself, so the total never waits for the year behind it.
  const readYear = section === "receipts" && !receipts.showingSaved && receipts.state?.status === "ready"
    && (showRecurring !== null || !receipts.current || !receipts.state.month.pending);
  const recurring = useReceiptRecurring(boxes, readYear, receipts.answers, notes.hidden, notes.bills, receiptDisplay);
  const monthFailed = receipts.state?.status === "failed" || receipts.state?.status === "outdated";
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
    return { ...receipts.state, month: applyAdded(month, notes.bills.filter(({ bill }) => bill.source === "manual"), start, monthStart(start, 1), new Date(), !recurring.showingSaved && recurring.state.status === "ready" ? recurring.state.rows : []) };
  }, [receipts.state, notes.bills, recurring.state, recurring.showingSaved]);
  const { drafts, sent } = useFolderCounts(boxes, true, draftsChanged, owner);
  // The menu counts the Inbox, so that is always read. Another section is read when it is first opened.
  useEffect(() => {
    for (const each of new Set([inbox, own])) {
      if (!each.started || each.snapshot().status === "failed") void each.load();
    }
  }, [inbox, own]);
  const lastEpoch = useRef(epoch);
  useEffect(() => {
    if (lastEpoch.current === epoch) return;
    lastEpoch.current = epoch;
    listOf.stop();
    results?.stop();
    for (const each of new Set([inbox, own, results])) {
      if (!each) continue;
      if (each.displayOnly || each.snapshot().status === "loading") void each.load();
      else if (each.snapshot().status === "ready") void each.reload();
    }
  }, [epoch, inbox, own, listOf, results]);
  useLayoutEffect(() => {
    if (!owner) return;
    const prefix = `${MAIL_OVERVIEW_CACHE_PREFIX}${owner}_inbox_`;
    return CacheService.getInstance().subscribe((event) => {
      const keys = event.type === "set" ? [event.key] : event.type === "invalidate" ? event.keys : [];
      for (const key of keys) if (key.startsWith(prefix)) listOf.hydrateFromCacheKey(key);
    });
  }, [owner, listOf]);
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
  useEffect(() => changeMailAddress((address) => {
    putFiltersInAddress(address, filters);
    if (section === "label" && labelAt) address.set("label", `${labelAt.account}.${labelAt.id}`);
    else address.delete("label");
  }), [filters, section, labelAt]);
  // Mail remembers that a label was open, but only the address says which.
  const lost = section === "label" && !labelAt;
  useEffect(() => { if (lost) onSection?.("inbox"); }, [lost, onSection]);
  const reconcile = useCallback((action: MailInboxAction, { done, failed, why }: ChangeOutcome) => {
    if (!owner || owner !== snapshotValidatedAuthSessionOwner()?.userId || !isVaultUnlockGenerationCurrent(unlockGen)) return;
    if (!done.length && why !== "unknown") return;
    invalidateMailReads();
    if (done.length) reconcileCachedSectionsAfterAction(owner, action, done);
    if (why === "unknown") reconcileCachedSectionsAfterAction(owner, null, failed);
  }, [owner, unlockGen]);
  const bulk = useMailBulk(changes, ({ why, failed }) => {
    if (why === "permission") setBlocked(failed[0]?.box ?? null);
    void list.reload();
  }, reconcile);
  // Gmail's limit is for everything asked of a mailbox, so nothing looks for new mail while many change.
  const { running: changingMany } = bulk;

  // Coming back to a list that has been sitting looks for newer mail, and keeps what is on screen.
  useEffect(() => {
    const look = () => {
      if (document.visibilityState !== "visible") return;
      setNow(new Date());
      if (changingMany) return;
      for (const each of new Set([inbox, own])) {
        const { checkedAt } = each.snapshot();
        if ((each.displayOnly && !each.started) || (checkedAt && Date.now() - checkedAt >= FRESH_MS)) void each.check();
      }
    };
    const online = () => { if (list.displayOnly || list.snapshot().status === "offline") void list.load(); };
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
  }, [inbox, own, list, changingMany]);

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
  // A label keeps its mail when that leaves the Inbox.
  const keeps = kind !== "mail" || starred || (!search && section === "label");
  const visible = (rows: readonly InboxItem[] = []) => rows.flatMap((item) => (hidden(item) ? [] : changes.view(item, keeps, kind === "trash", starred) ?? []));
  const snoozed = [...snoozes.values()].filter((row): row is Snoozed => Boolean(row && row.until > now)).sort((a, b) => +a.until - +b.until);
  const rows = search ? matchesFirst(visible(pages[page]), search.text) : visible(pages[page]);
  // What Gmail itself found, not what is left of it here: deleting the last result is no misspelling.
  const nothing = Boolean(search && state.status === "ready" && !pages[0]?.length && !state.hasNext && !page && !state.unread.length);
  const spelled = search && nothing && isPlainSearch(search) ? people.spelled(search.text) : null;
  if (search && spelled?.clear && !search.typed && !search.exact && !isFiltered(search.filters)) setSearch({ ...search, text: spelled.texts[0]!, typed: search.text.trim() });
  const spelling = useSpellingHelp(boxes, people, search && spelled && !spelled.texts.length && !search.typed && !search.exact && !people.near(search.text).length ? search : null);
  const near = search && !search.person && state.status === "ready" && !rows.length && !state.hasNext && !page ? people.near(search.typed ?? search.text) : [];
  const alike = spelled?.texts.filter((text) => !near.some(({ name }) => name.toLowerCase() === text.toLowerCase())) ?? [];
  const foundBy = useMemo(() => (search ? { words: searchWords(search), explain: !search.person } : undefined), [search]);
  const before = pages.slice(0, page).reduce((sum, earlier) => sum + visible(earlier).length, 0);
  const gone = pages.reduce((sum, read) => sum + read.length - visible(read).length, 0);
  const total = state.total === null ? null : Math.max(0, state.total - gone);
  // What was read or archived here counts before Gmail is asked again.
  const unreadNow = (counted: number | null | undefined, account?: string) => (inbox.displayOnly || counted == null ? null : Math.max(0, inboxState.pages.flat().reduce((sum, item) =>
    (account && item.box.account !== account ? sum : sum + Number(Boolean(changes.view(item)?.unread)) - Number(item.unread)), counted)));
  const unread = unreadNow(inboxState.unreadTotal);
  // Only the mailboxes listed are counted here. The others keep the number they had when they were.
  const [known, setKnown] = useState<MailboxUnread>({});
  const unreadIn: Record<string, number | null | undefined> = { ...known };
  for (const { account } of boxes) unreadIn[account] = unreadNow(inboxState.unreadIn[account], account) ?? known[account];
  if (grantsOf(given) !== grantsOf(boxes)) {
    setMix({ boxes: given, listOf: listsOf(given, read, listOf.known(), owner, changes, unlockGen), found: search && results && { search, known: results.read() } });
    setKnown(unreadIn);
    setOpened(null);
    setChosen(null);
    setSnoozing(null);
    setBlocked(null);
  }
  // A group change reaches the whole conversation, so a draft among the results would take its emails along.
  const pickable = list.displayOnly ? [] : rows.filter((item) => !item.draft);
  const pickedHere = chosen ? pickable.filter((item) => chosen.sources.has(item.source)) : [];
  const picked: Choice[] = [...pickedHere, ...chosen?.beyond ?? []];

  const change = useCallback((action: MailInboxAction, items: readonly ChangeTarget[], quiet = false) => {
    if (!items.length || list.displayOnly || !isVaultSessionEpochCurrent(epoch) || revision !== snapshotMailRevision()) return;
    let id: string | undefined;
    const report = (made: MailInboxAction, outcome: ChangeOutcome) => {
      reconcile(made, outcome);
      if (!isVaultUnlockGenerationCurrent(unlockGen) || revision !== snapshotMailRevision()) return;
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
      if (!isVaultUnlockGenerationCurrent(unlockGen) || revision !== snapshotMailRevision()) return;
      void changes.undo(action, items, run).then((outcome) => report(undoOf[action], outcome));
    });
  }, [changes, list, reconcile, epoch, unlockGen, revision, starred]);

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
    if (!inside || !onSnooze || list.displayOnly) return;
    for (const item of pages[page] ?? []) {
      const held = saved.get(snoozeKey(item));
      if (!held || held.item.source === inboxSource(item) || held.until <= now || woken.current.has(held.item.source)) continue;
      woken.current.add(held.item.source);
      setSnoozedHere((old) => (old.get(snoozeKey(item)) ? old : new Map(old).set(snoozeKey(item), null)));
      void onSnooze(held.item, null, sessionGuard()).catch(() => undefined);
    }
  }, [inside, list, onSnooze, pages, page, saved, now]);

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
    if (list.displayOnly) return;
    // A search finds drafts too. They open in One like the ones in Drafts.
    if (item.draft || kind === "draft") return write(item);
    place.current = { section, top: getAppScrollRoot()?.scrollTop ?? 0 };
    setOpened(item);
    if (item.unread && !blocked) change("mark_read", [item], true);
  }, [list, kind, write, section, blocked, change]);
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

  const { of: invitationOf, act: onInvitation } = useMailInvitations(!list.displayOnly && kind === "mail" && !elsewhere ? rows : NO_ROWS);
  const on = useMemo<MailRowHandlers>(() => ({
    onInvitation: (item, wants) => void onInvitation(item, wants),
    onOpen: open,
    onReply,
    onChange: change,
    onDeleteDraft: (item) => write(item, true),
    onSnooze: onSnooze && setSnoozing,
    onSelect: (item) => setChosen((old) => {
      const sources = new Set(old?.sources);
      if (!sources.delete(item.source)) sources.add(item.source);
      return { sources, beyond: old?.beyond ?? [] };
    }),
  }), [open, onReply, write, change, onSnooze, onInvitation]);

  const find = (next: MailSearch | null) => {
    setChosen(null);
    setOpened(null);
    setSearch(next);
    last.current = null;
    if (!next && own.snapshot().status === "failed") void own.load();
    scrollAppToTop();
  };
  const narrow = (next: MailFilters) => {
    const words = typed;
    // A filter chosen while words wait in the search box is a search for those words.
    if (words?.text.trim() && isFiltered(next)) return find({ ...words, filters: { ...words.filters, ...next } });
    if (search) return find(mailSearchQuery(search) || isFiltered(next) ? { ...search, filters: next } : null);
    if (!filterable) return;
    listOf.drop(filterable, filters, label);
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
    setChosen((old) => old && NONE_CHOSEN);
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
    if (!await list.reload() && !list.displayOnly) toast.error("Couldn’t check for new mail. Try again.");
    setNow(new Date());
    setChecking(false);
  };
  const act = (action: MailInboxAction, items: readonly Choice[]) => {
    if (!chosen || list.displayOnly) return;
    if (chosen?.beyond.length) return setAsking({ action, items, many: true });
    if (action === "trash" && items.length >= ASK_BEFORE_DELETING) return setAsking({ action, items, many: false });
    change(action, items);
    setChosen(null);
  };
  const openLabel = (name: string) => {
    const next = menu.labels.find((each) => each.name === name);
    if (!next) return;
    if (section === "label" && label?.name === name) return goTo("label");
    const [account, id] = Object.entries(next.ids)[0]!;
    listOf.forget("label");
    setLabelAt({ account, id, name });
    setNarrowed((old) => ({ ...old, label: undefined }));
    if (section !== "label") return onSection?.("label", { place: search ? 0 : opened ? place.current.top : undefined, top: 0 });
    setSearch(null);
    setOpened(null);
    setChosen(null);
    setSearching(false);
    scrollAppToTop();
  };
  // Another page, another list or Done ends what was being read for a choice.
  const choosing = chosen !== null;
  useEffect(() => () => {
    reachJob.current?.abort();
    setReaching((now) => (now === "unable" ? now : null));
  }, [list, page, choosing]);
  /** Adds what the list holds beyond this page, up to 500 in all. The number is said before anything can be done with it. */
  const reach = async () => {
    const controller = new AbortController();
    reachJob.current = controller;
    setReaching("reading");
    try {
      const found = await list.choose(controller.signal);
      const known = new Map(list.snapshot().pages.flat().map((item) => [item.thread_ref, item]));
      const now = new Date().toISOString();
      const all = found.flatMap((item): Choice[] => {
        const row = known.get(item.thread_ref);
        // One that is snoozed, a draft, or already changed here is not in the list the owner sees.
        const [seen] = row ? visible([row]) : [];
        if (row) return seen && !seen.draft ? [seen] : [];
        const snooze = inside ? snoozes.get(snoozeKey(item)) : null;
        return snooze && snooze.until > new Date() ? [] : [{ ...item, received_at: now }];
      });
      const here = new Set(pickable.map((item) => item.thread_ref));
      const beyond = all.filter((item) => !here.has(item.thread_ref)).slice(0, MAIL_CHOICE_MAX - pickable.length);
      setChosen((old) => old && { sources: new Set(pickable.map((item) => item.source)), beyond });
      setReaching(null);
    } catch (error) {
      if (controller.signal.aborted) return;
      const outdated = error instanceof MailInboxNotAvailableError;
      setReaching(outdated ? "unable" : null);
      toast.error(outdated ? "Your agent needs an update to select more." : "Couldn’t select more. Try again.");
    }
  };

  const allow = blocked ? (
    <div role="alert" className={styles.notice}>
      <p>One can read {boxes.length > 1 ? fullOf(blocked.address) : "your mail"}, but not change it.</p>
      <button type="button" className={styles.link} onClick={() => { setBlocked(null); onAllowChanges(blocked); }}>Allow changes</button>
    </div>
  ) : null;
  const openedNow = opened && (changes.view(opened, true) ?? opened);
  const openedReceipt = openedNow && section === "receipts" && !receipts.showingSaved && receipts.state?.status === "ready"
    ? receipts.state.month.rows.find((row) => row.thread_ref === openedNow.thread_ref && row.box.connection === openedNow.box.connection) : undefined;
  const copy = sectionCopy(listed);
  const narrowing = search ? search.filters : filters;

  return (
    <>
      <MailTabs value={section} name={label?.name} onChange={goTo} />
      {openedNow ? (
        <>
          {allow}
          <MailInboxReader key={openedNow.source} item={openedNow} kind={kind} showMailbox={boxes.length > 1} backLabel={search ? "Results" : label?.name ?? placeLabel(section)} onBack={close} onReply={onReply} onSnooze={onSnooze && (() => setSnoozing(openedNow))}
            tools={openedReceipt ? <MailReceiptActions row={openedReceipt} notes={notes} />
              : openedNow.invitation && kind === "mail" ? <MailInvitation invitation={invitationOf(openedNow)} subject={openedNow.subject} onAct={(wants) => void onInvitation(openedNow, wants)} /> : null}
            onChange={(action) => {
              change(action, [openedNow]);
              if (action === "archive" || action === "trash" || action === "untrash") close();
            }} onForward={onForward && ((prefill) => onForward(openedNow, prefill))} />
        </>
      ) : null}
      <section ref={frame} tabIndex={-1} aria-label={search ? "Results" : elsewhere ? undefined : placeLabel(listed)} className={styles.place}
        hidden={Boolean(opened) || elsewhere}
        onKeyDown={(event) => { if (event.key === "Escape" && chosen && !event.defaultPrevented) setChosen(null); }}>
        <MailInboxBanner place={search ? null : listed} label={label?.name} heading={heading} unread={unread} checkedAt={inboxState.checkedAt} checking={checking} onCheck={state.status === "loading" ? undefined : () => void refresh()} />
        {elsewhere ? null : <>
        <MailControls value={search ? null : listed} onChange={goTo} counts={{ inbox: unread, drafts, sent, receipts: menu.receipts }}
          labels={{ list: menu.labels, open: label?.name ?? null, onOpen: openLabel }} onMenu={menu.open}
          unreadIn={section === "inbox" && !search ? unreadIn : undefined}
          snoozed={list.displayOnly ? undefined : { count: snoozed.length, onOpen: () => setShowSnoozed(true) }}
          compact={{ on: view === "compact", onChange: (on) => setView(on ? "compact" : "expanded") }}
          hidden={{ on: hidePreviews, onChange: setHidePreviews }}
          compose={opened ? null : <MailComposeButton boxes={boxes} onCompose={onCompose} className={styles.compose} />}
          tools={kind === "draft" ? null : <MailControl label="Select" icon={CheckCircle2} disabled={!pickable.length || changingMany} onClick={() => { bulk.close(); setChosen(NONE_CHOSEN); }} />}
          choosing={chosen ? <>
            {pickedHere.length === pickable.length && !chosen.beyond.length && (state.hasNext || page > 0) && reaching !== "unable" ? (
              <button type="button" className={styles.link} disabled={reaching === "reading"} onClick={() => void reach()}>
                {reaching ? "Selecting" : `${total !== null && total <= MAIL_CHOICE_MAX ? `Select all ${total.toLocaleString()}` : `Select up to ${MAIL_CHOICE_MAX}`} in ${search ? "Results" : section === "label" ? "this label" : placeLabel(listed)}`}
              </button>
            ) : null}
            <button type="button" className={styles.link} disabled={!pickable.length}
              onClick={() => setChosen(picked.length && pickedHere.length === pickable.length ? NONE_CHOSEN : { sources: new Set(pickable.map((item) => item.source)), beyond: chosen.beyond })}>
              {pickedHere.length === pickable.length && pickable.length ? "Clear all" : `Select all ${pickable.length} on this page`}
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
        {section === "receipts" && !search ? <MailReceiptTotal state={monthState} displayOnly={receipts.showingSaved} hint={hint} withoutAdded={notes.failed} addedRead={!receiptNotes || notes.ready} onEarlier={receipts.earlier} onLater={receipts.later} onRetry={() => void receipts.read()} onShowMath={() => setShowMath(true)} onShowRecurring={() => setShowRecurring({ first: null })} /> : null}
        {/* Words that wait in the box have no results yet, so the rows of the list under it are not shown as if they were. */}
        <div className={styles.under}>
        {typed?.text.trim() ? (
          <div className={`${styles.card} ${styles.empty}`}>
            <button type="button" className={`${styles.link} min-w-0 max-w-full break-words`} onClick={() => { setSearching(false); find(typed); }}>Search for “{typed.text.trim()}”</button>
          </div>
        ) : null}
        <div className={styles.browse} style={typed?.text.trim() ? { visibility: "hidden" } : undefined}>
        {allow}
        {search?.typed ? (
          <div role="status" className={styles.notice}>
            <p>{nothing ? `No results for ${search.text} either` : <>Showing results for <b>{search.text}</b></>}</p>
            <button type="button" className={`${styles.link} min-w-0 max-w-full break-words`} onClick={() => find({ text: search.typed!, person: null, filters: search.filters, exact: true })}>Search only for “{search.typed}”</button>
          </div>
        ) : null}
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
          {state.status === "loading" || (state.status === "ready" && list.displayOnly && !rows.length) ? <MailMessageListSkeleton message={search ? "Searching your mail" : copy.loading} view={view} previews={!hidePreviews} /> : null}
          {state.status === "failed" || state.status === "offline" ? (
            <div role="alert" className={styles.empty}>
              <p>{state.status === "offline" ? "You’re offline. Your mail loads when you’re back." : search ? "Couldn’t search your mail." : copy.failed}</p>
              <button type="button" className={styles.link} onClick={() => void list.load()}>Try again</button>
            </div>
          ) : null}
          {state.status === "outdated" ? (
            <div role="alert" className={styles.empty}>
              <p>{copy.outdated}</p>
              <button type="button" className={styles.link} onClick={() => openGmailInbox(boxes[0]?.address, label ? `label/${encodeURIComponent(label.name)}` : mailSection(listed)!.gmail)}>Open Gmail</button>
            </div>
          ) : null}
          {rows.length && (state.status === "ready" || list.displayOnly) ? (
            <MailMessageList items={rows} label="Conversations" view={view} now={now} multiple={boxes.length > 1} kind={kind} selected={chosen?.sources ?? null} foundBy={foundBy} previews={!hidePreviews} invitationOf={invitationOf} on={list.displayOnly ? null : on} />
          ) : state.status === "ready" && !list.displayOnly ? (
            <div role="status" className={styles.empty}>
              <p>{state.hasNext || page > 0 ? "Nothing left on this page." : search ? state.unread.length ? "No emails match in the mailboxes that loaded." : spelling ? "No emails match. Checking the spelling" : "No emails match." : unlisted ? "This label isn’t in the mailboxes shown." : copy.empty}{isFiltered(narrowing) ? ` Filters on: ${filterNames(narrowing).join(", ")}.` : ""}</p>
              {search && isPlainSearch(search) && !state.hasNext && !page ? <p>Search looks for whole words, and not in Spam or Trash.</p> : null}
              {near.map((person) => (
                <button key={person.address} type="button" className={`${styles.link} min-w-0 max-w-full break-words`} onClick={() => find({ text: "", person, filters: search!.filters })}>Did you mean {person.name}?</button>
              ))}
              {alike.map((text) => (
                <button key={text} type="button" className={`${styles.link} min-w-0 max-w-full break-words`} onClick={() => find({ text, person: null, filters: search!.filters })}>Did you mean {text}?</button>
              ))}
              {isFiltered(narrowing) && !state.hasNext && !page ? <button type="button" className={styles.link} onClick={() => narrow({})}>Clear filters</button> : null}
            </div>
          ) : null}
          {list.displayOnly ? null : state.filling ? (
            <MailMessageListSkeleton message="Loading more emails" view={view} previews={!hidePreviews} rows={Math.max(0, Math.min(MAIL_PAGE_SIZE, state.total ?? MAIL_PAGE_SIZE) - rows.length)} />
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
        </div>
        </>}
        {chosen ? (
          <div role="group" aria-label="Selected emails" className={styles.selection}>
            <p role="status">{picked.length.toLocaleString()} selected</p>
            {kind !== "mail" ? null : <button type="button" disabled={!picked.length} onClick={() => act("archive", picked)}><Archive aria-hidden="true" />Archive</button>}
            {kind === "sent" || kind === "trash" ? null : picked.length && picked.every((item) => !item.unread) ? (
              <button type="button" onClick={() => act("mark_unread", picked)}><MailOpen aria-hidden="true" />Unread</button>
            ) : (
              <button type="button" disabled={!picked.length} onClick={() => act("mark_read", picked.filter((item) => item.unread))}><MailOpen aria-hidden="true" />Read</button>
            )}
            {kind === "trash" ? (
              <button type="button" disabled={!picked.length} onClick={() => act("untrash", picked)}><ArchiveRestore aria-hidden="true" />Restore</button>
            ) : (
              <button type="button" disabled={!picked.length} onClick={() => act("trash", picked)}><Trash2 aria-hidden="true" />Delete</button>
            )}
          </div>
        ) : bulk.bulk ? <MailBulkBar bulk={bulk.bulk} onStop={bulk.stop} onClose={bulk.close} onUndo={(action, items) => bulk.start(action, items, true)} /> : null}
      </section>
      <MailBulkQuestion asked={asking} onClose={() => setAsking(null)} onYes={({ action, items, many }) => {
        setAsking(null);
        setChosen(null);
        if (list.displayOnly) return;
        if (many) bulk.start(action, items);
        else change(action, items);
      }} />
      <MailSnoozeDialog item={snoozing} onClose={() => setSnoozing(null)} onPick={(item, until) => {
        setSnoozing(null);
        if (opened && !search) close();
        snooze(item, until);
      }} />
      {showRecurring ? <MailReceiptRecurring state={monthFailed ? { status: "failed" } : recurring.state} displayOnly={!monthFailed && recurring.showingSaved} notes={notes} box={boxes[0]!} first={showRecurring.first} reminders={reminders}
        currency={(!receipts.showingSaved && monthState?.status === "ready" && monthState.month.net[0]?.currency) || "USD"} onRetry={monthFailed ? receipts.read : recurring.retry} onClose={() => setShowRecurring(null)} /> : null}
      {showMath && !receipts.showingSaved && monthState?.status === "ready" ? (
        <MailReceiptMath title={`${monthName(monthState.start)} spending`} month={monthState.month} notes={notes} onAdded={(first) => { setShowMath(false); setShowRecurring({ first }); }} onAnswer={receipts.answer} unsaved={receipts.unsaved} onClose={() => setShowMath(false)} />
      ) : null}
      <MailSnoozedDialog open={showSnoozed} rows={snoozed} onClose={() => setShowSnoozed(false)}
        onOpenMail={(item) => { setShowSnoozed(false); open(pages.flat().find((row) => row.source === item.source) ?? item); }}
        onWake={(item) => { if (snoozed.length === 1) setShowSnoozed(false); snooze(item, null); }} />
    </>
  );
}
