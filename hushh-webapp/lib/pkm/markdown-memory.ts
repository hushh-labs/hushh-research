"use client";

import type { AgentPkmContext, AgentPkmPreviewCard } from "@/lib/agent/agent-pkm-memory";
import type { PkmReconciliationCandidate } from "@/lib/agent/agent-pkm-context-store";
import { pkmPlanIdForIdempotencyScope, type PkmWriteAuthorization } from "@/lib/personal-knowledge-model/mutation-plan";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { SECRET_PLACEHOLDER } from "@/lib/pkm/secret-patterns";
import { maskSecretSpans, omitCredentialsFromMemory } from "@/lib/pkm/secret-span-guard";
import { addsInvalidMemoryDate, INVALID_MEMORY_DATE } from "@/lib/pkm/memory-date";
import { emptySoulDocument, insertSoulFacts, isSoulFact, normalizeSoulDocument, soulFactText, type SoulFact, type SoulSection } from "@/lib/pkm/soul-document";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";
import { RecoveryCheckpointUnreadableError } from "@/lib/services/recovery-checkpoint-error";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import { assertLightweightReceiptFacts, assertReceiptMemoryBudget } from "@/lib/mail/receipt-lightweight-memory";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

import { readLabelledSoulFacts, rewriteOwnerLabels, setLabelledSoulFact, soulFactKey } from "@/lib/pkm/soul-labelled-facts";
import type { PwmClaim } from "@/lib/services/world-model-decision-service";
import { emptyMemoryV2, hasStylePageV2, isMemoryV2Blank, isMemoryV2Markdown, MEMORY_V2_FEED_PAGE, MEMORY_V2_SCHEMA, onlyAddsTo, parseMemoryV2, pushMemoryV2Revision, readMemoryV2Revisions, repairMemoryV2, serializeMemoryV2, stampMemoryV2, withStylePageV2, type MemoryV2Revision } from "@/lib/pkm/memory-v2";
import { MEMORY_V2_SLOT } from "@/lib/pkm/memory-slot";
import { filterMarkdownAgainstTombstones, MEMORY_SENSITIVITY_SLOT, MEMORY_V3_SLOT, memoryProvenance, readMemorySensitivity, readMemoryV3, reconcileMemorySensitivityWithIds, reconcileMemoryV3WithScrub, scrubRevisionsAgainstTombstones, uploadsCitedBy, type MemoryPageSensitivity, type MemoryProvenance, type MemoryV3SourceKind } from "@/lib/pkm/memory-v3";
import { noteStoredMemoryV2, resolveMemoryFormat } from "@/lib/pkm/memory-format";

export const MARKDOWN_MEMORY_DOMAIN = "one_memory";
export const MARKDOWN_MEMORY_SCHEMA = "one.memory.md.v1";
export const MAX_MARKDOWN_MEMORY_CHARS = 96_000;

/** Private consolidation progress; never rendered or supplied as personal memory. */
export type ChatMemoryCheckpoint = {
  version: 1;
  editGeneration: number;
  conversations: Record<string, string[]>;
  requests: string[];
};

function readChatCheckpoint(value: unknown): ChatMemoryCheckpoint {
  if (value === undefined || value === null) return { version: 1, editGeneration: 0, conversations: {}, requests: [] };
  const entry = record(value);
  if (entry.version !== 1 || !Number.isSafeInteger(entry.editGeneration) || Number(entry.editGeneration) < 0 ||
    !entry.conversations || typeof entry.conversations !== "object" || Array.isArray(entry.conversations) ||
    Object.values(entry.conversations).some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== "string")) ||
    !Array.isArray(entry.requests) || entry.requests.some(id => typeof id !== "string"))
    throw new Error("Memory consolidation checkpoint is invalid.");
  return { version: 1, editGeneration: Number(entry.editGeneration),
    conversations: entry.conversations as Record<string, string[]>, requests: entry.requests as string[] };
}

type CachedMarkdownMemory = {
  userId: string;
  vaultEpoch: number;
  markdown: string;
  identityMarkdown?: string;
  soulMarkdown?: string;
  styleMarkdown?: string;
  updatedAt: string | null;
  dataVersion?: number;
  persisted: boolean;
  /** V1 consolidated documents retain authored headings and full model context. */
  verbatimMarkdown?: boolean;
  syncStatus?: "synced" | "saving" | "retryable";
  /** Private control metadata; never part of Soul.md or model context. */
  kycIntakeCompletedAt?: string | null;
  /** Ownership of generated bullets, kept outside the document and prompts. */
  sourceSummaries?: SourceSummaries;
  /** Owner deletions must not resurrect an older structured identity value. */
  deletedFactLabels?: string[];
  chatMemoryCheckpoint?: ChatMemoryCheckpoint;
  /** Owner decisions on research statements; private, never model context. */
  pwmClaims?: PwmClaims;
  /** Paired sensitivity snapshot captured alongside this markdown document. */
  pageSensitivity?: Record<string, MemoryPageSensitivity>;
  /** Paired provenance snapshot captured alongside this markdown document. */
  provenance?: MemoryProvenance;
};

type PwmClaims = Record<string, PwmClaim>;
const PWM_DECISIONS = new Set(["accepted", "edited", "rejected", "removed"]);
// Keep every No from a full 269-point draft, plus room for later refreshes.

function readPwmClaims(value: unknown): PwmClaims {
  return Object.fromEntries(Object.entries(record(value)).filter(([key, raw]) => {
    const claim = record(raw);
    return /^[a-f0-9]{64}$/.test(key) && claim.key === key && PWM_DECISIONS.has(String(claim.decision)) &&
      typeof claim.text === "string" && Boolean(claim.text) && typeof claim.topic === "string" &&
      typeof claim.decided_at === "string" && Number.isFinite(Date.parse(claim.decided_at)) && claim.basis === "owner_declaration";
  })) as PwmClaims;
}

function samePwmClaim(a: PwmClaim | undefined, b: PwmClaim | undefined): boolean {
  return a === b || (!!a && !!b && a.decision === b.decision && a.text === b.text && a.decided_at === b.decided_at);
}

type SourceSummaries = Record<string, { observedAt: string; facts: string[] }>;
type ReceiptSnapshotFence = { resourceKey: string; revision: number };
class ReceiptWriteInvalidatedError extends Error {}
type MemoryCheckpoint = { version: number; userId: string; facts: SoulFact[]; confirmation: PkmWriteAuthorization; completeKycIntake?: boolean; replaceSource?: ReplaceSource; stagingOrder?: number; receiptGeneration?: number; receiptSnapshotFence?: ReceiptSnapshotFence };
type ReplaceSource = { key: string; observedAt: string };
function isReceiptSnapshotFence(value: unknown): value is ReceiptSnapshotFence {
  const v = record(value);
  return Object.keys(v).length === 2 && typeof v.resourceKey === "string" && /^mail_receipts\.v[12]:[a-f0-9]{64}$/.test(v.resourceKey) && Number.isSafeInteger(v.revision) && Number(v.revision) > 0;
}
async function assertReceiptWriteFence(params: { userId: string; receiptGeneration?: number; receiptSnapshotFence?: ReceiptSnapshotFence }) {
  if (params.receiptGeneration === undefined) return;
  const current = await SecureDurableResourceService.version(params.userId, params.receiptSnapshotFence?.resourceKey ?? "mail_receipt_memory.v1");
  if (current.generation !== params.receiptGeneration || (params.receiptSnapshotFence && current.revision !== params.receiptSnapshotFence.revision))
    throw new ReceiptWriteInvalidatedError("Receipt memory was reset or its saved snapshot changed");
}

function isReplaceSource(value: unknown): value is ReplaceSource {
  const entry = record(value);
  return typeof entry.key === "string" && /^gmail_receipt_radar:[a-f0-9]{64}$/.test(entry.key) &&
    typeof entry.observedAt === "string" && Number.isFinite(Date.parse(entry.observedAt));
}

function readSourceSummaries(value: unknown): SourceSummaries {
  return Object.fromEntries(Object.entries(record(value)).filter(([key, raw]) => {
    const entry = record(raw);
    return isReplaceSource({ key, observedAt: entry.observedAt }) && Array.isArray(entry.facts) &&
      entry.facts.every(fact => typeof fact === "string");
  })) as SourceSummaries;
}

export type MarkdownMemoryAppendResult = {
  success: boolean;
  saved: number;
  markdown: string | null;
  message?: string;
};

const cache = new Map<string, CachedMarkdownMemory>();
const listeners = new Map<string, Set<() => void>>();
let memoryGeneration = 0;
let lastStagingOrder = 0;

type AppendParams = Parameters<typeof appendMarkdownMemoryFacts>[0];
type SyncJob = AppendParams & { recoveryKey?: string; checkpoint?: Promise<void>; committed?: boolean; needsReceiptLookup?: boolean; onCommitted?: () => void };
const RECOVERY_PREFIX = "one_memory_pending:v1:";
const recoveryLoads = new Map<string, Promise<void>>();
type SyncQueue = {
  epoch: number;
  jobs: SyncJob[];
  running: boolean;
  retries: number;
  timer?: ReturnType<typeof setTimeout>;
};
const syncQueues = new Map<string, SyncQueue>();
const loads = new Map<string, Promise<CachedMarkdownMemory | null>>();
type MemorySession = { userId: string; vaultKey: string; vaultOwnerToken: string };
const observers = new Map<string, { epoch: number; params: MemorySession; pending: boolean; updatedAt: string | null; dataVersion: number | null; unsubscribe: () => void }>();

function observeMemoryChanges(params: MemorySession): void {
  const epoch = snapshotVaultSessionEpoch();
  const prior = observers.get(params.userId);
  if (prior?.epoch === epoch) { prior.params = params; return; }
  prior?.unsubscribe();
  const observer = { epoch, params, pending: false, updatedAt: null as string | null, dataVersion: null as number | null, unsubscribe: () => {} };
  observer.unsubscribe = subscribeToPkmDomainChanges(detail => {
    if (detail.userId !== params.userId || detail.domain !== MARKDOWN_MEMORY_DOMAIN || !isVaultSessionEpochCurrent(epoch)) return;
    observer.pending = true; observer.updatedAt = detail.updatedAt; observer.dataVersion = detail.dataVersion;
    reconcileMemoryChanges(params.userId);
  });
  observers.set(params.userId, observer);
}

/** Reconcile mutation doorbells outside chat; local writers and editor drafts win. */
function reconcileMemoryChanges(userId: string): void {
  const observer = observers.get(userId);
  const queue = syncQueues.get(userId);
  if (!observer?.pending || queue?.running || queue?.jobs.length || !isVaultSessionEpochCurrent(observer.epoch)) return;
  observer.pending = false;
  const current = peekMarkdownMemory(userId);
  // Device timestamps can tie across distinct commits. Prefer the backend revision.
  if (observer.dataVersion !== null
    ? current?.dataVersion !== undefined && observer.dataVersion <= current.dataVersion
    : observer.updatedAt && current?.updatedAt === observer.updatedAt) return;
  void loadMarkdownMemory({ ...observer.params, forceRefresh: true }).catch(() => {
    // Keep the current document and retry on the next mutation or explicit reload.
    observer.pending = true;
  });
}

/** Notifications never carry plaintext; consumers read the same RAM snapshot. */
export function subscribeMarkdownMemory(userId: string, listener: () => void): () => void {
  const entries = listeners.get(userId) ?? new Set<() => void>();
  entries.add(listener); listeners.set(userId, entries);
  return () => { entries.delete(listener); if (!entries.size) listeners.delete(userId); };
}

function notifyMemory(userId: string): void { listeners.get(userId)?.forEach(listener => listener()); }

function syncStatus(userId: string): "synced" | "saving" | "retryable" {
  const queue = syncQueues.get(userId);
  return !queue?.jobs.length ? "synced" : queue.running || queue.timer ? "saving" : "retryable";
}

