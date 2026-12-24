"use client";

import { trackCacheResourceResolved, trackRouteReadinessCompleted, trackRouteRefreshCompleted } from "@/lib/observability/client";
import { loadReceiptSnapshot, receiptStoreVersion, writeReceiptSnapshot, type ReceiptStoreSession } from "@/lib/mail/receipt-store";
import { buildOwnerScanHints, loadReceiptPreferences } from "@/lib/mail/receipt-preferences";
import { applyResolvedReceiptToSnapshot, mergeReceiptSnapshot } from "@/lib/mail/receipt-continuity";
import type { ReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { DurableResourceError } from "./durable-resource-error";
import { subscribeDurableOwnerReset, type DurableVersion } from "./secure-durable-resource-service";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { GmailReceiptsService, type PrivateReceiptMailbox, type GmailLiveReceiptScanResponse, type ReceiptListItem, type ReceiptResolveResponse, type ReceiptSyncHint } from "./gmail-receipts-service";
import { MailReceiptHistoryService } from "./mail-receipt-history-service";

import { withReceiptBudget } from "@/lib/mail/receipt-operation";

const FRESH_MS = 5 * 60_000;
const OPERATION_MS = 120_000;
const RESOLVE_OPERATION_MS = 65_000;
const RESTORE_MS = 15_000;
export type ReceiptProgress = { phase: "opening" | "reading" | "saving"; checked: number; found: number };
export type ResolveReceiptResult = {
  status: ReceiptResolveResponse["status"];
  item: ReceiptListItem | null;
  snapshot: ReceiptSnapshot | null;
  tools_used?: string[];
  reason_code?: string;
};
type Resource = { snapshot: ReceiptSnapshot | null; hydrated: boolean; refreshing: boolean; error: string | null; attemptedAt: number; progress: ReceiptProgress | null; resolvingRefs: readonly string[] };
type RefreshResult = { snapshot: ReceiptSnapshot; generation: number; revision: number; response: GmailLiveReceiptScanResponse; complete: boolean };
type RestoreEntry = {
  promise: Promise<ReceiptSnapshot | null>;
  controller: AbortController;
  epoch: ReturnType<typeof snapshotVaultSessionEpoch>;
  vaultKey: string;
  vaultOwnerToken: string;
  callers: Array<() => boolean>;
  isCurrent: () => boolean;
};
type ResolveFlight = {
  promise: Promise<ResolveReceiptResult>;
  controller: AbortController;
  epoch: ReturnType<typeof snapshotVaultSessionEpoch>;
  isCurrent: () => boolean;
  resourceKey: string;
  sourceId: string;
  budgetMs: number;
  activeCallers: number;
  manualCallers: number;
  extendBudget: (ms: number, fromNow?: boolean) => void;
};
const resources = new Map<string, Resource>();
const restores = new Map<string, RestoreEntry>();
const flights = new Map<string, { promise: Promise<RefreshResult>; controller: AbortController; queued: boolean; trailing: boolean; epoch: ReturnType<typeof snapshotVaultSessionEpoch>; isCurrent: () => boolean }>();
const resolveFlights = new Map<string, ResolveFlight>();
const mailboxCommitQueues = new Map<string, Promise<void>>();
const lastScannedHistoryIds = new Map<string, string>();
const lastResolveCommitVersions = new Map<string, DurableVersion>();
const listeners = new Set<() => void>();
let resetSubscription: (() => void) | null = null;
function resolved(tier: "memory" | "secure_device", snapshot: ReceiptSnapshot | null, began: number) {
  const stale = Boolean(snapshot && Date.now() - Date.parse(snapshot.freshness) >= FRESH_MS);
  trackCacheResourceResolved({ routeId: "gmail", result: "success", resourceClass: "financial_resource", cacheTier: tier,
    freshness: snapshot ? stale ? "stale" : "fresh" : "missing", durationMs: performance.now() - began });
  trackRouteReadinessCompleted({ routeId: "gmail", result: "success", resourceClass: "financial_resource", cacheTier: tier,
    renderPath: tier === "memory" ? "fresh_memory" : "secure_device_stale", durationMs: performance.now() - began,
    blockingLoaderShown: false, staleRendered: stale });
}
const identity = (owner: string, account: string) => JSON.stringify([owner, account]);
const resolveIdentity = (owner: string, account: string, sourceId: string) => JSON.stringify([owner, account, sourceId]);
const empty: Resource = { snapshot: null, hydrated: false, refreshing: false, error: null, attemptedAt: 0, progress: null, resolvingRefs: [] };
function publish(key: string, change: Partial<Resource>) {
  resetSubscription ??= subscribeDurableOwnerReset(owner => MailReceiptResourceService.clear(owner));
  resources.set(key, { ...(resources.get(key) ?? empty), ...change });
  listeners.forEach(listener => listener());
}
function publishResolving(key: string, sourceId: string, active: boolean) {
  if (!active && !resources.has(key)) return;
  const current = resources.get(key)?.resolvingRefs ?? [];
  const has = current.includes(sourceId);
  if (active === has) return;
  const next = active ? [...current, sourceId] : current.filter(ref => ref !== sourceId);
  publish(key, { resolvingRefs: next });
}
function emptyNoOpScanResponse(checkpoint: string | null): GmailLiveReceiptScanResponse {
  return {
    sync_mode: "delta", checkpoint, unavailable_events: [], next_cursor: null,
    items: [], page: 1, per_page: 1, returned_count: 0, has_more: false,
    coverage: {
      source: "gmail_live", listed_count: 0, candidate_count: 0, matched_count: 0,
      pages_scanned: 1, max_messages: 1, max_pages: 50, reached_limit: false,
      query_scope: "receipt_signals_all_mail_except_spam_trash",
      rejection_counts: { missing_receipt_signal: 0, extractor_not_receipt: 0 },
      evidence_counts: { gmail_category: 0, subject_signal: 0, body_signal: 0, verified_merchant: 0, order_candidate: 0, total_candidate: 0 },
    },
  };
}
function isAuthoritativeNoOpSyncHint(
  hint: ReceiptSyncHint | null,
  baselineHistoryId: string | undefined,
): boolean {
  return Boolean(
    hint &&
      hint.watch_active === true &&
      hint.recovery_required === false &&
      hint.watch_scope === "all_mail" &&
      hint.pending_count === 0 &&
      hint.latest_history_id &&
      baselineHistoryId &&
      hint.latest_history_id === baselineHistoryId,
  );
}

async function trySyncHintShortCircuit(params: {
  key: string;
  account: string;
  session: ReceiptStoreSession;
  guarded: ReceiptStoreSession;
  privateMailbox: PrivateReceiptMailbox;
  previous: ReceiptSnapshot;
  expected: DurableVersion;
  signal: AbortSignal;
  current: () => boolean;
}): Promise<{ shortCircuit: RefreshResult | null; observedHint: ReceiptSyncHint | null }> {
  const hint = await GmailReceiptsService.getReceiptSyncHint({
    privateMailbox: params.privateMailbox,
    userId: params.session.userId,
    signal: params.signal,
  });
  if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
  if (!isAuthoritativeNoOpSyncHint(hint, lastScannedHistoryIds.get(params.key))) {
    return { shortCircuit: null, observedHint: hint };
  }
  const shortCircuit = await serializeMailboxCommit(params.key, async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      const absentExpected = await receiptStoreVersion(params.session.userId, params.account);
      const latestDurable = await loadReceiptSnapshot(params.guarded, params.account);
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      const base =
        latestDurable?.value ??
        MailReceiptResourceService.peek(params.session.userId, params.account).snapshot ??
        params.previous;
      const expected = latestDurable ?? absentExpected;
      const updated: ReceiptSnapshot = { ...base, freshness: new Date().toISOString() };
      let version: DurableVersion = expected;
      if (base.schema === "mail_receipt_snapshot.v3") {
        try {
          version = await writeReceiptSnapshot(params.guarded, updated, expected);
        } catch (error) {
          if (attempt < 3 && error instanceof DurableResourceError && error.code === "stale_version") {
            continue;
          }
          throw error;
        }
        if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      }
      publish(params.key, { snapshot: updated, hydrated: true, attemptedAt: Date.now() });
      return {
        snapshot: updated,
        ...version,
        response: emptyNoOpScanResponse(updated.sync?.checkpoint ?? null),
        complete: !updated.coverage.partial,
      };
    }
    throw new DurableResourceError("stale_version", "commit", "Receipt snapshot changed concurrently.");
  });
  return { shortCircuit, observedHint: hint };
}

