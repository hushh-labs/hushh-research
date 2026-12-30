"use client";

/**
 * Wires the zero-knowledge Plaid flow into the app.
 *
 * The person's Plaid access token and every record Plaid returns live in their
 * encrypted financial memory (founder decision 2026-09-23). The server only
 * relays Plaid calls through `/api/kai/plaid/vault` and keeps nothing. This
 * module:
 *
 * - connects a bank: vault link token -> Plaid Link -> exchange -> first
 *   snapshot, sealed into memory in one owner-confirmed write;
 * - refreshes on unlock: each sealed connection whose last refresh is older
 *   than the freshness window is re-read and saved under the
 *   `owner_connected_source_sync` receipt (never claimed as a review);
 * - disconnects: Plaid first, then the connection and its records;
 * - adapts memory into the server-shaped status the finance screens render.
 */

import type { PlaidAccountSummary, PlaidItemSummary, PlaidPortfolioStatusResponse } from "@/lib/finance/brokerage/portfolio-sources";
import { mergePlaidCallbackQuery } from "@/lib/finance/brokerage/plaid-redirect-uri";
import {
  clearPlaidOAuthResumeSession,
  type PlaidOAuthResumeSession,
} from "@/lib/finance/brokerage/plaid-oauth-session";
import {
  clearPendingSeal,
  readPendingSealTokens,
  recordPendingSeal,
  recoverPendingSeals,
} from "@/lib/finance/plaid-vault/pending-seal";
import {
  buildFinancialDomainSummary,
  getActiveStatementSnapshotId,
  getStoredActiveSource,
  setActivePlaidSource,
  setActiveStatementSnapshot,
} from "@/lib/finance/brokerage/financial-sources";
import { linkedAccountsViewIsStale } from "@/lib/finance/plaid-vault/linked-accounts";
import {
  applyConnectionLink,
  applySnapshot,
  recomputeDerived,
  removeConnection,
  toPortfolioData,
} from "@/lib/finance/plaid-vault/projection";
import type {
  ConnectionRecord,
  FinancialDomain,
  PlaidVaultSnapshot,
} from "@/lib/finance/plaid-vault/types";
import { isUnavailable } from "@/lib/finance/plaid-vault/types";
import {
  exchangeVaultPublicToken,
  fetchVaultSnapshot,
  removeVaultItem,
} from "@/lib/finance/plaid-vault/vault-client";
import { createVaultLink, openVaultPlaidLink, rememberVaultOAuthReturn, type VaultSurface } from "./vault-link-runtime";
export { createVaultLink, openVaultPlaidLink, rememberVaultOAuthReturn, isPlaidSandboxProofBuild,
  requirePlaidSandboxProofMarker, PLAID_SANDBOX_PROOF_PREFERENCE_KEY, type VaultSurface } from "./vault-link-runtime";
import { startJourneyTrace } from "@/lib/observability/journey-trace";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** A connection refreshed more recently than this is not re-read on unlock. */
export const VAULT_REFRESH_FRESHNESS_MS = 15 * 60 * 1000;
/** `/snapshot` pages transactions itself; the device follows `has_more` this many times. */
const MAX_SNAPSHOT_FOLLOW_UPS = 5;

type AnyRecord = Record<string, unknown>;

/**
 * Every vault write builds the complete financial domain from the latest
 * memory, so it replaces the domain. Without this the store's default merge
 * picks the first `entities` map it finds and silently drops everything else
 * (seen on the iPhone proof 2026-09-23: the write returned 200 and the sealed
 * connection, accounts and summary were gone).
 */
const VAULT_REPLACE_FINANCIAL = {
  merge_mode: "replace_domain",
  target_domain: "financial",
} as const;

export function vaultConnections(financial: AnyRecord | null | undefined): Record<string, ConnectionRecord> {
  const raw = (financial as FinancialDomain | null | undefined)?.connections_v1;
  return raw && typeof raw === "object" ? raw : {};
}