function publishSyncStatus(userId: string): void {
  const entry = peekMarkdownMemory(userId);
  if (entry) cache.set(userId, { ...entry, syncStatus: syncStatus(userId) });
  notifyMemory(userId);
  reconcileMemoryChanges(userId);
}

export function snapshotMarkdownMemoryGeneration(): number {
  return memoryGeneration;
}

export function isMarkdownMemoryGenerationCurrent(generation: number): boolean {
  return generation === memoryGeneration;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * "Ask before saving memory", kept with the memory itself so every device agrees.
 * Known from the last time the memory was opened; off until then and by default.
 */
const ASK_BEFORE_SAVING_KEY = "_ask_before_saving";
const askBeforeSaving = new Map<string, boolean>();
export const asksBeforeSavingMemory = (userId: string): boolean => askBeforeSaving.get(userId) ?? false;

/** When today's facts were first saved and which uploaded files they came from, as last read or saved. */
const provenanceByOwner = new Map<string, MemoryProvenance>();
const sensitivityByOwner = new Map<string, Record<string, MemoryPageSensitivity>>();
export const peekMemoryProvenance = (userId: string): MemoryProvenance | undefined => provenanceByOwner.get(userId);
export const peekMemorySensitivity = (userId: string): Record<string, MemoryPageSensitivity> | undefined => sensitivityByOwner.get(userId);
const noteProvenance = (userId: string, data: unknown) => {
  const root = record(data);
  const index = root[MEMORY_V3_SLOT];
  const known = memoryProvenance(index);
  // Clear stale provenance whenever a loaded/saved revision omits the V3 index.
  if (known) provenanceByOwner.set(userId, known);
  else provenanceByOwner.delete(userId);
  const sensitivity = readMemorySensitivity(root[MEMORY_SENSITIVITY_SLOT]);
  // Bind an explicit empty fail-closed policy whenever the sensitivity slot is absent on a loaded
  // revision so stale "standard" labels from a prior revision never carry forward.
  sensitivityByOwner.set(userId, sensitivity ? { ...sensitivity.pages } : {});
};

type StoredDocument = NonNullable<ReturnType<typeof readStoredDocument>>;

/**
 * The stored document in the owner's current format. The one paged memory.md
 * lives in its own private slot, so the classic document beside it stays as it
 * was. A Confidential Sandbox owner without that slot starts fresh, with only
 * their onboarding answers carried over; own-cloud owners keep the classic one.
 */
async function openStoredDocument(
  userId: string,
  data: unknown,
  options: { mutateCache?: boolean } = {},
): Promise<StoredDocument | null> {
  const mutateCache = options.mutateCache !== false;
  const root = record(data);
  if (mutateCache) {
    askBeforeSaving.set(userId, root[ASK_BEFORE_SAVING_KEY] === true);
    noteProvenance(userId, root);
  }
  const slot = record(root[MEMORY_V2_SLOT]);
  if (typeof slot.markdown === "string") {
    if (mutateCache) noteStoredMemoryV2(userId);
    return pagedDocument(root, withStylePageV2(omitCredentialsFromMemory(slot.markdown), savedStyleText(root)),
      readSourceSummaries(slot._source_summaries), readChatCheckpoint(slot._chat_memory));
  }
  const stored = readStoredDocument(data);
  if (!stored || await resolveMemoryFormat(userId) !== "v2") return stored;
  return pagedDocument(root, onboardingMemoryV2(stored, savedStyleText(root)), {}, stored.chatMemoryCheckpoint);
}

/** The classic style.md, without any line the owner has since asked to forget. */
function savedStyleText(root: Record<string, unknown>): string {
  if (typeof root.style_markdown !== "string") return "";
  const deleted = new Set(sharedControlFields(root).deletedFactLabels.map(soulFactKey));
  return omitCredentialsFromMemory(root.style_markdown).split("\n")
    .filter(line => ![...readLabelledSoulFacts(line).keys()].some(key => deleted.has(key))).join("\n");
}

/** The paged document with the control fields both formats share. */
function pagedDocument(root: Record<string, unknown>, markdown: string, sourceSummaries: SourceSummaries,
  chatMemoryCheckpoint: ChatMemoryCheckpoint): StoredDocument {
  return { markdown, identityMarkdown: "", soulMarkdown: "", styleMarkdown: "", verbatimMarkdown: true,
    sourceSummaries, chatMemoryCheckpoint, ...sharedControlFields(root) };
}

/** Room left for real memory, however many onboarding statements were accepted. */
const ONBOARDING_MAX_CHARS = 32_000;

/**
 * A fresh memory holding only what the owner told us while setting up: the
 * profile details, the research statements they accepted and their style.md. Before any chat
 * has been remembered, every other saved fact came from setup too. Undated and
 * deterministic, so a compare-and-swap against a reread is stable.
 */
function onboardingMemoryV2(stored: StoredDocument, savedStyle: string): string {
  const onlySetup = Boolean(stored.kycIntakeCompletedAt) && !Object.keys(stored.chatMemoryCheckpoint.conversations).length;
  const generated = new Set(Object.values(stored.sourceSummaries).flatMap(source => source.facts));
  const profile = new Map([stored.identityMarkdown, stored.markdown].flatMap(text => [...readLabelledSoulFacts(text)]));
  const deleted = new Set(stored.deletedFactLabels.map(soulFactKey));
  const facts = [
    ...[...profile].filter(([key, fact]) => IDENTITY_LABELS.has(key) && !deleted.has(key) && fact.value.toLowerCase() !== "not set")
      .map(([, fact]) => `${fact.label}: ${fact.value}`),
    ...(onlySetup ? scanSoulBullets(stored.markdown).map(bullet => bullet.target.slice(2)).filter(fact => !generated.has(fact) && !profileFact(fact)) : []),
    ...Object.values(stored.pwmClaims).filter(claim => (claim.decision === "accepted" || claim.decision === "edited") &&
        findMarkdownMemoryBullet(stored.markdown, claim.text) !== null)
      .sort((a, b) => a.key < b.key ? -1 : 1).map(claim => claim.text),
  ];
  let room = ONBOARDING_MAX_CHARS;
  const fresh = insertFactsIntoPages(emptyMemoryV2(), facts.filter(fact => (room -= fact.length + 4) > 0)).markdown;
  if (!savedStyle.trim()) return fresh;
  const parsed = parseMemoryV2(fresh);
  return parsed.ok ? withStylePageV2(serializeMemoryV2(parsed.pages.filter(page => page.slug !== "style")), savedStyle) : fresh;
}

/** Where a document is written back: a paged one only ever touches its own slot. */
async function storedDocumentFields(current: unknown, document: {
  markdown: string; sourceSummaries: SourceSummaries; checkpoint?: ChatMemoryCheckpoint;
  revisions?: MemoryV2Revision[]; updatedAt: string; origin?: MemoryV3SourceKind;
  forget?: boolean;
  upload?: { name: string; text: string };
  corePagePrivacy?: Readonly<Record<string, MemoryPageSensitivity>>;
}): Promise<Record<string, unknown>> {
  const root = record(current);
  if (!isMemoryV2Markdown(document.markdown)) {
    const existingSens = readMemorySensitivity(root[MEMORY_SENSITIVITY_SLOT]);
    const hasCorePrivacy = Boolean(document.corePagePrivacy && Object.keys(document.corePagePrivacy).length > 0);
    const nextPages = hasCorePrivacy ? { ...(existingSens?.pages ?? {}) } : null;
    if (nextPages && document.corePagePrivacy) {
      for (const [slug, level] of Object.entries(document.corePagePrivacy)) {
        const key = slug.trim().toLowerCase();
        nextPages[key] = nextPages[key] === "private" || level === "private" ? "private" : "standard";
      }
    }
    return {
      markdown: document.markdown,
      ...(Object.keys(document.sourceSummaries).length || root._source_summaries ? { _source_summaries: document.sourceSummaries } : {}),
      ...(document.checkpoint ? { _chat_memory: document.checkpoint } : {}),
      ...(nextPages ? { [MEMORY_SENSITIVITY_SLOT]: { schema_version: "one.memory.sensitivity.v1", pages: nextPages } } : {}),
    };
  }
  const slot = record(root[MEMORY_V2_SLOT]);
  // The first save after style.md joined keeps the exact document it replaces.
  const before = typeof slot.markdown === "string" ? omitCredentialsFromMemory(slot.markdown) : "";
  const revisions = before && !hasStylePageV2(before)
    ? pushMemoryV2Revision(slot._revisions, before, "style_page") : document.revisions;
  // Commit the document, deletion history, scrubbed revisions, and sensitivity slot together.
  // Scrub Feed and revisions using the FULL unbounded removal set before bounding stored metadata.
  const reconciled = await reconcileMemoryV3WithScrub({ previous: root[MEMORY_V3_SLOT], previousMarkdown: before,
    markdown: document.markdown, source: document.origin ?? "app", forget: document.forget, upload: document.upload });
  const index = reconciled.index;
  const exemptLiveAndReadded = new Set<string>([
    ...Object.keys(index.claims),
    ...(index.readded_over_bloom ?? []),
  ]);
  const feedClean = reconciled.scrubTombstones.length || index.overflow_bloom
    ? (await filterMarkdownAgainstTombstones(document.markdown, reconciled.scrubTombstones, {
        onlySlug: MEMORY_V2_FEED_PAGE,
        overflowBloom: index.overflow_bloom,
        exemptIds: exemptLiveAndReadded,
      })).markdown
    : document.markdown;
  // Drop pre-overflow revisions ONCE on transition into overflow (so subsequent corrections retain
  // safe newer revisions while continuing to scrub forgotten facts via scrubForgotten + overflow_bloom).
  const scrubbedRevisions = reconciled.justOverflowed
    ? []
    : revisions && (reconciled.scrubForgotten.length || index.overflow_bloom)
      ? await scrubRevisionsAgainstTombstones(revisions, reconciled.scrubForgotten, {
          overflowBloom: index.overflow_bloom,
          exemptIds: exemptLiveAndReadded,
        })
      : revisions;
  const sensitivity = await reconcileMemorySensitivityWithIds({
    previous: root[MEMORY_SENSITIVITY_SLOT],
    markdown: feedClean,
    corePagePrivacy: document.corePagePrivacy,
  });
  return {
    // Apps from before the paged document need the classic field to exist.
    markdown: typeof root.markdown === "string" ? root.markdown : "",
    [MEMORY_V2_SLOT]: {
      ...slot, schema_version: MEMORY_V2_SCHEMA, markdown: feedClean,
      _source_summaries: document.sourceSummaries,
      ...(document.checkpoint ? { _chat_memory: document.checkpoint } : {}),
      ...(scrubbedRevisions ? { _revisions: scrubbedRevisions } : {}),
      updated_at: document.updatedAt,
    },
    [MEMORY_V3_SLOT]: index,
    [MEMORY_SENSITIVITY_SLOT]: sensitivity,
  };
}

const originOf = (reason: string | undefined): MemoryV3SourceKind =>
  reason?.startsWith("chat_") ? "chat" : reason === "owner_import" ? "import"
    : reason === "older_notes" ? "older_notes" : reason === "pod_background" || reason === "app_feed" ? "app" : "owner";

/** What an owner with nothing stored starts from. */
async function blankDocument(userId: string): Promise<string> {
  const cached = peekMarkdownMemory(userId);
  if (cached && isMemoryV2Markdown(cached.markdown)) {
    noteStoredMemoryV2(userId);
    return emptyMemoryV2();
  }
  return await resolveMemoryFormat(userId) === "v2" ? emptyMemoryV2() : "";
}

/** Keeps the sandbox's copy current for scheduled tasks and voice. */
function copyToSandbox(
  userId: string,
  markdown: string,
  updatedAt: string,
  pageSensitivity?: Record<string, MemoryPageSensitivity>,
  provenance?: MemoryProvenance,
): void {
  if (!isMemoryV2Markdown(markdown)) return;
  const cached = peekMarkdownMemory(userId);
  const boundSensitivity = pageSensitivity ?? cached?.pageSensitivity ?? {};
  const boundProvenance = arguments.length >= 5 ? provenance : cached?.provenance;
  void import("@/lib/services/pod-memory-document-sync")
    .then(({ syncMemoryDocumentToPod }) => syncMemoryDocumentToPod({
      userId, markdown, updatedAt,
      ...(boundProvenance ? { provenance: boundProvenance } : {}),
      pageSensitivity: boundSensitivity,
    }))
    .catch(() => undefined);
}

function readStoredDocument(data: unknown): { markdown: string; identityMarkdown: string; soulMarkdown: string; styleMarkdown: string; verbatimMarkdown: boolean; updatedAt: string | null; kycIntakeCompletedAt: string | null; sourceSummaries: SourceSummaries; deletedFactLabels: string[]; pwmClaims: PwmClaims; chatMemoryCheckpoint: ChatMemoryCheckpoint } | null {
  const root = record(data);
  const hasAnyMarkdown =
    typeof root.markdown === "string" ||
    typeof root.identity_markdown === "string" ||
    typeof root.soul_markdown === "string" ||
    typeof root.style_markdown === "string";
  if (!hasAnyMarkdown) {
    if (Object.keys(root).length) throw new Error("memory.md document is invalid.");
    return null;
  }
  const chatMemoryCheckpoint = readChatCheckpoint(root._chat_memory);
  const verbatimMarkdown = root._chat_memory != null;
  const safeMarkdown = omitCredentialsFromMemory(typeof root.markdown === "string" ? root.markdown : "");
  const markdown = verbatimMarkdown ? safeMarkdown : normalizeSoulDocument(safeMarkdown);
  const identityMarkdown = typeof root.identity_markdown === "string"
    ? omitCredentialsFromMemory(root.identity_markdown)
    : "";
  const soulMarkdown = typeof root.soul_markdown === "string"
    ? omitCredentialsFromMemory(root.soul_markdown)
    : "";
  const styleMarkdown = typeof root.style_markdown === "string"
    ? omitCredentialsFromMemory(root.style_markdown)
    : "";
  return {
    markdown,
    identityMarkdown,
    soulMarkdown,
    styleMarkdown,
    verbatimMarkdown,
    sourceSummaries: readSourceSummaries(root._source_summaries),
    chatMemoryCheckpoint,
    ...sharedControlFields(root),
  };
}

function sharedControlFields(root: Record<string, unknown>) {
  return {
    updatedAt: typeof root.updated_at === "string" ? root.updated_at : null,
    kycIntakeCompletedAt: typeof root._kyc_intake_completed_at === "string" ? root._kyc_intake_completed_at : null,
    deletedFactLabels: Array.isArray(root._deleted_fact_labels) ? root._deleted_fact_labels.filter((label): label is string => typeof label === "string") : [],
    pwmClaims: readPwmClaims(root._pwm_claims),
  };
}

function normalizeFact(value: SoulFact): string {
  return omitCredentialsFromMemory(soulFactText(value))
    .replace(SECRET_PLACEHOLDER.tokens(), "[protected value recorded separately]")
    .replace(/^\s*[-*]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function factKey(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** The bullet text a fact is stored as, or "" when it cannot be saved. */
export function markdownMemoryFactText(value: string): string {
  const fact = normalizeFact(value);
  return fact === "[credential omitted]" || !factKey(fact) ? "" : fact;
}

/** The exact bullet the store treats as this fact, using its own dedupe identity. */
export function findMarkdownMemoryBullet(markdown: string, text: string): string | null {
  const wanted = factKey(normalizeFact(text));
  if (!wanted) return null;
  const bullets = scanSoulBullets(markdown);
  return bullets.find(bullet => bullet.target === `- ${text}`)?.target ??
    bullets.find(bullet => factKey(normalizeFact(bullet.target)) === wanted)?.target ?? null;
}

function storedFactKeys(markdown: string): Set<string> {
  const keys = new Set<string>();
  let fence: { marker: string; size: number } | null = null;
  for (const line of markdown.split("\n")) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const marker = delimiter[1]![0]!;
      if (!fence) fence = { marker, size: delimiter[1]!.length };
      else if (marker === fence.marker && delimiter[1]!.length >= fence.size && !delimiter[2]!.trim()) fence = null;
    } else if (!fence && /^\s*[-*]\s+/.test(line)) {
      const key = factKey(normalizeFact(line));
      if (key) keys.add(key);
    }
  }
  return keys;
}

/** One-per-person profile labels. They live on the identity page, one line each. */
const IDENTITY_LABELS = new Set([
  "legal name", "full name", "name", "preferred name", "date of birth", "sex", "gender", "citizenship",
  "nationality", "employment status", "location", "timezone", "occupation", "job title", "employer",
]);

/** A matching topic bullet does not establish an owner fact. */
function profileFact(text: string) {
  const [entry] = readLabelledSoulFacts(`- ${text}`);
  return entry && IDENTITY_LABELS.has(entry[0]) ? entry[1] : undefined;
}

/** Removing the active owner value must not uncover an older duplicate. */
function activeProfileTarget(markdown: string, target: string) {
  const profile = profileFact(target.slice(2));
  if (!profile) return undefined;
  let active = false;
  rewriteOwnerLabels(markdown, (_key, line, latest) => {
    if (latest && line === target) active = true;
    return line;
  });
  return active ? profile : undefined;
}

function appendFactsToPages(markdown: string, facts: readonly SoulFact[]): { markdown: string; saved: number } {
  const { markdown: base, saved } = insertFactsIntoPages(markdown, facts);
  if (!saved) return { markdown, saved: 0 };
  const next = stampMemoryV2(markdown, base);
  if (next.length > MAX_MARKDOWN_MEMORY_CHARS) throw new Error("Memory is full. Review it before adding more information.");
  return { markdown: next, saved };
}

/** v2: a fact goes on the memory page, or the identity page for a profile detail; never past a page marker. */
function insertFactsIntoPages(markdown: string, facts: readonly SoulFact[]): { markdown: string; saved: number } {
  let base = repairMemoryV2(markdown);
  const keys = storedFactKeys(base);
  let saved = 0;
  const replaceLine = (index: number, text: string | null) => {
    const lines = base.split("\n");
    lines.splice(index, 1, ...(text === null ? [] : [`- ${text}`]));
    base = lines.join("\n");
  };
  const additions: Array<{ section: string; text: string }> = [];
  for (const raw of facts) {
    const text = normalizeFact(raw);
    const key = factKey(text);
    const usable = Boolean(text && key && text !== "[credential omitted]");
    if (typeof raw !== "string" && raw.mutation) {
      if (!isSoulFact(raw)) throw new Error("Invalid memory mutation.");
      const { kind, target } = raw.mutation;
      const offered = scanSoulBullets(base).filter(candidate => candidate.target === target);
      if (offered.length !== 1) throw new Error("Memory changed during preparation. Reassess before updating it.");
      const current = activeProfileTarget(base, target);
      const replacement = kind === "correct" && usable ? profileFact(text) : undefined;
      if (current && (kind === "delete" || (replacement && soulFactKey(replacement.label) === soulFactKey(current.label)))) {
        base = setLabelledSoulFact(base, current.label, replacement?.value ?? "");
      } else {
        // An ordinary correction stays on the page the fact already lives on.
        replaceLine(offered[0]!.lineIndex, kind === "correct" && usable && !keys.has(key) ? text : null);
      }
      if (usable) keys.add(key);
      saved += 1;
      continue;
    }
    if (!usable) continue;
    const profile = profileFact(text);
    if (profile) {
      const next = setLabelledSoulFact(base, profile.label, profile.value);
      if (next !== base) saved += 1;
      base = next;
      continue;
    }
    if (keys.has(key)) continue;
    keys.add(key);
    saved += 1;
    additions.push({ section: typeof raw === "string" ? "Facts" : raw.section, text });
  }
  if (additions.length) {
    const parsed = parseMemoryV2(base);
    if (!parsed.ok) throw new Error("Memory pages could not be read.");
    const memory = parsed.pages.find(page => page.slug === "memory")!;
    memory.body = additions.reduce((body, item) => insertSoulFacts(body, item.section, [item.text]), memory.body);
    base = serializeMemoryV2(parsed.pages);
  }
  return { markdown: base, saved };
}

function appendFactsToMarkdown(markdown: string, facts: readonly SoulFact[]): {
  markdown: string;
  saved: number;
} {
  if (isMemoryV2Markdown(markdown)) return appendFactsToPages(markdown, facts);
  let base = normalizeSoulDocument(markdown).trim() || emptySoulDocument().trim();
  let mutations = 0;
  for (const fact of facts) {
    if (typeof fact === "string" || !fact.mutation) continue;
    if (!isSoulFact(fact)) throw new Error("Invalid memory mutation.");
    // An exact target needs no reconciliation cap; only offered candidates are bounded.
    const offered = scanSoulBullets(base).filter(candidate => candidate.target === fact.mutation!.target);
    if (offered.length !== 1) throw new Error("Memory changed during preparation. Reassess before updating it.");
    const profile = activeProfileTarget(base, fact.mutation.target);
    if (profile) base = setLabelledSoulFact(base, profile.label, "");
    else {
      const lines = base.split("\n");
      lines.splice(offered[0]!.lineIndex, 1);
      base = lines.join("\n");
    }
    mutations += 1;
  }
  const keys = storedFactKeys(base);
  const additions = new Map<SoulSection, string[]>();
  let saved = mutations;
  for (const raw of facts) {
    if (typeof raw !== "string" && raw.mutation?.kind === "delete") continue;
    const fact = normalizeFact(raw);
    const key = factKey(fact);
    if (!fact || !key || fact === "[credential omitted]") continue;
    const profile = profileFact(fact);
    if (profile) {
      const next = setLabelledSoulFact(base, profile.label, profile.value, typeof raw === "string" ? "Facts" : raw.section).trimEnd();
      if (next !== base) saved += 1;
      base = next;
      continue;
    }
    if (keys.has(key)) continue;
    keys.add(key);
    const section = typeof raw === "string" ? "Facts" : raw.section;
    const sectionFacts = additions.get(section) ?? [];
    sectionFacts.push(fact); additions.set(section, sectionFacts); saved += 1;
  }
  if (saved === 0) return { markdown: `${base}\n`, saved: 0 };
  let next = `${base}\n`;
  for (const [section, sectionFacts] of additions) next = insertSoulFacts(next, section, sectionFacts);
  if (next.length > MAX_MARKDOWN_MEMORY_CHARS) {
    throw new Error("Memory is full. Review it before adding more information.");
  }
  return { markdown: next, saved };
}

/** Replace only unchanged generated bullets. Owner edits/deletions win. */
function applyMemoryFacts(markdown: string, summaries: SourceSummaries, facts: readonly SoulFact[], source?: ReplaceSource) {
  if (!source) return { ...appendFactsToMarkdown(markdown, facts), sourceSummaries: summaries, changed: false };
  if (!isReplaceSource(source)) throw new Error("Invalid receipt summary source.");
  const previous = summaries[source.key];
  if (previous && Date.parse(previous.observedAt) >= Date.parse(source.observedAt))
    return { markdown, saved: 0, sourceSummaries: summaries, changed: false };
  const remaining = new Set(previous?.facts ?? []);
  const lines = markdown.split("\n");
  let fence: { marker: string; size: number } | null = null;
  const retained = lines.filter(line => {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const marker = delimiter[1]![0]!;
      if (!fence) fence = { marker, size: delimiter[1]!.length };
      else if (marker === fence.marker && delimiter[1]!.length >= fence.size && !delimiter[2]!.trim()) fence = null;
      return true;
    }
    if (fence || !/^\s*[-*]\s+/.test(line)) return true;
    const fact = normalizeFact(line);
    if (!remaining.has(fact)) return true;
    remaining.delete(fact);
    return false;
  });
  if (remaining.size) return { markdown, saved: 0, sourceSummaries: summaries, changed: false };
  const base = retained.join("\n");
  const existingKeys = storedFactKeys(base);
  const appended = appendFactsToMarkdown(base, facts);
  const owned = [...new Set(facts.map(normalizeFact).filter(fact => fact && !existingKeys.has(factKey(fact))))];
  return { ...appended, sourceSummaries: { ...summaries, [source.key]: { observedAt: source.observedAt, facts: owned } }, changed: true };
}

function applyPendingMemory(markdown: string, summaries: SourceSummaries, jobs: readonly SyncJob[]) {
  let current = { markdown, sourceSummaries: summaries };
  for (const job of jobs) current = applyMemoryFacts(current.markdown, current.sourceSummaries, job.facts, job.replaceSource);
  return current;
}

function cacheDocument(params: {
  userId: string;
  markdown: string;
  identityMarkdown?: string;
  soulMarkdown?: string;
  styleMarkdown?: string;
  updatedAt: string | null;
  dataVersion?: number;
  persisted: boolean;
  verbatimMarkdown?: boolean;
  syncStatus?: CachedMarkdownMemory["syncStatus"];
  kycIntakeCompletedAt?: string | null;
  sourceSummaries?: SourceSummaries;
  /** Owner deletions must not resurrect an older structured identity value. */
  deletedFactLabels?: string[];
  pwmClaims?: PwmClaims;
  chatMemoryCheckpoint?: ChatMemoryCheckpoint;
  pageSensitivity?: Record<string, MemoryPageSensitivity>;
  provenance?: MemoryProvenance;
}): CachedMarkdownMemory {
  const prior = cache.get(params.userId);
  // Bind the policy and provenance captured for THIS revision (explicit {} / undefined when absent);
  // never inherit prior?.pageSensitivity or stale provenance across refreshes.
  const currentSensitivity = "pageSensitivity" in params ? (params.pageSensitivity ?? {}) : (peekMemorySensitivity(params.userId) ?? {});
  const currentProvenance = "provenance" in params ? params.provenance : peekMemoryProvenance(params.userId);
  const entry = {
    ...params,
    identityMarkdown: params.identityMarkdown !== undefined ? params.identityMarkdown : prior?.identityMarkdown,
    soulMarkdown: params.soulMarkdown !== undefined ? params.soulMarkdown : prior?.soulMarkdown,
    styleMarkdown: params.styleMarkdown !== undefined ? params.styleMarkdown : prior?.styleMarkdown,
    verbatimMarkdown: params.verbatimMarkdown ?? prior?.verbatimMarkdown ?? false,
    deletedFactLabels: params.deletedFactLabels ?? prior?.deletedFactLabels ?? [],
    pwmClaims: params.pwmClaims ?? prior?.pwmClaims ?? {},
    chatMemoryCheckpoint: params.chatMemoryCheckpoint ?? prior?.chatMemoryCheckpoint ?? readChatCheckpoint(null),
    pageSensitivity: { ...currentSensitivity },
    ...(currentProvenance ? { provenance: currentProvenance } : {}),
    vaultEpoch: snapshotVaultSessionEpoch(),
  };
  cache.set(params.userId, entry);
  if (isMemoryV2Markdown(entry.markdown)) {
    noteStoredMemoryV2(params.userId);
  }
  notifyMemory(params.userId);
  return entry;
}

export function peekMarkdownMemory(userId: string): CachedMarkdownMemory | null {
  const entry = cache.get(userId);
  if (!entry || !isVaultSessionEpochCurrent(entry.vaultEpoch)) {
    cache.delete(userId);
    return null;
  }
  return entry;
}

export async function loadMarkdownMemory(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  forceRefresh?: boolean;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<CachedMarkdownMemory | null> {
  observeMemoryChanges(params);
  const existing = peekMarkdownMemory(params.userId);
  const queue = syncQueues.get(params.userId);
  if (existing && (!params.forceRefresh || queue?.running || queue?.jobs.length)) return existing;
  const epoch = snapshotVaultSessionEpoch();
  const generation = snapshotMarkdownMemoryGeneration();
  const key = `${params.userId}:${epoch}`;
  const loadKey = `${key}:${params.forceRefresh === true}`;
  const pending = loads.get(`${key}:true`) ?? loads.get(loadKey);
  if (pending) return pending;
  // A stale-first read must not race the forced read and look like a newer local write.
  const warming = loads.get(`${key}:false`);
  const read = warming ? warming.catch(() => null).then(() => {
    if (!isVaultSessionEpochCurrent(epoch) || !isMarkdownMemoryGenerationCurrent(generation)) return null;
    return readMarkdownMemory(params);
  }) : readMarkdownMemory(params);
  const loading = read.finally(() => { if (loads.get(loadKey) === loading) loads.delete(loadKey); });
  loads.set(loadKey, loading);
  return loading;
}

async function readMarkdownMemory(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string; forceRefresh?: boolean;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<CachedMarkdownMemory | null> {
  const epoch = snapshotVaultSessionEpoch();
  const generation = snapshotMarkdownMemoryGeneration();
  const beforeRead = peekMarkdownMemory(params.userId);
  const snapshot = await PkmDomainResourceService.getStaleFirst({
    userId: params.userId,
    domain: MARKDOWN_MEMORY_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    forceRefresh: params.forceRefresh,
    backgroundRefresh: false,
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
  });
  if (
    !isVaultSessionEpochCurrent(epoch) ||
    !isMarkdownMemoryGenerationCurrent(generation)
  ) return null;
  // A lagging replica must not roll the local receipt or its provenance back.
  const warm = peekMarkdownMemory(params.userId);
  if (warm?.dataVersion != null && snapshot?.key?.contentRevision != null &&
      snapshot.key.contentRevision < warm.dataVersion) return warm;
  const stored = snapshot ? await openStoredDocument(params.userId, snapshot.data) : null;
  const blank = stored ? "" : await blankDocument(params.userId);
  if (!isVaultSessionEpochCurrent(epoch) || !isMarkdownMemoryGenerationCurrent(generation)) return null;
  if (snapshot && !stored) throw new Error("memory.md document is invalid.");
  // A local fact may have arrived while this cold/remote read was in flight.
  const pendingJobs = syncQueues.get(params.userId)?.jobs ?? [];
  const current = peekMarkdownMemory(params.userId);
  if (current !== beforeRead && !pendingJobs.length) return current;
  const pending = applyPendingMemory(stored?.markdown ?? blank, stored?.sourceSummaries ?? {}, pendingJobs);
  const snapshotSensitivity = readMemorySensitivity(record(snapshot?.data)[MEMORY_SENSITIVITY_SLOT]);
  const snapshotProvenance = memoryProvenance(record(snapshot?.data)[MEMORY_V3_SLOT]);
  return cacheDocument({
    userId: params.userId,
    markdown: pending.markdown,
    identityMarkdown: stored?.identityMarkdown ?? "",
    soulMarkdown: stored?.soulMarkdown ?? "",
    styleMarkdown: stored?.styleMarkdown ?? "",
    verbatimMarkdown: stored?.verbatimMarkdown ?? false,
    sourceSummaries: pending.sourceSummaries,
    deletedFactLabels: stored?.deletedFactLabels ?? [],
    pwmClaims: stored?.pwmClaims ?? {},
    chatMemoryCheckpoint: stored?.chatMemoryCheckpoint ?? readChatCheckpoint(null),
    updatedAt: stored?.updatedAt ?? null,
    dataVersion: snapshot?.key?.contentRevision ?? undefined,
    persisted: Boolean(stored),
    syncStatus: syncStatus(params.userId),
    pageSensitivity: snapshotSensitivity ? { ...snapshotSensitivity.pages } : {},
    provenance: snapshotProvenance,
    kycIntakeCompletedAt: syncQueues.get(params.userId)?.jobs.some(job => job.completeKycIntake)
      ? current?.kycIntakeCompletedAt ?? new Date().toISOString() : stored?.kycIntakeCompletedAt ?? null,
  });
}

export type SoulMemoryCandidate = PkmReconciliationCandidate & { target: string; lineIndex: number };

/** Offered references are session-local; neither IDs nor paths enter Soul.md. */
export function soulMemoryCandidates(markdown: string): SoulMemoryCandidate[] {
  const candidates = scanSoulBullets(markdown);
  if (candidates.length > 256) throw new Error("Memory has too many items for automatic reconciliation.");
  return candidates;
}

function scanSoulBullets(markdown: string): SoulMemoryCandidate[] {
  const candidates: SoulMemoryCandidate[] = [];
  const lines = markdown.split("\n");
  let fence: { marker: string; size: number } | null = null;
  lines.forEach((line, index) => {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const marker = delimiter[1]![0]!;
      if (!fence) fence = { marker, size: delimiter[1]!.length };
      else if (marker === fence.marker && delimiter[1]!.length >= fence.size && !delimiter[2]!.trim()) fence = null;
      return;
    }
    // A multiline/nested owner-authored item needs the editor, not a partial deletion.
    if (fence || !/^[-*] \S/.test(line) || /^\s+\S/.test(lines[index + 1] ?? "")) return;
    candidates.push({ domain: MARKDOWN_MEMORY_DOMAIN, entity_id: `soul_${index}`,
      entity_scope: "markdown", message: maskSecretSpans(line.slice(2)), active: true, target: line, lineIndex: index });
  });
  return candidates;
}

export function markdownFactsFromCards(cards: readonly AgentPkmPreviewCard[], candidates: readonly SoulMemoryCandidate[] = []): SoulFact[] {
  return cards
    .filter((card) => card.write_mode !== "do_not_save" && !card.preview_degraded && !card.preparation_requires_review && !card.drift_flags?.fallback_used)
    .filter(card => Boolean(card.source_text?.trim()) && (card.merge_mode || card.merge_decision?.merge_mode) !== "no_op")
    .map(card => {
      const intent = card.intent_class || card.intent_frame?.intent_class;
      // These are authored semantic enums, not keyword-based guesses.
      const mode = card.merge_mode || card.merge_decision?.merge_mode;
      const payload = record(card.candidate_payload);
      const section: SoulSection = ["Facts", "Preferences", "Commitments"].includes(String(payload.soul_section))
        ? payload.soul_section as SoulSection
        : intent === "preference" ? "Preferences" : intent === "plan_or_goal" ? "Commitments" : "Facts";
      const text = typeof payload.soul_text === "string" ? payload.soul_text
        : [...(card.context_quotes ?? []), card.source_text].join(": ");
      if (mode !== "correct_entity" && mode !== "delete_entity" && mode !== "extend_entity") return { text, section };
      const id = card.merge_decision?.target_entity_id ?? card.target_entity_id;
      const path = card.merge_decision?.target_entity_path;
      const target = candidates.find(candidate => candidate.entity_id === id &&
        path === `${candidate.entity_scope}.entities.${candidate.entity_id}` &&
        card.merge_decision?.target_domain === candidate.domain);
      if (!target) throw new Error("Memory mutation names an unoffered target.");
      if (mode !== "delete_entity" && (text.includes("[hidden secret]") || target.message !== target.target.slice(2)))
        throw new Error("A masked value cannot replace private memory.");
      return { text: mode === "delete_entity" ? "" : text, section,
        mutation: { kind: mode === "delete_entity" ? "delete" as const : "correct" as const, target: target.target } };
    });
}

/** Page markers carry app-managed dates and flags, not the owner's text. */
const withoutMarkers = (markdown: string) => markdown.split("\n").filter(line => !line.startsWith("<!-- PAGE:")).join("\n");

/** Explicit deletions suppress older structured facts until the owner supplies them again. */
function deletedLabelsAfter(before: string, after: string, previous: readonly string[] = []): string[] {
  const beforeFacts = readLabelledSoulFacts(before);
  const afterFacts = readLabelledSoulFacts(after);
  return [...new Set([...previous, ...[...beforeFacts.keys()].filter(key => !afterFacts.has(key))])]
    .filter(key => !afterFacts.has(key));
}

function invalidDateFact(facts: readonly SoulFact[]) {
  return facts.some(fact => (typeof fact === "string" || fact.mutation?.kind !== "delete") &&
    addsInvalidMemoryDate("", "- " + soulFactText(fact)));
}

export async function appendMarkdownMemoryFacts(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  facts: readonly SoulFact[];
  confirmation: PkmWriteAuthorization;
  beforeEffect?: () => Promise<void>;
  idempotencyScope?: string;
  /** An explicit KYC import completed; keep its control marker outside the file. */
  completeKycIntake?: boolean;
  /** Update one generated receipt summary, never accumulate old scan versions. */
  replaceSource?: ReplaceSource;
  receiptGeneration?: number;
  receiptSnapshotFence?: ReceiptSnapshotFence;
  /** Owner decision on a research statement, committed in the same write as its bullet. */
  pwmClaim?: PwmClaim;
  /** The decision this one replaces (null when none); a different stored one is a conflict. */
  pwmClaimPrevious?: PwmClaim | null;
}): Promise<MarkdownMemoryAppendResult> {
  if (!params.replaceSource && invalidDateFact(params.facts)) {
    return { success: false, saved: 0, markdown: null, message: INVALID_MEMORY_DATE };
  }
  if (params.replaceSource) assertLightweightReceiptFacts(params.facts);
  const facts = params.facts.map(fact => typeof fact === "string" ? normalizeFact(fact) : { ...fact, text: normalizeFact(fact) }).filter(fact => Boolean(soulFactText(fact)) || (typeof fact !== "string" && fact.mutation?.kind === "delete"));
  if (facts.length === 0 && !params.completeKycIntake && !params.replaceSource && !params.pwmClaim) {
    return { success: true, saved: 0, markdown: peekMarkdownMemory(params.userId)?.markdown ?? null };
  }
  const seed = peekMarkdownMemory(params.userId)?.markdown ?? (await blankDocument(params.userId) || emptySoulDocument());
  const seedSourceSummaries = peekMarkdownMemory(params.userId)?.sourceSummaries ?? {};
  const generation = snapshotMarkdownMemoryGeneration();
  const epoch = snapshotVaultSessionEpoch();
  const owner = snapshotValidatedAuthSessionOwner();
  const mayPublish = () => isVaultSessionEpochCurrent(epoch) && isMarkdownMemoryGenerationCurrent(generation) &&
    (!owner || isValidatedAuthSessionOwnerCurrent(owner));
  let writtenMarkdown: string | null = null;
  let saved = 0;
  let kycIntakeCompletedAt: string | null = null;
  let sourceSummaries: SourceSummaries = {};
  let deletedFactLabels = peekMarkdownMemory(params.userId)?.deletedFactLabels ?? [];
  let writtenFields: Record<string, unknown> = {};
  let pwmClaims = peekMarkdownMemory(params.userId)?.pwmClaims ?? {};
  let chatMemoryCheckpoint: ChatMemoryCheckpoint | undefined =
    peekMarkdownMemory(params.userId)?.chatMemoryCheckpoint;
  const result = await PkmWriteCoordinator.savePreparedDomain({
    userId: params.userId,
    domain: MARKDOWN_MEMORY_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    confirmation: params.confirmation,
    beforeEffect: async () => { await params.beforeEffect?.(); await assertReceiptWriteFence(params); },
    idempotencyScope: params.idempotencyScope,
    mayPublish,
    build: async (context) => {
      const stored = await openStoredDocument(params.userId, context.currentDomainData);
      if (stored?.chatMemoryCheckpoint) {
        chatMemoryCheckpoint = stored.chatMemoryCheckpoint;
      }
      const appended = applyMemoryFacts(stored?.markdown ?? seed, stored?.sourceSummaries ?? seedSourceSummaries, facts, params.replaceSource);
      if (params.replaceSource) assertReceiptMemoryBudget(appended.sourceSummaries);
      sourceSummaries = appended.sourceSummaries;
      deletedFactLabels = deletedLabelsAfter(stored?.markdown ?? seed, appended.markdown, stored?.deletedFactLabels ?? deletedFactLabels);
      const currentClaims = stored ? stored.pwmClaims : pwmClaims;
      // A decision made on a stale view (another tab, a quick second tap) must
      // not overwrite a newer one and leave an orphaned bullet behind.
      if (params.pwmClaim && !samePwmClaim(currentClaims[params.pwmClaim.key], params.pwmClaimPrevious ?? undefined))
        throw new Error("Memory changed during preparation. Reassess before updating it.");
      pwmClaims = params.pwmClaim ? { ...currentClaims, [params.pwmClaim.key]: params.pwmClaim } : currentClaims;
      writtenMarkdown = appended.markdown;
      saved = appended.saved;
      const updatedAt = new Date().toISOString();
      kycIntakeCompletedAt = stored?.kycIntakeCompletedAt ?? (params.completeKycIntake ? updatedAt : null);
      writtenFields = await storedDocumentFields(context.currentDomainData, { markdown: appended.markdown, sourceSummaries,
        ...(isMemoryV2Markdown(appended.markdown) ? { checkpoint: stored?.chatMemoryCheckpoint } : {}), updatedAt });
      const committedMarkdown = isMemoryV2Markdown(appended.markdown) && typeof record(writtenFields[MEMORY_V2_SLOT]).markdown === "string"
        ? String(record(writtenFields[MEMORY_V2_SLOT]).markdown)
        : appended.markdown;
      writtenMarkdown = committedMarkdown;
      return {
        domainData: {
          ...record(context.currentDomainData),
          schema_version: MARKDOWN_MEMORY_SCHEMA,
          ...writtenFields,
          _deleted_fact_labels: deletedFactLabels,
          updated_at: updatedAt,
          ...(kycIntakeCompletedAt ? { _kyc_intake_completed_at: kycIntakeCompletedAt } : {}),
          ...(Object.keys(pwmClaims).length ? { _pwm_claims: pwmClaims } : {}),
        },
        summary: {
          schema_version: MARKDOWN_MEMORY_SCHEMA,
          storage_mode: "encrypted_markdown",
          character_count: committedMarkdown.length,
          updated_at: updatedAt,
        },
      };
    },
  });
  if (!result.success || !writtenMarkdown) {
    return { success: false, saved: 0, markdown: null, message: result.message };
  }
  const writtenSensitivity = readMemorySensitivity(record(writtenFields)[MEMORY_SENSITIVITY_SLOT]);
  const writtenProvenance = memoryProvenance(record(writtenFields)[MEMORY_V3_SLOT]);
  const boundWrittenSensitivity = writtenSensitivity ? { ...writtenSensitivity.pages } : {};
  if (mayPublish() && !result.idempotentReplay) {
    noteProvenance(params.userId, writtenFields);
    const pending = applyPendingMemory(writtenMarkdown, sourceSummaries,
      (syncQueues.get(params.userId)?.jobs ?? []).filter(job => !params.idempotencyScope || job.idempotencyScope !== params.idempotencyScope));
    cacheDocument({
      userId: params.userId,
      markdown: pending.markdown,
      sourceSummaries: pending.sourceSummaries,
      deletedFactLabels: deletedLabelsAfter(writtenMarkdown, pending.markdown, deletedFactLabels),
      pwmClaims,
      chatMemoryCheckpoint,
      updatedAt: result.updatedAt ?? new Date().toISOString(),
      dataVersion: result.dataVersion,
      persisted: true,
      syncStatus: syncStatus(params.userId),
      pageSensitivity: boundWrittenSensitivity,
      provenance: writtenProvenance,
      kycIntakeCompletedAt: syncQueues.get(params.userId)?.jobs.some(job => job.completeKycIntake)
        ? peekMarkdownMemory(params.userId)?.kycIntakeCompletedAt ?? kycIntakeCompletedAt : kycIntakeCompletedAt,
    });
  }
  if (result.idempotentReplay) requestMemoryReconciliation(params.userId);
  else if (mayPublish()) copyToSandbox(params.userId, writtenMarkdown, result.updatedAt ?? new Date().toISOString(), boundWrittenSensitivity, writtenProvenance);
  return { success: true, saved, markdown: writtenMarkdown };
}

function requestMemoryReconciliation(userId: string): void {
  const observer = observers.get(userId);
  if (observer) { observer.pending = true; observer.updatedAt = null; observer.dataVersion = null; }
}

async function checkpointCommitted(params: MemorySession, recoveryKey: string): Promise<boolean> {
  const [receipt] = await PersonalKnowledgeModelService.lookupMutationCommits({
    userId: params.userId, vaultOwnerToken: params.vaultOwnerToken,
    commits: [{ domain: MARKDOWN_MEMORY_DOMAIN, planId: pkmPlanIdForIdempotencyScope(recoveryKey) }],
  });
  if (!receipt) throw new Error("Memory commit receipt unavailable.");
  return receipt.exists;
}

/** RAM-only observers cannot change persistence or be replayed from a checkpoint. */
function notifyMemoryCommit(job: { onCommitted?: () => void }): void {
  const observer = job.onCommitted;
  job.onCommitted = undefined;
  try { observer?.(); } catch { /* An observation must never change the saved result. */ }
}

async function flushMarkdownMemory(userId: string, queue: SyncQueue): Promise<void> {
  if (queue.running || !queue.jobs.length || syncQueues.get(userId) !== queue || !isVaultSessionEpochCurrent(queue.epoch)) return;
  queue.running = true; publishSyncStatus(userId);
  try {
    while (queue.jobs.length && syncQueues.get(userId) === queue && isVaultSessionEpochCurrent(queue.epoch)) {
      const job = queue.jobs[0]!;
      let result: MarkdownMemoryAppendResult;
      try {
        await assertReceiptWriteFence(job);
        await job.checkpoint;
        if (job.needsReceiptLookup && !job.committed && job.recoveryKey) {
          await job.beforeEffect?.();
          job.committed = await checkpointCommitted(job, job.recoveryKey);
          await job.beforeEffect?.();
          if (job.committed) requestMemoryReconciliation(userId);
        }
        result = job.committed ? { success: true, saved: 0, markdown: null } : await appendMarkdownMemoryFacts(job);
        if (!result.success) await assertReceiptWriteFence(job);
        if (result.success) {
          job.committed = true;
          if (job.recoveryKey) await SecureResourceCacheService.invalidateResourceRequired(userId, job.recoveryKey);
        }
      }
      catch (error) {
        if (error instanceof ReceiptWriteInvalidatedError && syncQueues.get(userId) === queue && isVaultSessionEpochCurrent(queue.epoch)) {
          // A superseded snapshot cannot become current through a retry. Retire
          // only this job, then restore cloud facts plus the remaining overlay.
          queue.jobs.shift(); queue.retries = 0;
          if (job.recoveryKey) await SecureResourceCacheService.invalidateResource(job.userId, job.recoveryKey).catch(() => undefined);
          requestMemoryReconciliation(userId);
          await readMarkdownMemory({ ...job, forceRefresh: true }).catch(() => {
            const current = peekMarkdownMemory(userId);
            const source = job.replaceSource;
            if (current && source && current.sourceSummaries?.[source.key]?.observedAt === source.observedAt) {
              const cleared = applyMemoryFacts(current.markdown, current.sourceSummaries, [], { ...source, observedAt: new Date(Date.parse(source.observedAt) + 1).toISOString() });
              const pending = applyPendingMemory(cleared.markdown, cleared.sourceSummaries, queue.jobs);
              cacheDocument({ ...current, ...pending, syncStatus: syncStatus(userId) });
            }
          });
          publishSyncStatus(userId);
          continue;
        }
        result = { success: false, saved: 0, markdown: null };
      }
      if (syncQueues.get(userId) !== queue || !isVaultSessionEpochCurrent(queue.epoch)) return;
      // An acknowledged write remains committed even if checkpoint cleanup fails.
      // Failed/lost acknowledgements notify only after the existing receipt lookup.
      if (job.committed) notifyMemoryCommit(job);
      if (!result.success) {
        job.needsReceiptLookup = true;
        queue.retries += 1;
        if (queue.retries <= 3) {
          queue.timer = setTimeout(() => { queue.timer = undefined; void flushMarkdownMemory(userId, queue); }, 1000 * 5 ** (queue.retries - 1));
        }
        return;
      }
      queue.jobs.shift(); queue.retries = 0;
      publishSyncStatus(userId);
    }
  } finally {
    queue.running = false;
    if (syncQueues.get(userId) === queue) publishSyncStatus(userId);
  }
}

/** Publish accepted facts immediately; encryption and CAS commits run in parallel with chat. */
export async function stageMarkdownMemoryFacts(params: Omit<AppendParams, "pwmClaim"> & { recoveryKey?: string; stagingOrder?: number; onCommitted?: () => void }): Promise<MarkdownMemoryAppendResult> {
  if (!params.replaceSource && invalidDateFact(params.facts)) {
    return { success: false, saved: 0, markdown: null, message: INVALID_MEMORY_DATE };
  }
  await params.beforeEffect?.();
  if (!params.replaceSource && !params.completeKycIntake && await resolveMemoryFormat(params.userId) !== "v2") {
    try {
      const { peekActiveSharedWiki } = await import("@/lib/files/wiki/active-shared-wiki");
      const activeWiki = peekActiveSharedWiki();
      if (activeWiki && activeWiki.access.owner === params.userId) {
        const {
          SharedWikiKnowledgeWriter,
          SharedWikiOwnerMigrator,
          SharedWikiProjectionEngine,
        } = await import("@/lib/files/wiki");
        const [cp, mig] = await Promise.all([
          activeWiki.readCaptureCheckpoint().catch(() => null),
          new SharedWikiOwnerMigrator(activeWiki).getMigrationStatus().catch(() => null),
        ]);
        if (cp?.capture_opt_in && mig?.state === "wiki_primary") {
          const statements = params.facts
            .map((f) => normalizeFact(f))
            .filter((s) => Boolean(s));
          if (statements.length === 0) {
            return { success: true, saved: 0, markdown: peekMarkdownMemory(params.userId)?.markdown ?? "" };
          }
          const writer = new SharedWikiKnowledgeWriter(activeWiki);
          const convId = `direct_stage_${crypto.randomUUID().slice(0, 12)}`;
          const captured = await writer.captureEvents(
            statements.map((stmt, idx) => ({
              conversationId: convId,
              eventId: `${convId}_${idx}`,
              role: "user" as const,
              content: stmt,
            })),
          );
          if (captured.status === "saved") {
            const projections = new SharedWikiProjectionEngine(activeWiki);
            for (const pageId of captured.saved_page_ids) {
              await projections.syncPageLifecycle(pageId);
            }
          }
          params.onCommitted?.();
          return {
            success: true,
            saved: captured.status === "saved" ? captured.saved_claim_ids.length : 0,
            markdown: peekMarkdownMemory(params.userId)?.markdown ?? "",
          };
        }
      }
    } catch {
      // Fall back to classic staging only when Shared Wiki is unavailable.
    }
  }
  const receiptGeneration = params.replaceSource ? params.receiptGeneration ?? (await SecureDurableResourceService.version(params.userId, "mail_receipt_memory.v1")).generation : undefined;
  if (receiptGeneration !== undefined && (await SecureDurableResourceService.version(params.userId, "mail_receipt_memory.v1")).generation !== receiptGeneration)
    throw new Error("Receipt memory was reset. Ask again.");
  if (params.replaceSource) assertLightweightReceiptFacts(params.facts);
  const existing = peekMarkdownMemory(params.userId);
  if (!existing) return { success: false, saved: 0, markdown: null, message: "Open your memory before adding details." };
  const epoch = snapshotVaultSessionEpoch();
  const owner = snapshotValidatedAuthSessionOwner();
  const generation = snapshotMarkdownMemoryGeneration();
  const checkCurrent = () => {
    if (!isVaultSessionEpochCurrent(epoch) || !isMarkdownMemoryGenerationCurrent(generation) ||
      !owner || owner.userId !== params.userId || !isValidatedAuthSessionOwnerCurrent(owner))
      throw new DOMException("Memory sync session changed", "AbortError");
  };
  const onCommitted = params.onCommitted ? () => { checkCurrent(); params.onCommitted?.(); } : undefined;
  // Retrying discovery must not delete an uncommitted live job's checkpoint.
  if (params.recoveryKey && syncQueues.get(params.userId)?.jobs.some(job => job.recoveryKey === params.recoveryKey))
    return { success: true, saved: 0, markdown: existing.markdown };
  const next = applyMemoryFacts(existing.markdown, existing.sourceSummaries ?? {}, params.facts, params.replaceSource);
  if (params.replaceSource) assertReceiptMemoryBudget(next.sourceSummaries);
  if (!next.saved && !next.changed && (!params.completeKycIntake || existing.kycIntakeCompletedAt)) {
    if (params.recoveryKey) await SecureResourceCacheService.invalidateResource(params.userId, params.recoveryKey);
    // Only an already persisted, fully synced no-op has a known outcome.
    if (existing.persisted && syncStatus(params.userId) === "synced") notifyMemoryCommit({ onCommitted });
    return { success: true, saved: 0, markdown: existing.markdown };
  }
  const assertCurrent = async () => {
    checkCurrent();
    if (params.recoveryKey) await params.beforeEffect?.();
    await assertReceiptWriteFence({ ...params, receiptGeneration });
    checkCurrent();
  };
  checkCurrent();
  const queue = syncQueues.get(params.userId) ?? { epoch, jobs: [], running: false, retries: 0 };
  const previousKeys = storedFactKeys(existing.markdown);
  const newFacts = params.facts.map(fact => typeof fact === "string" ? normalizeFact(fact) : { ...fact, text: normalizeFact(fact) })
    .filter(fact => params.replaceSource || (typeof fact !== "string" && fact.mutation) || !previousKeys.has(factKey(soulFactText(fact))));
  // The queue owns its lifetime; a finished capture's AbortSignal must not cancel saving.
  const recoveryKey = params.recoveryKey ?? `${RECOVERY_PREFIX}${crypto.randomUUID()}`;
  const stagingOrder = params.stagingOrder ?? Math.max(Date.now(), lastStagingOrder + 1);
  lastStagingOrder = Math.max(lastStagingOrder, stagingOrder);
  const checkpoint = SecureResourceCacheService.writeRequired({ userId: params.userId,
    resourceKey: recoveryKey, vaultKey: params.vaultKey, ttlMs: 7 * 24 * 60 * 60 * 1000,
    ...(receiptGeneration === undefined ? {} : { ownerGeneration: receiptGeneration }),
    value: { version: 1, userId: params.userId, facts: newFacts, confirmation: params.confirmation, stagingOrder,
      ...(params.completeKycIntake ? { completeKycIntake: true } : {}),
      ...(params.replaceSource ? { replaceSource: params.replaceSource, receiptGeneration, ...(params.receiptSnapshotFence ? { receiptSnapshotFence: params.receiptSnapshotFence } : {}) } : {}) },
  }).catch(() => undefined); // Cloud saving still works when device storage is unavailable.
  queue.jobs.push({ ...params, receiptGeneration, facts: newFacts, beforeEffect: assertCurrent, recoveryKey, checkpoint, onCommitted,
    idempotencyScope: recoveryKey });
  syncQueues.set(params.userId, queue);
  cacheDocument({ ...existing, markdown: next.markdown, updatedAt: new Date().toISOString(), syncStatus: "saving",
    sourceSummaries: next.sourceSummaries,
    deletedFactLabels: deletedLabelsAfter(existing.markdown, next.markdown, existing.deletedFactLabels),
    kycIntakeCompletedAt: existing.kycIntakeCompletedAt ?? (params.completeKycIntake ? new Date().toISOString() : null) });
  void flushMarkdownMemory(params.userId, queue);
  return { success: true, saved: next.saved, markdown: next.markdown };
}

/** Decrypt pending device checkpoints once at unlock, then replay with fresh authority. */
export function recoverMarkdownMemorySync(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string;
  beforeEffect?: () => Promise<void>;
}): Promise<void> {
  const epoch = snapshotVaultSessionEpoch();
  const owner = snapshotValidatedAuthSessionOwner();
  const key = `${params.userId}:${epoch}`;
  const existing = recoveryLoads.get(key);
  if (existing) return existing;
  const assertCurrent = async () => {
    await params.beforeEffect?.();
    if (!isVaultSessionEpochCurrent(epoch) || !owner || owner.userId !== params.userId || !isValidatedAuthSessionOwnerCurrent(owner))
      throw new DOMException("Memory recovery session changed", "AbortError");
  };
  const recovery = (async () => {
    let readFailed = false;
    try {
      await assertCurrent();
      const recovered: { recoveryKey: string; pending: MemoryCheckpoint }[] = [];
      for (const recoveryKey of await SecureResourceCacheService.listResourceKeys(params.userId, RECOVERY_PREFIX)) {
        await assertCurrent();
        if (syncQueues.get(params.userId)?.jobs.some(job => job.recoveryKey === recoveryKey)) continue;
        const pending = await SecureResourceCacheService.readRequired<MemoryCheckpoint>({
          ...params, resourceKey: recoveryKey,
        }).catch((error: unknown) => {
          // Held: expired by this device's clock, or undecryptable. Replaying the rest stays safe because
          // corrections match exact bullets and fail closed when staged. Other errors may clear, so stop.
          if (!(error instanceof RecoveryCheckpointUnreadableError)) readFailed = true;
          return null;
        });
        await assertCurrent();
        if (!pending || pending.version !== 1 || pending.userId !== params.userId || !Array.isArray(pending.facts) ||
          pending.facts.some(fact => !isSoulFact(fact)) || !pending.confirmation ||
          (pending.stagingOrder !== undefined && (!Number.isSafeInteger(pending.stagingOrder) || pending.stagingOrder < 0)) ||
          (pending.completeKycIntake !== undefined && typeof pending.completeKycIntake !== "boolean") ||
          (pending.replaceSource !== undefined && !isReplaceSource(pending.replaceSource)) ||
          (pending.receiptSnapshotFence !== undefined && !isReceiptSnapshotFence(pending.receiptSnapshotFence))) continue;
        if (pending.replaceSource) {
          // A receipt summary from a reset or superseded snapshot can never apply: retire it, as the live queue does.
          let dead = !pending.receiptSnapshotFence || pending.receiptGeneration === undefined || pending.receiptGeneration !== (await SecureDurableResourceService.version(params.userId, "mail_receipt_memory.v1")).generation;
          try { if (!dead) assertLightweightReceiptFacts(pending.facts); } catch { dead = true; }
          if (!dead) dead = await assertReceiptWriteFence({ ...pending, userId: params.userId }).then(() => false, (error: unknown) => { if (error instanceof ReceiptWriteInvalidatedError) return true; throw error; });
          if (dead) { await SecureResourceCacheService.invalidateResource(params.userId, recoveryKey); continue; }
        }
        recovered.push({ recoveryKey, pending });
      }
      // An earlier envelope that may still become readable could be a prerequisite for a later correction.
      if (readFailed) { recoveryLoads.delete(key); return; }
      recovered.sort((a, b) => (a.pending.stagingOrder ?? 0) - (b.pending.stagingOrder ?? 0));
      for (const { recoveryKey, pending } of recovered) {
        await assertCurrent();
        const committed = await checkpointCommitted(params, recoveryKey);
        await assertCurrent();
        if (committed) {
          // A cached encrypted snapshot may predate this committed import.
          // Reconcile before retiring its recovery proof; never replay its facts.
          requestMemoryReconciliation(params.userId);
          const queue = syncQueues.get(params.userId);
          if (queue?.running || queue?.jobs.length) { readFailed = true; continue; }
          const refreshed = await loadMarkdownMemory({ ...params, forceRefresh: true });
          await assertCurrent();
          if (!refreshed) { readFailed = true; continue; }
          await SecureResourceCacheService.invalidateResourceRequired(params.userId, recoveryKey);
          continue;
        }
        await stageMarkdownMemoryFacts({ ...params, facts: pending.facts, confirmation: pending.confirmation,
          completeKycIntake: pending.completeKycIntake, replaceSource: pending.replaceSource, receiptGeneration: pending.receiptGeneration, receiptSnapshotFence: pending.receiptSnapshotFence, stagingOrder: pending.stagingOrder, recoveryKey, beforeEffect: assertCurrent });
      }
      if (readFailed || syncQueues.get(params.userId)?.running) recoveryLoads.delete(key);
    } catch { recoveryLoads.delete(key); /* Retry discovery after a transient storage failure. */ }
  })();
  recoveryLoads.set(key, recovery);
  return recovery;
}

