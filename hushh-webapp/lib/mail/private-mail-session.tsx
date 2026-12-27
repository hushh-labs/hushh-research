"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { TodoListPkmService, type TodoListState } from "@/lib/services/todo-list-pkm-service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { parseMailBrief, type MailBrief, type MailHistoryChoice } from "./mail-brief-client";
import { onOtherMailAccounts } from "./mail-accounts-read";
import { mailboxNames, withMailboxName, type MailboxNames, type SavedMailboxName } from "./mailbox-names";
import { keepPlaces, MAX_SLOW_CHECKS, slowDownMs } from "./mail-grouped-check";
import { MailOverviewError } from "./mail-overview-client";
import { promoteBrief } from "./mail-auto-track";
import { needsOwner } from "./mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import {
  PRIVATE_MAIL_GRANTS_CHANGED,
  PrivateMailCustodyUpgradeRequiredError,
  privateMailAccounts,
  type PrivateMailAccount,
} from "@/lib/services/private-google-connections";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** How many mailboxes one owner may connect. The add action disappears at this many. */
export const MAX_MAIL_ACCOUNTS = 3;
/** A failed mailbox check tries again by itself, then leaves the next try to the owner. */
const INVENTORY_RETRY_MS = [2_000, 6_000, 15_000] as const;

/** What One shows is checked again this long after the last check, on its own, while Mail is on screen. */
const BRIEF_FRESH_MS = 60_000;
/** While unlocked elsewhere, check for new work at the idle watch cadence. */
const BACKGROUND_BRIEF_MS = 5 * 60_000;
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
/** A scan that fails is run again by itself, quietly, before the owner is told anything. */
const BRIEF_RETRY_MS = [2_500, 6_000, 14_000] as const;
/**
 * Once the quiet tries are spent, how long an open screen leaves the private agent alone before it asks
 * again by itself, longer each time. The owner's own Try again never waits.
 */
const BRIEF_REST_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000] as const;
const RECHECK_COOLDOWN_MS = 15_000;
const MAX_AUTO_RECHECKS = 2;
/** The last names read, sealed on this device, so Mail opens with them. */
const NAMES_RECORD = "mail.mailbox-names.v1";
const BRIEF_PREFIX = "mail.brief.v1/";
const briefNamespace = (account: string, credential: string) => `${BRIEF_PREFIX}${account}/${credential}/`;

type Inventory = {
  scope: string;
  mode: "private" | "shared";
  accounts: PrivateMailAccount[];
  failed?: boolean;
  custodyUpgradeRequired?: boolean;
  custodyUpgradeEmail?: string | null;
};