export function hasVaultConnections(financial: AnyRecord | null | undefined): boolean {
  return Object.keys(vaultConnections(financial)).length > 0;
}

/**
 * Read every transactions page for one connection. Each page is a delta on
 * the previous cursor, so the pages are applied in order by the caller.
 */
async function readSnapshotPages(params: {
  vaultOwnerToken: string;
  accessToken: string;
  cursor: string | null;
}): Promise<PlaidVaultSnapshot[]> {
  const pages: PlaidVaultSnapshot[] = [];
  let cursor = params.cursor;
  let restarted = false;
  for (let attempt = 0; attempt <= MAX_SNAPSHOT_FOLLOW_UPS; attempt += 1) {
    const snapshot = await fetchVaultSnapshot({
      vaultOwnerToken: params.vaultOwnerToken,
      accessToken: params.accessToken,
      transactionsCursor: cursor,
      ...(pages.length > 0 ? { transactionsContinuation: true } : {}),
    });
    if (snapshot.item?.error) return [snapshot];
    const transactions = snapshot.transactions;
    if (isUnavailable(transactions)) {
      if (transactions.unavailable === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION") {
        if (restarted) throw new Error("Plaid could not finish the transaction update.");
        restarted = true;
        pages.length = 0;
        cursor = params.cursor;
        continue;
      }
      if (pages.length === 0) return [snapshot];
      throw new Error("Plaid could not finish the transaction update.");
    }
    pages.push(snapshot);
    const hasMore = (transactions as { has_more?: boolean }).has_more === true;
    if (!hasMore) return pages;
    if (!transactions.next_cursor || transactions.next_cursor === cursor) {
      throw new Error("Plaid returned an incomplete transaction update.");
    }
    cursor = transactions.next_cursor;
  }
  throw new Error("Plaid returned an incomplete transaction update.");
}

function applyPages(
  financial: AnyRecord,
  itemId: string,
  pages: PlaidVaultSnapshot[],
  now: string,
): FinancialDomain {
  let next = financial as FinancialDomain;
  for (const page of pages) next = applySnapshot(next, itemId, page, now);
  return next;
}

/** The finance screens show the linked source once a bank is connected. */
/**
 * Keeps the readable portfolio in step with the vault on every vault save:
 * the retired `sources.plaid` copy is dropped, and when Plaid is the active
 * source `portfolio` and `analytics` are rebuilt from the sealed holdings
 * (analysis, disclosures and ticker lookups read them).
 */
function withVaultPortfolio(financial: FinancialDomain, now: string, activate = false): FinancialDomain {
  const sources = { ...((financial.sources as AnyRecord | undefined) ?? {}) };
  delete sources.plaid;
  const base = { ...financial, sources } as FinancialDomain;
  if (!activate && sources.active_source !== "plaid") return base;
  const active = setActivePlaidSource(base, now) as FinancialDomain | null;
  if (active) return active;
  if (activate) return { ...base, sources: { ...sources, active_source: "plaid" } } as FinancialDomain;
  // Plaid was active and no sealed holdings remain (the last bank was
  // disconnected): fall back to the saved statement, or to nothing.
  const snapshotId = getActiveStatementSnapshotId(base);
  const statement = snapshotId
    ? (setActiveStatementSnapshot(base, snapshotId, now) as FinancialDomain | null)
    : null;
  if (statement) return statement;
  const cleared = { ...base, sources: { ...sources, active_source: "statement" } } as FinancialDomain;
  delete (cleared as AnyRecord).portfolio;
  delete (cleared as AnyRecord).analytics;
  return cleared;
}

export type VaultConnectResult =
  | { status: "connected"; itemId: string; institutionName: string | null }
  | { status: "exited" }
  | { status: "blocked"; reason: string };

export type SealedVaultConnection = {
  itemId: string;
  institutionName: string | null;
  financial: FinancialDomain;
  status: PlaidPortfolioStatusResponse | null;
};