/** Retry retained RAM-only work using the currently authorized unlocked session. */
export async function retryMarkdownMemorySync(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string; beforeEffect: () => Promise<void>;
}): Promise<void> {
  await params.beforeEffect();
  await recoverMarkdownMemorySync(params);
  const queue = syncQueues.get(params.userId);
  if (!queue || !isVaultSessionEpochCurrent(queue.epoch)) return;
  queue.jobs = queue.jobs.map(job => ({ ...job, vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken,
    beforeEffect: params.beforeEffect }));
  if (queue.timer) clearTimeout(queue.timer);
  queue.timer = undefined; queue.retries = 0;
  void flushMarkdownMemory(params.userId, queue);
}

/** Called only after the vault verified a renewal for the same owner and key. */
export function renewMarkdownMemorySession(params: {
  userId: string; previousEpoch: number; vaultKey: string; vaultOwnerToken: string; beforeEffect: () => Promise<void>;
}): void {
  const entry = cache.get(params.userId);
  if (!entry || entry.vaultEpoch !== params.previousEpoch) return;
  cache.set(params.userId, { ...entry, vaultEpoch: snapshotVaultSessionEpoch() });
  if (isMemoryV2Markdown(entry.markdown)) {
    noteStoredMemoryV2(params.userId);
  }
  observeMemoryChanges(params);
  const queue = syncQueues.get(params.userId);
  if (queue) {
    // Withdraw old work. Its late completion cannot publish into the new queue.
    if (queue.timer) clearTimeout(queue.timer);
    const jobs = queue.jobs.map(job => ({ ...job, vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken, beforeEffect: params.beforeEffect, needsReceiptLookup: true }));
    queue.jobs.length = 0;
    const renewed = { epoch: snapshotVaultSessionEpoch(), jobs, running: false, retries: 0 };
    syncQueues.set(params.userId, renewed);
    void flushMarkdownMemory(params.userId, renewed);
  }
  notifyMemory(params.userId);
}