function isCustodyUpgradeRequiredError(error: unknown): error is PrivateMailCustodyUpgradeRequiredError {
  if (typeof PrivateMailCustodyUpgradeRequiredError === "function" && error instanceof PrivateMailCustodyUpgradeRequiredError) {
    return true;
  }
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === "MAIL_PRIVATE_CUSTODY_REQUIRED"
  );
}
type RecentRows = Awaited<ReturnType<typeof MailFollowupsService.recent>>["items"];
/** One mailbox as All Mail sees it: what was read from it, and whether it is being checked or could not be. */
export type MailLane = { mailbox: PrivateMailAccount; brief?: MailBrief; updating: boolean; error: LaneError };
/** Whether a check failed, and when it did because the AI key has no credit left. */
export type LaneError = boolean | "no_credit";
type OverviewBanner = NonNullable<Awaited<ReturnType<typeof MailFollowupsService.overviewBanner>>>;
type SavedMailbox = { brief?: MailBrief; rows?: RecentRows; overviewBanner?: OverviewBanner };
type HistoryRequest = number | MailHistoryChoice;
type Session = {
  extendHistory?: (choice: HistoryRequest) => void;
  overviewBanner?: OverviewBanner;
  recentRows?: RecentRows;
  recentScope?: string;
  rememberRecent: (key: string, rows: RecentRows) => void;
  inventoryFailed: boolean; custodyUpgradeRequired: boolean; custodyUpgradeEmail: string | null; resolving: boolean; revalidating: boolean; private: boolean; accounts: PrivateMailAccount[]; selected: PrivateMailAccount | null;
  /** Mailboxes whose Google permission lapsed. Mail cannot be read from them until the owner reconnects. */
  expired: PrivateMailAccount[]; reconnectMailbox: PrivateMailAccount | null;
  /** Mailboxes the owner chose that cannot be read right now. They stay chosen, and Mail says they are missing. */
  unavailable: PrivateMailAccount[];
  savedTasks?: Promise<TodoListState>;
  allMailTasks?: Promise<TodoListState>;
  /** The owner's decisions about the Overview, for every mailbox: reminders set or written, snoozes, dismissals. */
  mailItems: TodoItem[];
  /** Several mailboxes shown together, each read on its own. `lanes` is empty when one mailbox is shown. */
  viewAll: boolean; lanes: MailLane[];
  /** The mailboxes switched on, by account. Every readable one until the owner says otherwise. */
  shown: readonly string[];
  /** Already verified, readable grants independent of the Mail screen's filter. */
  readableLanes: MailLane[]; owner: string | null; decisionsReady: boolean; decisionsFailed: boolean;
  brief?: MailBrief; briefUpdating: boolean; briefError: LaneError; retryBrief: () => void; readNow: () => void;
  /** What needs the owner in each mailbox One has read this session, by mailbox. A mailbox not yet read has no entry. */
  attentionCounts: Readonly<Record<string, number>>;
  mailboxNames: MailboxNames;
  /** Renames the mailbox with this address, at once. Rejects, with the name it had back, when it was not saved. */
  renameMailbox: (address: string, name: string) => Promise<void>;
  /** One mailbox, several, or "all". */
  choose: (slots: string | readonly string[]) => void; refresh: () => void;
  /** Switches one mailbox on and leaves the others as they are. */
  include: (accountId: string) => void;
  /** Mail came on screen. Returns what to call when it leaves. Use `useMailOnScreen`. */
  enterMail: () => () => void;
};
const NO_ITEMS: TodoItem[] = [];
const NO_NAMES: SavedMailboxName[] = [];
const NO_ACCOUNTS: PrivateMailAccount[] = [];
const Context = createContext<Session | null>(null);
export const usePrivateMailSession = () => useContext(Context);

/**
 * Says the owner is looking at Mail. The session lives for the whole app, so that Mail opens with what
 * was found at unlock; only a Mail screen keeps asking the private agent for more.
 */
export function useMailOnScreen(onScreen: boolean): void {
  const enterMail = useContext(Context)?.enterMail;
  useEffect(() => (onScreen ? enterMail?.() : undefined), [onScreen, enterMail]);
}