/**
 * Exchange a Plaid public token and seal the resulting connection, with its
 * first snapshot, into the person's financial memory in one owner-confirmed
 * write (the person tapped Connect). The token goes from Plaid through the
 * relay to this device and into the encrypted write; it is stored nowhere
 * else. If the write fails the connection is disconnected at Plaid, so no live
 * connection is left that nobody holds.
 */
export async function sealVaultPlaidConnection(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  publicToken: string;
  surface: VaultSurface;
}): Promise<SealedVaultConnection> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  const exchanged = await exchangeVaultPublicToken({ vaultOwnerToken, publicToken: params.publicToken });
  // From here until the save lands the token exists only in this process:
  // record it (encrypted) so a killed app cannot leave an orphaned Item.
  await recordPendingSeal({ userId, vaultKey, itemId: exchanged.item_id, accessToken: exchanged.access_token });
  const rollBack = async () => {
    const removed = await removeVaultItem({ vaultOwnerToken, accessToken: exchanged.access_token })
      .then(() => true)
      .catch(() => false);
    // A failed removal stays recorded so the next unlock retries it.
    if (removed) await clearPendingSeal({ userId, vaultKey, itemId: exchanged.item_id });
  };
  let pages: PlaidVaultSnapshot[];
  try {
    pages = await readSnapshotPages({ vaultOwnerToken, accessToken: exchanged.access_token, cursor: null });
  } catch (error) {
    await rollBack();
    throw error;
  }
  const now = new Date().toISOString();
  let saved: FinancialDomain | null = null;
  const save = () => PkmWriteCoordinator.saveMergedDomain({
    userId,
    domain: "financial",
    vaultKey,
    vaultOwnerToken,
    confirmation: {
      confirmedByUser: true,
      surface: params.surface,
      source: "plaid_vault_connect",
    },
    build: (context) => {
      const linked = applyConnectionLink(
        context.currentDomainData,
        {
          item_id: exchanged.item_id,
          access_token: exchanged.access_token,
          institution: exchanged.institution,
          products: exchanged.consented_products?.length
            ? exchanged.consented_products
            : exchanged.products,
        },
        now,
      );
      const domainData = withVaultPortfolio(applyPages(linked, exchanged.item_id, pages, now), now, true);
      saved = domainData;
      return {
        domainData,
        summary: buildFinancialDomainSummary(domainData),
        mergeDecision: VAULT_REPLACE_FINANCIAL,
      };
    },
  });
  let result: Awaited<ReturnType<typeof save>>;
  try {
    result = await save();
  } catch (error) {
    await rollBack();
    throw error;
  }
  if (!result.success || !saved) {
    await rollBack();
    throw new Error(result.message || "Could not save the bank connection.");
  }
  await clearPendingSeal({ userId, vaultKey, itemId: exchanged.item_id });
  const financial = saved as FinancialDomain;
  return {
    itemId: exchanged.item_id,
    institutionName: exchanged.institution?.name ?? null,
    financial,
    status: buildVaultPlaidStatus(financial, userId),
  };
}

/** Connect a bank end to end (link, open, seal). */
export async function connectVaultPlaid(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  originSurface?: "profile_nws" | "agentone_chat";
  successReturnPath?: string;
}): Promise<VaultConnectResult> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  if (!vaultKey || !vaultOwnerToken) {
    return { status: "blocked", reason: "Unlock your vault to connect a bank." };
  }
  const epoch = snapshotVaultSessionEpoch();
  const trace = params.originSurface ? startJourneyTrace(params.originSurface) : undefined;
  const link = await createVaultLink({ vaultOwnerToken, originSurface: params.originSurface });
  trace?.("link_ready");
  if (!isVaultSessionEpochCurrent(epoch)) return { status: "exited" };
  rememberVaultOAuthReturn({
    userId, link, successReturnPath: params.successReturnPath, originSurface: params.originSurface,
  });
  const publicToken = await openVaultPlaidLink(link.linkToken).finally(clearPlaidOAuthResumeSession);
  trace?.("link_return", { outcome: publicToken ? "authorized" : "exited" });
  if (!publicToken || !isVaultSessionEpochCurrent(epoch)) return { status: "exited" };
  const sealed = await sealVaultPlaidConnection({
    userId,
    vaultKey,
    vaultOwnerToken,
    publicToken,
    surface: link.platform,
  });
  trace?.("vault_commit", { outcome: "connected" });
  return { status: "connected", itemId: sealed.itemId, institutionName: sealed.institutionName };
}