function serializeMailboxCommit<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = mailboxCommitQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  const settled = next.then(() => undefined, () => undefined);
  mailboxCommitQueues.set(key, settled);
  void settled.finally(() => {
    if (mailboxCommitQueues.get(key) === settled) mailboxCommitQueues.delete(key);
  });
  return next;
}
async function executeResolveFlight(params: {
  key: string;
  account: string;
  trimmed: string;
  session: ReceiptStoreSession;
  getIdToken: () => Promise<string>;
  options: { accountId?: string; privateMailbox?: PrivateReceiptMailbox; locator?: string | null };
  signal: AbortSignal;
  current: () => boolean;
}): Promise<ResolveReceiptResult> {
  const { key, account, trimmed, session, getIdToken, options, signal, current } = params;
  if (!current()) throw new DOMException("Mail session changed.", "AbortError");
  const guarded: ReceiptStoreSession = { ...session, signal, isCurrent: current };
  const currentSnapshot =
    MailReceiptResourceService.peek(session.userId, account).snapshot ??
    (await loadReceiptSnapshot(guarded, account))?.value ??
    null;
  if (!current()) throw new DOMException("Mail session changed.", "AbortError");
  const matchedEvent = currentSnapshot?.rows
    .flatMap(row => row.events)
    .find(event => event.ref === trimmed || event.locator === trimmed);
  const wireSourceId = options.locator ?? matchedEvent?.locator ?? trimmed;
  const prefs = await loadReceiptPreferences(guarded, account, {
    privateMailbox: options.privateMailbox,
  }).catch(() => null);
  if (!current()) throw new DOMException("Mail session changed.", "AbortError");
  const ownerHints = buildOwnerScanHints(currentSnapshot, prefs);
  const idToken = options.privateMailbox ? "" : await getIdToken();
  if (!current()) throw new DOMException("Mail session changed.", "AbortError");
  const response = await GmailReceiptsService.resolveReceipt({
    idToken,
    vaultOwnerToken: session.vaultOwnerToken,
    userId: session.userId,
    accountId: options.accountId,
    privateMailbox: options.privateMailbox,
    sourceId: wireSourceId,
    ownerCategoryVocabulary: ownerHints.owner_category_vocabulary,
    ownerMerchantOverrides: ownerHints.owner_merchant_overrides,
    signal,
  });
  if (!current()) throw new DOMException("Mail session changed.", "AbortError");
  const snapshot = await commitResolvedReceipt({
    key, account, sourceId: trimmed, wireSourceId, guarded, current, response,
  });
  return {
    status: response.status,
    item: response.item,
    snapshot,
    ...(response.tools_used ? { tools_used: response.tools_used } : {}),
    ...(response.reason_code ? { reason_code: response.reason_code } : {}),
  };
}
async function commitResolvedReceipt(params: {
  key: string;
  account: string;
  sourceId: string;
  wireSourceId: string;
  guarded: ReceiptStoreSession;
  current: () => boolean;
  response: ReceiptResolveResponse;
}): Promise<ReceiptSnapshot | null> {
  return serializeMailboxCommit(params.key, async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      const absentExpected = await receiptStoreVersion(params.guarded.userId, params.account);
      const durable = await loadReceiptSnapshot(params.guarded, params.account);
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      if (!durable?.value) return null;
      const updated = await applyResolvedReceiptToSnapshot(
        durable.value,
        params.account,
        params.sourceId,
        params.response,
        params.wireSourceId,
      );
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      let version: DurableVersion;
      try {
        version = await writeReceiptSnapshot(params.guarded, updated, durable ?? absentExpected);
      } catch (error) {
        if (attempt < 3 && error instanceof DurableResourceError && error.code === "stale_version") {
          continue;
        }
        throw error;
      }
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      lastResolveCommitVersions.set(params.key, version);
      publish(params.key, { snapshot: updated, hydrated: true });
      return updated;
    }
    return null;
  });
}

