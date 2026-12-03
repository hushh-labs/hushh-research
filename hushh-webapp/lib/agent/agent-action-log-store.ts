"use client";

/**
 * Owner-encrypted Agent One Action Log store with expandable run trees and true
 * chunked lazy loading.
 *
 * Security & privacy invariants (matching live-activity-journal.ts):
 * - Zero plaintext persistence: every chunk is encrypted under the active vaultKey
 *   via SecureResourceCacheService with the owner's durable generation fence.
 * - Zero raw user prompts, email bodies, file contents, URL query/fragments,
 *   counterpart emails, or bearer tokens: all text fields pass strict sanitization
 *   and length caps before entering RAM or encrypted storage.
 * - Vault-epoch & owner-scope fenced: lock, sign-out, owner switch, or durable reset
 *   immediately clears RAM and rejects stale async completions.
 * - True lazy pagination: on attach we only index chunk keys; encrypted chunks are
 *   decrypted on demand in 20-run pages as the owner scrolls Action logs.
 */

import {
  isProductActivityScopeCurrent,
  snapshotProductActivityScope,
  type ProductActivityScope,
} from "@/lib/observability/product-activity-scope";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type AgentActionIconKey =
  | "action"
  | "connectors"
  | "memory"
  | "consent"
  | "finance"
  | "wallet"
  | "location"
  | "profile"
  | "web";

export type AgentActionBrand =
  | "gmail"
  | "drive"
  | "calendar"
  | "contacts"
  | "plaid"
  | "stripe";

export type AgentActionStatus = "running" | "waiting" | "done" | "blocked" | "error";

export type AgentActionCategory =
  | "chat"
  | "browser"
  | "memory"
  | "consent"
  | "connector";

export type AgentActionSubstep = Readonly<{
  id: string;
  label: string;
  summary: string;
  toolBadge?: string;
  tag?: string;
  brand?: AgentActionBrand;
  icon: AgentActionIconKey;
  status: AgentActionStatus;
  durationMs?: number;
  atMs: number;
}>;

export type AgentActionRun = Readonly<{
  v: 1;
  id: string;
  streamId: string;
  seq: number;
  category: AgentActionCategory;
  title: string;
  subtitle?: string;
  brand?: AgentActionBrand;
  icon: AgentActionIconKey;
  status: AgentActionStatus;
  startedAtMs: number;
  updatedAtMs: number;
  durationMs?: number;
  substeps: readonly AgentActionSubstep[];
}>;

export type AgentActionSubstepInput = Readonly<{
  id: string;
  label: string;
  summary?: string;
  toolBadge?: string;
  tag?: string;
  brand?: AgentActionBrand;
  icon?: AgentActionIconKey;
  status: AgentActionStatus;
  durationMs?: number;
  atMs?: number;
}>;

export type AgentActionRunInput = Readonly<{
  id: string;
  /** Optional prior run id (e.g. client turn id before serverMessageId arrives) to consolidate atomically. */
  previousId?: string;
  category: AgentActionCategory;
  title: string;
  subtitle?: string;
  brand?: AgentActionBrand;
  icon?: AgentActionIconKey;
  status: AgentActionStatus;
  startedAtMs?: number;
  updatedAtMs?: number;
  durationMs?: number;
  substeps?: readonly AgentActionSubstepInput[];
}>;

export const ACTION_LOG_RESOURCE_PREFIX = "one_action_log.v1:" as const;
export const ACTION_LOG_CHUNK_SIZE = 20;
export const ACTION_LOG_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const ACTION_LOG_MAX_SUBSTEPS = 32;
export const ACTION_LOG_MAX_PERSISTED_RUNS = 1000;