export type VaultRelinkResult =
  | { status: "repaired"; refreshed: number }
  | { status: "exited" }
  | { status: "blocked"; reason: string };

/**
 * Repairs a sealed connection that needs the person to log in again (Plaid
 * update mode). The access token does not change, so nothing new is sealed;
 * a forced refresh then reads the Item and clears its "needs relink" state.
 */
export async function relinkVaultPlaid(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  itemId: string;
  originSurface?: "profile_nws" | "agentone_chat";
  additionalProduct?: "investments" | "liabilities";
  selectAccounts?: boolean;
}): Promise<VaultRelinkResult> {
  const { userId, vaultKey, vaultOwnerToken, itemId } = params;
  if (!vaultKey || !vaultOwnerToken) {
    return { status: "blocked", reason: "Unlock your vault to reconnect this bank." };
  }
  const epoch = snapshotVaultSessionEpoch();
  const financial = await loadFinancialForVault({ userId, vaultKey, vaultOwnerToken });
  const connection = vaultConnections(financial)[itemId];
  if (!connection?.access_token) {
    return { status: "blocked", reason: "That connection is no longer in your vault." };
  }
  const link = await createVaultLink({
    vaultOwnerToken,
    accessToken: connection.access_token,
    originSurface: params.originSurface,
    additionalProduct: params.additionalProduct,
    selectAccounts: params.selectAccounts,
  });
  if (!isVaultSessionEpochCurrent(epoch)) return { status: "exited" };
  rememberVaultOAuthReturn({ userId, link, relinkItemId: itemId, originSurface: params.originSurface });
  const publicToken = await openVaultPlaidLink(link.linkToken).finally(clearPlaidOAuthResumeSession);
  if (!publicToken || !isVaultSessionEpochCurrent(epoch)) return { status: "exited" };
  const outcome = await refreshVaultConnections({
    userId,
    vaultKey,
    vaultOwnerToken,
    financial,
    itemId,
    force: true,
  });
  if (!outcome.saved || outcome.refreshed === 0 || outcome.needsRelink.includes(itemId)) {
    return { status: "blocked", reason: "Could not refresh this connection. Try again." };
  }
  return { status: "repaired", refreshed: outcome.refreshed };
}

export type VaultOAuthReturnResult =
  | { kind: "connect"; result: VaultConnectResult }
  | { kind: "relink"; result: VaultRelinkResult };

/**
 * Finishes a web bank login on the redirect page: re-opens Link with the
 * link token remembered before the page left, then seals the new connection
 * (or refreshes the repaired one). The session is single use.
 */