function attachCallerSignalToResolveFlight(
  flight: ResolveFlight,
  signal: AbortSignal | undefined,
  desiredBudgetMs: number,
  isExisting: boolean,
  isManual: boolean,
): Promise<ResolveReceiptResult> {
  if (desiredBudgetMs > flight.budgetMs) {
    flight.extendBudget(desiredBudgetMs, isManual);
  }
  if (isExisting) {
    flight.activeCallers += 1;
    if (isManual) flight.manualCallers += 1;
  }
  if (!signal) {
    if (isExisting) {
      void flight.promise.finally(() => {
        flight.activeCallers = Math.max(0, flight.activeCallers - 1);
        if (isManual) flight.manualCallers = Math.max(0, flight.manualCallers - 1);
      });
    }
    return flight.promise;
  }
  return new Promise<ResolveReceiptResult>((resolve, reject) => {
    let detached = false;
    const detach = (abortedByCaller: boolean) => {
      if (detached) return;
      detached = true;
      signal.removeEventListener("abort", onAbort);
      flight.activeCallers = Math.max(0, flight.activeCallers - 1);
      if (isManual) flight.manualCallers = Math.max(0, flight.manualCallers - 1);
      if (abortedByCaller && flight.activeCallers <= 0 && flight.manualCallers <= 0) {
        flight.controller.abort(new DOMException("Receipt resolution cancelled.", "AbortError"));
      }
    };
    const onAbort = () => {
      detach(true);
      reject(new DOMException("Receipt resolution cancelled.", "AbortError"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (value) => {
        detach(false);
        resolve(value);
      },
      (error) => {
        detach(false);
        reject(error);
      },
    );
  });
}


export class MailReceiptResourceService {
  static subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  static peek(owner: string, account: string): Resource { return resources.get(identity(owner, account)) ?? empty; }
  static isStale(owner: string, account: string): boolean {
    const resource = this.peek(owner, account);
    const stamp = Math.max(resource.attemptedAt, resource.snapshot ? Date.parse(resource.snapshot.freshness) : 0);
    return !stamp || Date.now() - stamp >= FRESH_MS;
  }
  static clear(owner: string): void {
    MailReceiptHistoryService.clear(owner);
    for (const key of new Set([
      ...resources.keys(),
      ...restores.keys(),
      ...flights.keys(),
      ...lastScannedHistoryIds.keys(),
      ...lastResolveCommitVersions.keys(),
    ])) {
      if (JSON.parse(key)[0] !== owner) continue;
      flights.get(key)?.controller.abort();
      restores.get(key)?.controller.abort();
      flights.delete(key);
      restores.delete(key);
      resources.delete(key);
      lastScannedHistoryIds.delete(key);
      lastResolveCommitVersions.delete(key);
    }
    for (const [resolveKey, flight] of resolveFlights) {
      if (JSON.parse(resolveKey)[0] !== owner) continue;
      flight.controller.abort();
      resolveFlights.delete(resolveKey);
    }
    if (!resources.size && !flights.size && !restores.size && !resolveFlights.size) { resetSubscription?.(); resetSubscription = null; }
    listeners.forEach(listener => listener());
  }
  static retireObsolete(owner: string): void {
    for (const [key, restore] of restores) {
      if (JSON.parse(key)[0] === owner && (!isVaultSessionEpochCurrent(restore.epoch) || !restore.isCurrent())) {
        restore.controller.abort();
        restores.delete(key);
      }
    }
    for (const [key, flight] of flights) {
      if (JSON.parse(key)[0] === owner && (!isVaultSessionEpochCurrent(flight.epoch) || !flight.isCurrent())) {
        flight.controller.abort(); flights.delete(key);
        publish(key, { refreshing: false, attemptedAt: 0, progress: null });
      }
    }
    for (const [resolveKey, flight] of resolveFlights) {
      if (JSON.parse(resolveKey)[0] === owner && (!isVaultSessionEpochCurrent(flight.epoch) || !flight.isCurrent())) {
        flight.controller.abort();
        resolveFlights.delete(resolveKey);
        publishResolving(flight.resourceKey, flight.sourceId, false);
      }
    }
  }
  static hydrate(session: ReceiptStoreSession, account: string): Promise<ReceiptSnapshot | null> {
    const key = identity(session.userId, account);
    if (this.peek(session.userId, account).hydrated) {
      const snapshot = this.peek(session.userId, account).snapshot; resolved("memory", snapshot, performance.now()); return Promise.resolve(snapshot);
    }
    const callerIsCurrent = () => session.isCurrent?.() ?? true;
    const existing = restores.get(key);
    if (existing) {
      if (
        isVaultSessionEpochCurrent(existing.epoch) &&
        existing.isCurrent() &&
        existing.vaultKey === session.vaultKey &&
        existing.vaultOwnerToken === session.vaultOwnerToken
      ) {
        existing.callers.push(callerIsCurrent);
        return existing.promise;
      }
      existing.controller.abort();
      restores.delete(key);
    }
    const began = performance.now();
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    const callers: Array<() => boolean> = [callerIsCurrent];
    const entry: RestoreEntry = {
      promise: null as unknown as Promise<ReceiptSnapshot | null>,
      controller,
      epoch,
      vaultKey: session.vaultKey,
      vaultOwnerToken: session.vaultOwnerToken,
      callers,
      isCurrent: () => callers.some(fn => fn()),
    };
    entry.promise = withReceiptBudget(async signal => {
      const isCurrent = () => !signal.aborted && restores.get(key) === entry && isVaultSessionEpochCurrent(epoch) && entry.isCurrent();
      const saved = await loadReceiptSnapshot({ ...session, isCurrent }, account);
      if (!isCurrent()) throw new DOMException("Mail session changed.", "AbortError");
      publish(key, { snapshot: saved?.value ?? null, hydrated: true, error: null });
      resolved("secure_device", saved?.value ?? null, began);
      return saved?.value ?? null;
    }, controller, RESTORE_MS).catch(error => {
      const isCallerObsolescence =
        error instanceof DOMException && error.name === "AbortError" && !entry.isCurrent();
      if (!isCallerObsolescence && restores.get(key) === entry && isVaultSessionEpochCurrent(epoch) && entry.isCurrent()) {
        publish(key, { error: "Saved receipts couldn’t be opened. Try again." });
      }
      throw error;
    }).finally(() => {
      if (restores.get(key) === entry) {
        restores.delete(key);
      }
    });
    restores.set(key, entry);
    return entry.promise;
  }
  static refresh(session: ReceiptStoreSession, account: string, getIdToken: () => Promise<string>, options: {
    accountId?: string; privateMailbox?: PrivateReceiptMailbox;
    force?: boolean; onPage?: (items: ReceiptListItem[], page: number) => void;
  } = {}): Promise<RefreshResult> {
    const key = identity(session.userId, account);
    let existing = flights.get(key);
    if (existing && (!isVaultSessionEpochCurrent(existing.epoch) || !existing.isCurrent())) { existing.controller.abort(); flights.delete(key); existing = undefined; }
    if (existing) { if (options.force && !existing.trailing) existing.queued = true; return existing.promise; }
    const began = performance.now();
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    const flight = { promise: null as unknown as Promise<RefreshResult>, controller, queued: false, trailing: false, epoch, isCurrent: () => session.isCurrent?.() ?? true };
    publish(key, { refreshing: true, error: null, attemptedAt: Date.now(), progress: { phase: "opening", checked: 0, found: 0 } });
    flight.promise = withReceiptBudget(async signal => {
      const current = () => !signal.aborted && flights.get(key) === flight && isVaultSessionEpochCurrent(epoch) && (session.isCurrent?.() ?? true);
      const guarded = { ...session, signal, isCurrent: current };
      const execute = async (forceRun: boolean): Promise<RefreshResult> => {
        await this.hydrate(guarded, account);
        // Reconcile any commit that landed just before a previous timeout.
        const absentExpected = await receiptStoreVersion(session.userId, account);
        const durable = await loadReceiptSnapshot(guarded, account);
        let previous = durable?.value ?? null;
        let expected = durable ?? absentExpected;
        // Deltas never revisit unchanged messages. Reuse the existing bounded,
        // resumable bootstrap once for pre-evidence snapshots. Retain their
        // records and source handles when Gmail is unavailable or incomplete.
        const revisit = Boolean(previous?.sync && !previous.sync.settlement_version &&
          previous.rows.some(row => row.events.some(e => e.status === "paid" || e.status === "refunded" || e.kind === "refund")));
        const pending = revisit ? null : previous?.sync?.pending;
        const resumable = pending && Date.now() - pending.started_at >= 0 && Date.now() - pending.started_at < 100 * 60_000;
        let observedHint: ReceiptSyncHint | null = null;
        if (options.privateMailbox && !forceRun && !revisit && previous && previous.sync?.checkpoint && !resumable) {
          const hintOutcome = await trySyncHintShortCircuit({
            key, account, session, guarded, privateMailbox: options.privateMailbox, previous, expected, signal, current,
          });
          observedHint = hintOutcome.observedHint;
          if (hintOutcome.shortCircuit) return hintOutcome.shortCircuit;
        }
        const prefs = await loadReceiptPreferences(guarded, account, {
          privateMailbox: options.privateMailbox,
        });
        const ownerHints = buildOwnerScanHints(previous, prefs);
        const idToken = options.privateMailbox ? "" : await getIdToken();
        if (!current()) throw new DOMException("Mail session changed.", "AbortError");
        const startedAt = resumable ? pending.started_at : Date.now();
        const priorPartial = resumable ? pending.prior_partial : previous?.coverage.partial ?? false;
        let cursor: string | null = resumable ? pending.cursor : null;
        let checkpoint = revisit ? null : previous?.sync?.checkpoint ?? null;
        let items: ReceiptListItem[] = [];
        const unavailable = new Set<string>();
        let response: GmailLiveReceiptScanResponse;
        let page = resumable ? pending.page % 50 + 1 : 1;
        let committed: RefreshResult | null = null;
        let recovered = false;
        let checked = 0;
        let committedPages = 0;
        let commitChain: Promise<void> = Promise.resolve();
        let commitError: unknown = null;
        const enqueueCommit = (
          pageResponse: GmailLiveReceiptScanResponse,
          pageUnavailable: readonly string[],
          complete: boolean,
          pendingState: NonNullable<ReceiptSnapshot["sync"]>["pending"],
          checkedSoFar: number,
          foundSoFar: number,
        ) => {
          const run = commitChain.then(async () => {
            if (commitError !== null) throw commitError;
            if (!current()) throw new DOMException("Mail session changed.", "AbortError");
            await serializeMailboxCommit(key, async () => {
              if (commitError !== null) throw commitError;
              if (!current()) throw new DOMException("Mail session changed.", "AbortError");
              const resolveCommitted = lastResolveCommitVersions.get(key);
              if (
                resolveCommitted &&
                resolveCommitted.generation === expected.generation &&
                resolveCommitted.revision > expected.revision
              ) {
                const latestDurable = await loadReceiptSnapshot(guarded, account);
                if (!current()) throw new DOMException("Mail session changed.", "AbortError");
                if (latestDurable && latestDurable.generation === expected.generation) {
                  previous = latestDurable.value;
                  expected = latestDurable;
                }
              }
              const snapshot = await mergeReceiptSnapshot(previous, pageResponse.items, account, pageResponse, pageUnavailable, complete, pendingState);
              const version = await writeReceiptSnapshot(guarded, snapshot, expected);
              if (!current()) throw new DOMException("Mail session changed.", "AbortError");
              // Every verified batch is recoverable, including after a deadline or
              // process exit. Only the final batch advances the completed checkpoint.
              publish(key, { snapshot, hydrated: true, progress: { phase: complete ? "saving" : "reading", checked: checkedSoFar, found: foundSoFar } });
              previous = snapshot; expected = version;
              committed = { snapshot, ...version, response: pageResponse, complete };
            });
          });
          commitChain = run.catch(error => {
            if (commitError === null) commitError = error;
          });
          return run;
        };
        publish(key, { progress: { phase: "reading", checked: 0, found: 0 } });
        try {
          for (;;) {
            if (commitError !== null) throw commitError;
            let retries = 0;
            for (;;) {
              try { response = await GmailReceiptsService.scanReceipts({ idToken, vaultOwnerToken: session.vaultOwnerToken,
                userId: session.userId, accountId: options.accountId, privateMailbox: options.privateMailbox, accountKey: account, page, cursor, checkpoint, incremental: true,
                ownerCategoryVocabulary: ownerHints.owner_category_vocabulary,
                ownerMerchantOverrides: ownerHints.owner_merchant_overrides,
                signal }); break; }
              catch (error) {
                const code = (error as { code?: string }).code;
                if (["GMAIL_RECEIPT_CHECKPOINT_EXPIRED", "GMAIL_RECEIPT_CURSOR_EXPIRED"].includes(code ?? "") && !recovered) {
                  await commitChain;
                  if (commitError !== null) throw commitError;
                  recovered = true; checkpoint = null; cursor = null; items = []; unavailable.clear(); page = 1; committedPages = 0; continue;
                }
                const retryable = (error as { retryable?: boolean }).retryable === true || code === "GMAIL_RECEIPT_SCAN_IN_PROGRESS";
                if (!retryable || ++retries > 2 || !current()) throw error;
                const retryDelayMs = code === "GMAIL_RECEIPT_SCAN_IN_PROGRESS" ? 2_000 * retries : 750;
                await new Promise<void>((resolve, reject) => {
                  const aborted = () => { clearTimeout(timer); reject(new DOMException("Mail update paused.", "AbortError")); };
                  const timer = setTimeout(() => { signal.removeEventListener("abort", aborted); resolve(); }, retryDelayMs);
                  signal.addEventListener("abort", aborted, { once: true });
                });
              }
            }
            if (!current()) throw new DOMException("Mail session changed.", "AbortError");
            const bySource = new Map(items.map(item => [item.event_id ?? item.source_id, item]));
            response.items.forEach(item => bySource.set(item.event_id ?? item.source_id, item));
            items = [...bySource.values()]; response.unavailable_events?.forEach(ref => unavailable.add(ref));
            checked += response.coverage.listed_count;
            const complete = !response.coverage.reached_limit && !response.has_more;
            const progress = response.has_more && response.next_cursor && page <= response.coverage.max_pages
              ? { cursor: response.next_cursor, page, started_at: startedAt, prior_partial: priorPartial } : null;
            options.onPage?.(items, page);
            const hasNextPage = Boolean(progress && !response.coverage.reached_limit);
            if (commitError !== null) throw commitError;
            const pageCommit = enqueueCommit(response, [...unavailable], complete, progress, checked, items.length);
            committedPages += 1;
            if (committedPages === 1 || !hasNextPage) {
              // Commit Page 1 immediately so the first screen and resumable
              // cursor are durable right away; pipeline Pages 2..N writes
              // concurrently with the next page's network fetch.
              publish(key, { progress: { phase: "saving", checked, found: items.length } });
              await pageCommit;
            } else {
              publish(key, { progress: { phase: "reading", checked, found: items.length } });
            }
            if (!hasNextPage) break;
            cursor = response.next_cursor ?? null; page += 1;
          }
          await commitChain;
          if (commitError !== null) throw commitError;
          const finalResult = committed as RefreshResult | null;
          if (finalResult?.complete && options.privateMailbox) {
            if (
              observedHint &&
              observedHint.watch_active === true &&
              observedHint.recovery_required === false &&
              observedHint.watch_scope === "all_mail" &&
              observedHint.latest_history_id
            ) {
              lastScannedHistoryIds.set(key, observedHint.latest_history_id);
            } else if (observedHint) {
              lastScannedHistoryIds.delete(key);
            }
          }
          return finalResult!;
        } catch (error) {
          // Wait for any already-enqueued prior page commit before propagating
          // a provider error so earlier verified pages remain durable on disk.
          if (current()) await commitChain;
          throw error;
        }
      };
      let result = await execute(Boolean(options.force));
      if (flight.queued && current()) { flight.trailing = true; flight.queued = false; result = await execute(true); }
      trackRouteRefreshCompleted({ routeId: "gmail", result: "success", resourceClass: "financial_resource", refreshTrigger: options.force ? "manual" : "focus", durationMs: performance.now() - began });
      return result;
    }, controller, OPERATION_MS).catch(error => {
      trackRouteRefreshCompleted({ routeId: "gmail", result: "error", resourceClass: "financial_resource", refreshTrigger: options.force ? "manual" : "focus", durationMs: performance.now() - began });
      if (flights.get(key) === flight) publish(key, { error: error instanceof DOMException && error.name === "AbortError" ? "Mail update paused. Your saved receipts are safe." : "Mail couldn’t update. Saved receipts were kept." });
      throw error;
    }).finally(() => {
      if (flights.get(key) === flight) { flights.delete(key); publish(key, { refreshing: false, progress: null }); }
    });
    flights.set(key, flight); return flight.promise;
  }

  /**
   * On-demand Tier-2 deep resolution for one receipt, deduped per `sourceId`,
   * fenced by vault/owner session and serialized revision-checked persistence.
   */
  static resolveReceipt(
    session: ReceiptStoreSession,
    account: string,
    sourceId: string,
    getIdToken: () => Promise<string>,
    options: {
      accountId?: string;
      privateMailbox?: PrivateReceiptMailbox;
      locator?: string | null;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<ResolveReceiptResult> {
    const trimmed = sourceId.trim();
    if (!trimmed) return Promise.reject(new Error("The selected Mail receipt is not available."));
    const key = identity(session.userId, account);
    const resolveKey = resolveIdentity(session.userId, account, trimmed);
    let existing = resolveFlights.get(resolveKey);
    if (
      existing &&
      (existing.controller.signal.aborted ||
        !isVaultSessionEpochCurrent(existing.epoch) ||
        !existing.isCurrent())
    ) {
      existing.controller.abort();
      resolveFlights.delete(resolveKey);
      publishResolving(key, trimmed, false);
      existing = undefined;
    }
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException("Receipt resolution cancelled.", "AbortError"));
    }
    const desiredBudgetMs = options.timeoutMs ?? RESOLVE_OPERATION_MS;
    const isManual = options.timeoutMs === undefined || desiredBudgetMs >= RESOLVE_OPERATION_MS;
    if (existing) {
      return attachCallerSignalToResolveFlight(existing, options.signal, desiredBudgetMs, true, isManual);
    }
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const armBudgetTimer = (ms: number, fromNow = false) => {
      if (timer) clearTimeout(timer);
      const remaining = fromNow ? Math.max(0, ms) : Math.max(0, startedAt + ms - Date.now());
      timer = setTimeout(() => {
        controller.abort(new DOMException("Receipt resolution timed out.", "TimeoutError"));
      }, remaining);
    };
    const flight: ResolveFlight = {
      promise: null as unknown as Promise<ResolveReceiptResult>,
      controller,
      epoch,
      isCurrent: () => session.isCurrent?.() ?? true,
      resourceKey: key,
      sourceId: trimmed,
      budgetMs: desiredBudgetMs,
      activeCallers: 1,
      manualCallers: isManual ? 1 : 0,
      extendBudget: (ms: number, fromNow = false) => {
        if (ms <= flight.budgetMs || controller.signal.aborted) return;
        flight.budgetMs = ms;
        armBudgetTimer(ms, fromNow);
      },
    };
    armBudgetTimer(desiredBudgetMs);
    publishResolving(key, trimmed, true);
    let onControllerAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      onControllerAbort = () => {
        const reason = controller.signal.reason;
        reject(
          reason instanceof Error || reason instanceof DOMException
            ? reason
            : new DOMException("Receipt resolution cancelled.", "AbortError"),
        );
      };
      if (controller.signal.aborted) onControllerAbort();
      else controller.signal.addEventListener("abort", onControllerAbort, { once: true });
    });
    flight.promise = Promise.race([
      Promise.resolve().then(() =>
        executeResolveFlight({
          key,
          account,
          trimmed,
          session,
          getIdToken,
          options,
          signal: controller.signal,
          current: () =>
            !controller.signal.aborted &&
            resolveFlights.get(resolveKey) === flight &&
            isVaultSessionEpochCurrent(epoch) &&
            (session.isCurrent?.() ?? true),
        }),
      ),
      abortPromise,
    ]).finally(() => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onControllerAbort) {
        controller.signal.removeEventListener("abort", onControllerAbort);
        onControllerAbort = null;
      }
      if (resolveFlights.get(resolveKey) === flight) {
        resolveFlights.delete(resolveKey);
        publishResolving(key, trimmed, false);
      }
    });
    resolveFlights.set(resolveKey, flight);
    return attachCallerSignalToResolveFlight(flight, options.signal, desiredBudgetMs, false, isManual);
  }
}
