"use client";

import { trackCacheResourceResolved, trackRouteReadinessCompleted, trackRouteRefreshCompleted } from "@/lib/observability/client";
import { loadReceiptSnapshot, receiptStoreVersion, writeReceiptSnapshot, type ReceiptStoreSession } from "@/lib/mail/receipt-store";
import { buildOwnerScanHints, loadReceiptPreferences } from "@/lib/mail/receipt-preferences";
import { applyResolvedReceiptToSnapshot, mergeReceiptSnapshot } from "@/lib/mail/receipt-continuity";
import type { ReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { DurableResourceError } from "./durable-resource-error";
import { subscribeDurableOwnerReset, type DurableVersion } from "./secure-durable-resource-service";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { GmailReceiptsService, type PrivateReceiptMailbox, type GmailLiveReceiptScanResponse, type ReceiptListItem, type ReceiptResolveResponse } from "./gmail-receipts-service";
import { MailReceiptHistoryService } from "./mail-receipt-history-service";

import { withReceiptBudget } from "@/lib/mail/receipt-operation";

const FRESH_MS = 5 * 60_000;
const OPERATION_MS = 120_000;
const RESOLVE_OPERATION_MS = 60_000;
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
const resources = new Map<string, Resource>();
const restores = new Map<string, Promise<ReceiptSnapshot | null>>();
const restoreControllers = new Map<string, AbortController>();
const restoreEpochs = new Map<string, ReturnType<typeof snapshotVaultSessionEpoch>>();
const flights = new Map<string, { promise: Promise<RefreshResult>; controller: AbortController; queued: boolean; trailing: boolean; epoch: ReturnType<typeof snapshotVaultSessionEpoch>; isCurrent: () => boolean }>();
const resolveFlights = new Map<string, { promise: Promise<ResolveReceiptResult>; controller: AbortController; epoch: ReturnType<typeof snapshotVaultSessionEpoch>; isCurrent: () => boolean; resourceKey: string; sourceId: string }>();
const resolveCommitQueues = new Map<string, Promise<void>>();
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
async function trySyncHintShortCircuit(params: {
  key: string;
  session: ReceiptStoreSession;
  guarded: ReceiptStoreSession;
  privateMailbox: PrivateReceiptMailbox;
  previous: ReceiptSnapshot;
  expected: DurableVersion;
  signal: AbortSignal;
  current: () => boolean;
}): Promise<RefreshResult | null> {
  const hint = await GmailReceiptsService.getReceiptSyncHint({
    privateMailbox: params.privateMailbox,
    userId: params.session.userId,
    signal: params.signal,
  });
  if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
  if (!hint || hint.pending_count > 0 || hint.recovery_required) return null;
  const updated: ReceiptSnapshot = { ...params.previous, freshness: new Date().toISOString() };
  let version = params.expected;
  if (params.previous.schema === "mail_receipt_snapshot.v3") {
    version = await writeReceiptSnapshot(params.guarded, updated, params.expected);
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
function serializeResolveCommit<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = resolveCommitQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  const settled = next.then(() => undefined, () => undefined);
  resolveCommitQueues.set(key, settled);
  void settled.finally(() => {
    if (resolveCommitQueues.get(key) === settled) resolveCommitQueues.delete(key);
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
  return serializeResolveCommit(params.key, async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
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
      try {
        await writeReceiptSnapshot(params.guarded, updated, durable ?? absentExpected);
      } catch (error) {
        if (attempt === 0 && error instanceof DurableResourceError && error.code === "stale_version") {
          continue;
        }
        throw error;
      }
      if (!params.current()) throw new DOMException("Mail session changed.", "AbortError");
      publish(params.key, { snapshot: updated, hydrated: true });
      return updated;
    }
    return null;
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
    for (const key of new Set([...resources.keys(), ...restores.keys(), ...flights.keys()])) {
      if (JSON.parse(key)[0] !== owner) continue;
      flights.get(key)?.controller.abort(); restoreControllers.get(key)?.abort(); restoreControllers.delete(key); flights.delete(key); restores.delete(key); restoreEpochs.delete(key); resources.delete(key);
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
    const existing = restores.get(key);
    if (existing && isVaultSessionEpochCurrent(restoreEpochs.get(key)!)) return existing;
    restoreControllers.get(key)?.abort(); restoreControllers.delete(key); restores.delete(key); restoreEpochs.delete(key);
    const began = performance.now();
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    let request: Promise<ReceiptSnapshot | null>;
    request = withReceiptBudget(async signal => {
      const isCurrent = () => !signal.aborted && restores.get(key) === request && isVaultSessionEpochCurrent(epoch) && (session.isCurrent?.() ?? true);
      const saved = await loadReceiptSnapshot({ ...session, isCurrent }, account);
      if (!isCurrent()) throw new DOMException("Mail session changed.", "AbortError");
      publish(key, { snapshot: saved?.value ?? null, hydrated: true, error: null });
      resolved("secure_device", saved?.value ?? null, began);
      return saved?.value ?? null;
    }, controller, RESTORE_MS).catch(error => {
      if (restores.get(key) === request && isVaultSessionEpochCurrent(epoch)) publish(key, { error: "Saved receipts couldn’t be opened. Try again." });
      throw error;
    }).finally(() => { if (restores.get(key) === request) { restores.delete(key); restoreEpochs.delete(key); restoreControllers.delete(key); } });
    restores.set(key, request); restoreEpochs.set(key, epoch); restoreControllers.set(key, controller); return request;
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
        const pending = previous?.sync?.pending;
        const resumable = pending && Date.now() - pending.started_at >= 0 && Date.now() - pending.started_at < 100 * 60_000;
        if (options.privateMailbox && !forceRun && previous && previous.sync?.checkpoint && !resumable) {
          const noOp = await trySyncHintShortCircuit({
            key, session, guarded, privateMailbox: options.privateMailbox, previous, expected, signal, current,
          });
          if (noOp) return noOp;
        }
        const prefs = await loadReceiptPreferences(guarded, account, {
          privateMailbox: options.privateMailbox,
        });
        const ownerHints = buildOwnerScanHints(previous, prefs);
        const idToken = await getIdToken();
        if (!current()) throw new DOMException("Mail session changed.", "AbortError");
        const startedAt = resumable ? pending.started_at : Date.now();
        const priorPartial = resumable ? pending.prior_partial : previous?.coverage.partial ?? false;
        let cursor: string | null = resumable ? pending.cursor : null;
        let checkpoint = previous?.sync?.checkpoint ?? null;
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
            if (!current()) throw new DOMException("Mail session changed.", "AbortError");
            const snapshot = await mergeReceiptSnapshot(previous, pageResponse.items, account, pageResponse, pageUnavailable, complete, pendingState);
            const version = await writeReceiptSnapshot(guarded, snapshot, expected);
            if (!current()) throw new DOMException("Mail session changed.", "AbortError");
            // Every verified batch is recoverable, including after a deadline or
            // process exit. Only the final batch advances the completed checkpoint.
            publish(key, { snapshot, hydrated: true, progress: { phase: complete ? "saving" : "reading", checked: checkedSoFar, found: foundSoFar } });
            previous = snapshot; expected = version;
            committed = { snapshot, ...version, response: pageResponse, complete };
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
          return committed!;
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
    if (existing && (!isVaultSessionEpochCurrent(existing.epoch) || !existing.isCurrent())) {
      existing.controller.abort();
      resolveFlights.delete(resolveKey);
      publishResolving(key, trimmed, false);
      existing = undefined;
    }
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException("Receipt resolution cancelled.", "AbortError"));
    }
    if (existing) return existing.promise;
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const flight = {
      promise: null as unknown as Promise<ResolveReceiptResult>,
      controller,
      epoch,
      isCurrent: () => session.isCurrent?.() ?? true,
      resourceKey: key,
      sourceId: trimmed,
    };
    publishResolving(key, trimmed, true);
    flight.promise = withReceiptBudget(
      signal =>
        executeResolveFlight({
          key,
          account,
          trimmed,
          session,
          getIdToken,
          options,
          signal,
          current: () =>
            !signal.aborted &&
            resolveFlights.get(resolveKey) === flight &&
            isVaultSessionEpochCurrent(epoch) &&
            (session.isCurrent?.() ?? true),
        }),
      controller,
      options.timeoutMs ?? RESOLVE_OPERATION_MS,
    ).finally(() => {
      options.signal?.removeEventListener("abort", onExternalAbort);
      if (resolveFlights.get(resolveKey) === flight) {
        resolveFlights.delete(resolveKey);
        publishResolving(key, trimmed, false);
      }
    });
    resolveFlights.set(resolveKey, flight);
    return flight.promise;
  }
}