/** Replace only the document the owner actually edited, including after CAS retries. */
export async function replaceMarkdownMemoryDocument(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  markdown: string;
  expectedMarkdown: string;
  expectedPersisted: boolean;
  beforeEffect: () => Promise<void>;
  /** Version-history label for the document this write replaces. */
  revisionReason?: "owner_edit" | "restore" | "undo" | "older_notes";
  corePagePrivacy?: Readonly<Record<string, MemoryPageSensitivity>>;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<{ success: boolean; conflict?: boolean; markdown?: string; message?: string }> {
  return replaceMarkdownMemory({ ...params, revisionReason: params.revisionReason ?? "owner_edit",
    confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" } });
}

/** The same replacement/CAS authority as the editor, without claiming a manual edit. */
export async function replaceChatMarkdownMemory(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string;
  markdown: string; expectedMarkdown: string; expectedPersisted: boolean;
  expectedCheckpoint: ChatMemoryCheckpoint; checkpoint: ChatMemoryCheckpoint;
  confirmation: PkmWriteAuthorization; beforeEffect: () => Promise<void>;
  /** v2 version-history label for the document this write replaces. */
  revisionReason?: string;
  /** Explicit forget/removal intent (even in a mixed forget + add turn). */
  forget?: boolean;
  /** The file this write came from. */
  upload?: { name: string; text: string };
}): Promise<{ success: boolean; conflict?: boolean; markdown?: string; message?: string }> {
  return replaceMarkdownMemory(params);
}

/** The bounded v2 version history (newest first). Read straight from the encrypted domain. */
export async function loadMemoryV2Revisions(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string;
}): Promise<MemoryV2Revision[]> {
  const snapshot = await PkmDomainResourceService.getStaleFirst({
    userId: params.userId, domain: MARKDOWN_MEMORY_DOMAIN, vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken, forceRefresh: true, backgroundRefresh: false,
  });
  return readMemoryV2Revisions(record(record(snapshot?.data)[MEMORY_V2_SLOT])._revisions);
}

/** Which uploaded files each page's facts came from, by page slug. */
export async function loadMemoryUploads(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string; pages: readonly { slug: string; body: string }[];
}): Promise<Record<string, string[]>> {
  const snapshot = await PkmDomainResourceService.getStaleFirst({
    userId: params.userId, domain: MARKDOWN_MEMORY_DOMAIN, vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken, backgroundRefresh: false,
  });
  const index = record(snapshot?.data)[MEMORY_V3_SLOT];
  const names = await Promise.all(params.pages.map(async (page) => [page.slug, await uploadsCitedBy(index, page.body)] as const));
  return Object.fromEntries(names.filter(([, files]) => files.length));
}

