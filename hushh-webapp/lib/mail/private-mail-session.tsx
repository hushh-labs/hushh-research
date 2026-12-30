"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { settleLastCopyPurge } from "@/lib/cache/last-copy-store";
import { CacheService } from "@/lib/services/cache-service";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { TodoListPkmService, type TodoListState } from "@/lib/services/todo-list-pkm-service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import {
  ensureMailCacheLifecycle,
  MAIL_BRIEF_CACHE_PREFIX,
  MAIL_OVERVIEW_CACHE_PREFIX,
  purgeOwnerMailCopies,
  snapshotMailRevision,
  subscribeMailRevision,
  useVaultUnlockGeneration,
} from "./mail-cache-lifecycle";
import { displayMailBrief, parseMailBrief, restoreMailBrief, type DisplayMailBrief, type MailBrief, type MailHistoryChoice } from "./mail-brief-client";
import { onOtherMailAccounts } from "./mail-accounts-read";
import { mailboxNames, withMailboxName, type MailboxNames, type SavedMailboxName } from "./mailbox-names";
import { keepPlaces, MAX_SLOW_CHECKS, slowDownMs } from "./mail-grouped-check";
import { isFilesWakingError } from "@/lib/files/local-error";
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
import { isVaultSessionEpochCurrent, isVaultUnlockGenerationCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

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
const MAIL_CACHE_TTL_MS = 10 * 60_000;
const inventoryCacheKey = (ownerId: string) => `${MAIL_OVERVIEW_CACHE_PREFIX}${ownerId}_private_inventory`;
const briefCacheKey = (ownerId: string, accountId: string, credentialId: string) =>
  `${MAIL_BRIEF_CACHE_PREFIX}${ownerId}_${accountId}_${credentialId}`;

ensureMailCacheLifecycle();

type CachedMailboxDisplay = {
  accountId: string;
  credentialId: string;
  email: string | null;
  isDefault: boolean;
  status: PrivateMailAccount["status"];
  wasReadable: boolean;
};

type CachedInventoryDisplay = {
  accounts: CachedMailboxDisplay[];
};

function isCachedInventoryDisplay(value: unknown): value is CachedInventoryDisplay {
  if (!value || typeof value !== "object" || !Array.isArray((value as CachedInventoryDisplay).accounts)) return false;
  return (value as CachedInventoryDisplay).accounts.every(
    (row) =>
      Boolean(row) &&
      typeof row === "object" &&
      typeof row.accountId === "string" &&
      typeof row.credentialId === "string" &&
      (row.email === null || typeof row.email === "string") &&
      typeof row.isDefault === "boolean" &&
      typeof row.wasReadable === "boolean" &&
      (row.status === "connected" || row.status === "needs_reauth" || row.status === "absent"),
  );
}

/**
 * Projects a cached private inventory summary for display ONLY.
 * Capabilities remain OFF (`read: false, manage: false`) and mode/resolving
 * are never derived from a cached copy.
 */
function toDisplayOnlyAccount(row: CachedMailboxDisplay): PrivateMailAccount {
  return {
    accountId: row.accountId,
    credentialId: row.credentialId,
    email: row.email,
    isDefault: row.isDefault,
    status: row.status,
    provider: "google",
    connectorId: "gmail",
    accessLevel: null,
    capabilities: { read: false, manage: false },
    receiptSyncAvailable: false,
  };
}

function peekCachedInventoryDisplay(ownerId: string | null): CachedInventoryDisplay | null {
  if (!ownerId) return null;
  const raw = CacheService.getInstance().peek<unknown>(inventoryCacheKey(ownerId))?.data;
  return isCachedInventoryDisplay(raw) ? raw : null;
}

function serializePrivateInventoryDisplay(accounts: readonly PrivateMailAccount[]): CachedInventoryDisplay {
  return {
    accounts: accounts.map((row) => ({
      accountId: row.accountId,
      credentialId: row.credentialId,
      email: row.email ?? null,
      isDefault: Boolean(row.isDefault),
      status: row.status,
      wasReadable: row.status === "connected" && Boolean(row.capabilities?.read),
    })),
  };
}

function droppedGrant(previous: CachedInventoryDisplay | null, next: CachedInventoryDisplay): boolean {
  return previous?.accounts.some(old => !next.accounts.some(row =>
    old.accountId === row.accountId && old.credentialId === row.credentialId && (!old.wasReadable || row.wasReadable),
  )) ?? false;
}

function revokedCopy(key: string, owner: string, settled: CachedInventoryDisplay) {
  const inbox = `${MAIL_OVERVIEW_CACHE_PREFIX}${owner}_inbox_`;
  if (!key.startsWith(inbox) && !key.startsWith(`${MAIL_BRIEF_CACHE_PREFIX}${owner}_`)) return false;
  return !settled.accounts.some(row => row.wasReadable && (
    key.startsWith(`${inbox}${row.accountId}:${row.credentialId}:`) ||
    key === briefCacheKey(owner, row.accountId, row.credentialId)
  ));
}

type Inventory = {
  scope: string;
  epoch: number;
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
export type LaneError = boolean | "no_credit" | "waking";
type OverviewBanner = NonNullable<Awaited<ReturnType<typeof MailFollowupsService.overviewBanner>>>;
type SavedMailbox = { copy?: MailBrief; brief?: MailBrief; liveEpoch?: number; rows?: RecentRows; overviewBanner?: OverviewBanner };
type HistoryRequest = number | MailHistoryChoice;
type Session = {
  displayAccounts: PrivateMailAccount[];
  displayBrief?: MailBrief;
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
  decisionsRetrying: boolean; retryChoices: () => void;
  brief?: MailBrief; briefUpdating: boolean; briefError: LaneError; retryBrief: () => void; retryMailbox: (id: string) => void; readNow: () => void;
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
  const unlockGen = useVaultUnlockGeneration();
  const mailRevision = useSyncExternalStore(subscribeMailRevision, snapshotMailRevision, snapshotMailRevision);
  const tokenReady = ownerTokenStatus === "valid";
  // Renewal can retain display while credential-bound responses and decisions expire.
  const owner = isAuthenticated && !sessionVerificationRequired && isVaultUnlocked && (tokenReady || ownerTokenStatus === "renewing") ? userId : null;
  const scope = JSON.stringify([owner, unlockGen]);
  const [inventory, setInventory] = useState<Inventory>();
  const [revalidating, setRevalidating] = useState(false);
  const [choice, setChoice] = useState<{ scope: string; slot: string }>();
  const [revision, setRevision] = useState(0);
  const [cacheVersion, setCacheVersion] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const failures = useRef(0);
  const checkingInventory = useRef(false);
  const lastRecheckAt = useRef(0);
  const autoRechecks = useRef(0);
  const checkedAt = useRef(new Map<string, number>());
  useLayoutEffect(() => { checkedAt.current.clear(); }, [epoch]);
  const pausedAt = useRef(new Map<string, number>());
  const verified = useRef<{ scope: string; display: CachedInventoryDisplay } | null>(null);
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
  useLayoutEffect(() => {
    if (!owner) return;
    const cache = CacheService.getInstance();
    const invKey = inventoryCacheKey(owner);
    const briefPrefix = `${MAIL_BRIEF_CACHE_PREFIX}${owner}_`;
    const relevant = (key: string) => key === invKey || key.startsWith(briefPrefix);
    return cache.subscribe(event => {
      if (event.type === "set") {
        const settled = verified.current?.scope === scope ? verified.current.display : null;
        if (settled && revokedCopy(event.key, owner, settled)) {
          cache.invalidate(event.key);
          return;
        }
        if (!relevant(event.key)) return;
        if (event.key === invKey && settled && droppedGrant(peekCachedInventoryDisplay(owner), settled)) {
          cache.invalidate(invKey);
          return;
        }
      } else if (event.type === "invalidate" && !event.keys.some(relevant)) return;
      setCacheVersion(value => value + 1);
    });
  }, [owner, scope]);

  const sequence = useRef(0);
  useEffect(() => {
    if (!owner) { setInventory(undefined); setRevalidating(false); return; }
    if (!tokenReady) { setRevalidating(false); return; }
    const ownerId = owner;
    let requestRevision = snapshotMailRevision();
    const controller = new AbortController();
    const current = ++sequence.current;
    checkingInventory.current = true;
    setRevalidating(true);
    const valid = () => current === sequence.current && !controller.signal.aborted &&
      isVaultSessionEpochCurrent(epoch) && requestRevision === snapshotMailRevision();

    function accept(accounts: PrivateMailAccount[], mode: Inventory["mode"]) {
      const previous = verified.current?.scope === scope ? verified.current.display : null;
      const display = serializePrivateInventoryDisplay(accounts);
      if (droppedGrant(previous, display) || droppedGrant(peekCachedInventoryDisplay(ownerId), display) ||
          (!previous && ((mode === "private" && !display.accounts.some(row => row.wasReadable)) ||
            CacheService.getInstance().getStats().keys.some(key => revokedCopy(key, ownerId, display))))) {
        const retained = new Set(display.accounts.filter(row => row.wasReadable)
          .map(row => briefNamespace(row.accountId, row.credentialId)));
        purgeOwnerMailCopies(ownerId, retained);
        requestRevision = snapshotMailRevision();
      }
      verified.current = { scope, display };
      if (mode === "private" && accounts.length) {
        CacheService.getInstance().set(inventoryCacheKey(ownerId), display, MAIL_CACHE_TTL_MS);
      }
      setInventory(old => old?.scope === scope && old.epoch === epoch && old.mode === mode && !old.failed && !old.custodyUpgradeRequired &&
        JSON.stringify(old.accounts) === JSON.stringify(accounts) ? old : { scope, epoch, mode, accounts });
    }

    async function load() {
      const privatePlacement = await ownerContentIsPrivate();
      if (!valid()) return;
      if (!privatePlacement) return accept([], "shared");
      const rows = await privateMailAccounts(controller.signal);
      if (!valid()) return;
      const prior = verified.current?.scope === scope ? verified.current.display.accounts : [];
      const merged = rows.map(row => ({
        ...row, email: row.email || prior.find(old => old.accountId === row.accountId && old.credentialId === row.credentialId)?.email || null,
      }));
      accept(merged, "private");
      if (!rows.some(row => !row.email && row.capabilities.read)) return;
      const accounts = await Promise.all(merged.map(async (row, index) => {
        if (rows[index]?.email || !row.capabilities.read || !valid()) return row;
        try {
          const mailbox = await MailFollowupsService.account(row.accountId, row.credentialId, controller.signal);
          return { ...row, email: mailbox.address };
        } catch {
          return row;
        }
      }));
      if (valid()) accept(accounts, "private");
    }
    void load().catch((error) => {
      if (valid()) {
        if (isCustodyUpgradeRequiredError(error)) {
          purgeOwnerMailCopies(ownerId);
          setInventory({
            scope, epoch,
            mode: "private",
            accounts: [],
            failed: false,
            custodyUpgradeRequired: true,
            custodyUpgradeEmail: error.email ?? null,
          });
          return;
        }
        setInventory(previous =>
          previous?.scope === scope && previous.epoch === epoch && previous.accounts.length > 0
            ? { ...previous, failed: true }
            : { scope, epoch, mode: "private", accounts: [], failed: true },
        );
      }
    }).finally(() => {
      if (current === sequence.current) {
        checkingInventory.current = false;
        setRevalidating(false);
      }
    });
    return () => { controller.abort(); checkingInventory.current = false; };
  }, [scope, owner, tokenReady, epoch, revision]);

  const current = tokenReady && inventory?.scope === scope && inventory.epoch === epoch ? inventory : null;
  const cachedDisplayAccounts = useMemo<PrivateMailAccount[]>(() => {
    void cacheVersion;
    const cached = peekCachedInventoryDisplay(owner);
    return cached?.accounts.length ? cached.accounts.filter(row => row.wasReadable).map(toDisplayOnlyAccount) : NO_ACCOUNTS;
  }, [owner, cacheVersion]);
  // A failed check (a private agent still waking, a dropped connection) is retried with a growing pause.
  useEffect(() => {
    if (!current?.failed) { failures.current = 0; return; }
    const delay = INVENTORY_RETRY_MS[failures.current];
    if (delay === undefined) return;
    failures.current += 1;
    const timer = window.setTimeout(refresh, delay);
    return () => window.clearTimeout(timer);
  }, [current, refresh]);
  const liveAccounts = useMemo(
    () => (current?.mode === "private" ? current.accounts : NO_ACCOUNTS),
    [current],
  );
  const accounts = useMemo(
    () =>
      liveAccounts.length > 0
        ? liveAccounts
        : (!current || current.failed) && cachedDisplayAccounts.length > 0
          ? cachedDisplayAccounts
          : NO_ACCOUNTS,
    [liveAccounts, current, cachedDisplayAccounts],
  );
  // When Connected accounts just read something else, this list is read again, so both say the same.
  const listed = current?.mode === "private" && !current.failed ? liveAccounts : null;
  // Before paint: what is announced between showing this list and listening would be lost.
  useLayoutEffect(() => listed ? onOtherMailAccounts(listed, refresh) : undefined, [listed, refresh]);
  const stored = choice?.scope === scope ? choice.slot : owner ? lastSlot(owner) : null;
  const available = useMemo(() => liveAccounts.filter(row => row.status === "connected" && row.capabilities.read), [liveAccounts]);
  const expired = useMemo(() => liveAccounts.filter(row => !row.capabilities.read), [liveAccounts]);
  const slots = useMemo(() => slotsOf(stored), [stored]);
  const displayAccounts = useMemo(() => cachedDisplayAccounts.filter(row =>
    row.status === "connected" && (!slots.length || slots.includes(row.accountId)),
  ), [cachedDisplayAccounts, slots]);
  // One mailbox chosen on its own can be one that has to sign in again.
  const slot = slots.length === 1 ? slots[0]! : null;
  // Every mailbox is chosen unless the owner named some that are still connected. One that needs sign-in stays chosen.
  const chosen = useMemo(() => {
    const named = liveAccounts.filter(row => slots.includes(row.accountId));
    return named.length || slot ? named : liveAccounts;
  }, [liveAccounts, slots, slot]);
  const on = useMemo(() => available.filter(row => chosen.includes(row)), [available, chosen]);
  const unavailable = useMemo(() => expired.filter(row => chosen.includes(row)), [expired, chosen]);
  const viewAll = on.length > 1;
  const reconnectMailbox = on.length ? null : unavailable[0] ?? (available.length ? null : expired[0] ?? null);
  const selected = on.find(row => row.isDefault) ?? on[0] ?? null;
  const choose = (ids: string | readonly string[]) => {
    // A mailbox that cannot be read has no switch, so it stays chosen when the others are switched.
    const list = typeof ids === "string" || !ids.length ? [] : [...new Set([...ids, ...unavailable.map(row => row.accountId)])];
    const id = typeof ids === "string" ? ids : liveAccounts.every(row => list.includes(row.accountId)) ? "all" : list.length > 1 ? JSON.stringify(list) : list[0] ?? "";
    // A newly authorized slot can arrive before the refreshed inventory. Only
    // the verified, readable inventory above can resolve a choice into a selected account.
    const named = slotsOf(id);
    if (!owner || (id !== "all" && (!named.length || !named.every(one => liveAccounts.some(row => row.accountId === one) || /^[a-f0-9]{32}$/.test(one))))) return;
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
  const [items, setItems] = useState<{scope: string; epoch: number; value: TodoItem[]; failed?: boolean; retrying?: boolean}>();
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
    if (owner && tokenReady && named?.scope === scope && isVaultSessionEpochCurrent(epoch)) void writeEncryptedOwnerUiRecord({ ownerId: owner, vaultKey, namespace: NAMES_RECORD, value: named.value }).catch(() => {});
  }, [owner, vaultKey, named, scope, tokenReady, epoch]);
  const renameMailbox = async (address: string, name: string) => {
    if (!owner || !tokenReady || !vaultKey || !vaultOwnerToken || !isVaultSessionEpochCurrent(epoch) || mailRevision !== snapshotMailRevision()) throw new Error("Unlock your vault to save this.");
    const writeEpoch = snapshotVaultSessionEpoch();
    const canWrite = () => isVaultSessionEpochCurrent(writeEpoch) && mailRevision === snapshotMailRevision();
    const before = saidNames.find(row => row.address === address.trim().toLowerCase())?.name ?? "";
    const show = (next: string) => setNamed(old => ({ scope, value: withMailboxName(old?.scope === scope ? old.value : NO_NAMES, address, next) }));
    renaming.current += 1;
    show(name);
    try {
      const saved = await TodoListPkmService.saveMailboxName({userId: owner, vaultKey, vaultOwnerToken}, address, name, canWrite);
      if (!saved.success) throw new Error("not saved");
    } catch {
      if (canWrite()) show(before);
      throw new Error("That didn’t save. Try again.");
    } finally {
      renaming.current -= 1;
    }
  };
  const connected = liveAccounts.length > 0;
  const retryDecisions = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!owner || !vaultKey || !connected) { setTasks(undefined); setItems(undefined); return; }
    if (!tokenReady || !vaultOwnerToken) {
      if (ownerTokenStatus !== "renewing") { setTasks(undefined); setItems(undefined); }
      return;
    }
    const ownerId = owner;
    const readable = Boolean(account && connection);
    if (!readable) { setTasks(undefined); setItems(undefined); }
    let live = true;
    let read = 0;
    const restore = () => {
      const revision = ++read;
      const requestEpoch = snapshotVaultSessionEpoch();
      const valid = () => live && revision === read && isVaultSessionEpochCurrent(requestEpoch) && mailRevision === snapshotMailRevision();
      const loaded = TodoListPkmService.load({userId: ownerId, vaultKey, vaultOwnerToken}).then(result => {
        if (!valid()) throw new DOMException("Mail session changed", "AbortError");
        return result;
      });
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
        if (!valid()) return;
        // Every mailbox's decisions, and the Follow-ups already started (a card that moved there is not
        // listed again): each mailbox's count and screen read only their own.
        if (readable) setItems({scope, epoch: requestEpoch, value: result.tasks.filter(mailItem)});
        // A rename that is still being saved is newer than what was read.
        if (!renaming.current) setNamed({scope, value: result.mailboxNames ?? NO_NAMES});
      }).catch(() => {
        if (readable && valid()) {
          setItems({ scope, epoch: requestEpoch, value: [], failed: true });
        }
      });
    };
    retryDecisions.current = restore;
    restore();
    const stop = subscribeToPkmDomainChanges(({userId, domain}) => {
      if (userId === ownerId && (domain === TODO_LIST_PKM_DOMAIN || domain === "*")) restore();
    });
    return () => { live = false; retryDecisions.current = null; stop(); };
  }, [owner, account, connection, connected, vaultKey, vaultOwnerToken, tokenReady, ownerTokenStatus, epoch, briefScope, scope, mailRevision]);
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
  useLayoutEffect(() => subscribeMailRevision(() => {
    verified.current = null;
    checkedAt.current.clear();
    setInventory(old => old?.mode === "shared" ? old : undefined);
    setSaved({});
    setTasks(undefined);
    setItems(undefined);
    setCacheVersion(value => value + 1);
  }), []);
  const [summaries, setSummaries] = useState<Record<string, {updating: boolean; error: LaneError}>>({});
  // Whose next check is the owner's own ask, not the timer's: "*" is every mailbox, a mailbox's own key also reads its waiting mail.
  const manual = useRef(new Set<string>());
  const retryChoices = () => {
    if (!items?.failed || items.retrying || !retryDecisions.current ||
        !isVaultSessionEpochCurrent(epoch) || mailRevision !== snapshotMailRevision()) return;
    setItems({ ...items, retrying: true });
    retryDecisions.current();
  };
  const retryBrief = useCallback(() => {
    if (!isVaultSessionEpochCurrent(epoch) || mailRevision !== snapshotMailRevision()) return;
    if (items?.failed) retryDecisions.current?.();
    manual.current.add("*");
    setBriefRevision(n => n + 1);
  }, [epoch, mailRevision, items?.failed]);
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
  const extensions = useRef(new Map<string, (choice?: HistoryRequest) => void>());
  const retryMailbox = (id: string) => {
    const row = on.find(row => row.accountId === id);
    if (row) extensions.current.get(laneKey(row))?.();
  };
  const extendHistory = useCallback((choice: HistoryRequest) => {
    // Capture exactly the readable grants the owner was viewing at the time of the choice.
    if (!owner || !tokenReady || !isVaultSessionEpochCurrent(epoch)) return;
    const targets = viewAll ? on.map(row => JSON.stringify([scope, row.accountId, row.credentialId])) : [briefScope];
    for (const key of targets) extensions.current.get(key)?.(choice);
  }, [owner, tokenReady, epoch, viewAll, on, scope, briefScope]);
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
  const decisionsReady = tokenReady && items?.scope === scope && items.epoch === epoch && !items.failed;
  // Without the owner's own decisions, a count would include what they already dismissed, so there is none.
  const attentionCounts = Object.fromEntries((decisionsReady ? available : []).flatMap(row => {
    const entry = saved[laneKey(row)];
    const brief = entry?.liveEpoch === epoch ? entry.brief : undefined;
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
  // Copies have no source stamps to match against a dismissal or snooze. Only a live brief can do that.
  const displayBrief = useMemo(() => {
    if (!owner || !selected || viewAll || !decisionsReady || latest || decided.some(task => {
      const item = mailItem(task);
      return item?.account === account && item?.connection === connection;
    })) return;
    void cacheVersion;
    const copy = CacheService.getInstance().peek<DisplayMailBrief>(briefCacheKey(owner, selected.accountId, selected.credentialId))?.data;
    return copy?.account === selected.accountId ? restoreMailBrief(copy) : snapshot?.copy;
  }, [owner, selected, viewAll, decisionsReady, latest, decided, account, connection, cacheVersion, snapshot]);
  const overviewBanner = latest?.coverage?.initialBootstrapCompleted !== undefined && account && account in attentionCounts
    ? {
        needsInput: attentionCounts[account]!,
        initialBootstrapCompleted: latest.coverage.initialBootstrapCompleted,
        coveredSince: latest.coverage.coveredSince ?? null,
        lastSyncedAt: latest.lastSyncedAt ?? null,
      }
    : snapshot?.overviewBanner;
  return <Context.Provider value={{ displayAccounts, displayBrief, overviewBanner, extendHistory: selected ? extendHistory : undefined, enterMail, recentScope: selected ? briefScope : undefined, recentRows: selected ? saved[briefScope]?.rows : undefined, rememberRecent, inventoryFailed: current?.failed === true, custodyUpgradeRequired: current?.custodyUpgradeRequired === true, custodyUpgradeEmail: current?.custodyUpgradeEmail ?? null, resolving: Boolean(isAuthenticated && !current), revalidating, private: current?.mode === "private" && (!current.failed || liveAccounts.length > 0), accounts, selected, expired, reconnectMailbox, unavailable, mailboxNames: names, renameMailbox, choose, include, viewAll, lanes, refresh: retryNow,
    owner, shown, readableLanes, decisionsReady, decisionsFailed: tokenReady && items?.scope === scope && items.epoch === epoch && Boolean(items.failed),
    decisionsRetrying: Boolean(items?.retrying), retryChoices,
    attentionCounts, allMailTasks, savedTasks: tasks?.scope === briefScope ? tasks.value : undefined,
    mailItems: decided, brief: selected ? saved[briefScope]?.brief : undefined, briefUpdating: visible?.updating ?? true, briefError: visible?.error ?? false, retryBrief, retryMailbox, readNow }}>
    {owner && vaultKey ? available.map(row => (
      <BriefLane key={mailRevision + laneKey(row)} owner={owner} vaultOwnerToken={vaultOwnerToken} tokenReady={tokenReady} vaultKey={vaultKey} epoch={epoch} unlockGen={unlockGen} scope={laneKey(row)} account={row.accountId}
        connection={row.credentialId} address={row.email ?? ""} revision={briefRevision + (readRevisions[laneKey(row)] ?? 0)} shared={shared} onGood={lastGood}
        setSaved={setSaved} setSummaries={setSummaries} />
    )) : null}
    {children}
  </Context.Provider>;
}

type Shared = {
  extensions: { current: Map<string, (choice?: HistoryRequest) => void> };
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
function BriefLane({ owner, vaultOwnerToken, tokenReady, vaultKey, epoch, unlockGen, scope: briefScope, account, connection, address, revision, shared, onGood, setSaved, setSummaries }: {
  owner: string; vaultOwnerToken: string | null; tokenReady: boolean; vaultKey: string; epoch: number; unlockGen: number; scope: string; account: string; connection: string; address: string; revision: number;
  shared: Shared; onGood: () => void;
  setSaved: React.Dispatch<React.SetStateAction<Record<string, SavedMailbox>>>;
  setSummaries: React.Dispatch<React.SetStateAction<Record<string, {updating: boolean; error: LaneError}>>>;
}) {
  const tokenRef = useRef(vaultOwnerToken);
  tokenRef.current = vaultOwnerToken;
  const tokenReadyRef = useRef(tokenReady);
  tokenReadyRef.current = tokenReady;

  useEffect(() => {
    const { checkedAt, pausedAt, manual, screens, wakeLanes, extensions, histories } = shared;
    const cache = { ownerId: owner, vaultKey, namespace: briefNamespace(account, connection) };
    const abort = new AbortController();
    const generation = snapshotMailRevision();
    const laneAlive = () => !abort.signal.aborted && isVaultUnlockGenerationCurrent(unlockGen) &&
      isVaultSessionEpochCurrent(epoch) && generation === snapshotMailRevision();

    const summarize = (updating: boolean, error: LaneError) =>
      setSummaries(old => old[briefScope]?.updating === updating && old[briefScope]?.error === error ? old : { ...old, [briefScope]: { updating, error } });
    // Only a live, readable grant reaches this effect. A later disk read must never replace a live result.
    let liveResult = false;
    // Read-only rehearsals can start outside Mail. Defer the optional
    // projection until a consumer enters, then load it once for this lane.
    let overviewStarted = false;
    const readOverview = () => {
      if (overviewStarted || !tokenReadyRef.current) return;
      overviewStarted = true;
      const requestEpoch = snapshotVaultSessionEpoch();
      void MailFollowupsService.overviewBanner?.({account, connection, address}, abort.signal).then(overviewBanner => {
        if (!laneAlive() || !isVaultSessionEpochCurrent(requestEpoch) || liveResult || !overviewBanner) return;
        setSaved(old => old[briefScope]?.brief ? old :
          { ...old, [briefScope]: { ...old[briefScope], overviewBanner } });
      }).catch(() => {});
    };
    const savedCopy = settleLastCopyPurge().then(async clean => {
      if (!clean || !laneAlive() || liveResult) return false;
      const record = await readEncryptedOwnerUiRecord<unknown>(cache);
      if (!laneAlive() || liveResult || !record) return false;
      if (CacheService.getInstance().peek(briefCacheKey(owner, account, connection))) return false;
      const brief = restoreMailBrief(displayMailBrief(parseMailBrief(record.value)));
      if (brief.account !== account) return false;
      setSaved(old => old[briefScope]?.brief ? old : { ...old, [briefScope]: { ...old[briefScope], copy: brief } });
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
      if (pending || !laneAlive() || !tokenReadyRef.current) return;
      const skipBackground = !asked && shouldSkipReviewerBackgroundWritesForAutomation();
      if (!skipBackground || screens.current > 0) readOverview();
      if (skipBackground) {
        // A scan runs the model and saves what it finds, so a read-only review never starts one by itself.
        void savedCopy.then(found => {
          const cachedBrief = CacheService.getInstance().peek<DisplayMailBrief>(briefCacheKey(owner, account, connection))?.data;
          if (laneAlive() && !pending) summarize(false, !found && !cachedBrief && !liveResult);
        });
        return;
      }
      if (!force && Date.now() < restUntil) return;
      const cachedBriefSnap = CacheService.getInstance().peek<DisplayMailBrief>(briefCacheKey(owner, account, connection));
      const staleCache = Boolean(cachedBriefSnap && !cachedBriefSnap.isFresh);
      if (!force && !staleCache && Date.now() - (checkedAt.current.get(briefScope) ?? 0) < BRIEF_FRESH_MS) {
        // Not due: a quiet poll never cancels a check already waiting for its moment.
        summarize(false, false);
        return;
      }
      window.clearTimeout(retryTimer);
      pending = true;
      summarize(true, false);
      const requestEpoch = snapshotVaultSessionEpoch();
      const requestCurrent = () => laneAlive() && isVaultSessionEpochCurrent(requestEpoch);
      const history = histories.current.get(briefScope);
      // Passed only when there is something to say, so an ordinary check asks as it always did.
      // Only a mailbox read in groups is told that no Mail screen is showing.
      const background = grouped && (screens.current === 0 || document.visibilityState !== "visible");
      const readArgs: [history?: HistoryRequest, options?: { readNow?: boolean; background?: boolean }] =
        readNow || background ? [history, { ...(readNow && { readNow }), ...(background && { background }) }]
          : history === undefined ? [] : [history];
      void MailFollowupsService.brief({account, connection, address}, abort.signal, (wire, partial) => {
        if (!requestCurrent()) return;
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
      }, ...readArgs).then(async brief => {
        if (!requestCurrent()) return;
        CacheService.getInstance().set(briefCacheKey(owner, account, connection), displayMailBrief(brief), MAIL_CACHE_TTL_MS);
        if (history === histories.current.get(briefScope)) histories.current.delete(briefScope);
        failedScans = 0;
        onGood();
        if (brief.scanPaused) {
          // The private agent used its time and saved its place. What it found stays on screen,
          // the check is not finished, and the next request carries on from where it stopped.
          const previous = pausedAt.current.get(briefScope);
          const checked = (brief.scanProgress?.checked ?? 0) + brief.coverage.messages;
          pausedAt.current.set(briefScope, checked);
          setSaved(old => {
            const nextBrief = shownNow(old[briefScope]?.brief, brief);
            return { ...old, [briefScope]: { ...old[briefScope], brief: nextBrief, liveEpoch: requestEpoch } };
          });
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
        setSaved(old => {
          const nextBrief = shownNow(old[briefScope]?.brief, brief);
          return { ...old, [briefScope]: { ...old[briefScope], brief: nextBrief, liveEpoch: requestEpoch } };
        });
        summarize(false, false);
        const activeToken = tokenRef.current;
        if (activeToken && tokenReadyRef.current && requestCurrent()) {
          try {
            await promoteBrief(brief, {account, connection, address},
              {userId: owner, vaultKey, vaultOwnerToken: activeToken}, abort.signal, requestCurrent);
          } catch {
            if (requestCurrent()) summarize(false, true);
          }
        }
        // A conversation still being verified is looked at again shortly, not at the next scheduled check.
        if (brief.verification?.recovering) {
          retryTimer = window.setTimeout(() => { if (document.visibilityState === "visible") update(true); }, RECOVERY_RECHECK_MS);
        }
      }).catch(error => {
        if (!requestCurrent()) return;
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
          summarize(false, isFilesWakingError(error) ? "waking" : true);
          return;
        }
        // Still checking as far as the owner can tell; the next try is already queued.
        failedScans += 1;
        summarize(true, false);
        retryTimer = window.setTimeout(() => update(true), pause);
      }).finally(() => {
        pending = false;
        const chosen = histories.current.get(briefScope);
        if (chosen !== undefined && chosen !== history && laneAlive() && tokenReadyRef.current) update(true);
      });
    };
    extensions.current.set(briefScope, choice => {
      if (!laneAlive() || !tokenReadyRef.current) return;
      // Only the latest explicit choice waits behind an active live-history read.
      if (choice !== undefined) histories.current.set(briefScope, choice);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, vaultKey, account, address, connection, briefScope, revision, unlockGen, epoch, tokenReady]);
  return null;
}