/** The mailboxes a saved choice names: one by its id, several as a list. None means all of them. */
function slotsOf(stored: string | null): string[] {
  if (!stored || stored === "all") return [];
  if (!stored.startsWith("[")) return [stored];
  try {
    const ids: unknown = JSON.parse(stored);
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}
function preference(owner: string) { return "one.mail.slot.v1:" + encodeURIComponent(owner); }
function lastSlot(owner: string): string | null {
  try { return localStorage.getItem(preference(owner)); } catch { return null; }
}

/** A follow-up, or a decision made on the Overview. Follow-ups needs both to agree with the counts. */
const mailItem = (task: TodoItem) => task.mailFollowup ?? task.mailReminder;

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
          !previous.custodyUpgradeRequired &&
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
              !previous.custodyUpgradeRequired &&
              JSON.stringify(previous.accounts) === JSON.stringify(accounts)) return previous;
          return { scope, mode: "private", accounts };
        });
      }
    }
    void load().catch((error) => {
      if (valid()) {
        if (isCustodyUpgradeRequiredError(error)) {
          setInventory({
            scope,
            mode: "private",
            accounts: [],
            failed: false,
            custodyUpgradeRequired: true,
            custodyUpgradeEmail: error.email ?? null,
          });
          return;
        }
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
  // When Connected accounts just read something else, this list is read again, so both say the same.
  const listed = current?.mode === "private" && !current.failed ? accounts : null;
  // Before paint: what is announced between showing this list and listening would be lost.
  useLayoutEffect(() => listed ? onOtherMailAccounts(listed, refresh) : undefined, [listed, refresh]);
  const stored = choice?.scope === scope ? choice.slot : owner ? lastSlot(owner) : null;
  const available = useMemo(() => accounts.filter(row => row.status === "connected" && row.capabilities.read), [accounts]);
  const expired = useMemo(() => accounts.filter(row => !row.capabilities.read), [accounts]);
  const slots = useMemo(() => slotsOf(stored), [stored]);
  // One mailbox chosen on its own can be one that has to sign in again.
  const slot = slots.length === 1 ? slots[0]! : null;
  // Every mailbox is chosen unless the owner named some that are still connected. One that needs sign-in stays chosen.
  const chosen = useMemo(() => {
    const named = accounts.filter(row => slots.includes(row.accountId));
    return named.length || slot ? named : accounts;
  }, [accounts, slots, slot]);
  const on = useMemo(() => available.filter(row => chosen.includes(row)), [available, chosen]);
  const unavailable = useMemo(() => expired.filter(row => chosen.includes(row)), [expired, chosen]);
  const viewAll = on.length > 1;
  const reconnectMailbox = on.length ? null : unavailable[0] ?? (available.length ? null : expired[0] ?? null);
  const selected = on.find(row => row.isDefault) ?? on[0] ?? null;
  const choose = (ids: string | readonly string[]) => {
    // A mailbox that cannot be read has no switch, so it stays chosen when the others are switched.
    const list = typeof ids === "string" || !ids.length ? [] : [...new Set([...ids, ...unavailable.map(row => row.accountId)])];
    const id = typeof ids === "string" ? ids : accounts.every(row => list.includes(row.accountId)) ? "all" : list.length > 1 ? JSON.stringify(list) : list[0] ?? "";
    // A newly authorized slot can arrive before the refreshed inventory. Only
    // the verified, readable inventory above can resolve a choice into a selected account.
    const named = slotsOf(id);
    if (!owner || (id !== "all" && (!named.length || !named.every(one => accounts.some(row => row.accountId === one) || /^[a-f0-9]{32}$/.test(one))))) return;
    setChoice({ scope, slot: id });
    try { localStorage.setItem(preference(owner), id); } catch { /* In-memory choice still works. */ }
  };
  const include = (id: string) => {
    if (slots.length && !slots.includes(id)) choose([...chosen.map(row => row.accountId), id]);
  };
  const account = selected?.accountId;
  const connection = selected?.credentialId;
  const briefScope = JSON.stringify([scope, account, connection]);
  const [tasks, setTasks] = useState<{scope: string; value: Promise<TodoListState>; loaded: Promise<TodoListState>}>();
  const [items, setItems] = useState<{scope: string; value: TodoItem[]; failed?: boolean}>();
  const [named, setNamed] = useState<{scope: string; value: readonly SavedMailboxName[]}>();
  const renaming = useRef(0);
  const saidNames = named?.scope === scope ? named.value : NO_NAMES;
  const names = useMemo(() => mailboxNames(accounts.map(row => row.email), saidNames), [accounts, saidNames]);
  useEffect(() => {
    if (!owner) { setNamed(undefined); return; }
    let live = true;
    void readEncryptedOwnerUiRecord<SavedMailboxName[]>({ ownerId: owner, vaultKey, namespace: NAMES_RECORD }).then(kept => {
      if (live && kept) setNamed(old => old?.scope === scope ? old : { scope, value: kept.value });
    }).catch(() => {});
    return () => { live = false; };
  }, [owner, vaultKey, scope]);
  useEffect(() => {
    if (owner && named?.scope === scope) void writeEncryptedOwnerUiRecord({ ownerId: owner, vaultKey, namespace: NAMES_RECORD, value: named.value }).catch(() => {});
  }, [owner, vaultKey, named, scope]);
  const renameMailbox = async (address: string, name: string) => {
    if (!owner || !vaultKey || !vaultOwnerToken) throw new Error("Unlock your vault to save this.");
    const before = saidNames.find(row => row.address === address.trim().toLowerCase())?.name ?? "";
    const show = (next: string) => setNamed(old => ({ scope, value: withMailboxName(old?.scope === scope ? old.value : NO_NAMES, address, next) }));
    renaming.current += 1;
    show(name);
    try {
      const saved = await TodoListPkmService.saveMailboxName({userId: owner, vaultKey, vaultOwnerToken}, address, name, () => snapshotVaultSessionEpoch() === epoch);
      if (!saved.success) throw new Error("not saved");
    } catch {
      if (snapshotVaultSessionEpoch() === epoch) show(before);
      throw new Error("That didn’t save. Try again.");
    } finally {
      renaming.current -= 1;
    }
  };
  const connected = accounts.length > 0;
  useEffect(() => {
    if (!owner || !vaultKey || !vaultOwnerToken || !connected) { setTasks(undefined); setItems(undefined); return; }
    const readable = Boolean(account && connection);
    if (!readable) { setTasks(undefined); setItems(undefined); }
    let live = true;
    let read = 0;
    const restore = () => {
      const revision = ++read;
      const loaded = TodoListPkmService.load({userId: owner, vaultKey, vaultOwnerToken});
      const value = loaded.then(result => ({
        ...result, tasks: result.tasks.filter(task => {
          const item = mailItem(task);
          return item?.account === account && item?.connection === connection;
        }),
      }));
      void value.catch(() => {});
      if (readable) setTasks({scope: briefScope, value, loaded});
      // The same read also gives the owner's decisions about the Overview; no second read.
      void loaded.then(result => {
        // Every mailbox's decisions, and the Follow-ups already started (a card that moved there is not
        // listed again): each mailbox's count and screen read only their own.
        if (live && revision === read && readable) setItems({scope, value: result.tasks.filter(mailItem)});
        // A rename that is still being saved is newer than what was read.
        if (live && revision === read && !renaming.current) setNamed({scope, value: result.mailboxNames ?? NO_NAMES});
      }).catch(() => {
        if (live && revision === read && readable) setItems({ scope, value: [], failed: true });
      });
    };
    restore();
    const stop = subscribeToPkmDomainChanges(({userId, domain}) => {
      if (userId === owner && (domain === TODO_LIST_PKM_DOMAIN || domain === "*")) restore();
    });
    return () => { live = false; stop(); };
  }, [owner, account, connection, connected, vaultKey, vaultOwnerToken, briefScope, scope]);
  // Reuse the same owner read and re-project whenever a mailbox is revoked or reconnected.
  const allMailTasks = useMemo(() => {
    if (!viewAll || tasks?.scope !== briefScope) return;
    const readable = new Set(on.map(row => JSON.stringify([row.accountId, row.credentialId])));
    const projection = tasks.loaded.then(result => ({
      ...result,
      tasks: result.tasks.filter(task => {
        const item = mailItem(task);
        return item && readable.has(JSON.stringify([item.account, item.connection]));
      }),
    }));
    void projection.catch(() => {});
    return projection;
  }, [viewAll, tasks, briefScope, on]);
  const [briefRevision, setBriefRevision] = useState(0);
  // Visible results belong to one authenticated session, mailbox and grant generation.
  const [saved, setSaved] = useState<Record<string, SavedMailbox>>({});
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
    setSaved(old => Object.keys(old).every(key => allowed.has(key)) ? old :
      Object.fromEntries(Object.entries(old).filter(([key]) => allowed.has(key))));
  }, [owner, current, scope]);
  const [summaries, setSummaries] = useState<Record<string, {updating: boolean; error: LaneError}>>({});
  // Whose next check is the owner's own ask, not the timer's: "*" is every mailbox, a mailbox's own key also reads its waiting mail.
  const manual = useRef(new Set<string>());
  const retryBrief = useCallback(() => {
    manual.current.add("*");
    setBriefRevision(n => n + 1);
  }, []);
  // The children's effects have all read the owner's ask by now.
  useEffect(() => { manual.current.delete("*"); }, [briefRevision]);
  const lastGood = useCallback(() => { lastRecheckAt.current = 0; autoRechecks.current = 0; }, []);
  const laneKey = (row: PrivateMailAccount) => JSON.stringify([scope, row.accountId, row.credentialId]);
  // Reads the waiting mail of the mailboxes on screen, whose emails the owner saw counted, and of no other.
  const [readRevisions, setReadRevisions] = useState<Record<string, number>>({});
  const readNow = () => {
    const keys = on.map(laneKey);
    for (const key of keys) manual.current.add(key);
    setReadRevisions(old => ({ ...old, ...Object.fromEntries(keys.map(key => [key, (old[key] ?? 0) + 1])) }));
  };
  const screens = useRef(0);
  const wakeLanes = useRef(new Set<() => void>());
  const enterMail = useCallback(() => {
    screens.current += 1;
    for (const wake of wakeLanes.current) wake();
    return () => { screens.current -= 1; };
  }, []);
  const extensions = useRef(new Map<string, (choice: HistoryRequest) => void>());
  const extendHistory = useCallback((choice: HistoryRequest) => {
    // Capture exactly the readable grants the owner was viewing at the time of the choice.
    if (!owner || snapshotVaultSessionEpoch() !== epoch) return;
    const targets = viewAll ? on.map(row => JSON.stringify([scope, row.accountId, row.credentialId])) : [briefScope];
    for (const key of targets) extensions.current.get(key)?.(choice);
  }, [owner, epoch, viewAll, on, scope, briefScope]);
  const histories = useRef(new Map<string, HistoryRequest>());
  const shared = { checkedAt, pausedAt, manual, screens, wakeLanes, extensions, histories };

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
  const decisionsReady = items?.scope === scope && !items.failed;
  // Without the owner's own decisions, a count would include what they already dismissed, so there is none.
  const attentionCounts = Object.fromEntries((decisionsReady ? available : []).flatMap(row => {
    const brief = saved[JSON.stringify([scope, row.accountId, row.credentialId])]?.brief;
    // What the owner snoozed or dismissed is not waiting on them, so it is not counted.
    return brief ? [[row.accountId, needsOwner(brief.attention, decided, {account: row.accountId, connection: row.credentialId}, new Date())]] : [];
  }));
  const readableLanes = useMemo<MailLane[]>(() => available.map(row => {
    const key = JSON.stringify([scope, row.accountId, row.credentialId]);
    const state = summaries[key];
    return { mailbox: row, brief: saved[key]?.brief, updating: Boolean(vaultKey) && (state?.updating ?? true), error: state?.error ?? false };
  }), [available, scope, saved, summaries, vaultKey]);
  const lanes = useMemo(() => viewAll ? readableLanes.filter(lane => on.includes(lane.mailbox)) : [], [viewAll, readableLanes, on]);
  const shown = useMemo(() => on.map(row => row.accountId), [on]);
  const snapshot = !viewAll && selected ? saved[briefScope] : undefined;
  const latest = snapshot?.brief;
  const overviewBanner = latest?.coverage?.initialBootstrapCompleted !== undefined && account && account in attentionCounts
    ? {
        needsInput: attentionCounts[account]!,
        initialBootstrapCompleted: latest.coverage.initialBootstrapCompleted,
        coveredSince: latest.coverage.coveredSince ?? null,
        lastSyncedAt: latest.lastSyncedAt ?? null,
      }
    : snapshot?.overviewBanner;
  return <Context.Provider value={{ overviewBanner, extendHistory: selected ? extendHistory : undefined, enterMail, recentScope: selected ? briefScope : undefined, recentRows: selected ? saved[briefScope]?.rows : undefined, rememberRecent, inventoryFailed: current?.failed === true, custodyUpgradeRequired: current?.custodyUpgradeRequired === true, custodyUpgradeEmail: current?.custodyUpgradeEmail ?? null, resolving: Boolean(isAuthenticated && !current), revalidating, private: current?.mode === "private", accounts, selected, expired, reconnectMailbox, unavailable, mailboxNames: names, renameMailbox, choose, include, viewAll, lanes, refresh: retryNow,
    owner, shown, readableLanes, decisionsReady, decisionsFailed: items?.scope === scope && Boolean(items.failed),
    attentionCounts, allMailTasks, savedTasks: tasks?.scope === briefScope ? tasks.value : undefined,
    mailItems: decided, brief: selected ? saved[briefScope]?.brief : undefined, briefUpdating: visible?.updating ?? true, briefError: visible?.error ?? false, retryBrief, readNow }}>
    {owner && vaultKey ? available.map(row => (
      <BriefLane key={laneKey(row)} owner={owner} vaultOwnerToken={vaultOwnerToken} vaultKey={vaultKey} epoch={epoch} scope={laneKey(row)} account={row.accountId}
        connection={row.credentialId} address={row.email ?? ""} revision={briefRevision + (readRevisions[laneKey(row)] ?? 0)} shared={shared} onGood={lastGood}
        setSaved={setSaved} setSummaries={setSummaries} />
    )) : null}
    {children}
  </Context.Provider>;
}