/** Everything the older-notes merge needs, read together so it judges one moment. Null unless memory is paged. */
export async function loadOlderNotesSource(params: { userId: string; vaultKey: string; vaultOwnerToken: string }) {
  const snapshot = await PkmDomainResourceService.getStaleFirst({
    userId: params.userId, domain: MARKDOWN_MEMORY_DOMAIN, vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken, forceRefresh: true, backgroundRefresh: false,
  });
  const root = record(snapshot?.data);
  const stored = snapshot ? await openStoredDocument(params.userId, root, { mutateCache: false }) : null;
  if (!stored || !isMemoryV2Markdown(stored.markdown)) return null;
  const text = (value: unknown) => typeof value === "string" ? value : "";
  const sensitivity = readMemorySensitivity(root[MEMORY_SENSITIVITY_SLOT]);
  const provenance = memoryProvenance(root[MEMORY_V3_SLOT]);
  return { current: stored.markdown, checkpoint: stored.chatMemoryCheckpoint, updatedAt: stored.updatedAt, deletedFactLabels: stored.deletedFactLabels, index: root[MEMORY_V3_SLOT],
    revisions: readMemoryV2Revisions(record(root[MEMORY_V2_SLOT])._revisions),
    pageSensitivity: sensitivity ? { ...sensitivity.pages } : {},
    ...(provenance ? { provenance } : {}),
    classic: { memory: text(root.markdown), identity: text(root.identity_markdown), soul: text(root.soul_markdown) } };
}

