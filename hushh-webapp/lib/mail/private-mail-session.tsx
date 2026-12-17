"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { TodoListPkmService, type TodoListState } from "@/lib/services/todo-list-pkm-service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { parseMailBrief, type MailBrief } from "./mail-brief-client";
import { visibleAttention } from "./mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { PRIVATE_MAIL_GRANTS_CHANGED, privateMailAccounts, type PrivateMailAccount } from "@/lib/services/private-google-connections";
import { isMailAccessChanged } from "./mail-access-changed";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** How many mailboxes one owner may connect. The add action disappears at this many. */
export const MAX_MAIL_ACCOUNTS = 3;
/** A failed mailbox check tries again by itself, then leaves the next try to the owner. */
const INVENTORY_RETRY_MS = [2_000, 6_000, 15_000] as const;

/** What One shows is checked again this long after the last check, on its own, while the screen is open. */
const BRIEF_FRESH_MS = 60_000;
/** How often an open screen asks whether a check is due. A check that is not due costs nothing. */
const BRIEF_POLL_MS = 15_000;
/**
 * A conversation whose first reading was rejected is read again by the private agent after a short
 * pause (45 seconds, then 3 minutes). The screen asks again just after, rather than waiting for the
 * next scheduled check, so the card appears as soon as it is verified.
 */
const RECOVERY_RECHECK_MS = 50_000;
/** A scan that paused to save its place carries on at once. */
const CONTINUE_SCAN_MS = 250;
/** Pauses in a row that read nothing new before the owner is told the check is stuck. */
const MAX_STALLED_PAUSES = 3;
/**
 * A scan that fails waits before it is run again by itself: 30 seconds, doubling to 10 minutes.
 * Every read wakes the owner's private agent and keeps it awake, so a failure never turns into a loop.
 * The owner's own ask always runs at once.
 */
const BRIEF_BACKOFF_MIN_MS = 30_000;
const BRIEF_BACKOFF_MAX_MS = 10 * 60_000;
const RECHECK_COOLDOWN_MS = 15_000;
const MAX_AUTO_RECHECKS = 2;
const BRIEF_PREFIX = "mail.brief.v1/";
const briefNamespace = (account: string, credential: string) => `${BRIEF_PREFIX}${account}/${credential}/`;

/**
 * Why automatic reads of one mailbox are held back. `blocked` means the mailbox must be connected
 * again: nothing is asked automatically until the connection changes or the owner asks.
 */
type BriefBackoff = { failures: number; retryAt: number; blocked: boolean };
export function briefBackoffDelay(failures: number): number {
  return Math.min(BRIEF_BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1), BRIEF_BACKOFF_MAX_MS);
}
const tabHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

type Inventory = { scope: string; mode: "private" | "shared"; accounts: PrivateMailAccount[]; failed?: boolean };
type RecentRows = Awaited<ReturnType<typeof MailFollowupsService.recent>>["items"];
/** One mailbox as All Mail sees it: what was read from it, and whether it is being checked or could not be. */
export type MailLane = { mailbox: PrivateMailAccount; brief?: MailBrief; updating: boolean; error: boolean };
type Session = {
  recentRows?: RecentRows;
  recentScope?: string;
  rememberRecent: (key: string, rows: RecentRows) => void;
  inventoryFailed: boolean; resolving: boolean; revalidating: boolean; private: boolean; accounts: PrivateMailAccount[]; selected: PrivateMailAccount | null;
  /** Mailboxes whose Google permission lapsed. Mail cannot be read from them until the owner reconnects. */
  expired: PrivateMailAccount[]; reconnectMailbox: PrivateMailAccount | null;
  savedTasks?: Promise<TodoListState>;
  /** The owner's decisions about the Overview, for every mailbox: reminders set or written, snoozes, dismissals. */
  mailItems: TodoItem[];
  /** All Mail: every readable mailbox, each read on its own. Empty when one mailbox is shown. */
  viewAll: boolean; lanes: MailLane[];
  /** In All Mail, work on one mailbox's item (draft, Follow-ups, Receipts) in that mailbox, without leaving All Mail. */
  focusMailbox: (accountId: string) => void;
  /**
   * A draft asked for in one mailbox while another is the working one: it waits here while the screen
   * moves to that mailbox, and the screen for that mailbox takes it. It is never taken by any other.
   */
  handoff: { put: (accountId: string, value: unknown) => void; take: (accountId: string) => unknown };
  brief?: MailBrief; briefUpdating: boolean; briefError: boolean; retryBrief: () => void;
  /** What needs the owner in each mailbox One has read this session, by mailbox. A mailbox not yet read has no entry. */
  attentionCounts: Readonly<Record<string, number>>;
  choose: (slot: string) => void; refresh: () => void;
};
const NO_ITEMS: TodoItem[] = [];
const NO_ACCOUNTS: PrivateMailAccount[] = [];
const Context = createContext<Session | null>(null);
export const usePrivateMailSession = () => useContext(Context);