export async function completeVaultOAuthReturn(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  session: PlaidOAuthResumeSession;
  currentUrl: string;
}): Promise<VaultOAuthReturnResult> {
  const { userId, vaultKey, vaultOwnerToken, session } = params;
  clearPlaidOAuthResumeSession();
  const blocked = (reason: string): VaultOAuthReturnResult =>
    session.relinkItemId
      ? { kind: "relink", result: { status: "blocked", reason } }
      : { kind: "connect", result: { status: "blocked", reason } };
  if (session.userId !== userId) return blocked("This bank login was started by a different account.");
  if (!vaultKey || !vaultOwnerToken) return blocked("Unlock your vault to finish connecting.");

  // Plaid matches this against the redirect URI the token was minted with,
  // with the OAuth parameters the bank appended.
  const epoch = snapshotVaultSessionEpoch();
  const trace = session.originSurface ? startJourneyTrace(session.originSurface) : undefined;
  const receivedRedirectUri = mergePlaidCallbackQuery(session.redirectUri, params.currentUrl);
  const publicToken = await openVaultPlaidLink(session.linkToken, { receivedRedirectUri });
  const authorized = isVaultSessionEpochCurrent(epoch) ? publicToken : null;
  trace?.("oauth_return", { outcome: authorized ? "authorized" : "exited" });

  if (session.relinkItemId) {
    if (!authorized) return { kind: "relink", result: { status: "exited" } };
    const financial = await loadFinancialForVault({ userId, vaultKey, vaultOwnerToken });
    if (!isVaultSessionEpochCurrent(epoch)) return { kind: "relink", result: { status: "exited" } };
    const outcome = await refreshVaultConnections({
      userId, vaultKey, vaultOwnerToken, financial, itemId: session.relinkItemId, force: true,
    });
    if (!outcome.saved || outcome.refreshed === 0 || outcome.needsRelink.includes(session.relinkItemId)) {
      return blocked("Could not refresh this connection. Try again.");
    }
    trace?.("vault_commit", { outcome: "repaired" });
    return { kind: "relink", result: { status: "repaired", refreshed: outcome.refreshed } };
  }
  if (!authorized) return { kind: "connect", result: { status: "exited" } };
  const sealed = await sealVaultPlaidConnection({
    userId,
    vaultKey,
    vaultOwnerToken,
    publicToken: authorized,
    surface: "web",
  });
  trace?.("vault_commit", { outcome: "connected" });
  return {
    kind: "connect",
    result: { status: "connected", itemId: sealed.itemId, institutionName: sealed.institutionName },
  };
}

export type VaultRefreshOutcome = {
  refreshed: number;
  needsRelink: string[];
  failed: number;
  saved: boolean;
};

/**
 * Whether a background (unlock) refresh should re-read this connection. One
 * that needs a new login cannot return anything until the person relinks it,
 * and a failed read never advances `last_refreshed_at`, so re-reading it would
 * fire the same failing request on every app load (seen on UAT 2026-09-27:
 * eight sealed Sandbox connections, eight 400s per load). Relink and the
 * person's own refresh pass `force` and still read it.
 */
function isDueForBackgroundRefresh(connection: ConnectionRecord, nowMs: number): boolean {
  return connection.status !== "needs_relink" && isStale(connection, nowMs);
}

function isStale(connection: ConnectionRecord, nowMs: number): boolean {
  if (!connection.last_refreshed_at) return true;
  const last = Date.parse(connection.last_refreshed_at);
  return !Number.isFinite(last) || nowMs - last >= VAULT_REFRESH_FRESHNESS_MS;
}

/**
 * Refresh sealed connections. Called on unlock and when the person asks.
 * Reads Plaid first (outside the write), then applies everything to the
 * latest memory inside one write so a concurrent save is never overwritten.
 */
type VaultRefreshParams = {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  financial: AnyRecord | null | undefined;
  surface?: VaultSurface;
  force?: boolean;
  itemId?: string;
};

// One background refresh per person and vault session at a time. Unlock warming and the Kai
// finance loader both ask for one; overlapping runs would read the same pages
// twice and save twice. A forced (person-initiated) refresh always runs.
const refreshInFlight = new Map<string, Promise<VaultRefreshOutcome>>();

export function refreshVaultConnections(params: VaultRefreshParams): Promise<VaultRefreshOutcome> {
  const vaultEpoch = snapshotVaultSessionEpoch();
  if (params.force === true) return runVaultRefresh(params, vaultEpoch);
  const key = `${params.userId}:${vaultEpoch}`;
  const existing = refreshInFlight.get(key);
  if (existing) return existing;
  const run = runVaultRefresh(params, vaultEpoch).finally(() => {
    if (refreshInFlight.get(key) === run) refreshInFlight.delete(key);
  });
  refreshInFlight.set(key, run);
  return run;
}