export async function setAskBeforeSavingMemory(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string; enabled: boolean;
}): Promise<boolean> {
  const epoch = snapshotVaultSessionEpoch();
  const result = await PkmWriteCoordinator.savePreparedDomain({
    userId: params.userId, domain: MARKDOWN_MEMORY_DOMAIN, vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken,
    confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before save", "AbortError");
    },
    mayPublish: () => isVaultSessionEpochCurrent(epoch),
    build: async (context) => {
      const root = record(context.currentDomainData);
      const stored = await openStoredDocument(params.userId, root);
      const updatedAt = new Date().toISOString();
      // The setting never stands alone: a domain without a document does not open.
      const document = stored && typeof record(root[MEMORY_V2_SLOT]).markdown === "string" ? {}
        : await storedDocumentFields(root, { markdown: stored?.markdown ?? emptyMemoryV2(), sourceSummaries: stored?.sourceSummaries ?? {},
            checkpoint: stored?.chatMemoryCheckpoint ?? readChatCheckpoint(null), updatedAt });
      return {
        domainData: { ...root, schema_version: MARKDOWN_MEMORY_SCHEMA, ...document, [ASK_BEFORE_SAVING_KEY]: params.enabled, updated_at: updatedAt },
        summary: { schema_version: MARKDOWN_MEMORY_SCHEMA, storage_mode: "encrypted_markdown",
          character_count: stored?.markdown.length ?? 0, updated_at: updatedAt },
      };
    },
  });
  if (!result.success || !isVaultSessionEpochCurrent(epoch)) return false;
  askBeforeSaving.set(params.userId, params.enabled);
  const cached = peekMarkdownMemory(params.userId);
  if (params.enabled && cached && isMemoryV2Markdown(cached.markdown)) {
    void import("@/lib/services/pod-memory-document-sync").then(({ syncMemoryDocumentToPod }) => {
      if (!isVaultSessionEpochCurrent(epoch)) return false;
      return syncMemoryDocumentToPod({
        userId: params.userId,
        markdown: cached.markdown,
        updatedAt: cached.updatedAt,
        ...(cached.provenance ? { provenance: cached.provenance } : {}),
        pageSensitivity: cached.pageSensitivity ?? {},
        exchange: false,
      });
    }).catch(() => undefined);
  }
  notifyMemory(params.userId);
  return true;
}