const CHUNK_PREFIX = `${ACTION_LOG_RESOURCE_PREFIX}chunk:`;
const GENERATION_KEY = `${ACTION_LOG_RESOURCE_PREFIX}generation`;
const FLUSH_DELAY_MS = 1_500;
const CHUNK_KEY_PATTERN = /^([a-z0-9]{1,40}):(\d{1,7})$/;
const TOOL_BADGE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const VALID_BRANDS: ReadonlySet<AgentActionBrand> = new Set([
  "gmail",
  "drive",
  "calendar",
  "contacts",
  "plaid",
  "stripe",
]);
const VALID_ICONS: ReadonlySet<AgentActionIconKey> = new Set([
  "action",
  "connectors",
  "memory",
  "consent",
  "finance",
  "wallet",
  "location",
  "profile",
  "web",
]);
const VALID_STATUSES: ReadonlySet<AgentActionStatus> = new Set([
  "running",
  "waiting",
  "done",
  "blocked",
  "error",
]);
const VALID_CATEGORIES: ReadonlySet<AgentActionCategory> = new Set([
  "chat",
  "browser",
  "memory",
  "consent",
  "connector",
]);
const EMPTY_RUNS: readonly AgentActionRun[] = Object.freeze([]);

type StoredChunkPayload = {
  v: 1;
  streamId: string;
  index: number;
  runs: AgentActionRun[];
};

type ChunkRef = {
  key: string;
  streamId: string;
  index: number;
};

type Attachment = {
  readonly userId: string;
  readonly vaultKey: string;
  readonly scope: ProductActivityScope;
  epoch: number;
  readonly streamId: string;
  readonly runsById: Map<string, AgentActionRun>;
  readonly dirtyChunks: Set<number>;
  seq: number;
  generation: number | null;
  ready: Promise<boolean>;
  /** Unopened encrypted chunk keys from earlier sessions, sorted newest-first. */
  pendingChunkRefs: ChunkRef[];
  chunksIndexed: boolean;
  indexPromise: Promise<void> | null;
  /** Runs lazily hydrated from persisted encrypted chunks. */
  hydratedRuns: Map<string, AgentActionRun>;
  chain: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  removeLifecycle: () => void;
};

let attachment: Attachment | null = null;
const listeners = new Set<() => void>();
let version = 0;
let peekCache: { key: string; runs: readonly AgentActionRun[]; hasMore: boolean } | null = null;

function isCurrent(att: Attachment): boolean {
  return (
    attachment === att &&
    isProductActivityScopeCurrent(att.scope) &&
    isVaultSessionEpochCurrent(att.epoch)
  );
}

function notify(): void {
  version += 1;
  peekCache = null;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Listener errors never break action recording.
    }
  }
}

function newStreamId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function"
      ? Array.from(crypto.getRandomValues(new Uint32Array(2)), (v) => v.toString(36)).join("")
      : Math.random().toString(36).slice(2);
  // Zero-padded base36 timestamp prefix ensures lexicographic descending sort == newest first.
  const ts = Date.now().toString(36).padStart(10, "0");
  return `${ts}${random}`.slice(0, 32);
}

function chunkIndexOf(seq: number): number {
  return Math.floor(Math.max(0, seq - 1) / ACTION_LOG_CHUNK_SIZE);
}

function chunkKey(streamId: string, index: number): string {
  return `${CHUNK_PREFIX}${streamId}:${index}`;
}

function parseChunkKey(key: string): ChunkRef | null {
  if (!key.startsWith(CHUNK_PREFIX)) return null;
  const match = CHUNK_KEY_PATTERN.exec(key.slice(CHUNK_PREFIX.length));
  if (!match) return null;
  return { key, streamId: match[1]!, index: Number(match[2]) };
}