const MAX_PARALLEL_VAULT_REFRESHES = 4;

type SnapshotReadEntry = { itemId: string; connection: ConnectionRecord; pages: PlaidVaultSnapshot[] };

async function runVaultRefresh(params: VaultRefreshParams, vaultEpoch: number): Promise<VaultRefreshOutcome> {
  const outcome: VaultRefreshOutcome = { refreshed: 0, needsRelink: [], failed: 0, saved: false };
  const { userId, vaultKey, vaultOwnerToken } = params;
  if (!vaultKey || !vaultOwnerToken || !isVaultSessionEpochCurrent(vaultEpoch)) return outcome;
  const nowMs = Date.now();
  const due = Object.entries(vaultConnections(params.financial)).filter(
    ([itemId, connection]) => (!params.itemId || params.itemId === itemId) &&
      (params.force === true || isDueForBackgroundRefresh(connection, nowMs)),
  );
  // Memory saved before the readable `linked_accounts` view existed gets it
  // here, where the key is: one recompute-only write, no Plaid call. Without
  // this a person whose every connection needs a relink (UAT 2026-09-27) would
  // never be saved again, and their banks would stay unreadable in Memory.
  const viewStale = linkedAccountsViewIsStale(params.financial);
  if (due.length === 0 && !viewStale) return outcome;

  const slots: Array<SnapshotReadEntry | null> = Array.from({ length: due.length }, () => null);
  let nextIndex = 0;
  const workerCount = Math.min(MAX_PARALLEL_VAULT_REFRESHES, due.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < due.length) {
        const index = nextIndex;
        nextIndex += 1;
        if (!isVaultSessionEpochCurrent(vaultEpoch)) return;
        const [itemId, connection] = due[index]!;
        try {
          const pages = await readSnapshotPages({
            vaultOwnerToken,
            accessToken: connection.access_token,
            cursor: connection.transactions_cursor,
          });
          if (!isVaultSessionEpochCurrent(vaultEpoch)) return;
          slots[index] = { itemId, connection, pages };
          if (pages.some((page) => page.item?.error)) outcome.needsRelink.push(itemId);
        } catch {
          outcome.failed += 1;
        }
      }
    }),
  );
  if (!isVaultSessionEpochCurrent(vaultEpoch)) return outcome;
  const read = slots.filter((entry): entry is SnapshotReadEntry => entry !== null);
  // A person's own refresh that read nothing must still report failure; the
  // next unlock adds the view.
  const viewOnly = read.length === 0;
  if (viewOnly && (!viewStale || params.force === true)) return outcome;

  const now = new Date().toISOString();
  let applied = 0;
  const result = await PkmWriteCoordinator.saveMergedDomain({
    userId,
    domain: "financial",
    vaultKey,
    vaultOwnerToken,
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(vaultEpoch)) {
        throw new DOMException("The vault session changed.", "AbortError");
      }
    },
    confirmation: {
      authorizationMode: "owner_connected_source_sync",
      surface: params.surface ?? "web",
      source: viewOnly ? "plaid_vault_view_upgrade" : "plaid_vault_refresh",
      connectedSourceProvider: "plaid",
    },
    build: (context) => {
      let domainData = context.currentDomainData as FinancialDomain;
      applied = 0;
      for (const { itemId, connection, pages } of read) {
        const current = vaultConnections(domainData)[itemId];
        if (!current || current.access_token !== connection.access_token ||
            current.transactions_cursor !== connection.transactions_cursor ||
            current.last_refreshed_at !== connection.last_refreshed_at) continue;
        domainData = applyPages(domainData, itemId, pages, now);
        applied += 1;
      }
      if (applied === 0 && !linkedAccountsViewIsStale(domainData)) {
        return { unchanged: true, domainData, summary: {} };
      }
      // The view-only write changes nothing an ordinary refresh would not,
      // and less: it leaves the portfolio and source copies untouched.
      domainData = viewOnly
        ? recomputeDerived(domainData, now)
        : withVaultPortfolio(recomputeDerived(domainData, now), now);
      return {
        domainData,
        summary: buildFinancialDomainSummary(domainData),
        mergeDecision: VAULT_REPLACE_FINANCIAL,
      };
    },
  });
  outcome.refreshed = result.success ? applied : 0;
  outcome.saved = result.success && !result.idempotentReplay;
  return outcome;
}