function preference(owner: string) { return "one.mail.slot.v1:" + encodeURIComponent(owner); }
function lastSlot(owner: string): string | null {
  try { return localStorage.getItem(preference(owner)); } catch { return null; }
}

export function PrivateMailSessionProvider({ children }: { children: ReactNode }) {
  const { userId, isAuthenticated, sessionVerificationRequired } = useAuth();
  const { isVaultUnlocked, ownerTokenStatus, vaultOwnerToken, vaultKey } = useVault();
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const owner = isAuthenticated && !sessionVerificationRequired && isVaultUnlocked && ownerTokenStatus === "valid" ? userId : null;
  const scope = JSON.stringify([owner, epoch]);
  const [inventory, setInventory] = useState<Inventory>();
  const [revalidating, setRevalidating] = useState(false);
  const [choice, setChoice] = useState<{ scope: string; slot: string }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const failures = useRef(0);
  const checkingInventory = useRef(false);
  const lastRecheckAt = useRef(0);
  const autoRechecks = useRef(0);
  const checkedAt = useRef(new Map<string, number>());
  const pausedAt = useRef(new Map<string, number>());
  const briefBackoff = useRef(new Map<string, BriefBackoff>());
  // Mailboxes whose next check is the owner's own ask ("*" is all of them), not the timer's.
  const manual = useRef(new Set<string>());
  const [briefRevision, setBriefRevision] = useState(0);
  // The owner's own retry starts the automatic ones over.
  const retryNow = useCallback(() => {
    failures.current = 0;
    lastRecheckAt.current = 0;
    autoRechecks.current = 0;
    setRevision(value => value + 1);
  }, []);
  useEffect(() => {
    if (!owner) return;
    const wake = () => { if (document.visibilityState === "visible") refresh(); };
    const grantsChanged = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === "recheck") {
        const now = Date.now();
        if (
          checkingInventory.current ||
          autoRechecks.current >= MAX_AUTO_RECHECKS ||
          now - lastRecheckAt.current < RECHECK_COOLDOWN_MS
        ) {
          return;
        }
        lastRecheckAt.current = now;
        autoRechecks.current += 1;
      } else {
        lastRecheckAt.current = 0;
        autoRechecks.current = 0;
        // The owner connected or reconnected a mailbox: what was held back may work now, so read again.
        briefBackoff.current.clear();
        manual.current.add("*");
        setBriefRevision(value => value + 1);
        // Preserve warm same-scope inventory during SWR revalidation so
        // MailPageContent never drops `private: true -> false -> true` or flashes skeletons.
        setRevalidating(true);
      }
      refresh();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, grantsChanged);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, grantsChanged);
    };
  }, [owner, refresh]);
  const sequence = useRef(0);
  useEffect(() => {
    if (!owner) { setInventory(undefined); setRevalidating(false); return; }
    const controller = new AbortController();
    const current = ++sequence.current;
    checkingInventory.current = true;
    setRevalidating(true);
    const valid = () => current === sequence.current && !controller.signal.aborted && snapshotVaultSessionEpoch() === epoch;
    async function load() {
      const privatePlacement = await ownerContentIsPrivate();
      if (!valid()) return;
      if (!privatePlacement) {
        setInventory({ scope, mode: "shared", accounts: [] });
        return;
      }
      const rawInventory = await privateMailAccounts(controller.signal);
      if (!valid()) return;
      // Commit connected account status immediately on first read so UI transitions
      // without waiting on secondary mailbox address enrichment round-trips.
      setInventory(previous => {
        const prevById = new Map(
          previous?.scope === scope ? previous.accounts.map(a => [a.accountId, a]) : [],
        );
        const merged = rawInventory.map(row => ({
          ...row,
          email: row.email || prevById.get(row.accountId)?.email || null,
        }));
        if (
          previous?.scope === scope &&
          previous.mode === "private" &&
          !previous.failed &&
          JSON.stringify(previous.accounts) === JSON.stringify(merged)
        ) {
          return previous;
        }
        return { scope, mode: "private", accounts: merged };
      });
      const needsAddress = rawInventory.some(row => !row.email && row.capabilities.read);
      if (!needsAddress) return;
      const accounts = await Promise.all(rawInventory.map(async row => {
        if (row.email || !row.capabilities.read || !valid()) return row;
        try {
          const mailbox = await MailFollowupsService.account(row.accountId, row.credentialId, controller.signal);
          return { ...row, email: mailbox.address };
        } catch {
          return row;
        }
      }));
      if (valid()) {
        setInventory(previous => {
          // Keep subscribers and their background reads stable when the grant check agrees.
          if (previous?.scope === scope && previous.mode === "private" && !previous.failed &&
              JSON.stringify(previous.accounts) === JSON.stringify(accounts)) return previous;
          return { scope, mode: "private", accounts };
        });
      }
    }
    void load().catch(() => {
      if (valid()) {
        setInventory(previous =>
          previous?.scope === scope && previous.accounts.length > 0
            ? previous
            : { scope, mode: "private", accounts: [], failed: true },
        );
      }
    }).finally(() => {
      if (current === sequence.current) {
        checkingInventory.current = false;
        setRevalidating(false);
      }
    });
    return () => { controller.abort(); checkingInventory.current = false; };
  }, [scope, owner, epoch, revision]);

  const current = inventory?.scope === scope ? inventory : null;
  // A failed check (a private agent still waking, a dropped connection) is retried with a growing pause.
  useEffect(() => {
    if (!current?.failed) { failures.current = 0; return; }
    const delay = INVENTORY_RETRY_MS[failures.current];
    if (delay === undefined) return;
    failures.current += 1;
    const timer = window.setTimeout(refresh, delay);
    return () => window.clearTimeout(timer);
  }, [current, refresh]);
  const accounts = useMemo(() => current?.accounts ?? NO_ACCOUNTS, [current]);
  const stored = choice?.scope === scope ? choice.slot : owner ? lastSlot(owner) : null;
  const available = useMemo(() => accounts.filter(row => row.status === "connected" && row.capabilities.read), [accounts]);
  const expired = useMemo(() => accounts.filter(row => !row.capabilities.read), [accounts]);
  // Several mailboxes open together as All Mail unless the owner chose one; a single mailbox is just itself.
  const viewAll = available.length > 1 && (stored === "all" || stored === null);
  // The mailbox that drafts, Follow-ups and Receipts work in. In All Mail it is the last one acted on.
  const [working, setWorking] = useState<{ scope: string; id: string }>();
  const focused = working?.scope === scope && available.some(row => row.accountId === working.id) ? working.id : null;
  const slot = focused ?? (stored && stored !== "all" ? stored : null);
  const reconnectMailbox = expired.find(row => row.accountId === slot) ?? (!available.length ? expired[0] ?? null : null);
  const selected = (slot ? available.find(row => row.accountId === slot) : available.find(row => row.isDefault) ?? available[0]) ?? null;
  const choose = (id: string) => {
    // A newly authorized slot can arrive before the refreshed inventory. Only
    // the verified, readable inventory above can resolve a choice into a selected account.
    if (!owner || (id !== "all" && !accounts.some(row => row.accountId === id) && !/^[a-f0-9]{32}$/.test(id))) return;
    setChoice({ scope, slot: id });
    setWorking(undefined);
    try { localStorage.setItem(preference(owner), id); } catch { /* In-memory choice still works. */ }
  };
  // Acting on an item in All Mail works in that item's mailbox without leaving All Mail.
  const focusMailbox = (id: string) => {
    if (available.some(row => row.accountId === id)) setWorking({ scope, id });
  };
  const account = selected?.accountId;
  const connection = selected?.credentialId;
  const briefScope = JSON.stringify([scope, account, connection]);
  const [tasks, setTasks] = useState<{scope: string; value: Promise<TodoListState>}>();
  const [items, setItems] = useState<{scope: string; value: TodoItem[]}>();
  useEffect(() => {
    if (!owner || !vaultKey || !vaultOwnerToken || !account || !connection) { setTasks(undefined); setItems(undefined); return; }
    let live = true;
    const restore = () => {
      const loaded = TodoListPkmService.load({userId: owner, vaultKey, vaultOwnerToken});
      const value = loaded.then(result => ({
        ...result, tasks: result.tasks.filter(task => task.mailFollowup?.account === account && task.mailFollowup.connection === connection),
      }));
      void value.catch(() => {});
      setTasks({scope: briefScope, value});
      // The same read also gives the owner's decisions about the Overview; no second read.
      void loaded.then(result => {
        // Every mailbox's decisions, and the Follow-ups already started (a card that moved there is not
        // listed again): each mailbox's count and screen read only their own.
        if (live) setItems({scope, value: result.tasks.filter(task => task.mailReminder || task.mailFollowup)});
      }).catch(() => {});
    };
    restore();
    const stop = subscribeToPkmDomainChanges(({userId, domain}) => {
      if (userId === owner && (domain === TODO_LIST_PKM_DOMAIN || domain === "*")) restore();
    });
    return () => { live = false; stop(); };
  }, [owner, account, connection, vaultKey, vaultOwnerToken, briefScope, scope]);
  // Visible results belong to one authenticated session, mailbox and grant generation.
  const [saved, setSaved] = useState<Record<string, {brief?: MailBrief; rows?: RecentRows}>>({});
  const rememberRecent = useCallback((key: string, rows: RecentRows) => {
    setSaved(old => ({ ...old, [key]: { ...old[key], rows } }));
  }, []);
  useEffect(() => {
    if (!owner) { setSaved({}); return; }
    if (!current || current.failed) return;
    const allowed = new Set(current.accounts.filter(row => row.status === "connected" && row.capabilities.read)
      .map(row => JSON.stringify([scope, row.accountId, row.credentialId])));
    for (const key of checkedAt.current.keys()) {
      if (!allowed.has(key)) checkedAt.current.delete(key);
    }
    for (const key of briefBackoff.current.keys()) {
      if (!allowed.has(key)) briefBackoff.current.delete(key);
    }
    setSaved(old => Object.keys(old).every(key => allowed.has(key)) ? old :
      Object.fromEntries(Object.entries(old).filter(([key]) => allowed.has(key))));
  }, [owner, current, scope]);
  const [summaries, setSummaries] = useState<Record<string, {updating: boolean; error: boolean}>>({});
  const retryBrief = useCallback(() => {
    manual.current.add("*");
    setBriefRevision(n => n + 1);
  }, []);
  // The children's effects have all read the owner's ask by now.
  useEffect(() => { manual.current.delete("*"); }, [briefRevision]);
  const lastGood = useCallback(() => { lastRecheckAt.current = 0; autoRechecks.current = 0; }, []);
  const readable = viewAll ? available : selected ? [selected] : [];
  const laneKey = (row: PrivateMailAccount) => JSON.stringify([scope, row.accountId, row.credentialId]);
  const shared = { checkedAt, pausedAt, manual, backoff: briefBackoff };

  // A grant can be revoked while the app is closed. Reconcile disk against a successful inventory too.
  const grantSet = current && !current.failed ? JSON.stringify(current.accounts
    .filter(row => row.status === "connected" && row.capabilities.read)
    .map(row => briefNamespace(row.accountId, row.credentialId)).sort()) : null;
  useEffect(() => {
    if (owner && grantSet !== null) {
      void deleteEncryptedOwnerUiRecords(owner, BRIEF_PREFIX, new Set<string>(JSON.parse(grantSet))).catch(() => {});
    }
  }, [owner, grantSet]);
  const visible = summaries[briefScope];
  const decided = items?.scope === scope ? items.value : NO_ITEMS;
  const attentionCounts = Object.fromEntries(available.flatMap(row => {
    const brief = saved[JSON.stringify([scope, row.accountId, row.credentialId])]?.brief;
    // What the owner snoozed or dismissed is not waiting on them, so it is not counted.
    return brief ? [[row.accountId, visibleAttention(brief.attention, decided, {account: row.accountId, connection: row.credentialId}, new Date()).length]] : [];
  }));
  const lanes = useMemo<MailLane[]>(() => viewAll ? available.map(row => {
    const key = JSON.stringify([scope, row.accountId, row.credentialId]);
    const state = summaries[key];
    return { mailbox: row, brief: saved[key]?.brief, updating: state?.updating ?? true, error: state?.error ?? false };
  }) : [], [viewAll, available, scope, saved, summaries]);
  const pending = useRef<{ account: string; value: unknown } | null>(null);
  const handoff = useMemo(() => ({
    put: (accountId: string, value: unknown) => { pending.current = { account: accountId, value }; },
    take: (accountId: string) => {
      const held = pending.current;
      if (!held || held.account !== accountId) return null;
      pending.current = null;
      return held.value;
    },
  }), []);
  return <Context.Provider value={{ recentScope: selected ? briefScope : undefined, recentRows: selected ? saved[briefScope]?.rows : undefined, rememberRecent, inventoryFailed: current?.failed === true, resolving: Boolean(isAuthenticated && !current), revalidating, private: current?.mode === "private", accounts, selected, expired, reconnectMailbox, choose, focusMailbox, handoff, viewAll, lanes, refresh: retryNow,
    attentionCounts, savedTasks: tasks?.scope === briefScope ? tasks.value : undefined,
    mailItems: decided, brief: selected ? saved[briefScope]?.brief : undefined, briefUpdating: visible?.updating ?? true, briefError: visible?.error ?? false, retryBrief }}>
    {owner && vaultKey ? readable.map(row => (
      <BriefLane key={laneKey(row)} owner={owner} vaultKey={vaultKey} epoch={epoch} scope={laneKey(row)} account={row.accountId}
        connection={row.credentialId} address={row.email ?? ""} revision={briefRevision} shared={shared} onGood={lastGood}
        setSaved={setSaved} setSummaries={setSummaries} />
    )) : null}
    {children}
  </Context.Provider>;
}