type Shared = {
  extensions: { current: Map<string, (choice: HistoryRequest) => void> };
  checkedAt: { current: Map<string, number> };
  pausedAt: { current: Map<string, number> };
  manual: { current: Set<string> };
  /** The range the owner chose that a mailbox has not taken yet. It outlives a lane that starts over. */
  histories: { current: Map<string, HistoryRequest> };
  /** How many Mail screens are showing. */
  screens: { current: number };
  /** Each lane's own check, run when Mail comes on screen. */
  wakeLanes: { current: Set<() => void> };
};

/**
 * Keeps one mailbox's Overview current: shows what was last saved at once, asks the private agent
 * to check again when it is due or the owner asks, carries a paused scan on, and retries a failed
 * one quietly before saying anything. Each readable grant checks independently while the vault is
 * unlocked. The mailbox picker controls what is shown, not which commitments are monitored.
 */
function BriefLane({ owner, vaultOwnerToken, vaultKey, epoch, scope: briefScope, account, connection, address, revision, shared, onGood, setSaved, setSummaries }: {
  owner: string; vaultOwnerToken: string | null; vaultKey: string; epoch: number; scope: string; account: string; connection: string; address: string; revision: number;
  shared: Shared; onGood: () => void;
  setSaved: React.Dispatch<React.SetStateAction<Record<string, SavedMailbox>>>;
  setSummaries: React.Dispatch<React.SetStateAction<Record<string, {updating: boolean; error: LaneError}>>>;
}) {
  useEffect(() => {
    const { checkedAt, pausedAt, manual, screens, wakeLanes, extensions, histories } = shared;
    const cache = { ownerId: owner, vaultKey, namespace: briefNamespace(account, connection) };
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && snapshotVaultSessionEpoch() === epoch;
    const summarize = (updating: boolean, error: LaneError) =>
      setSummaries(old => old[briefScope]?.updating === updating && old[briefScope]?.error === error ? old : { ...old, [briefScope]: { updating, error } });
    // Only a live, readable grant reaches this effect. A later disk read must never replace a live result.
    let liveResult = false;
    // Race the small sealed projection and the encrypted local copy against the live stream.
    // A pending or older pod must never block either source.
    // Read-only rehearsals can start outside Mail. Defer the optional
    // projection until a consumer enters, then load it once for this lane.
    let overviewStarted = false;
    const readOverview = () => {
      if (overviewStarted) return;
      overviewStarted = true;
      void MailFollowupsService.overviewBanner?.({account, connection, address}, abort.signal).then(overviewBanner => {
        if (!current() || liveResult || !overviewBanner) return;
        setSaved(old => old[briefScope]?.brief ? old :
          { ...old, [briefScope]: { ...old[briefScope], overviewBanner } });
      }).catch(() => {});
    };
    const savedCopy = readEncryptedOwnerUiRecord<unknown>(cache).then(record => {
      if (!current() || liveResult || !record) return false;
      const brief = parseMailBrief(record.value);
      if (brief.account !== account) return false;
      setSaved(old => old[briefScope]?.brief ? old : { ...old, [briefScope]: { ...old[briefScope], brief } });
      return true;
    }).catch(() => false);
    let pending = false;
    let readNow = manual.current.has(briefScope);
    // True until the owner's own ask is answered or given up. The timers never set it.
    let asked = readNow || manual.current.has("*") || histories.current.has(briefScope);
    let failedScans = 0;
    let stalls = 0;
    let rests = 0;
    let restUntil = 0;
    // True once this mailbox says its mail is read in groups: results then arrive in one go.
    let grouped = false;
    const shownNow = (previous: MailBrief | undefined, fresh: MailBrief) =>
      grouped && screens.current > 0 && document.visibilityState === "visible" ? keepPlaces(previous, fresh) : fresh;
    let retryTimer: number | undefined;
    const rest = () => {
      asked = false;
      restUntil = Date.now() + BRIEF_REST_MS[Math.min(rests, BRIEF_REST_MS.length - 1)]!;
      rests += 1;
    };
    const update = (force = false) => {
      if (pending || !current()) return;
      const skipBackground = !asked && shouldSkipReviewerBackgroundWritesForAutomation();
      if (!skipBackground || screens.current > 0) readOverview();
      if (skipBackground) {
        // A scan runs the model and saves what it finds, so a read-only review never starts one by itself.
        void savedCopy.then(found => { if (current() && !pending) summarize(false, !found && !liveResult); });
        return;
      }
      if (!force && Date.now() < restUntil) return;
      if (!force && Date.now() - (checkedAt.current.get(briefScope) ?? 0) < BRIEF_FRESH_MS) {
        // Not due: a quiet poll never cancels a check already waiting for its moment.
        summarize(false, false);
        return;
      }
      window.clearTimeout(retryTimer);
      pending = true;
      summarize(true, false);
      const history = histories.current.get(briefScope);
      // Passed only when there is something to say, so an ordinary check asks as it always did.
      // Only a mailbox read in groups is told that no Mail screen is showing.
      const background = grouped && (screens.current === 0 || document.visibilityState !== "visible");
      const readArgs: [history?: HistoryRequest, options?: { readNow?: boolean; background?: boolean }] =
        readNow || background ? [history, { ...(readNow && { readNow }), ...(background && { background }) }]
          : history === undefined ? [] : [history];
      void MailFollowupsService.brief({account, connection, address}, abort.signal, (wire, partial) => {
        if (!current()) return;
        grouped ||= typeof wire === "object" && wire !== null && "pending" in wire;
        if (partial) {
          const brief = parseMailBrief(wire);
          setSaved(old => {
            const previous = old[briefScope]?.brief;
            if (grouped && previous) return old;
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
      }, ...readArgs).then(async brief => {
        if (!current()) return;
        if (history === histories.current.get(briefScope)) histories.current.delete(briefScope);
        failedScans = 0;
        onGood();
        if (brief.scanPaused) {
          // The private agent used its time and saved its place. What it found stays on screen,
          // the check is not finished, and the next request carries on from where it stopped.
          const previous = pausedAt.current.get(briefScope);
          const checked = (brief.scanProgress?.checked ?? 0) + brief.coverage.messages;
          pausedAt.current.set(briefScope, checked);
          setSaved(old => ({ ...old, [briefScope]: { ...old[briefScope], brief: shownNow(old[briefScope]?.brief, brief) } }));
          summarize(true, false);
          // A pause that read nothing new twice running is a stall, not progress: say so.
          stalls = previous !== undefined && checked <= previous ? stalls + 1 : 0;
          if (stalls >= (grouped ? MAX_SLOW_CHECKS : MAX_STALLED_PAUSES)) {
            rest();
            summarize(false, true);
            return;
          }
          // A held-back check in a grouped mailbox waits longer each time (Gmail asked us to slow down).
          retryTimer = window.setTimeout(() => update(true), grouped && stalls ? slowDownMs(stalls) : CONTINUE_SCAN_MS);
          return;
        }
        readNow = false;
        asked = false;
        pausedAt.current.delete(briefScope);
        stalls = 0;
        rests = 0;
        restUntil = 0;
        liveResult = true;
        checkedAt.current.set(briefScope, Date.now());
        setSaved(old => ({ ...old, [briefScope]: { ...old[briefScope], brief: shownNow(old[briefScope]?.brief, brief) } }));
        summarize(false, false);
        if (vaultOwnerToken) {
          try {
            await promoteBrief(brief, {account, connection, address},
              {userId: owner, vaultKey, vaultOwnerToken}, abort.signal, current);
          } catch {
            if (current()) summarize(false, true);
          }
        }
        // A conversation still being verified is looked at again shortly, not at the next scheduled check.
        if (brief.verification?.recovering) {
          retryTimer = window.setTimeout(() => { if (document.visibilityState === "visible") update(true); }, RECOVERY_RECHECK_MS);
        }
      }).catch(error => {
        if (!current()) return;
        if (error instanceof MailOverviewError && error.reason === "no_credit") {
          // Every further call would be refused too. What was found stays; the owner's Try again asks once more.
          restUntil = Infinity;
          summarize(false, "no_credit");
          return;
        }
        if (error instanceof Error && error.name === "OlderPodRefusedRequest" && history !== undefined) {
          // This agent cannot keep that range. Checks go on with the one it has, which the banner shows.
          if (history === histories.current.get(briefScope)) histories.current.delete(briefScope);
          retryTimer = window.setTimeout(() => update(true), CONTINUE_SCAN_MS);
          return;
        }
        // The check went silent, so the owner already waited for it: say so now, not after the quiet tries.
        let pause: number | undefined = error instanceof MailOverviewError ? undefined : BRIEF_RETRY_MS[failedScans];
        if (grouped && pause !== undefined) pause += Math.round(Math.random() * 1_000);
        if (pause === undefined) {
          rest();
          summarize(false, true);
          return;
        }
        // Still checking as far as the owner can tell; the next try is already queued.
        failedScans += 1;
        summarize(true, false);
        retryTimer = window.setTimeout(() => update(true), pause);
      }).finally(() => {
        pending = false;
        const chosen = histories.current.get(briefScope);
        if (chosen !== undefined && chosen !== history && current()) update(true);
      });
    };
    extensions.current.set(briefScope, choice => {
      if (!current()) return;
      // Only the latest explicit choice waits behind an active live-history read.
      histories.current.set(briefScope, choice);
      asked = true;
      update(true);
    });
    update(asked);
    manual.current.delete(briefScope);
    const wake = () => {
      if (document.visibilityState !== "visible") return;
      const checked = checkedAt.current.get(briefScope);
      if (screens.current > 0 || checked === undefined || Date.now() - checked >= BACKGROUND_BRIEF_MS) update();
    };
    wakeLanes.current.add(wake);
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    // New requests can start a watch even when no pending tasks exist yet.
    const poll = window.setInterval(wake, BRIEF_POLL_MS);
    return () => {
      abort.abort();
      wakeLanes.current.delete(wake);
      extensions.current.delete(briefScope);
      window.clearTimeout(retryTimer);
      window.clearInterval(poll);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
    // The shared maps and setters are stable; a lane restarts only for its own mailbox, grant or the owner's ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, vaultKey, vaultOwnerToken, account, address, connection, briefScope, revision, epoch]);
  return null;
}