/**
 * Disconnect a bank the person chose to remove: tell Plaid first, then drop
 * the connection and every record it produced, and recompute the facts.
 */
export async function disconnectVaultPlaid(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  itemId: string;
  financial: AnyRecord | null | undefined;
  surface?: VaultSurface;
}): Promise<boolean> {
  const { userId, vaultKey, vaultOwnerToken, itemId } = params;
  if (!vaultKey || !vaultOwnerToken) return false;
  const connection = vaultConnections(params.financial)[itemId];
  if (connection) {
    await removeVaultItem({ vaultOwnerToken, accessToken: connection.access_token });
  }
  const now = new Date().toISOString();
  const result = await PkmWriteCoordinator.saveMergedDomain({
    userId,
    domain: "financial",
    vaultKey,
    vaultOwnerToken,
    confirmation: {
      confirmedByUser: true,
      surface: params.surface ?? "web",
      source: "plaid_vault_disconnect",
    },
    build: (context) => {
      const domainData = withVaultPortfolio(removeConnection(context.currentDomainData, itemId, now), now);
      return {
        domainData,
        summary: buildFinancialDomainSummary(domainData),
        mergeDecision: VAULT_REPLACE_FINANCIAL,
      };
    },
  });
  return result.success;
}

/**
 * The server-shaped status the finance screens already render, built from
 * memory. No token, cursor or raw transaction leaves this function.
 */
export function buildVaultPlaidStatus(
  financial: AnyRecord | null | undefined,
  userId: string,
): PlaidPortfolioStatusResponse | null {
  const connections = vaultConnections(financial);
  const itemIds = Object.keys(connections);
  if (itemIds.length === 0) return null;
  const memory = financial as FinancialDomain;
  const accounts = Object.values(memory.accounts_v1 ?? {});
  const portfolio = toPortfolioData(memory);
  const lastRefreshed = itemIds
    .map((id) => connections[id]?.last_refreshed_at)
    .filter((value): value is string => Boolean(value))
    .sort()
    .pop() ?? null;

  const items: PlaidItemSummary[] = itemIds.map((itemId) => {
    const connection = connections[itemId]!;
    const itemAccounts: PlaidAccountSummary[] = accounts
      .filter((account) => account.item_id === itemId)
      .map((account) => ({
        account_id: account.account_id,
        persistent_account_id: account.persistent_account_id,
        name: account.name,
        mask: account.mask,
        type: account.type,
        subtype: account.subtype,
        balances: {
          available: account.balances?.available ?? null,
          current: account.balances?.current ?? null,
          iso_currency_code: account.balances?.iso_currency_code ?? null,
          limit: account.balances?.limit ?? null,
        },
        institution_id: connection.institution_id,
        institution_name: connection.institution_name,
        item_id: itemId,
      }));
    return {
      item_id: itemId,
      institution_id: connection.institution_id,
      institution_name: connection.institution_name,
      status: connection.status === "needs_relink" ? "needs_relink" : "active",
      sync_status: connection.status === "needs_relink" ? "action_required" : "idle",
      last_synced_at: connection.last_refreshed_at,
      accounts: itemAccounts,
    };
  });

  return {
    configured: true,
    custody: "vault",
    user_id: userId,
    source_preference: getStoredActiveSource(financial) ?? "plaid",
    items,
    aggregate: {
      item_count: items.length,
      account_count: accounts.length,
      holdings_count: portfolio?.holdings?.length ?? 0,
      institution_names: [
        ...new Set(items.map((item) => item.institution_name).filter((name): name is string => Boolean(name))),
      ],
      last_synced_at: lastRefreshed,
      sync_status: items.some((item) => item.status === "needs_relink") ? "action_required" : "idle",
      portfolio_data: portfolio,
    },
  };
}