/** Strips raw secrets, email addresses, URL queries/fragments, and control chars. */
export function sanitizeActionLogText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    // Strip URL query strings and fragments while keeping origin/path safe.
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    // Redact email addresses.
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    // Redact bearer/HCT/JWT-like tokens.
    .replace(/\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|HCT:[A-Za-z0-9._~+/-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…` : cleaned;
}

function normalizeBrand(brand: unknown): AgentActionBrand | undefined {
  return typeof brand === "string" && VALID_BRANDS.has(brand as AgentActionBrand)
    ? (brand as AgentActionBrand)
    : undefined;
}

function normalizeIcon(icon: unknown): AgentActionIconKey {
  return typeof icon === "string" && VALID_ICONS.has(icon as AgentActionIconKey)
    ? (icon as AgentActionIconKey)
    : "action";
}

function normalizeStatus(status: unknown): AgentActionStatus {
  return typeof status === "string" && VALID_STATUSES.has(status as AgentActionStatus)
    ? (status as AgentActionStatus)
    : "done";
}

function normalizeCategory(category: unknown): AgentActionCategory {
  return typeof category === "string" && VALID_CATEGORIES.has(category as AgentActionCategory)
    ? (category as AgentActionCategory)
    : "chat";
}

function normalizeDuration(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.round(value), 3_600_000);
}

function normalizeSubstep(raw: unknown, fallbackAtMs: number): AgentActionSubstep | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const id = sanitizeActionLogText(candidate.id, 64);
  const label = sanitizeActionLogText(candidate.label, 48);
  const summary = sanitizeActionLogText(candidate.summary ?? candidate.label, 120);
  if (!id || !label) return null;
  const toolBadge =
    typeof candidate.toolBadge === "string" && TOOL_BADGE_PATTERN.test(candidate.toolBadge)
      ? candidate.toolBadge
      : undefined;
  const tag = sanitizeActionLogText(candidate.tag, 24) || undefined;
  const durationMs = normalizeDuration(candidate.durationMs);
  const atMs =
    typeof candidate.atMs === "number" && Number.isFinite(candidate.atMs) && candidate.atMs > 0
      ? candidate.atMs
      : fallbackAtMs;
  const brand = normalizeBrand(candidate.brand);
  return Object.freeze({
    id,
    label,
    summary: summary || label,
    ...(toolBadge ? { toolBadge } : {}),
    ...(tag ? { tag } : {}),
    ...(brand ? { brand } : {}),
    icon: normalizeIcon(candidate.icon),
    status: normalizeStatus(candidate.status),
    ...(durationMs !== undefined ? { durationMs } : {}),
    atMs,
  });
}

function normalizeStoredRun(raw: unknown): AgentActionRun | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.v !== 1) return null;
  const id = sanitizeActionLogText(candidate.id, 96);
  const streamId = typeof candidate.streamId === "string" ? candidate.streamId : "";
  const title = sanitizeActionLogText(candidate.title, 72);
  if (!id || !streamId || !title || !Number.isSafeInteger(candidate.seq)) return null;
  const startedAtMs =
    typeof candidate.startedAtMs === "number" && Number.isFinite(candidate.startedAtMs)
      ? candidate.startedAtMs
      : 0;
  const updatedAtMs =
    typeof candidate.updatedAtMs === "number" && Number.isFinite(candidate.updatedAtMs)
      ? candidate.updatedAtMs
      : startedAtMs;
  if (startedAtMs <= 0) return null;
  const subtitle = sanitizeActionLogText(candidate.subtitle, 80) || undefined;
  const brand = normalizeBrand(candidate.brand);
  const durationMs = normalizeDuration(candidate.durationMs);
  const rawSubsteps = Array.isArray(candidate.substeps) ? candidate.substeps : [];
  const substeps = rawSubsteps
    .slice(0, ACTION_LOG_MAX_SUBSTEPS)
    .map((step) => normalizeSubstep(step, updatedAtMs))
    .filter((step): step is AgentActionSubstep => Boolean(step));
  return Object.freeze({
    v: 1,
    id,
    streamId,
    seq: candidate.seq as number,
    category: normalizeCategory(candidate.category),
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(brand ? { brand } : {}),
    icon: normalizeIcon(candidate.icon),
    status: normalizeStatus(candidate.status),
    startedAtMs,
    updatedAtMs,
    ...(durationMs !== undefined ? { durationMs } : {}),
    substeps: Object.freeze(substeps),
  });
}

function clearRam(att: Attachment): void {
  if (att.timer) clearTimeout(att.timer);
  att.timer = null;
  att.runsById.clear();
  att.dirtyChunks.clear();
  att.hydratedRuns.clear();
  att.pendingChunkRefs = [];
  att.chunksIndexed = false;
  att.indexPromise = null;
}

function teardown(att: Attachment): void {
  if (attachment !== att) return;
  clearRam(att);
  att.removeLifecycle();
  attachment = null;
}

async function loadGeneration(att: Attachment): Promise<boolean> {
  try {
    const { generation } = await SecureDurableResourceService.version(att.userId, GENERATION_KEY);
    if (!isCurrent(att)) return false;
    att.generation = generation;
    return true;
  } catch {
    return false;
  }
}

async function persistDirtyChunks(att: Attachment): Promise<void> {
  if (!att.dirtyChunks.size || !(await att.ready) || !isCurrent(att) || att.generation === null) {
    return;
  }
  const indices = [...att.dirtyChunks].sort((a, b) => a - b);
  att.dirtyChunks.clear();
  const allOwnRuns = [...att.runsById.values()];
  try {
    for (const index of indices) {
      if (!isCurrent(att)) return;
      const runs = allOwnRuns
        .filter((run) => chunkIndexOf(run.seq) === index)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.seq - a.seq);
      if (!runs.length) continue;
      const payload: StoredChunkPayload = {
        v: 1,
        streamId: att.streamId,
        index,
        runs,
      };
      await SecureResourceCacheService.writeRequired({
        userId: att.userId,
        resourceKey: chunkKey(att.streamId, index),
        value: payload,
        ttlMs: ACTION_LOG_RETENTION_MS,
        vaultKey: att.vaultKey,
        ownerGeneration: att.generation,
      });
    }
  } catch {
    if (attachment === att) {
      for (const index of indices) att.dirtyChunks.add(index);
    }
  }
}

function flushNow(att: Attachment): Promise<void> {
  if (att.timer) clearTimeout(att.timer);
  att.timer = null;
  att.chain = att.chain.then(() => persistDirtyChunks(att)).catch(() => undefined);
  return att.chain;
}

function scheduleFlush(att: Attachment): void {
  if (att.timer) return;
  att.timer = setTimeout(() => {
    att.timer = null;
    void flushNow(att);
  }, FLUSH_DELAY_MS);
}

function listenForPageHide(att: Attachment): () => void {
  if (typeof window === "undefined") return () => undefined;
  const flush = () => {
    void flushNow(att);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") flush();
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.removeEventListener("pagehide", flush);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

/** Lazily indexes available encrypted chunk keys (no upfront decryption). */
async function ensureChunkIndex(att: Attachment): Promise<void> {
  if (att.chunksIndexed) return;
  if (att.indexPromise) return att.indexPromise;
  att.indexPromise = (async () => {
    if (!(await att.ready) || !isCurrent(att)) return;
    const keys = await SecureResourceCacheService.listResourceKeys(att.userId, CHUNK_PREFIX);
    if (!isCurrent(att)) return;
    const refs = keys
      .map(parseChunkKey)
      .filter((ref): ref is ChunkRef => Boolean(ref && ref.streamId !== att.streamId))
      .sort((a, b) => b.streamId.localeCompare(a.streamId) || b.index - a.index);
    att.pendingChunkRefs = refs;
    att.chunksIndexed = true;
    notify();
  })().finally(() => {
    att.indexPromise = null;
  });
  return att.indexPromise;
}

/** Attaches the owner-encrypted Action Log store while the vault is unlocked. */
export function attachAgentActionLogStore(params: {
  userId: string;
  vaultKey: string;
}): () => void {
  const scope = snapshotProductActivityScope();
  if (!scope || scope.owner.userId !== params.userId || !params.vaultKey) {
    return () => undefined;
  }
  if (attachment) teardown(attachment);
  const att: Attachment = {
    userId: params.userId,
    vaultKey: params.vaultKey,
    scope,
    epoch: snapshotVaultSessionEpoch(),
    streamId: newStreamId(),
    runsById: new Map(),
    dirtyChunks: new Set(),
    seq: 0,
    generation: null,
    ready: Promise.resolve(false),
    pendingChunkRefs: [],
    chunksIndexed: false,
    indexPromise: null,
    hydratedRuns: new Map(),
    chain: Promise.resolve(),
    timer: null,
    removeLifecycle: () => undefined,
  };
  attachment = att;
  att.ready = loadGeneration(att);
  att.removeLifecycle = listenForPageHide(att);
  notify();
  return () => {
    if (attachment !== att) return;
    teardown(att);
    notify();
  };
}

export function renewAgentActionLogSession(params: {
  userId: string;
  previousEpoch: number;
  vaultKey: string;
}): void {
  const att = attachment;
  if (
    !att ||
    att.userId !== params.userId ||
    att.vaultKey !== params.vaultKey ||
    att.epoch !== params.previousEpoch
  ) {
    return;
  }
  if (!isProductActivityScopeCurrent(att.scope)) return;
  att.epoch = snapshotVaultSessionEpoch();
}

export function clearAgentActionLog(userId?: string): void {
  if (attachment && (!userId || attachment.userId === userId)) {
    teardown(attachment);
    notify();
  }
}

export function subscribeAgentActionLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Records or updates a structured Agent One run + substeps into RAM and encrypted device storage. */
export function recordAgentActionRun(
  input: AgentActionRunInput,
  origin?: ProductActivityScope | null,
): boolean {
  try {
    const att = attachment;
    if (!att) return false;
    if (
      origin !== undefined &&
      (!origin || origin.owner.userId !== att.userId || !isProductActivityScopeCurrent(origin))
    ) {
      return false;
    }
    if (!isCurrent(att)) {
      teardown(att);
      notify();
      return false;
    }
    const id = sanitizeActionLogText(input.id, 96);
    const title = sanitizeActionLogText(input.title, 72);
    if (!id || !title) return false;
    const previousId = input.previousId ? sanitizeActionLogText(input.previousId, 96) : "";
    const now = Date.now();
    const priorByPrev =
      previousId && previousId !== id ? att.runsById.get(previousId) : undefined;
    const existing = att.runsById.get(id) ?? priorByPrev;
    if (priorByPrev) {
      att.runsById.delete(previousId);
      att.hydratedRuns.delete(previousId);
      att.dirtyChunks.add(chunkIndexOf(priorByPrev.seq));
    }
    const seq = existing ? existing.seq : ++att.seq;
    const startedAtMs =
      existing?.startedAtMs ??
      (typeof input.startedAtMs === "number" && Number.isFinite(input.startedAtMs) && input.startedAtMs > 0
        ? input.startedAtMs
        : now);
    const updatedAtMs =
      typeof input.updatedAtMs === "number" && Number.isFinite(input.updatedAtMs) && input.updatedAtMs > 0
        ? input.updatedAtMs
        : now;
    const incomingSubsteps = (input.substeps ?? [])
      .slice(0, ACTION_LOG_MAX_SUBSTEPS)
      .map((step) => normalizeSubstep(step, updatedAtMs))
      .filter((step): step is AgentActionSubstep => Boolean(step));
    const mergedSubsteps = incomingSubsteps.length > 0 ? incomingSubsteps : (existing?.substeps ?? []);
    const subtitle = sanitizeActionLogText(input.subtitle, 80) || undefined;
    const brand = normalizeBrand(input.brand ?? existing?.brand);
    const durationMs =
      normalizeDuration(input.durationMs) ??
      (input.status !== "running" && updatedAtMs >= startedAtMs
        ? normalizeDuration(updatedAtMs - startedAtMs)
        : existing?.durationMs);

    const nextRun: AgentActionRun = Object.freeze({
      v: 1,
      id,
      streamId: att.streamId,
      seq,
      category: normalizeCategory(input.category),
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(brand ? { brand } : {}),
      icon: normalizeIcon(input.icon ?? existing?.icon),
      status: normalizeStatus(input.status),
      startedAtMs,
      updatedAtMs,
      ...(durationMs !== undefined ? { durationMs } : {}),
      substeps: Object.freeze(mergedSubsteps),
    });

    att.runsById.set(id, nextRun);
    att.dirtyChunks.add(chunkIndexOf(seq));
    scheduleFlush(att);
    notify();
    return true;
  } catch {
    return false;
  }
}

/** Synchronously returns currently loaded Action Log runs (live session + hydrated encrypted pages). */
export function peekAgentActionRuns(userId: string): {
  runs: readonly AgentActionRun[];
  hasMoreEncryptedChunks: boolean;
} {
  const att = attachment;
  if (!att || att.userId !== userId || !isCurrent(att)) {
    return { runs: EMPTY_RUNS, hasMoreEncryptedChunks: false };
  }
  const cacheKey = `${userId}|${version}`;
  if (peekCache?.key === cacheKey) {
    return { runs: peekCache.runs, hasMoreEncryptedChunks: peekCache.hasMore };
  }
  const merged = new Map<string, AgentActionRun>();
  for (const [id, run] of att.hydratedRuns) merged.set(id, run);
  for (const [id, run] of att.runsById) merged.set(id, run);
  const sorted = [...merged.values()].sort(
    (a, b) => b.updatedAtMs - a.updatedAtMs || b.seq - a.seq,
  );
  const frozen = Object.freeze(sorted);
  const hasMore = !att.chunksIndexed || att.pendingChunkRefs.length > 0;
  peekCache = { key: cacheKey, runs: frozen, hasMore };
  return { runs: frozen, hasMoreEncryptedChunks: hasMore };
}

/**
 * Lazily decrypts the next encrypted page of historical Action Log runs on demand.
 * Reads only enough chunks to supply `pageSize` new runs; prunes expired chunks past 7d.
 */
export async function loadNextAgentActionLogPage(
  userId: string,
  pageSize: number = ACTION_LOG_CHUNK_SIZE,
): Promise<{ loadedCount: number; hasMore: boolean }> {
  const att = attachment;
  if (!att || att.userId !== userId || !isCurrent(att)) {
    return { loadedCount: 0, hasMore: false };
  }
  try {
    await ensureChunkIndex(att);
    if (!isCurrent(att)) return { loadedCount: 0, hasMore: false };
    const cutoff = Date.now() - ACTION_LOG_RETENTION_MS;
    let loaded = 0;
    while (
      loaded < pageSize &&
      att.pendingChunkRefs.length > 0 &&
      att.hydratedRuns.size < ACTION_LOG_MAX_PERSISTED_RUNS
    ) {
      const ref = att.pendingChunkRefs.shift()!;
      const value = await SecureResourceCacheService.read<unknown>({
        userId: att.userId,
        resourceKey: ref.key,
        vaultKey: att.vaultKey,
      });
      if (!isCurrent(att)) return { loadedCount: 0, hasMore: false };
      if (!value || typeof value !== "object") continue;
      const chunk = value as Record<string, unknown>;
      if (chunk.v !== 1 || !Array.isArray(chunk.runs)) continue;
      let validInChunk = 0;
      for (const rawRun of chunk.runs) {
        const normalized = normalizeStoredRun(rawRun);
        if (!normalized || normalized.updatedAtMs < cutoff) continue;
        validInChunk += 1;
        if (!att.hydratedRuns.has(normalized.id) && !att.runsById.has(normalized.id)) {
          att.hydratedRuns.set(normalized.id, normalized);
          loaded += 1;
        }
      }
      if (validInChunk === 0) {
        void SecureResourceCacheService.invalidateResource(att.userId, ref.key).catch(() => undefined);
      }
    }
    notify();
    const hasMore =
      att.pendingChunkRefs.length > 0 && att.hydratedRuns.size < ACTION_LOG_MAX_PERSISTED_RUNS;
    return { loadedCount: loaded, hasMore };
  } catch {
    return { loadedCount: 0, hasMore: false };
  }
}

/** Exposed strictly for unit tests to verify chunk writes deterministically. */
export async function flushAgentActionLogForTests(): Promise<void> {
  if (attachment) await flushNow(attachment);
}