async function replaceMarkdownMemory(params: {
  userId: string; vaultKey: string; vaultOwnerToken: string;
  markdown: string; expectedMarkdown: string; expectedPersisted: boolean;
  confirmation: PkmWriteAuthorization; beforeEffect: () => Promise<void>;
  expectedCheckpoint?: ChatMemoryCheckpoint; checkpoint?: ChatMemoryCheckpoint;
  revisionReason?: string;
  forget?: boolean;
  upload?: { name: string; text: string };
  corePagePrivacy?: Readonly<Record<string, MemoryPageSensitivity>>;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<{ success: boolean; conflict?: boolean; markdown?: string; message?: string }> {
  const local = peekMarkdownMemory(params.userId);
  if (local && local.markdown !== params.expectedMarkdown) return { success: false, conflict: true, message: "memory.md changed while you were editing. Your draft is still here." };
  const previousQueue = syncQueues.get(params.userId);
  if (previousQueue?.running || previousQueue?.jobs.length) return { success: false, message: "Your latest memories haven't finished syncing. Your draft is still here; retry sync before saving changes." };
  const withoutSecrets = omitCredentialsFromMemory(params.markdown);
  const isAlreadyValidV2 =
    isMemoryV2Markdown(params.expectedMarkdown) &&
    isMemoryV2Markdown(withoutSecrets) &&
    parseMemoryV2(withoutSecrets).ok;
  const cleaned = withoutSecrets.trimEnd();
  // A paged document stays paged whatever the writer sent; preserve exact bytes (CRLF,
  // trailing whitespace, untouched page formatting) when already valid v2.
  const markdown = isAlreadyValidV2
    ? withoutSecrets
    : isMemoryV2Markdown(params.expectedMarkdown)
      ? repairMemoryV2(`${cleaned}\n`)
      : cleaned.trim() ? `${cleaned}\n` : "";
  if (params.revisionReason !== "restore" && params.revisionReason !== "undo" &&
      addsInvalidMemoryDate(params.expectedMarkdown, markdown)) {
    return { success: false, message: INVALID_MEMORY_DATE };
  }
  if (markdown.length > MAX_MARKDOWN_MEMORY_CHARS) {
    return { success: false, message: "memory.md is too long. Shorten it before saving." };
  }
  const epoch = snapshotVaultSessionEpoch();
  const seed = peekMarkdownMemory(params.userId)?.markdown ?? "";
  // Reserve even an empty queue: a new automatic fact must wait behind this edit.
  const queue: SyncQueue = previousQueue ?? { epoch, jobs: [], running: false, retries: 0 };
  if (queue.timer) clearTimeout(queue.timer);
  queue.timer = undefined; queue.running = true;
  syncQueues.set(params.userId, queue);
  const releaseQueue = () => {
    if (syncQueues.get(params.userId) !== queue) return;
    queue.running = false;
    publishSyncStatus(params.userId);
    if (queue.retries <= 3) void flushMarkdownMemory(params.userId, queue);
  };
  let conflict = false;
  let undoBlockedByFence = false;
  let writtenFields: Record<string, unknown> = {};
  let kycIntakeCompletedAt = local?.kycIntakeCompletedAt ?? null;
  let sourceSummaries = local?.sourceSummaries ?? {};
  let deletedFactLabels = local?.deletedFactLabels ?? [];
  let pwmClaims = local?.pwmClaims ?? {};
  let chatMemoryCheckpoint = local?.chatMemoryCheckpoint ?? readChatCheckpoint(null);
  const result = await PkmWriteCoordinator.savePreparedDomain({
    userId: params.userId,
    domain: MARKDOWN_MEMORY_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    confirmation: params.confirmation,
    beforeEffect: params.beforeEffect,
    mayPublish: () => isVaultSessionEpochCurrent(epoch),
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    build: async (context) => {
      const stored = await openStoredDocument(params.userId, context.currentDomainData);
      kycIntakeCompletedAt = stored?.kycIntakeCompletedAt ?? kycIntakeCompletedAt;
      sourceSummaries = stored?.sourceSummaries ?? sourceSummaries;
      deletedFactLabels = stored?.deletedFactLabels ?? deletedFactLabels;
      pwmClaims = stored?.pwmClaims ?? pwmClaims;
      chatMemoryCheckpoint = stored?.chatMemoryCheckpoint ?? chatMemoryCheckpoint;
      if (
        (params.revisionReason === "pod_background" || params.revisionReason === "app_feed") &&
        asksBeforeSavingMemory(params.userId)
      )
        throw new Error("MEMORY_REVIEW_REQUIRED");
      const currentMarkdown = stored?.markdown ?? seed;
      if ((params.expectedPersisted && !stored) || currentMarkdown !== params.expectedMarkdown ||
        (peekMarkdownMemory(params.userId)?.markdown ?? params.expectedMarkdown) !== params.expectedMarkdown ||
        (params.expectedCheckpoint && JSON.stringify(chatMemoryCheckpoint) !== JSON.stringify(params.expectedCheckpoint))) {
        conflict = true;
        throw new Error("Markdown memory changed during editing.");
      }
      // Restore and Undo must never resurrect a fact the owner previously forgot.
      // For Undo, reject BEFORE writing if the deletion fence would strip the intended
      // restoration so shortened items are never lost and Undo never announces false success.
      const priorV3 = readMemoryV3(record(context.currentDomainData)[MEMORY_V3_SLOT]);
      const forgottenFence = priorV3?.forgotten?.length ? priorV3.forgotten : [];
      const overflowBloom = priorV3?.overflow_bloom;
      const exemptIds = new Set<string>([
        ...Object.keys(priorV3?.claims ?? {}),
        ...(priorV3?.readded_over_bloom ?? []),
      ]);
      let nextMarkdown = markdown;
      if (
        (params.revisionReason === "restore" || params.revisionReason === "undo") &&
        isMemoryV2Markdown(markdown) &&
        (forgottenFence.length || overflowBloom)
      ) {
        const filtered = await filterMarkdownAgainstTombstones(markdown, forgottenFence, {
          overflowBloom,
          exemptIds,
        });
        if (params.revisionReason === "undo" && filtered.removedCount > 0) {
          undoBlockedByFence = true;
          throw new Error("MEMORY_REMOVED_FACT");
        }
        nextMarkdown = filtered.markdown;
      }
      deletedFactLabels = deletedLabelsAfter(currentMarkdown, nextMarkdown, deletedFactLabels);
      // Chat facts still waiting are withdrawn so they cannot bring back what the
      // owner removed. A paged edit that only adds lines removed nothing.
      const removesNothing = isMemoryV2Markdown(currentMarkdown) && onlyAddsTo(withoutMarkers(currentMarkdown), withoutMarkers(nextMarkdown));
      const onlyDeletes = !removesNothing && isMemoryV2Markdown(currentMarkdown) && onlyAddsTo(withoutMarkers(nextMarkdown), withoutMarkers(currentMarkdown));
      const isForget = Boolean(params.forget) || Boolean(params.revisionReason?.includes("forget")) || onlyDeletes;
      chatMemoryCheckpoint = params.checkpoint ?? { ...chatMemoryCheckpoint,
        editGeneration: chatMemoryCheckpoint.editGeneration + (removesNothing ? 0 : 1) };
      const updatedAt = new Date().toISOString();
      // v2: keep a bounded version history of the document being replaced.
      const priorRevisions = record(record(context.currentDomainData)[MEMORY_V2_SLOT])._revisions;
      const revisions = isMemoryV2Markdown(currentMarkdown) && currentMarkdown !== nextMarkdown
        ? pushMemoryV2Revision(priorRevisions, currentMarkdown, params.revisionReason ?? "update")
        : readMemoryV2Revisions(priorRevisions);
      writtenFields = await storedDocumentFields(context.currentDomainData, { markdown: nextMarkdown, sourceSummaries,
        checkpoint: chatMemoryCheckpoint, revisions, updatedAt, origin: originOf(params.revisionReason), forget: isForget, upload: params.upload,
        corePagePrivacy: params.corePagePrivacy });
      const committedMarkdown = isMemoryV2Markdown(nextMarkdown) && typeof record(writtenFields[MEMORY_V2_SLOT]).markdown === "string"
        ? String(record(writtenFields[MEMORY_V2_SLOT]).markdown)
        : nextMarkdown;
      return {
        domainData: { ...context.currentDomainData, schema_version: MARKDOWN_MEMORY_SCHEMA,
          ...writtenFields,
          _deleted_fact_labels: deletedFactLabels, updated_at: updatedAt,
          ...(Object.keys(pwmClaims).length ? { _pwm_claims: pwmClaims } : {}) },
        summary: { schema_version: MARKDOWN_MEMORY_SCHEMA, storage_mode: "encrypted_markdown", character_count: committedMarkdown.length, updated_at: updatedAt },
      };
    },
  }).catch(error => {
    if (undoBlockedByFence) {
      return { success: false as const, message: "That item was forgotten and cannot be restored with Undo. Edit memory directly to add it back." };
    }
    releaseQueue();
    throw error;
  });
  if (conflict) {
    releaseQueue();
    return { success: false, conflict: true, message: "memory.md changed while you were editing. Your draft is still here. Copy your changes, then reload the latest version." };
  }
  if (undoBlockedByFence) {
    releaseQueue();
    return { success: false, message: "That item was forgotten and cannot be restored with Undo. Edit memory directly to add it back." };
  }
  if (!result.success) { releaseQueue(); return { success: false, message: result.message }; }
  try { await params.beforeEffect(); } catch (error) { releaseQueue(); throw error; }
  if (!isVaultSessionEpochCurrent(epoch)) { releaseQueue(); return { success: false, message: "Unlock your vault to reopen memory.md." }; }
  noteProvenance(params.userId, writtenFields);
  const replacedSensitivity = readMemorySensitivity(record(writtenFields)[MEMORY_SENSITIVITY_SLOT]);
  const replacedProvenance = memoryProvenance(record(writtenFields)[MEMORY_V3_SLOT]);
  const boundReplacedSensitivity = replacedSensitivity ? { ...replacedSensitivity.pages } : {};
  const savedMarkdown = isMemoryV2Markdown(markdown) && typeof record(writtenFields[MEMORY_V2_SLOT]).markdown === "string"
    ? String(record(writtenFields[MEMORY_V2_SLOT]).markdown)
    : markdown;
  const pending = applyPendingMemory(savedMarkdown, sourceSummaries, queue.jobs);
  cacheDocument({ userId: params.userId, markdown: pending.markdown, verbatimMarkdown: true, sourceSummaries: pending.sourceSummaries, deletedFactLabels, pwmClaims, chatMemoryCheckpoint, updatedAt: result.updatedAt ?? new Date().toISOString(), dataVersion: result.dataVersion, persisted: true, syncStatus: syncStatus(params.userId),
    pageSensitivity: boundReplacedSensitivity, provenance: replacedProvenance,
    kycIntakeCompletedAt: queue.jobs.some(job => job.completeKycIntake)
      ? peekMarkdownMemory(params.userId)?.kycIntakeCompletedAt ?? kycIntakeCompletedAt : kycIntakeCompletedAt });
  releaseQueue();
  copyToSandbox(params.userId, savedMarkdown, result.updatedAt ?? new Date().toISOString(), boundReplacedSensitivity, replacedProvenance);
  return { success: true, markdown: savedMarkdown };
}

export function markdownMemoryToAgentContext(
  memory: CachedMarkdownMemory,
): AgentPkmContext {
  const excluded = new Set<string>();
  if (!memory.verbatimMarkdown) for (const source of Object.values(memory.sourceSummaries ?? {})) for (const fact of source.facts) {
    try { assertLightweightReceiptFacts([fact]); } catch { excluded.add(fact); }
  }
  const retained = memory.markdown.split("\n").filter(line => !excluded.has(line.trim().replace(/^[-*]\s+/, ""))).join("\n");
  // #9370 Decision 5: `memory.md` and `identity.md` are owner evidence only;
  // `soul.md` persona/voice routes strictly through the closed OwnerStyleSettings
  // channel so freeform Markdown can never act as authored system instructions.
  // v2: the single document already contains every page (memory, identity,
  // soul and wiki pages). Legacy per-file fields are retired and never sent.
  const hidden = new Set((memory.deletedFactLabels ?? []).map(soulFactKey));
  // Legacy identity.md is only a fallback. The current document owns corrections.
  const project = (text: string) => rewriteOwnerLabels(text, (key, line) => {
    if (hidden.has(key)) return null;
    if (!IDENTITY_LABELS.has(key)) return line;
    hidden.add(key);
    return line;
  });
  const markdown = project(retained);
  const paged = isMemoryV2Markdown(markdown);
  const extraSections: string[] = [];
  const identity = !paged && memory.identityMarkdown ? project(memory.identityMarkdown).trim() : "";
  if (identity) extraSections.push(`## Identity (identity.md)\n\n${identity}`);
  const combinedText = extraSections.length > 0
    ? [markdown.trimEnd(), ...extraSections].filter(Boolean).join("\n\n").slice(0, MAX_MARKDOWN_MEMORY_CHARS)
    : paged && isMemoryV2Blank(markdown) ? "" : markdown;
  const bulletCount = combinedText.split("\n").filter((line) => /^\s*[-*]\s+/.test(line)).length;
  const usedChars = combinedText.length;
  return {
    text: combinedText,
    domains: [MARKDOWN_MEMORY_DOMAIN],
    totalAttributes: bulletCount,
    updatedAt: memory.updatedAt,
    detailCount: bulletCount,
    source: "decrypted_session_pkm",
    mode: "full",
    ...(memory.pageSensitivity ? { pageSensitivity: { ...memory.pageSensitivity } } : {}),
    coverage: {
      totalFactCount: bulletCount,
      matchedFactCount: bulletCount,
      selectedFactCount: bulletCount,
      omittedFactCount: 0,
      domainCount: 1,
      listedDomainCount: 1,
      omittedDomainCount: 0,
      skippedFactCount: 0,
      safetyOmittedNodeCount: 0,
      budgetChars: MAX_MARKDOWN_MEMORY_CHARS,
      usedChars,
      clipped: false,
      inventoryOnly: false,
      valueTruncatedCount: 0,
    },
  };
}

export function clearMarkdownMemory(userId?: string): void {
  memoryGeneration += 1;
  for (const [ownerId, queue] of syncQueues) {
    if (userId && userId !== ownerId) continue;
    if (queue.timer) clearTimeout(queue.timer);
    queue.jobs.length = 0;
    syncQueues.delete(ownerId);
  }
  loads.clear();
  recoveryLoads.clear();
  for (const [ownerId, observer] of observers) {
    if (userId && userId !== ownerId) continue;
    observer.unsubscribe(); observers.delete(ownerId);
  }
  if (userId) { cache.delete(userId); askBeforeSaving.delete(userId); provenanceByOwner.delete(userId); sensitivityByOwner.delete(userId); }
  else { cache.clear(); askBeforeSaving.clear(); provenanceByOwner.clear(); sensitivityByOwner.clear(); }
  if (userId) notifyMemory(userId);
  else listeners.forEach((_entries, ownerId) => notifyMemory(ownerId));
}