/** The person's current financial memory, read for a vault operation. */
export async function loadFinancialForVault(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
}): Promise<AnyRecord | null> {
  if (!params.vaultKey || !params.vaultOwnerToken) return null;
  const prepared = await PkmDomainResourceService.prepareDomainWriteContext({
    userId: params.userId,
    domain: "financial",
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
  });
  return (prepared.domainData as AnyRecord | null) ?? null;
}

/**
 * Before the account (and with it the vault) is erased: remove every sealed
 * connection at Plaid, and any link that never reached the vault. Nothing is
 * written back, because the memory is about to be deleted. Once the vault is
 * gone nobody holds these tokens, so an Item left live here stays live.
 */
export async function revokeAllVaultPlaidAtPlaid(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  isCurrent?: () => boolean;
}): Promise<{ revoked: number; failed: number }> {
  const assertCurrent = () => {
    if (params.isCurrent?.() === false) throw new Error("Account deletion cancelled before submission.");
  };
  assertCurrent();
  // A failed read throws and stops the erasure; null means no finance record.
  const financial = await loadFinancialForVault(params);
  assertCurrent();
  const connections = vaultConnections(financial);
  let revoked = 0;
  let failed = 0;
  for (const connection of Object.values(connections)) {
    assertCurrent();
    if (!connection?.access_token) continue;
    try {
      await removeVaultItem({ vaultOwnerToken: params.vaultOwnerToken, accessToken: connection.access_token });
      revoked += 1;
    } catch {
      failed += 1;
    }
  }
  assertCurrent();
  const pending = await recoverPendingSeals({
    ...params,
    sealedItemIds: new Set(Object.keys(connections)),
    persist: false,
  });
  return { revoked: revoked + pending.disconnected, failed: failed + pending.failed };
}

/**
 * Every bank token the vault holds, for a reset to disconnect after it commits.
 * `listed` is true only when all of them were read. An empty list without it
 * means "could not look", never "no banks".
 */
export async function readVaultPlaidTokens(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
}): Promise<{ tokens: string[]; listed: boolean }> {
  const [sealed, pending] = await Promise.allSettled([
    loadFinancialForVault(params).then((financial) =>
      Object.values(vaultConnections(financial)).map((connection) => connection?.access_token),
    ),
    readPendingSealTokens(params.userId, params.vaultKey),
  ]);
  const found: unknown[] = [
    ...(sealed.status === "fulfilled" ? sealed.value : []),
    ...(pending.status === "fulfilled" ? pending.value : []),
  ];
  const usable = found.filter((token): token is string => typeof token === "string" && token !== "");
  return {
    tokens: [...new Set(usable)],
    listed:
      sealed.status === "fulfilled" &&
      pending.status === "fulfilled" &&
      usable.length === found.length,
  };
}

/** Disconnect every sealed connection (the person deleted their Plaid data). */
export async function disconnectAllVaultPlaid(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  surface?: VaultSurface;
}): Promise<{ disconnected: number; failed: number }> {
  const financial = await loadFinancialForVault(params);
  let disconnected = 0;
  let failed = 0;
  for (const itemId of Object.keys(vaultConnections(financial))) {
    try {
      const ok = await disconnectVaultPlaid({ ...params, itemId, financial });
      if (ok) disconnected += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { disconnected, failed };
}