type Shared = {
  checkedAt: { current: Map<string, number> };
  pausedAt: { current: Map<string, number> };
  manual: { current: Set<string> };
  backoff: { current: Map<string, BriefBackoff> };
};

/**
 * Keeps one mailbox's Overview current: shows what was last saved at once, asks the private agent
 * to check again when it is due or the owner asks, carries a paused scan on, and retries a failed
 * one quietly before saying anything. One of these runs for the selected mailbox, or for each readable
 * mailbox while All Mail is open; each is independent, so one that fails never holds back the others.
 */
function BriefLane({ owner, vaultKey, epoch, scope: briefScope, account, connection, address, revision, shared, onGood, setSaved, setSummaries }: {
  owner: string; vaultKey: string; epoch: number; scope: string; account: string; connection: string; address: string; revision: number;
  shared: Shared; onGood: () => void;
  setSaved: React.Dispatch<React.SetStateAction<Record<string, {brief?: MailBrief; rows?: RecentRows}>>>;
  setSummaries: React.Dispatch<React.SetStateAction<Record<string, {updating: boolean; error: boolean}>>>;
}) {
  useEffect(() => {
    const { checkedAt, pausedAt, manual, backoff } = shared;
    const cache = { ownerId: owner, vaultKey, namespace: briefNamespace(account, connection) };
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && snapshotVaultSessionEpoch() === epoch;
    const summarize = (updating: boolean, error: boolean) =>
      setSummaries(old => old[briefScope]?.updating === updating && old[briefScope]?.error === error ? old : { ...old, [briefScope]: { updating, error } });
    // Only a live, readable grant reaches this effect. A later disk read must never replace a live result.
    let liveResult = false;
    void readEncryptedOwnerUiRecord<unknown>(cache).then(record => {
      if (!current() || liveResult || !record) return;
      const brief = parseMailBrief(record.value);
      if (brief.account !== account) return;
      setSaved(old => old[briefScope]?.brief ? old : { ...old, [briefScope]: { ...old[briefScope], brief } });
    }).catch(() => {});
    let pending = false;
    let stalls = 0;
    let retryTimer: number | undefined;
    // A follow-up the agent asked for (a paused scan, a conversation being verified) that came due
    // while the tab was hidden: it runs when the tab shows again, not in the background.
    let owed = false;
    const later = (ms: number, force: boolean) => {
      retryTimer = window.setTimeout(() => {
        if (tabHidden()) { owed = owed || force; return; }
        update(force);
      }, ms);
    };
    const update = (force = false) => {
      if (pending || !current()) return;
      if (!force) {
        // Nothing automatic runs while the tab is hidden.
        if (tabHidden()) return;
        const held = backoff.current.get(briefScope);
        // The mailbox must be connected again: asking cannot help until the connection changes.
        if (held?.blocked) return;
        // A failed read waits out its pause; a quiet poll never cancels a retry already scheduled.
        if (held && Date.now() < held.retryAt) return;
        if (!held && Date.now() - (checkedAt.current.get(briefScope) ?? 0) < BRIEF_FRESH_MS) {
          // Not due: a quiet poll never cancels a check already waiting for its moment.
          summarize(false, false);
          return;
        }
      }
      window.clearTimeout(retryTimer);
      pending = true;
      summarize(true, false);
      void MailFollowupsService.brief({account, connection, address}, abort.signal, (wire, partial) => {
        if (!current()) return;
        if (partial) {
          const brief = parseMailBrief(wire);
          setSaved(old => {
            const previous = old[briefScope]?.brief;
            // Retain saved cards until the complete window confirms removals.
            const preview = previous ? {
              ...brief,
              attention: [...brief.attention, ...previous.attention.filter(
                item => !brief.attention.some(fresh => fresh.id === item.id))],
              updates: [...brief.updates, ...previous.updates.filter(
                item => !brief.updates.some(fresh => fresh.id === item.id))],
            } : brief;
            return { ...old, [briefScope]: { ...old[briefScope], brief: preview } };
          });
          return;
        }
        void writeEncryptedOwnerUiRecord({ ...cache, value: wire }).catch(() => {});
      }).then(brief => {
        if (!current()) return;
        backoff.current.delete(briefScope);
        onGood();
        if (brief.scanPaused) {
          // The private agent used its time and saved its place. What it found stays on screen,
          // the check is not finished, and the next request carries on from where it stopped.
          const previous = pausedAt.current.get(briefScope);
          const checked = (brief.scanProgress?.checked ?? 0) + brief.coverage.messages;
          pausedAt.current.set(briefScope, checked);
          setSaved(old => ({ ...old, [briefScope]: { ...old[briefScope], brief } }));
          summarize(true, false);
          // A pause that read nothing new twice running is a stall, not progress: say so.
          stalls = previous !== undefined && checked <= previous ? stalls + 1 : 0;
          if (stalls >= MAX_STALLED_PAUSES) {
            summarize(false, true);
            return;
          }
          later(CONTINUE_SCAN_MS, true);
          return;
        }
        pausedAt.current.delete(briefScope);
        stalls = 0;
        liveResult = true;
        checkedAt.current.set(briefScope, Date.now());
        setSaved(old => ({ ...old, [briefScope]: { ...old[briefScope], brief } }));
        summarize(false, false);
        // A conversation still being verified is looked at again shortly, not at the next scheduled check.
        if (brief.verification?.recovering) later(RECOVERY_RECHECK_MS, true);
      }).catch((error: unknown) => {
        if (!current()) return;
        const failures = (backoff.current.get(briefScope)?.failures ?? 0) + 1;
        // A connection that changed mid-read settles by itself; one that must be reconnected does not.
        if (isMailAccessChanged(error) && error.code !== "MAIL_CONNECTION_CHANGED") {
          backoff.current.set(briefScope, { failures, retryAt: Number.POSITIVE_INFINITY, blocked: true });
          summarize(false, true);
          return;
        }
        const pause = briefBackoffDelay(failures);
        backoff.current.set(briefScope, { failures, retryAt: Date.now() + pause, blocked: false });
        // The first failure is retried quietly; after that the owner is told, and can ask again at once.
        summarize(failures === 1, failures > 1);
        later(pause, false);
      }).finally(() => { pending = false; });
    };
    update(manual.current.has("*") || manual.current.has(briefScope));
    manual.current.delete(briefScope);
    const wake = () => {
      if (tabHidden()) return;
      const force = owed;
      owed = false;
      update(force);
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    // New mail is picked up while the screen stays open, not only when it is opened again.
    const poll = window.setInterval(wake, BRIEF_POLL_MS);
    return () => {
      abort.abort();
      window.clearTimeout(retryTimer);
      window.clearInterval(poll);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
    // The shared maps and setters are stable; a lane restarts only for its own mailbox, grant or the owner's ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, vaultKey, account, address, connection, briefScope, revision, epoch]);
  return null;
}
