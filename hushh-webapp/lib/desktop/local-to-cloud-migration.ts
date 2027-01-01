// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { clearAgentChatHistoryCache } from "@/lib/agent/agent-chat-history-cache";
import { dispatchAgentChatHistoryInvalidated } from "@/lib/agent/agent-chat-history-events";
import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import type {
  LocalChatMessage,
  LocalChatSummary,
  LocalFile,
  LocalFileName,
  LocalPlans,
  LocalSchedule,
  LocalTask,
} from "@/lib/desktop/agent";
import { LOCAL_FILE_NAMES } from "@/lib/desktop/agent";
import type { LocalItem } from "@/lib/desktop/library";
import { clearFilesCache } from "@/lib/files/files-cache";
import type { FileEntry } from "@/lib/files/service";
import {
  clearCoreAgentMarkdownCache,
  loadCoreAgentMarkdownFile,
  saveCoreAgentMarkdownFile,
  type CoreAgentMarkdownId,
} from "@/lib/pkm/agent-core-markdown-files";
import {
  isMemoryV2Markdown,
  parseMemoryV2,
  readMemoryV2Page,
  repairMemoryV2,
} from "@/lib/pkm/memory-v2";
import {
  MEMORY_SENSITIVITY_SLOT,
  MEMORY_V3_SLOT,
  filterMarkdownAgainstTombstones,
  readMemorySensitivity,
  readMemoryV3,
  type MemoryPageSensitivity,
} from "@/lib/pkm/memory-v3";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { ApiService } from "@/lib/services/api-service";
import { ONE_TASK_TEMPLATE } from "@/lib/services/pod-scheduled-tasks";
import {
  TODO_LIST_PKM_DOMAIN,
  TodoListPkmService,
  createTodo,
  readLocalMigrationReceipt,
  readTodoListState,
  type LocalMigrationVerificationReceipt,
} from "@/lib/services/todo-list-pkm-service";
import { base64ToBytes, bytesToBase64 } from "@/lib/vault/base64";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";
import { hexToBytes } from "@/lib/vault/passphrase-key";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export const ONE_APP_NAME = "hussh_one";
export const CHAT_KEY_LABEL = "hussh-one-chat-v1";
export const CHAT_CIPHERTEXT_PREFIX = "hussh-chat-v1:";
export const MAX_SEALED_SESSION_BYTES = 1024 * 1024;
export const MIGRATION_FILE_CHUNK_BYTES = 4 * 1024 * 1024;
export const MIGRATION_CHECKPOINT_PREFIX = "hushh.local_to_cloud_migration.v1.";
export const MIGRATION_PAUSED_SCHEDULES_PREFIX = "hushh.local_paused_schedules.v1.";
export const MIGRATION_DEVICE_ID_KEY = "hushh.desktop_device_id.v1";
const SESSION_CHUNK_TITLE_MARGIN_BYTES = 1024;

const VAULT_KEY_HEX_RE = /^[0-9a-f]{64}$/i;
const SESSION_ID_SAFE_RE = /^[A-Za-z0-9_.:-]{1,256}$/;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export type MigrationCategory =
  | "chats"
  | "folders"
  | "files"
  | "coreFiles"
  | "tasks"
  | "schedules";

export type CoreFileConflictChoice = "keep_cloud" | "keep_local" | "merge_both";

export type FileConflictChoice = "keep_cloud" | "keep_local_rename" | "skip";

export type MigrationItemStatus = "done" | "skipped" | "failed";

export type MigrationVerificationStatus =
  | "not_started"
  | "in_progress"
  | "paused"
  | "failed"
  | "awaiting_second_device_verification"
  | "verified_on_second_device";

export type MigrationPrivacyLevel = "private" | "standard";

export interface SealedMigrationChatSession {
  app_name: string;
  user_id: string;
  session_id: string;
  payload_ciphertext: string;
  payload_iv: string;
  payload_tag: string;
  payload_algorithm: "aes-256-gcm";
  revision: number;
  updated_at: string;
}

export interface AdkSessionDocument {
  id: string;
  appName: string;
  userId: string;
  state: Record<string, unknown>;
  events: Array<{
    id: string;
    invocationId: string;
    author: "user" | "hussh_one";
    timestamp: number;
    content: {
      role: "user" | "model";
      parts: Array<{ text: string }>;
    };
  }>;
  lastUpdateTime: number;
}

export interface LocalToCloudConflict {
  id: string;
  category: MigrationCategory;
  localId: string;
  label: string;
  kind:
    | "core_file_diff"
    | "duplicate_file"
    | "already_imported_chat"
    | "already_imported_item";
  detail: string;
  requiresChoice: boolean;
  preservedPrivacy?: MigrationPrivacyLevel;
}

export interface LocalToCloudCategoryCounts {
  chats: number;
  folders: number;
  files: number;
  coreFiles: number;
  tasks: number;
  schedules: number;
}

export interface LocalToCloudCheckpointItem {
  category: MigrationCategory;
  itemId: string;
  contentHash: string;
  status: MigrationItemStatus;
  cloudId?: string;
  reason?: string;
}

export interface LocalToCloudCheckpoint {
  schemaVersion: 1;
  ownerId: string;
  migrationId?: string;
  sourceDeviceId?: string;
  verificationStatus: MigrationVerificationStatus;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  verifiedAt?: string;
  verifiedDeviceLabel?: string;
  items: Record<string, LocalToCloudCheckpointItem>;
  folderIdMap: Record<string, string>;
  conflictChoices: Record<string, CoreFileConflictChoice>;
  fileConflictChoices?: Record<string, FileConflictChoice>;
}

export interface NonTransferableChatMetadata {
  pictures: number;
  cards: number;
  ratings: number;
}

export interface LocalToCloudPreview {
  counts: LocalToCloudCategoryCounts;
  totalItems: number;
  excludedTrashedCount: number;
  excludedForgottenLinesCount: number;
  nonTransferableMetadata: NonTransferableChatMetadata;
  conflicts: LocalToCloudConflict[];
  stricterPrivacyCount: number;
  canResume: boolean;
  checkpoint: LocalToCloudCheckpoint | null;
}

export interface LocalToCloudProgress {
  phase:
    | "idle"
    | "previewing"
    | "running"
    | "paused"
    | "failed"
    | "awaiting_second_device_verification"
    | "verified_on_second_device";
  completed: number;
  skipped: number;
  failed: number;
  total: number;
  currentCategory: MigrationCategory | null;
  byCategory: Record<MigrationCategory, { done: number; skipped: number; failed: number; total: number }>;
  error?: string;
}

export interface LocalToCloudMigrationResult {
  status:
    | "awaiting_second_device_verification"
    | "paused"
    | "failed"
    | "vault_locked";
  imported: LocalToCloudCategoryCounts;
  skipped: number;
  failed: number;
  checkpoint: LocalToCloudCheckpoint | null;
  error?: string;
}

export interface CheckpointStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Narrow read-only surface over the local desktop vault. Never exposes mutate or delete calls. */
export interface ReadOnlyLocalMigrationReader {
  vaultStatus(): Promise<"none" | "locked" | "unlocked">;
  listChats(): Promise<LocalChatSummary[]>;
  openChat(chatId: string): Promise<LocalChatMessage[]>;
  listFiles(): Promise<LocalFile[]>;
  listPlans(): Promise<LocalPlans>;
  listLibrary(): Promise<LocalItem[]>;
  readLibraryFile(id: string): Promise<Uint8Array>;
}

export interface CloudCoreFileState {
  markdown: string;
  storedMarkdown: string;
  persisted: boolean;
  isDefaultTemplate: boolean;
  updatedAt: string | null;
  privacyLevel: MigrationPrivacyLevel;
}

export interface CloudMemoryContext {
  coreFiles: Record<LocalFileName, CloudCoreFileState>;
  forgottenTombstones: string[];
  overflowBloom?: string;
  exemptIds: ReadonlySet<string>;
  pageSensitivity: Record<string, MemoryPageSensitivity>;
}

export interface CloudLibrarySnapshot {
  /** Keyed by `${parentPath}/${name}` for folders and files. */
  entriesByPath: Map<string, FileEntry>;
}

export interface CloudMigrationState {
  existingSessionIds: Set<string>;
  library: CloudLibrarySnapshot;
  memory: CloudMemoryContext;
  existingTaskIds: Set<string>;
  existingScheduleRequestIds: Set<string>;
  existingScheduleTitles: Set<string>;
}

export interface CloudMigrationAdapter {
  readState(params: {
    ownerId: string;
    cloudVaultKey: string;
    vaultOwnerToken: string;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }): Promise<CloudMigrationState>;
  importChatSession(params: {
    ownerId: string;
    cloudVaultKey: string;
    session: SealedMigrationChatSession;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }): Promise<{ imported: number; skipped: number }>;
  createFolder(params: {
    name: string;
    parent: string;
    requestId: string;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }): Promise<FileEntry>;
  uploadFile(params: {
    name: string;
    parent: string;
    requestId: string;
    bytes: Uint8Array;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }): Promise<FileEntry>;
  saveCoreFile(params: {
    ownerId: string;
    cloudVaultKey: string;
    vaultOwnerToken: string;
    docId: CoreAgentMarkdownId;
    markdown: string;
    expectedStoredMarkdown: string;
    expectedPersisted: boolean;
    privacyLevel: MigrationPrivacyLevel;
    assertCurrent: () => void;
  }): Promise<{ saved: boolean; conflict?: boolean; message?: string }>;
  createTask(params: {
    ownerId: string;
    cloudVaultKey: string;
    vaultOwnerToken: string;
    taskId: string;
    sourceId: string;
    task: LocalTask;
    assertCurrent: () => void;
  }): Promise<{ saved: boolean }>;
  createSchedule(params: {
    requestId: string;
    schedule: LocalSchedule;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }): Promise<{ saved: boolean; skippedReason?: string }>;
  readVerificationReceipt?(params: {
    ownerId: string;
    cloudVaultKey: string;
    vaultOwnerToken: string;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }): Promise<LocalMigrationVerificationReceipt | null>;
  saveVerificationReceipt?(params: {
    ownerId: string;
    cloudVaultKey: string;
    vaultOwnerToken: string;
    receipt: LocalMigrationVerificationReceipt;
    assertCurrent: () => void;
  }): Promise<{ saved: boolean }>;
  invalidateCaches?(ownerId: string): void;
}

export interface LocalToCloudMigrationInput {
  ownerId: string;
  cloudVaultKey: string;
  vaultOwnerToken: string;
  localReader?: ReadOnlyLocalMigrationReader;
  cloudAdapter?: CloudMigrationAdapter;
  checkpointStorage?: CheckpointStorageLike;
  signal?: AbortSignal;
}

export interface LocalToCloudMigrationOptions extends LocalToCloudMigrationInput {
  conflictChoices?: Partial<Record<LocalFileName, CoreFileConflictChoice>>;
  fileConflictChoices?: Record<string, FileConflictChoice>;
  onProgress?: (progress: LocalToCloudProgress) => void;
  pauseSchedule?: (id: string) => Promise<void>;
  resume?: boolean;
}

function defaultCheckpointStorage(): CheckpointStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function checkpointKeyForOwner(ownerId: string): string {
  return `${MIGRATION_CHECKPOINT_PREFIX}${ownerId}`;
}

export function pausedSchedulesKeyForOwner(ownerId: string): string {
  return `${MIGRATION_PAUSED_SCHEDULES_PREFIX}${ownerId}`;
}

/** Return a stable non-sensitive device identifier stored outside the local vault DB. */
export function getOrCreateMigrationDeviceId(
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): string {
  if (!storage) return "desktop-ephemeral";
  try {
    const existing = storage.getItem(MIGRATION_DEVICE_ID_KEY)?.trim();
    if (existing) return existing;
    const next =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `dev_${crypto.randomUUID()}`
        : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    storage.setItem(MIGRATION_DEVICE_ID_KEY, next);
    return next;
  } catch {
    return "desktop-ephemeral";
  }
}

export function loadMigratedPausedScheduleIds(
  ownerId: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): string[] {
  if (!ownerId || !storage) return [];
  try {
    const raw = storage.getItem(pausedSchedulesKeyForOwner(ownerId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))]
      : [];
  } catch {
    return [];
  }
}

export function addMigratedPausedScheduleId(
  ownerId: string,
  scheduleId: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): string[] {
  if (!ownerId || !scheduleId || !storage) return [];
  const current = loadMigratedPausedScheduleIds(ownerId, storage);
  if (current.includes(scheduleId)) return current;
  const next = [...current, scheduleId];
  try {
    storage.setItem(pausedSchedulesKeyForOwner(ownerId), JSON.stringify(next));
  } catch {
    // Ignore storage quota errors.
  }
  return next;
}

export function isSchedulePausedLocally(
  ownerId: string,
  scheduleId: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): boolean {
  return loadMigratedPausedScheduleIds(ownerId, storage).includes(scheduleId);
}

export function clearMigratedPausedScheduleIds(
  ownerId: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): void {
  if (!ownerId || !storage) return;
  try {
    storage.removeItem(pausedSchedulesKeyForOwner(ownerId));
  } catch {
    // Ignore storage errors.
  }
}

function itemKey(category: MigrationCategory, itemId: string): string {
  return `${category}:${itemId}`;
}

function emptyCounts(): LocalToCloudCategoryCounts {
  return { chats: 0, folders: 0, files: 0, coreFiles: 0, tasks: 0, schedules: 0 };
}

function emptyCategoryProgress() {
  return {
    chats: { done: 0, skipped: 0, failed: 0, total: 0 },
    folders: { done: 0, skipped: 0, failed: 0, total: 0 },
    files: { done: 0, skipped: 0, failed: 0, total: 0 },
    coreFiles: { done: 0, skipped: 0, failed: 0, total: 0 },
    tasks: { done: 0, skipped: 0, failed: 0, total: 0 },
    schedules: { done: 0, skipped: 0, failed: 0, total: 0 },
  };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const raw = typeof input === "string" ? encoder.encode(input) : input;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return toHex(new Uint8Array(digest));
}

export function deterministicRequestId(prefix: string, hashHex: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "mig";
  const cleanHash = hashHex.replace(/[^a-fA-F0-9]/g, "").toLowerCase().slice(0, 32);
  const padded = cleanHash.padEnd(8, "0");
  return `${cleanPrefix}-${padded}`.slice(0, 128);
}

/** Deterministic cloud ADK session ID matching `[A-Za-z0-9_.:-]{1,256}`. */
export async function toCloudSessionId(localChatId: string): Promise<string> {
  const clean = localChatId.trim();
  const candidate = `local_${clean.replace(/[^A-Za-z0-9_.:-]/g, "_")}`;
  if (candidate === `local_${clean}` && SESSION_ID_SAFE_RE.test(candidate)) {
    return candidate;
  }
  const digest = (await sha256Hex(clean)).slice(0, 16);
  const prefix = candidate.slice(0, 230).replace(/_+$/, "") || "local";
  return `${prefix}_${digest}`;
}

/** Deterministic session ID for one ordered part of a split chat session. */
export function toCloudSessionPartId(baseSessionId: string, part: number, total: number): string {
  const suffix = `_p${part}_of_${total}`;
  const maxPrefix = 256 - suffix.length;
  const prefix = baseSessionId.slice(0, maxPrefix);
  return `${prefix}${suffix}`;
}

/** Deterministic hash distinguishing schedules that share the same title. */
export async function computeScheduleDedupHash(schedule: LocalSchedule): Promise<string> {
  const canonical = JSON.stringify([
    schedule.id,
    schedule.title.trim(),
    schedule.prompt.trim(),
    schedule.repeat,
    schedule.nextAt.trim(),
  ]);
  return (await sha256Hex(`schedule:${canonical}`)).slice(0, 16);
}

/** Compute the chained SHA-256 chunk hash used by pod_files `receivedHash`. */
export async function computePodFileChainHash(bytes: Uint8Array): Promise<string> {
  let chain = new Uint8Array(32);
  for (let offset = 0; offset < bytes.byteLength; offset += MIGRATION_FILE_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + MIGRATION_FILE_CHUNK_BYTES));
    const sliceCopy = new Uint8Array(slice.byteLength);
    sliceCopy.set(slice);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", sliceCopy));
    const input = new Uint8Array(64);
    input.set(chain);
    input.set(digest, 32);
    chain = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  }
  return toHex(chain);
}

function splitFileNameAndExt(name: string): { stem: string; ext: string } {
  const lastDot = name.lastIndexOf(".");
  if (lastDot <= 0) return { stem: name, ext: "" };
  return { stem: name.slice(0, lastDot), ext: name.slice(lastDot) };
}

function resolveNonCollidingRename(
  originalPath: string,
  entriesByPath: ReadonlyMap<string, FileEntry>,
): { name: string; path: string } {
  const lastSlash = originalPath.lastIndexOf("/");
  const prefix = lastSlash >= 0 ? originalPath.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? originalPath.slice(lastSlash + 1) : originalPath;
  const { stem, ext } = splitFileNameAndExt(fileName);
  for (let index = 1; index < 1000; index += 1) {
    const label = index === 1 ? "(from this computer)" : `(from this computer ${index})`;
    const candidateName = `${stem} ${label}${ext}`;
    const candidatePath = `${prefix}${candidateName}`;
    if (!entriesByPath.has(candidatePath)) {
      return { name: candidateName, path: candidatePath };
    }
  }
  const fallbackName = `${stem} (${Date.now().toString(36)})${ext}`;
  return { name: fallbackName, path: `${prefix}${fallbackName}` };
}

async function detectCloudFileDiff(
  item: LocalItem,
  existing: FileEntry,
  reader: ReadOnlyLocalMigrationReader,
): Promise<boolean> {
  if (item.size !== existing.size) return true;
  const expectedHash = (existing.receivedHash || "").trim().toLowerCase();
  if (!expectedHash) return false;
  const bytes = await reader.readLibraryFile(item.id);
  if (bytes.byteLength !== existing.size) return true;
  const actualHash = await computePodFileChainHash(bytes);
  return actualHash.toLowerCase() !== expectedHash;
}

function countChatNonTransferableMetadata(messages: readonly LocalChatMessage[]): NonTransferableChatMetadata {
  let pictures = 0;
  let cards = 0;
  let ratings = 0;
  for (const message of messages) {
    if (Array.isArray(message.attachments)) {
      for (const attachment of message.attachments) {
        if (attachment.pictureId || attachment.picture) pictures += 1;
      }
    }
    if (Array.isArray(message.cards) && message.cards.length > 0) {
      cards += message.cards.length;
    }
    if (message.rating === "up" || message.rating === "down") {
      ratings += 1;
    }
  }
  return { pictures, cards, ratings };
}

/** Match `chat_aad("one_adk_sessions", "payload", f"{app_name}/{session_id}")`. */
export function sessionPayloadAad(appName: string, sessionId: string): string {
  return `${CHAT_KEY_LABEL}|one_adk_sessions|payload|${appName}/${sessionId}`;
}

/** Match `chat_key = HKDF-SHA256(ikm=vault_key, salt=b"", info=b"hussh-one-chat-v1", L=32)`. */
export async function deriveCloudChatKeyBytes(
  cloudVaultKeyHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const trimmed = String(cloudVaultKeyHex || "").trim();
  if (!VAULT_KEY_HEX_RE.test(trimmed)) {
    throw new Error("MIGRATION_CLOUD_VAULT_REQUIRED");
  }
  const raw = new Uint8Array(32);
  raw.set(hexToBytes(trimmed));
  try {
    const material = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode(CHAT_KEY_LABEL),
      },
      material,
      256,
    );
    return new Uint8Array(bits);
  } finally {
    raw.fill(0);
  }
}

function parseTimestampSeconds(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms / 1000 : Date.now() / 1000;
}

function formatMessageText(message: LocalChatMessage): string {
  const base = (message.text || "").trim();
  const attachmentLines: string[] = [];
  if (Array.isArray(message.attachments)) {
    for (const attachment of message.attachments) {
      if (attachment.text && attachment.text.trim()) {
        attachmentLines.push(`[Attachment: ${attachment.name}]\n${attachment.text.trim()}`);
      } else if (attachment.pictureId || attachment.picture) {
        // Keep picture references without embedding raw base64 data into the 1 MB session record.
        attachmentLines.push(`[Picture attached on this computer: ${attachment.name}]`);
      }
    }
  }
  if (!base && attachmentLines.length === 0) return "";
  if (attachmentLines.length === 0) return base;
  return base ? `${base}\n\n${attachmentLines.join("\n\n")}` : attachmentLines.join("\n\n");
}

/**
 * Convert local chat messages into the exact JSON format validated by
 * `google.adk.sessions.Session.model_validate_json` on the cloud pod.
 */
export function buildAdkSessionDocument(params: {
  sessionId: string;
  ownerId: string;
  chat: LocalChatSummary;
  messages: LocalChatMessage[];
}): AdkSessionDocument {
  let lastUpdateTime = parseTimestampSeconds(params.chat.updatedAt);
  let activeInvocationId = "inv-local-0";
  const events: AdkSessionDocument["events"] = [];

  for (const message of params.messages) {
    const text = formatMessageText(message);
    if (!text) continue;
    const timestamp = parseTimestampSeconds(message.createdAt);
    if (timestamp > lastUpdateTime) lastUpdateTime = timestamp;
    if (message.role === "user") {
      activeInvocationId = `inv-${message.id}`;
    }
    events.push({
      id: message.id,
      invocationId: activeInvocationId,
      author: message.role === "user" ? "user" : ONE_APP_NAME,
      timestamp,
      content: {
        role: message.role === "user" ? "user" : "model",
        parts: [{ text }],
      },
    });
  }

  return {
    id: params.sessionId,
    appName: ONE_APP_NAME,
    userId: params.ownerId,
    state: {
      "hussh:is_main_chat": false,
      "hussh:thread_title": (params.chat.title || "Local chat").trim().slice(0, 160),
      "hussh:source": "local_desktop",
    },
    events,
    lastUpdateTime,
  };
}

/**
 * Encrypt an ADK session document locally with the cloud vault's derived chat key
 * using AES-256-GCM and the exact tuple expected by `PodAdkSessionRepository`.
 */
export async function sealLocalChatSessionForCloud(params: {
  ownerId: string;
  cloudVaultKey: string;
  chat: LocalChatSummary;
  messages: LocalChatMessage[];
  sessionId?: string;
  maxPayloadBytes?: number;
}): Promise<SealedMigrationChatSession> {
  const sessionId = params.sessionId ?? (await toCloudSessionId(params.chat.id));
  const document = buildAdkSessionDocument({
    sessionId,
    ownerId: params.ownerId,
    chat: params.chat,
    messages: params.messages,
  });
  const plainBytes = encoder.encode(JSON.stringify(document));
  const chatKeyBytes = await deriveCloudChatKeyBytes(params.cloudVaultKey);
  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      chatKeyBytes,
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
    const aad = encoder.encode(sessionPayloadAad(ONE_APP_NAME, sessionId));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad, tagLength: AES_GCM_TAG_BYTES * 8 },
        cryptoKey,
        plainBytes,
      ),
    );
    const body = sealed.subarray(0, sealed.length - AES_GCM_TAG_BYTES);
    const tag = sealed.subarray(sealed.length - AES_GCM_TAG_BYTES);
    const ciphertext = `${CHAT_CIPHERTEXT_PREFIX}${bytesToBase64(body)}`;
    const ivB64 = bytesToBase64(iv);
    const tagB64 = bytesToBase64(tag);
    const payloadJsonBytes = encoder.encode(
      JSON.stringify({
        ciphertext,
        iv: ivB64,
        tag: tagB64,
        algorithm: "aes-256-gcm",
      }),
    ).byteLength;
    const limit = params.maxPayloadBytes ?? MAX_SEALED_SESSION_BYTES;
    if (payloadJsonBytes > limit) {
      throw new Error("MIGRATION_SESSION_TOO_LARGE");
    }
    return {
      app_name: ONE_APP_NAME,
      user_id: params.ownerId,
      session_id: sessionId,
      payload_ciphertext: ciphertext,
      payload_iv: ivB64,
      payload_tag: tagB64,
      payload_algorithm: "aes-256-gcm",
      revision: 1,
      updated_at: params.chat.updatedAt || new Date().toISOString(),
    };
  } finally {
    chatKeyBytes.fill(0);
  }
}

/**
 * Seal a local chat into one session when it fits under 1 MB, or split it
 * deterministically into ordered `<title> (Part i of N)` chunks when larger.
 */
export async function sealLocalChatSessionsForCloud(params: {
  ownerId: string;
  cloudVaultKey: string;
  chat: LocalChatSummary;
  messages: LocalChatMessage[];
  baseSessionId?: string;
  maxPayloadBytes?: number;
}): Promise<SealedMigrationChatSession[]> {
  const baseSessionId = params.baseSessionId ?? (await toCloudSessionId(params.chat.id));
  const limit = params.maxPayloadBytes ?? MAX_SEALED_SESSION_BYTES;
  try {
    const single = await sealLocalChatSessionForCloud({
      ownerId: params.ownerId,
      cloudVaultKey: params.cloudVaultKey,
      chat: params.chat,
      messages: params.messages,
      sessionId: baseSessionId,
      maxPayloadBytes: limit,
    });
    return [single];
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "MIGRATION_SESSION_TOO_LARGE") {
      throw error;
    }
  }

  const packLimit = Math.max(2048, limit - SESSION_CHUNK_TITLE_MARGIN_BYTES);
  const messageSlices: LocalChatMessage[][] = [];
  let start = 0;

  while (start < params.messages.length) {
    const singleMsg = params.messages[start]!;
    const probeSessionId = toCloudSessionPartId(baseSessionId, messageSlices.length + 1, 999);
    try {
      await sealLocalChatSessionForCloud({
        ownerId: params.ownerId,
        cloudVaultKey: params.cloudVaultKey,
        chat: { ...params.chat, title: `${params.chat.title || "Local chat"} (Part 999 of 999)` },
        messages: [singleMsg],
        sessionId: probeSessionId,
        maxPayloadBytes: limit,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "MIGRATION_SESSION_TOO_LARGE") {
        throw new Error(`MIGRATION_SINGLE_MESSAGE_TOO_LARGE:${params.chat.id}:${singleMsg.id}`);
      }
      throw error;
    }

    let low = start + 1;
    let high = params.messages.length;
    let bestEnd = start + 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      try {
        await sealLocalChatSessionForCloud({
          ownerId: params.ownerId,
          cloudVaultKey: params.cloudVaultKey,
          chat: { ...params.chat, title: `${params.chat.title || "Local chat"} (Part 999 of 999)` },
          messages: params.messages.slice(start, mid),
          sessionId: probeSessionId,
          maxPayloadBytes: packLimit,
        });
        bestEnd = mid;
        low = mid + 1;
      } catch (error) {
        if (error instanceof Error && error.message === "MIGRATION_SESSION_TOO_LARGE") {
          high = mid - 1;
        } else {
          throw error;
        }
      }
    }

    messageSlices.push(params.messages.slice(start, bestEnd));
    start = bestEnd;
  }

  const totalParts = messageSlices.length;
  const baseTitle = (params.chat.title || "Local chat").trim().slice(0, 140);
  const sealedParts: SealedMigrationChatSession[] = [];
  for (let i = 0; i < totalParts; i += 1) {
    const partNumber = i + 1;
    const partSessionId = toCloudSessionPartId(baseSessionId, partNumber, totalParts);
    const partTitle = `${baseTitle} (Part ${partNumber} of ${totalParts})`;
    const sealed = await sealLocalChatSessionForCloud({
      ownerId: params.ownerId,
      cloudVaultKey: params.cloudVaultKey,
      chat: { ...params.chat, title: partTitle },
      messages: messageSlices[i]!,
      sessionId: partSessionId,
      maxPayloadBytes: limit,
    });
    sealedParts.push(sealed);
  }
  return sealedParts;
}

/** Open a sealed migration session tuple with the cloud vault key (used for verification tests). */
export async function openSealedAdkSessionPayload(params: {
  cloudVaultKey: string;
  session: SealedMigrationChatSession;
}): Promise<AdkSessionDocument> {
  if (!params.session.payload_ciphertext.startsWith(CHAT_CIPHERTEXT_PREFIX)) {
    throw new Error("INVALID_CHAT_CIPHERTEXT_PREFIX");
  }
  const chatKeyBytes = await deriveCloudChatKeyBytes(params.cloudVaultKey);
  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      chatKeyBytes,
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    const body = base64ToBytes(
      params.session.payload_ciphertext.slice(CHAT_CIPHERTEXT_PREFIX.length),
    );
    const iv = base64ToBytes(params.session.payload_iv);
    const tag = base64ToBytes(params.session.payload_tag);
    const combined = new Uint8Array(body.length + tag.length);
    combined.set(body, 0);
    combined.set(tag, body.length);
    const aad = encoder.encode(
      sessionPayloadAad(params.session.app_name, params.session.session_id),
    );
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad, tagLength: AES_GCM_TAG_BYTES * 8 },
      cryptoKey,
      combined,
    );
    return JSON.parse(decoder.decode(new Uint8Array(plain))) as AdkSessionDocument;
  } finally {
    chatKeyBytes.fill(0);
  }
}

/** Always preserve the stricter privacy level across local and cloud copies. */
export function reconcilePrivacyLevel(
  local: MigrationPrivacyLevel,
  cloud: MigrationPrivacyLevel,
): MigrationPrivacyLevel {
  return local === "private" || cloud === "private" ? "private" : "standard";
}

/** Returns IDs of all trashed local items plus anything nested inside a trashed folder. */
export function computeLocalTrashClosure(items: readonly LocalItem[]): Set<string> {
  const byId = new Map<string, LocalItem>();
  for (const item of items) {
    byId.set(item.id, item);
  }
  const trashed = new Set<string>();
  const isTrashed = (item: LocalItem): boolean => {
    const seen = new Set<string>();
    let cursor: LocalItem | undefined = item;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (trashed.has(cursor.id) || typeof cursor.trashedAt === "number") {
        return true;
      }
      cursor = cursor.folderId ? byId.get(cursor.folderId) : undefined;
    }
    return false;
  };
  for (const item of items) {
    if (isTrashed(item)) {
      trashed.add(item.id);
    }
  }
  return trashed;
}

/** Build a stable relative path for each non-trashed folder and file for duplicate detection. */
function buildLocalPathMap(
  items: readonly LocalItem[],
  trashedIds: ReadonlySet<string>,
): Map<string, string> {
  const byId = new Map<string, LocalItem>();
  for (const item of items) {
    if (!trashedIds.has(item.id)) byId.set(item.id, item);
  }
  const paths = new Map<string, string>();
  const resolve = (item: LocalItem): string => {
    const cached = paths.get(item.id);
    if (cached) return cached;
    const segments: string[] = [item.name.trim()];
    const seen = new Set<string>([item.id]);
    let parentId = item.folderId;
    while (parentId && byId.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId)!;
      segments.unshift(parent.name.trim());
      parentId = parent.folderId;
    }
    const full = segments.join("/");
    paths.set(item.id, full);
    return full;
  };
  for (const item of byId.values()) {
    resolve(item);
  }
  return paths;
}

/** Order non-trashed folders parent-first so folder ID mapping succeeds in one pass. */
function orderFoldersTopologically(
  items: readonly LocalItem[],
  trashedIds: ReadonlySet<string>,
): LocalItem[] {
  const folders = items.filter((item) => item.kind === "folder" && !trashedIds.has(item.id));
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const ordered: LocalItem[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (folder: LocalItem) => {
    if (visited.has(folder.id) || visiting.has(folder.id)) return;
    visiting.add(folder.id);
    if (folder.folderId && folderById.has(folder.folderId)) {
      visit(folderById.get(folder.folderId)!);
    }
    visiting.delete(folder.id);
    visited.add(folder.id);
    ordered.push(folder);
  };

  for (const folder of folders) {
    visit(folder);
  }
  return ordered;
}

function normalizeStatementLine(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Filter a local core markdown file against cloud forgotten tombstones and
 * overflow Bloom data so previously forgotten facts are never resurrected.
 */
export async function filterLocalCoreMarkdownAgainstForgotten(params: {
  name: LocalFileName;
  localText: string;
  memory: CloudMemoryContext;
}): Promise<{ markdown: string; removedCount: number }> {
  const text = params.localText.trim();
  if (!text) return { markdown: "", removedCount: 0 };
  if (
    params.memory.forgottenTombstones.length === 0 &&
    !params.memory.overflowBloom
  ) {
    return { markdown: text, removedCount: 0 };
  }
  const slug = params.name.replace(/\.md$/, "");
  const wrapped = isMemoryV2Markdown(text)
    ? repairMemoryV2(text)
    : `<!-- PAGE: ${slug} -->\n${text}`;
  const filtered = await filterMarkdownAgainstTombstones(wrapped, params.memory.forgottenTombstones, {
    onlySlug: slug,
    overflowBloom: params.memory.overflowBloom,
    exemptIds: params.memory.exemptIds,
  });
  if (isMemoryV2Markdown(text)) {
    return {
      markdown: filtered.markdown.trim(),
      removedCount: filtered.removedCount,
    };
  }
  const parsed = readMemoryV2Page(filtered.markdown, slug);
  return {
    markdown: (parsed?.body ?? "").trim(),
    removedCount: filtered.removedCount,
  };
}

/** Merge local and cloud markdown conservatively, preserving cloud structure and unique local lines. */
export function mergeCoreFileMarkdown(localText: string, cloudText: string): string {
  const cleanLocal = localText.trim();
  const cleanCloud = cloudText.trim();
  if (!cleanCloud) return cleanLocal;
  if (!cleanLocal) return cleanCloud;
  if (normalizeStatementLine(cleanLocal) === normalizeStatementLine(cleanCloud)) {
    return cleanCloud;
  }
  const existingLines = new Set(
    cleanCloud
      .split("\n")
      .map(normalizeStatementLine)
      .filter(Boolean),
  );
  const additions = cleanLocal
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--")) return false;
      const norm = normalizeStatementLine(trimmed);
      if (!norm || existingLines.has(norm)) return false;
      existingLines.add(norm);
      return true;
    });
  if (additions.length === 0) return cleanCloud;
  return `${cleanCloud}\n\n## Imported from this computer\n${additions.join("\n")}`;
}

export function loadMigrationCheckpoint(
  ownerId: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): LocalToCloudCheckpoint | null {
  if (!ownerId || !storage) return null;
  try {
    const raw = storage.getItem(checkpointKeyForOwner(ownerId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalToCloudCheckpoint> | null;
    if (!parsed || parsed.schemaVersion !== 1 || parsed.ownerId !== ownerId) {
      return null;
    }
    return {
      schemaVersion: 1,
      ownerId,
      ...(typeof parsed.migrationId === "string" ? { migrationId: parsed.migrationId } : {}),
      ...(typeof parsed.sourceDeviceId === "string" ? { sourceDeviceId: parsed.sourceDeviceId } : {}),
      verificationStatus: parsed.verificationStatus ?? "not_started",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      ...(typeof parsed.completedAt === "string" ? { completedAt: parsed.completedAt } : {}),
      ...(typeof parsed.verifiedAt === "string" ? { verifiedAt: parsed.verifiedAt } : {}),
      ...(typeof parsed.verifiedDeviceLabel === "string"
        ? { verifiedDeviceLabel: parsed.verifiedDeviceLabel }
        : {}),
      items: parsed.items && typeof parsed.items === "object" ? { ...parsed.items } : {},
      folderIdMap:
        parsed.folderIdMap && typeof parsed.folderIdMap === "object"
          ? { ...parsed.folderIdMap }
          : {},
      conflictChoices:
        parsed.conflictChoices && typeof parsed.conflictChoices === "object"
          ? { ...parsed.conflictChoices }
          : {},
      fileConflictChoices:
        parsed.fileConflictChoices && typeof parsed.fileConflictChoices === "object"
          ? { ...parsed.fileConflictChoices }
          : {},
    };
  } catch {
    return null;
  }
}

export function saveMigrationCheckpoint(
  checkpoint: LocalToCloudCheckpoint,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): void {
  if (!checkpoint.ownerId || !storage) return;
  try {
    storage.setItem(
      checkpointKeyForOwner(checkpoint.ownerId),
      JSON.stringify({
        schemaVersion: 1,
        ownerId: checkpoint.ownerId,
        ...(checkpoint.migrationId ? { migrationId: checkpoint.migrationId } : {}),
        ...(checkpoint.sourceDeviceId ? { sourceDeviceId: checkpoint.sourceDeviceId } : {}),
        verificationStatus: checkpoint.verificationStatus,
        startedAt: checkpoint.startedAt,
        updatedAt: checkpoint.updatedAt,
        ...(checkpoint.completedAt ? { completedAt: checkpoint.completedAt } : {}),
        ...(checkpoint.verifiedAt ? { verifiedAt: checkpoint.verifiedAt } : {}),
        ...(checkpoint.verifiedDeviceLabel
          ? { verifiedDeviceLabel: checkpoint.verifiedDeviceLabel }
          : {}),
        items: checkpoint.items,
        folderIdMap: checkpoint.folderIdMap,
        conflictChoices: checkpoint.conflictChoices,
        ...(checkpoint.fileConflictChoices && Object.keys(checkpoint.fileConflictChoices).length > 0
          ? { fileConflictChoices: checkpoint.fileConflictChoices }
          : {}),
      }),
    );
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function clearMigrationCheckpoint(
  ownerId: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): void {
  if (!ownerId || !storage) return;
  try {
    storage.removeItem(checkpointKeyForOwner(ownerId));
  } catch {
    // Ignore storage errors.
  }
}

/** Record confirmation once the migrated data has been opened on a second device. */
export function confirmSecondDeviceVerification(
  ownerId: string,
  deviceLabel: string,
  storage: CheckpointStorageLike | null = defaultCheckpointStorage(),
): LocalToCloudCheckpoint | null {
  const checkpoint = loadMigrationCheckpoint(ownerId, storage);
  if (!checkpoint) return null;
  const updated: LocalToCloudCheckpoint = {
    ...checkpoint,
    verificationStatus: "verified_on_second_device",
    verifiedAt: new Date().toISOString(),
    verifiedDeviceLabel: deviceLabel.trim().slice(0, 80) || "Second device",
    updatedAt: new Date().toISOString(),
  };
  saveMigrationCheckpoint(updated, storage);
  return updated;
}

/** Wrap the desktop bridge strictly read-only. Never exposes any mutate or delete method. */
export function createReadOnlyLocalMigrationReader(): ReadOnlyLocalMigrationReader {
  const bridge = typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__;
  if (!bridge?.vault || !bridge.agent || !bridge.library) {
    throw new Error("MIGRATION_LOCAL_VAULT_UNAVAILABLE");
  }
  const vault = bridge.vault;
  const agent = bridge.agent;
  const library = bridge.library;
  return {
    vaultStatus: () => vault.status(),
    listChats: () => agent.listChats(),
    openChat: (chatId) => agent.openChat(chatId),
    listFiles: () => agent.listFiles(),
    listPlans: () => agent.listPlans(),
    listLibrary: () => library.list(),
    readLibraryFile: (id) => library.read(id),
  };
}

function mapLocalRepeatToCloud(schedule: LocalSchedule): {
  repeat: "once" | "daily" | "weekly";
  weekdays?: number[];
} {
  if (schedule.repeat === "daily") return { repeat: "daily" };
  if (schedule.repeat === "weekly") return { repeat: "weekly" };
  if (schedule.repeat === "weekdays") return { repeat: "weekly", weekdays: [0, 1, 2, 3, 4] };
  return { repeat: "once" };
}

function nextValidRunEpochSeconds(rawNextAt: string, weekdays?: number[]): number {
  const nowSec = Math.floor(Date.now() / 1000);
  const parsedMs = Date.parse(rawNextAt);
  let targetSec = Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : nowSec + 3600;
  if (targetSec <= nowSec + 60) {
    targetSec = nowSec + 3600;
  }
  if (weekdays && weekdays.length > 0) {
    const candidate = new Date(targetSec * 1000);
    for (let step = 0; step < 7; step += 1) {
      const pyWeekday = (candidate.getDay() + 6) % 7;
      if (weekdays.includes(pyWeekday)) {
        return Math.floor(candidate.getTime() / 1000);
      }
      candidate.setDate(candidate.getDate() + 1);
    }
  }
  return targetSec;
}

async function listCloudLibraryByPath(
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<CloudLibrarySnapshot> {
  const entriesByPath = new Map<string, FileEntry>();
  const queue: Array<{ id: string; prefix: string }> = [{ id: "root", prefix: "" }];
  const visited = new Set<string>(["root"]);

  while (queue.length > 0) {
    const next = queue.shift()!;
    let cursor = "";
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      assertCurrent();
      const params = new URLSearchParams({ parent: next.id });
      if (cursor) params.set("cursor", cursor);
      const response = await ApiService.ownerPodRequest(`files/list?${params.toString()}`, {
        method: "GET",
        cache: "no-store",
        signal,
        allowCloudDuringLocalWorkspace: true,
      });
      if (!response.ok) {
        throw new Error(`CLOUD_PREVIEW_READ_FAILED:files:${response.status}`);
      }
      const body = (await response.json()) as { entries?: FileEntry[]; cursor?: string };
      for (const entry of body.entries ?? []) {
        if (entry.state !== "ready") continue;
        const name = (entry.originalName || entry.name).trim();
        const path = next.prefix ? `${next.prefix}/${name}` : name;
        entriesByPath.set(path, entry);
        if (entry.kind === "folder" && !visited.has(entry.id)) {
          visited.add(entry.id);
          queue.push({ id: entry.id, prefix: path });
        }
      }
      if (!body.cursor) break;
      cursor = body.cursor;
    }
  }
  return { entriesByPath };
}

export function createDefaultCloudMigrationAdapter(): CloudMigrationAdapter {
  return {
    async readState({ ownerId, cloudVaultKey, vaultOwnerToken, signal, assertCurrent }) {
      assertCurrent();
      const existingSessionIds = new Set<string>();
      const chatHeaders = await oneChatKeyHeaders(cloudVaultKey);
      const convResp = await ApiService.ownerPodRequest(
        `agent-chat/conversations/${encodeURIComponent(ownerId)}?limit=20`,
        {
          method: "GET",
          cache: "no-store",
          headers: chatHeaders,
          signal,
          allowCloudDuringLocalWorkspace: true,
        },
      );
      if (!convResp.ok) {
        throw new Error(`CLOUD_PREVIEW_READ_FAILED:chats:${convResp.status}`);
      }
      const convBody = (await convResp.json()) as { conversations?: Array<{ id?: string }> };
      for (const row of convBody.conversations ?? []) {
        if (typeof row.id === "string" && row.id) existingSessionIds.add(row.id);
      }

      assertCurrent();
      const library = await listCloudLibraryByPath(assertCurrent, signal);

      assertCurrent();
      const rawMemoryDomain = await PkmDomainResourceService.getStaleFirst({
        userId: ownerId,
        domain: "one_memory",
        vaultKey: cloudVaultKey,
        vaultOwnerToken,
        forceRefresh: true,
        backgroundRefresh: false,
        allowCloudDuringLocalWorkspace: true,
      });
      const v3 = readMemoryV3(rawMemoryDomain?.data?.[MEMORY_V3_SLOT]);
      const sensitivitySlot = readMemorySensitivity(rawMemoryDomain?.data?.[MEMORY_SENSITIVITY_SLOT]);
      const forgottenTombstones = Array.from(
        new Set([...(v3?.tombstones ?? []), ...(v3?.forgotten ?? [])]),
      );
      const exemptIds = new Set(v3?.readded_over_bloom ?? []);
      const pageSensitivity = sensitivitySlot?.pages ?? {};

      const coreFiles = {} as Record<LocalFileName, CloudCoreFileState>;
      for (const docId of LOCAL_FILE_NAMES) {
        assertCurrent();
        const doc = await loadCoreAgentMarkdownFile({
          userId: ownerId,
          vaultKey: cloudVaultKey,
          vaultOwnerToken,
          docId,
          forceRefresh: true,
          allowCloudDuringLocalWorkspace: true,
        });
        const slug = docId.replace(/\.md$/, "");
        const privacyLevel: MigrationPrivacyLevel =
          pageSensitivity[slug] === "standard" ? "standard" : "private";
        coreFiles[docId] = {
          markdown: doc.isDefaultTemplate ? "" : doc.storedMarkdown,
          storedMarkdown: doc.storedMarkdown,
          persisted: Boolean(doc.persisted),
          isDefaultTemplate: Boolean(doc.isDefaultTemplate),
          updatedAt: doc.updatedAt ?? null,
          privacyLevel,
        };
      }

      assertCurrent();
      const todosSnapshot = await PkmDomainResourceService.getStaleFirst({
        userId: ownerId,
        domain: TODO_LIST_PKM_DOMAIN,
        vaultKey: cloudVaultKey,
        vaultOwnerToken,
        forceRefresh: true,
        backgroundRefresh: false,
        allowCloudDuringLocalWorkspace: true,
      });
      const existingTaskIds = new Set(
        readTodoListState(todosSnapshot?.data ?? null).tasks.map((task) => task.id),
      );

      assertCurrent();
      const existingScheduleRequestIds = new Set<string>();
      const existingScheduleTitles = new Set<string>();
      const tasksResp = await ApiService.ownerPodRequest("tasks", {
        method: "GET",
        cache: "no-store",
        signal,
        allowCloudDuringLocalWorkspace: true,
      });
      if (!tasksResp.ok) {
        throw new Error(`CLOUD_PREVIEW_READ_FAILED:schedules:${tasksResp.status}`);
      }
      const tasksBody = (await tasksResp.json()) as {
        tasks?: Array<{ title?: string; request_id?: string }>;
      };
      for (const row of tasksBody.tasks ?? []) {
        if (typeof row.request_id === "string" && row.request_id) {
          existingScheduleRequestIds.add(row.request_id);
        }
        if (typeof row.title === "string" && row.title.trim()) {
          existingScheduleTitles.add(row.title.trim().toLowerCase());
        }
      }

      return {
        existingSessionIds,
        library,
        memory: {
          coreFiles,
          forgottenTombstones,
          overflowBloom: v3?.forgotten_overflow ? v3.overflow_bloom : undefined,
          exemptIds,
          pageSensitivity,
        },
        existingTaskIds,
        existingScheduleRequestIds,
        existingScheduleTitles,
      };
    },

    async importChatSession({ session, signal, assertCurrent }) {
      assertCurrent();
      const response = await ApiService.ownerPodRequest("agent-chat/migration/import", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions: [session] }),
        allowCloudDuringLocalWorkspace: true,
      });
      assertCurrent();
      if (!response.ok) {
        throw new Error(`POD_CHAT_IMPORT_FAILED:${response.status}`);
      }
      const result = (await response.json()) as { imported?: number; skipped?: number };
      return {
        imported: Number(result.imported || 0),
        skipped: Number(result.skipped || 0),
      };
    },

    async createFolder({ name, parent, requestId, signal, assertCurrent }) {
      assertCurrent();
      const response = await ApiService.ownerPodRequest("files/create", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          parent,
          size: 0,
          folder: true,
          request_id: requestId,
        }),
        allowCloudDuringLocalWorkspace: true,
      });
      assertCurrent();
      if (!response.ok) {
        throw new Error(`POD_FILES_CREATE_FOLDER_FAILED:${response.status}`);
      }
      return (await response.json()) as FileEntry;
    },

    async uploadFile({ name, parent, requestId, bytes, signal, assertCurrent }) {
      assertCurrent();
      const createResponse = await ApiService.ownerPodRequest("files/create", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          parent,
          size: bytes.byteLength,
          request_id: requestId,
        }),
        allowCloudDuringLocalWorkspace: true,
      });
      assertCurrent();
      if (!createResponse.ok) {
        throw new Error(`POD_FILES_CREATE_FAILED:${createResponse.status}`);
      }
      const entry = (await createResponse.json()) as FileEntry;
      if (entry.state === "ready") {
        return entry;
      }

      // Per pod_files/transfers.py, upload raw bytes over the authenticated owner-local pod
      // transport so the pod seals each chunk with its per-file contentKey for all devices.
      const totalChunks =
        bytes.byteLength === 0 ? 0 : Math.ceil(bytes.byteLength / MIGRATION_FILE_CHUNK_BYTES);
      const startIndex = Math.floor((entry.received || 0) / MIGRATION_FILE_CHUNK_BYTES);
      for (let idx = startIndex; idx < totalChunks; idx += 1) {
        assertCurrent();
        const start = idx * MIGRATION_FILE_CHUNK_BYTES;
        const end = Math.min(bytes.byteLength, start + MIGRATION_FILE_CHUNK_BYTES);
        const slice = bytes.subarray(start, end);
        const chunkBody = new Uint8Array(slice.byteLength);
        chunkBody.set(slice);
        const putResponse = await ApiService.ownerPodRequest(
          `files/chunk?${new URLSearchParams({
            file_id: entry.id,
            index: String(idx),
          })}`,
          {
            method: "PUT",
            signal,
            headers: { "Content-Type": "application/octet-stream" },
            body: chunkBody.buffer,
            allowCloudDuringLocalWorkspace: true,
          },
        );
        assertCurrent();
        if (!putResponse.ok) {
          throw new Error(`POD_FILES_CHUNK_FAILED:${putResponse.status}`);
        }
      }

      const completeResponse = await ApiService.ownerPodRequest("files/complete", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_id: entry.id }),
        allowCloudDuringLocalWorkspace: true,
      });
      assertCurrent();
      if (!completeResponse.ok) {
        throw new Error(`POD_FILES_COMPLETE_FAILED:${completeResponse.status}`);
      }
      return (await completeResponse.json()) as FileEntry;
    },

    async saveCoreFile({
      ownerId,
      cloudVaultKey,
      vaultOwnerToken,
      docId,
      markdown,
      expectedStoredMarkdown,
      expectedPersisted,
      privacyLevel,
      assertCurrent,
    }) {
      assertCurrent();
      const result = await saveCoreAgentMarkdownFile({
        userId: ownerId,
        vaultKey: cloudVaultKey,
        vaultOwnerToken,
        docId,
        markdown,
        expectedStoredMarkdown,
        expectedPersisted,
        privacyLevel,
        allowCloudDuringLocalWorkspace: true,
        beforeEffect: async () => {
          assertCurrent();
        },
      });
      return {
        saved: result.success,
        conflict: result.conflict,
        message: result.message,
      };
    },

    async createTask({ ownerId, cloudVaultKey, vaultOwnerToken, taskId, sourceId, task, assertCurrent }) {
      assertCurrent();
      const [datePart, timePart] = (task.dueAt || "").split("T");
      const { task: createdTask, result } = await createTodo(
        {
          id: taskId,
          title: task.title,
          type: "automatic",
          source: "agent",
          sourceId,
          date: datePart || null,
          time: timePart ? timePart.slice(0, 5) : null,
          notes: task.completed ? "Completed on this computer." : "Imported from this computer.",
        },
        {
          userId: ownerId,
          vaultKey: cloudVaultKey,
          vaultOwnerToken,
          allowCloudDuringLocalWorkspace: true,
        },
      );
      if (!result.success) {
        return { saved: false };
      }
      if (task.completed) {
        assertCurrent();
        const statusResult = await TodoListPkmService.setStatus({
          userId: ownerId,
          vaultKey: cloudVaultKey,
          vaultOwnerToken,
          allowCloudDuringLocalWorkspace: true,
          task: createdTask,
          status: "done",
        });
        return { saved: statusResult.success };
      }
      return { saved: true };
    },

    async createSchedule({ requestId, schedule, signal, assertCurrent }) {
      assertCurrent();
      const mapped = mapLocalRepeatToCloud(schedule);
      const firstRunAt = nextValidRunEpochSeconds(schedule.nextAt, mapped.weekdays);
      const timeZone =
        typeof Intl !== "undefined"
          ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
          : "UTC";
      const response = await ApiService.ownerPodRequest("tasks", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        allowCloudDuringLocalWorkspace: true,
        body: JSON.stringify({
          request_id: requestId,
          title: schedule.title.trim().slice(0, 80) || "Scheduled prompt",
          capability: ONE_TASK_TEMPLATE,
          parameters: { goal: schedule.prompt.trim().slice(0, 2000) },
          first_run_at: firstRunAt,
          timezone: timeZone,
          repeat: mapped.repeat,
          ...(mapped.weekdays ? { weekdays: mapped.weekdays } : {}),
          authorization_expires_at: firstRunAt + 30 * 24 * 60 * 60,
          confirmed: true,
        }),
      });
      assertCurrent();
      if (response.status === 409) {
        return { saved: false, skippedReason: "already_exists" };
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        if (text.includes("SCHEDULE_CAPABILITY_UNAVAILABLE") || response.status === 404) {
          return { saved: false, skippedReason: "schedule_unavailable" };
        }
        throw new Error(`POD_SCHEDULE_CREATE_FAILED:${response.status}`);
      }
      return { saved: true };
    },

    async readVerificationReceipt({ ownerId, cloudVaultKey, vaultOwnerToken, assertCurrent }) {
      assertCurrent();
      const snapshot = await PkmDomainResourceService.getStaleFirst({
        userId: ownerId,
        domain: TODO_LIST_PKM_DOMAIN,
        vaultKey: cloudVaultKey,
        vaultOwnerToken,
        forceRefresh: true,
        backgroundRefresh: false,
        allowCloudDuringLocalWorkspace: true,
      });
      return readLocalMigrationReceipt(snapshot?.data ?? null);
    },

    async saveVerificationReceipt({ ownerId, cloudVaultKey, vaultOwnerToken, receipt, assertCurrent }) {
      assertCurrent();
      const result = await TodoListPkmService.saveLocalMigrationReceipt(
        {
          userId: ownerId,
          vaultKey: cloudVaultKey,
          vaultOwnerToken,
          allowCloudDuringLocalWorkspace: true,
        },
        receipt,
      );
      return { saved: result.success };
    },

    invalidateCaches(ownerId) {
      clearAgentChatHistoryCache(ownerId, { includeDevice: true });
      dispatchAgentChatHistoryInvalidated(ownerId);
      clearFilesCache(ownerId);
      clearCoreAgentMarkdownCache(ownerId);
    },
  };
}

function makeSessionGuard(params: {
  ownerId: string;
  cloudVaultKey: string;
  vaultEpoch: number;
  signal?: AbortSignal;
}): () => void {
  return () => {
    params.signal?.throwIfAborted();
    if (!params.ownerId || !VAULT_KEY_HEX_RE.test(params.cloudVaultKey)) {
      throw new Error("MIGRATION_CLOUD_VAULT_REQUIRED");
    }
    if (!isVaultSessionEpochCurrent(params.vaultEpoch)) {
      throw new DOMException("Cloud vault session changed", "AbortError");
    }
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (principal && principal.ownerId !== params.ownerId) {
      throw new DOMException("Account owner changed", "AbortError");
    }
  };
}

async function assertLocalUnlocked(reader: ReadOnlyLocalMigrationReader): Promise<void> {
  const status = await reader.vaultStatus();
  if (status !== "unlocked") {
    throw new DOMException("Local vault is locked", "AbortError");
  }
}

function buildProgressSnapshot(params: {
  phase: LocalToCloudProgress["phase"];
  byCategory: LocalToCloudProgress["byCategory"];
  currentCategory: MigrationCategory | null;
  error?: string;
}): LocalToCloudProgress {
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  let total = 0;
  for (const key of Object.keys(params.byCategory) as MigrationCategory[]) {
    const entry = params.byCategory[key];
    completed += entry.done;
    skipped += entry.skipped;
    failed += entry.failed;
    total += entry.total;
  }
  return {
    phase: params.phase,
    completed,
    skipped,
    failed,
    total,
    currentCategory: params.currentCategory,
    byCategory: {
      chats: { ...params.byCategory.chats },
      folders: { ...params.byCategory.folders },
      files: { ...params.byCategory.files },
      coreFiles: { ...params.byCategory.coreFiles },
      tasks: { ...params.byCategory.tasks },
      schedules: { ...params.byCategory.schedules },
    },
    ...(params.error ? { error: params.error } : {}),
  };
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function isLockAbort(error: unknown): boolean {
  if (!isAbortError(error)) return false;
  const msg = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return msg.includes("vault") || msg.includes("owner");
}

function hasMemoryV2Differences(localText: string, cloudText: string): boolean {
  const cleanLocal = localText.trim();
  const cleanCloud = cloudText.trim();
  if (!cleanCloud || !cleanLocal) return false;
  if (isMemoryV2Markdown(cleanCloud)) {
    const parsed = parseMemoryV2(cleanCloud);
    if (parsed.ok) {
      const joinedCloud = parsed.pages.map((p) => p.body.trim()).join("\n");
      return normalizeStatementLine(cleanLocal) !== normalizeStatementLine(joinedCloud);
    }
  }
  return normalizeStatementLine(cleanLocal) !== normalizeStatementLine(cleanCloud);
}

/**
 * Run on any signed-in device with an unlocked cloud vault. If a pending
 * migration receipt originated from a different device ID, mark it verified.
 */
export async function verifyCloudMigrationOnSecondDevice(params: {
  ownerId: string;
  cloudVaultKey: string;
  vaultOwnerToken: string;
  cloudAdapter?: CloudMigrationAdapter;
  checkpointStorage?: CheckpointStorageLike;
  signal?: AbortSignal;
}): Promise<{ verified: boolean; receipt: LocalMigrationVerificationReceipt | null }> {
  const cloud = params.cloudAdapter ?? createDefaultCloudMigrationAdapter();
  const storage = params.checkpointStorage ?? defaultCheckpointStorage();
  if (!cloud.readVerificationReceipt || !cloud.saveVerificationReceipt) {
    return { verified: false, receipt: null };
  }
  const vaultEpoch = snapshotVaultSessionEpoch();
  const assertCurrent = makeSessionGuard({
    ownerId: params.ownerId,
    cloudVaultKey: params.cloudVaultKey,
    vaultEpoch,
    signal: params.signal,
  });
  assertCurrent();
  const receipt = await cloud.readVerificationReceipt({
    ownerId: params.ownerId,
    cloudVaultKey: params.cloudVaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    signal: params.signal,
    assertCurrent,
  });
  if (!receipt) return { verified: false, receipt: null };
  const thisDeviceId = getOrCreateMigrationDeviceId(storage);
  if (receipt.verifiedAt && receipt.verifiedByDeviceId) {
    return { verified: true, receipt };
  }
  if (receipt.sourceDeviceId === thisDeviceId) {
    return { verified: false, receipt };
  }
  const updatedReceipt: LocalMigrationVerificationReceipt = {
    ...receipt,
    verifiedByDeviceId: thisDeviceId,
    verifiedAt: new Date().toISOString(),
  };
  assertCurrent();
  const saved = await cloud.saveVerificationReceipt({
    ownerId: params.ownerId,
    cloudVaultKey: params.cloudVaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    receipt: updatedReceipt,
    assertCurrent,
  });
  return { verified: saved.saved, receipt: saved.saved ? updatedReceipt : receipt };
}

/**
 * Poll the cloud verification receipt from the first computer and promote
 * `awaiting_second_device_verification` to `verified_on_second_device` once confirmed.
 */
export async function checkMigrationVerificationReceipt(params: {
  ownerId: string;
  cloudVaultKey: string;
  vaultOwnerToken: string;
  cloudAdapter?: CloudMigrationAdapter;
  checkpointStorage?: CheckpointStorageLike;
  signal?: AbortSignal;
}): Promise<{ verified: boolean; checkpoint: LocalToCloudCheckpoint | null }> {
  const cloud = params.cloudAdapter ?? createDefaultCloudMigrationAdapter();
  const storage = params.checkpointStorage ?? defaultCheckpointStorage();
  const checkpoint = loadMigrationCheckpoint(params.ownerId, storage);
  if (!checkpoint) return { verified: false, checkpoint: null };
  if (checkpoint.verificationStatus === "verified_on_second_device") {
    return { verified: true, checkpoint };
  }
  if (!cloud.readVerificationReceipt) {
    return { verified: false, checkpoint };
  }
  const vaultEpoch = snapshotVaultSessionEpoch();
  const assertCurrent = makeSessionGuard({
    ownerId: params.ownerId,
    cloudVaultKey: params.cloudVaultKey,
    vaultEpoch,
    signal: params.signal,
  });
  assertCurrent();
  const receipt = await cloud.readVerificationReceipt({
    ownerId: params.ownerId,
    cloudVaultKey: params.cloudVaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    signal: params.signal,
    assertCurrent,
  });
  if (!receipt || !receipt.verifiedAt || !receipt.verifiedByDeviceId) {
    return { verified: false, checkpoint };
  }
  if (checkpoint.migrationId && receipt.migrationId !== checkpoint.migrationId) {
    return { verified: false, checkpoint };
  }
  if (receipt.verifiedByDeviceId === (checkpoint.sourceDeviceId ?? getOrCreateMigrationDeviceId(storage))) {
    return { verified: false, checkpoint };
  }
  const updated = confirmSecondDeviceVerification(
    params.ownerId,
    "Second device",
    storage,
  );
  return { verified: Boolean(updated), checkpoint: updated };
}

/**
 * Read-only preview of all eligible local items, exclusions (trashed/forgotten),
 * privacy preservation notes, and conflicts against current cloud state.
 */
export async function previewLocalToCloudMigration(
  input: LocalToCloudMigrationInput,
): Promise<LocalToCloudPreview> {
  const reader = input.localReader ?? createReadOnlyLocalMigrationReader();
  const cloud = input.cloudAdapter ?? createDefaultCloudMigrationAdapter();
  const storage = input.checkpointStorage ?? defaultCheckpointStorage();
  const vaultEpoch = snapshotVaultSessionEpoch();
  const assertCurrent = makeSessionGuard({
    ownerId: input.ownerId,
    cloudVaultKey: input.cloudVaultKey,
    vaultEpoch,
    signal: input.signal,
  });

  assertCurrent();
  await assertLocalUnlocked(reader);

  const [chats, localFiles, plans, libraryItems, cloudState] = await Promise.all([
    reader.listChats(),
    reader.listFiles(),
    reader.listPlans(),
    reader.listLibrary(),
    cloud.readState({
      ownerId: input.ownerId,
      cloudVaultKey: input.cloudVaultKey,
      vaultOwnerToken: input.vaultOwnerToken,
      signal: input.signal,
      assertCurrent,
    }),
  ]);
  assertCurrent();

  const trashedIds = computeLocalTrashClosure(libraryItems);
  const pathMap = buildLocalPathMap(libraryItems, trashedIds);
  const folders = orderFoldersTopologically(libraryItems, trashedIds);
  const files = libraryItems.filter((item) => item.kind === "file" && !trashedIds.has(item.id));
  const nonEmptyCoreFiles = localFiles.filter((file) => file.text.trim().length > 0);

  const conflicts: LocalToCloudConflict[] = [];
  let excludedForgottenLinesCount = 0;
  let stricterPrivacyCount = 0;
  const nonTransferableMetadata: NonTransferableChatMetadata = {
    pictures: 0,
    cards: 0,
    ratings: 0,
  };

  for (const chat of chats) {
    assertCurrent();
    const messages = await reader.openChat(chat.id);
    const meta = countChatNonTransferableMetadata(messages);
    nonTransferableMetadata.pictures += meta.pictures;
    nonTransferableMetadata.cards += meta.cards;
    nonTransferableMetadata.ratings += meta.ratings;

    const cloudSessionId = await toCloudSessionId(chat.id);
    if (cloudState.existingSessionIds.has(cloudSessionId)) {
      conflicts.push({
        id: `conflict-chat-${chat.id}`,
        category: "chats",
        localId: chat.id,
        label: chat.title || "Local chat",
        kind: "already_imported_chat",
        detail: "Already exists in cloud chat history and will be skipped.",
        requiresChoice: false,
      });
    }
  }

  for (const item of [...folders, ...files]) {
    const itemPath = pathMap.get(item.id) ?? item.name;
    const existing = cloudState.library.entriesByPath.get(itemPath);
    if (!existing) continue;
    if (item.kind === "folder") {
      conflicts.push({
        id: `conflict-lib-${item.id}`,
        category: "folders",
        localId: item.id,
        label: itemPath,
        kind: "duplicate_file",
        detail: "A matching folder already exists in cloud Files and will be reused.",
        requiresChoice: false,
      });
      continue;
    }
    const differs = await detectCloudFileDiff(item, existing, reader);
    conflicts.push({
      id: `conflict-lib-${item.id}`,
      category: "files",
      localId: item.id,
      label: itemPath,
      kind: "duplicate_file",
      detail: differs
        ? "A file at this path has different content. Choose what to keep."
        : "An identical file already exists in cloud Files and will be skipped.",
      requiresChoice: differs,
    });
  }

  const eligibleCoreFiles: LocalFile[] = [];
  for (const file of nonEmptyCoreFiles) {
    const filtered = await filterLocalCoreMarkdownAgainstForgotten({
      name: file.name,
      localText: file.text,
      memory: cloudState.memory,
    });
    excludedForgottenLinesCount += filtered.removedCount;
    if (!filtered.markdown.trim()) continue;
    eligibleCoreFiles.push(file);

    const cloudCore = cloudState.memory.coreFiles[file.name];
    // Local files default to private; always preserve stricter privacy.
    const effectivePrivacy = reconcilePrivacyLevel("private", cloudCore?.privacyLevel ?? "private");
    if (cloudCore && cloudCore.privacyLevel === "standard" && effectivePrivacy === "private") {
      stricterPrivacyCount += 1;
    }

    if (cloudCore && cloudCore.markdown.trim() && hasMemoryV2Differences(filtered.markdown, cloudCore.markdown)) {
      conflicts.push({
        id: `conflict-core-${file.name}`,
        category: "coreFiles",
        localId: file.name,
        label: file.name,
        kind: "core_file_diff",
        detail: "Cloud already has different saved text. Choose which version to keep.",
        requiresChoice: true,
        preservedPrivacy: effectivePrivacy,
      });
    }
  }

  for (const task of plans.tasks) {
    const hash = (await sha256Hex(`task:${task.id}`)).slice(0, 16);
    const cloudTaskId = `local_mig_${hash}`;
    if (cloudState.existingTaskIds.has(cloudTaskId)) {
      conflicts.push({
        id: `conflict-task-${task.id}`,
        category: "tasks",
        localId: task.id,
        label: task.title,
        kind: "already_imported_item",
        detail: "Already imported to cloud tasks and will be skipped.",
        requiresChoice: false,
      });
    }
  }

  for (const schedule of plans.schedules) {
    const requestId = deterministicRequestId(
      "local-mig-sched",
      await computeScheduleDedupHash(schedule),
    );
    if (cloudState.existingScheduleRequestIds.has(requestId)) {
      conflicts.push({
        id: `conflict-sched-${schedule.id}`,
        category: "schedules",
        localId: schedule.id,
        label: schedule.title,
        kind: "already_imported_item",
        detail: "Already exists in cloud schedules and will be skipped.",
        requiresChoice: false,
      });
    }
  }

  const counts: LocalToCloudCategoryCounts = {
    chats: chats.length,
    folders: folders.length,
    files: files.length,
    coreFiles: eligibleCoreFiles.length,
    tasks: plans.tasks.length,
    schedules: plans.schedules.length,
  };
  const totalItems =
    counts.chats +
    counts.folders +
    counts.files +
    counts.coreFiles +
    counts.tasks +
    counts.schedules;
  const checkpoint = loadMigrationCheckpoint(input.ownerId, storage);
  const canResume = Boolean(
    checkpoint &&
      (checkpoint.verificationStatus === "paused" ||
        checkpoint.verificationStatus === "failed" ||
        checkpoint.verificationStatus === "in_progress"),
  );

  return {
    counts,
    totalItems,
    excludedTrashedCount: trashedIds.size,
    excludedForgottenLinesCount,
    nonTransferableMetadata,
    conflicts,
    stricterPrivacyCount,
    canResume,
    checkpoint,
  };
}

/**
 * Execute a previewed, conflict-aware, resumable local-to-cloud migration.
 * Strictly read-only against the local vault: never mutates or deletes local entries.
 */
export async function runLocalToCloudMigration(
  options: LocalToCloudMigrationOptions,
): Promise<LocalToCloudMigrationResult> {
  const reader = options.localReader ?? createReadOnlyLocalMigrationReader();
  const cloud = options.cloudAdapter ?? createDefaultCloudMigrationAdapter();
  const storage = options.checkpointStorage ?? defaultCheckpointStorage();
  const vaultEpoch = snapshotVaultSessionEpoch();
  const assertCurrent = makeSessionGuard({
    ownerId: options.ownerId,
    cloudVaultKey: options.cloudVaultKey,
    vaultEpoch,
    signal: options.signal,
  });
  const imported = emptyCounts();
  let checkpoint: LocalToCloudCheckpoint | null = null;
  const byCategory = emptyCategoryProgress();

  const emitProgress = (
    phase: LocalToCloudProgress["phase"],
    currentCategory: MigrationCategory | null,
    error?: string,
  ) => {
    options.onProgress?.(
      buildProgressSnapshot({ phase, byCategory, currentCategory, error }),
    );
  };

  try {
    assertCurrent();
    await assertLocalUnlocked(reader);

    const existing = options.resume ? loadMigrationCheckpoint(options.ownerId, storage) : null;
    const nowIso = new Date().toISOString();
    const deviceId = getOrCreateMigrationDeviceId(storage);
    const generatedMigrationId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `mig_${crypto.randomUUID()}`
        : `mig_${Date.now().toString(36)}`;
    checkpoint = existing ?? {
      schemaVersion: 1,
      ownerId: options.ownerId,
      migrationId: generatedMigrationId,
      sourceDeviceId: deviceId,
      verificationStatus: "in_progress",
      startedAt: nowIso,
      updatedAt: nowIso,
      items: {},
      folderIdMap: { root: "root" },
      conflictChoices: {},
      fileConflictChoices: {},
    };
    if (!checkpoint.migrationId) checkpoint.migrationId = generatedMigrationId;
    if (!checkpoint.sourceDeviceId) checkpoint.sourceDeviceId = deviceId;
    checkpoint.verificationStatus = "in_progress";
    checkpoint.updatedAt = nowIso;
    if (options.conflictChoices) {
      checkpoint.conflictChoices = {
        ...checkpoint.conflictChoices,
        ...options.conflictChoices,
      };
    }
    if (options.fileConflictChoices) {
      checkpoint.fileConflictChoices = {
        ...(checkpoint.fileConflictChoices ?? {}),
        ...options.fileConflictChoices,
      };
    }
    if (!checkpoint.folderIdMap.root) {
      checkpoint.folderIdMap.root = "root";
    }
    saveMigrationCheckpoint(checkpoint, storage);

    const [chats, localFiles, plans, libraryItems, cloudState] = await Promise.all([
      reader.listChats(),
      reader.listFiles(),
      reader.listPlans(),
      reader.listLibrary(),
      cloud.readState({
        ownerId: options.ownerId,
        cloudVaultKey: options.cloudVaultKey,
        vaultOwnerToken: options.vaultOwnerToken,
        signal: options.signal,
        assertCurrent,
      }),
    ]);

    assertCurrent();
    await assertLocalUnlocked(reader);

    const trashedIds = computeLocalTrashClosure(libraryItems);
    const pathMap = buildLocalPathMap(libraryItems, trashedIds);
    const folders = orderFoldersTopologically(libraryItems, trashedIds);
    const files = libraryItems.filter((item) => item.kind === "file" && !trashedIds.has(item.id));
    const coreCandidates: Array<{ file: LocalFile; filteredMarkdown: string }> = [];
    for (const file of localFiles) {
      if (!file.text.trim()) continue;
      const filtered = await filterLocalCoreMarkdownAgainstForgotten({
        name: file.name,
        localText: file.text,
        memory: cloudState.memory,
      });
      if (filtered.markdown.trim()) {
        coreCandidates.push({ file, filteredMarkdown: filtered.markdown });
      }
    }

    byCategory.chats.total = chats.length;
    byCategory.folders.total = folders.length;
    byCategory.files.total = files.length;
    byCategory.coreFiles.total = coreCandidates.length;
    byCategory.tasks.total = plans.tasks.length;
    byCategory.schedules.total = plans.schedules.length;

    const recordItem = (
      category: MigrationCategory,
      itemId: string,
      contentHash: string,
      status: MigrationItemStatus,
      cloudId?: string,
      reason?: string,
    ) => {
      if (!checkpoint) return;
      checkpoint.items[itemKey(category, itemId)] = {
        category,
        itemId,
        contentHash,
        status,
        ...(cloudId ? { cloudId } : {}),
        ...(reason ? { reason } : {}),
      };
      checkpoint.updatedAt = new Date().toISOString();
      if (status === "done") {
        byCategory[category].done += 1;
        imported[category] += 1;
      } else if (status === "skipped") {
        byCategory[category].skipped += 1;
      } else {
        byCategory[category].failed += 1;
      }
      saveMigrationCheckpoint(checkpoint, storage);
    };

    const alreadySettled = (category: MigrationCategory, itemId: string): LocalToCloudCheckpointItem | null => {
      const entry = checkpoint?.items[itemKey(category, itemId)];
      if (entry && (entry.status === "done" || entry.status === "skipped")) {
        return entry;
      }
      return null;
    };

    emitProgress("running", "chats");

    // 1. Chats: convert to ADK session JSON, seal with cloud vault chat key, import idempotently.
    for (const chat of chats) {
      assertCurrent();
      await assertLocalUnlocked(reader);
      const settled = alreadySettled("chats", chat.id);
      if (settled) {
        byCategory.chats.skipped += 1;
        emitProgress("running", "chats");
        continue;
      }
      const cloudSessionId = await toCloudSessionId(chat.id);
      const messages = await reader.openChat(chat.id);
      const hash = (await sha256Hex(JSON.stringify({ id: chat.id, count: messages.length, updatedAt: chat.updatedAt }))).slice(0, 16);
      if (cloudState.existingSessionIds.has(cloudSessionId)) {
        recordItem("chats", chat.id, hash, "skipped", cloudSessionId, "already_imported");
        emitProgress("running", "chats");
        continue;
      }
      try {
        const sealedSessions = await sealLocalChatSessionsForCloud({
          ownerId: options.ownerId,
          cloudVaultKey: options.cloudVaultKey,
          chat,
          messages,
          baseSessionId: cloudSessionId,
        });
        let importedAny = false;
        let skippedAll = true;
        for (const sealed of sealedSessions) {
          if (cloudState.existingSessionIds.has(sealed.session_id)) {
            continue;
          }
          assertCurrent();
          const result = await cloud.importChatSession({
            ownerId: options.ownerId,
            cloudVaultKey: options.cloudVaultKey,
            session: sealed,
            signal: options.signal,
            assertCurrent,
          });
          if (result.imported > 0) {
            importedAny = true;
            skippedAll = false;
            cloudState.existingSessionIds.add(sealed.session_id);
          } else {
            cloudState.existingSessionIds.add(sealed.session_id);
          }
        }
        if (importedAny) {
          recordItem("chats", chat.id, hash, "done", cloudSessionId);
        } else if (skippedAll) {
          recordItem("chats", chat.id, hash, "skipped", cloudSessionId, "already_imported");
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        const reason = error instanceof Error ? error.message : "chat_import_failed";
        recordItem("chats", chat.id, hash, "failed", cloudSessionId, reason);
      }
      emitProgress("running", "chats");
    }

    // 2. Folders: parent-first creation with deterministic request_id and path deduplication.
    for (const folder of folders) {
      assertCurrent();
      await assertLocalUnlocked(reader);
      const settled = alreadySettled("folders", folder.id);
      if (settled) {
        if (settled.cloudId) checkpoint.folderIdMap[folder.id] = settled.cloudId;
        byCategory.folders.skipped += 1;
        emitProgress("running", "folders");
        continue;
      }
      const folderPath = pathMap.get(folder.id) ?? folder.name;
      const hash = (await sha256Hex(`folder:${folderPath}`)).slice(0, 16);
      const existingCloudFolder = cloudState.library.entriesByPath.get(folderPath);
      if (existingCloudFolder && existingCloudFolder.kind === "folder") {
        checkpoint.folderIdMap[folder.id] = existingCloudFolder.id;
        recordItem("folders", folder.id, hash, "skipped", existingCloudFolder.id, "duplicate_folder");
        emitProgress("running", "folders");
        continue;
      }
      if (folder.folderId && !checkpoint.folderIdMap[folder.folderId]) {
        recordItem("folders", folder.id, hash, "failed", undefined, "parent_folder_failed");
        emitProgress("running", "folders");
        continue;
      }
      const parentCloudId = folder.folderId ? checkpoint.folderIdMap[folder.folderId]! : "root";
      try {
        const created = await cloud.createFolder({
          name: folder.name,
          parent: parentCloudId,
          requestId: deterministicRequestId("local-mig-folder", hash),
          signal: options.signal,
          assertCurrent,
        });
        checkpoint.folderIdMap[folder.id] = created.id;
        cloudState.library.entriesByPath.set(folderPath, created);
        recordItem("folders", folder.id, hash, "done", created.id);
      } catch (error) {
        if (isAbortError(error)) throw error;
        const reason = error instanceof Error ? error.message : "folder_create_failed";
        recordItem("folders", folder.id, hash, "failed", undefined, reason);
      }
      emitProgress("running", "folders");
    }

    // 3. Files: chunked resumable upload with deterministic request_id and path deduplication.
    for (const file of files) {
      assertCurrent();
      await assertLocalUnlocked(reader);
      const settled = alreadySettled("files", file.id);
      if (settled) {
        byCategory.files.skipped += 1;
        emitProgress("running", "files");
        continue;
      }
      const filePath = pathMap.get(file.id) ?? file.name;
      const hash = (await sha256Hex(`file:${filePath}:${file.size}:${file.updatedAt}`)).slice(0, 16);
      if (file.folderId && !checkpoint.folderIdMap[file.folderId]) {
        recordItem("files", file.id, hash, "failed", undefined, "parent_folder_failed");
        emitProgress("running", "files");
        continue;
      }
      const parentCloudId = file.folderId ? checkpoint.folderIdMap[file.folderId]! : "root";
      let uploadName = file.name;
      let uploadPath = filePath;
      const existingCloudFile = cloudState.library.entriesByPath.get(filePath);
      if (existingCloudFile && existingCloudFile.kind === "file") {
        let differs = false;
        try {
          differs = await detectCloudFileDiff(file, existingCloudFile, reader);
        } catch (error) {
          if (isAbortError(error)) throw error;
          const reason = error instanceof Error ? error.message : "file_diff_check_failed";
          recordItem("files", file.id, hash, "failed", undefined, reason);
          emitProgress("running", "files");
          continue;
        }
        if (!differs) {
          recordItem("files", file.id, hash, "skipped", existingCloudFile.id, "duplicate_file");
          emitProgress("running", "files");
          continue;
        }
        const fileChoice = checkpoint.fileConflictChoices?.[file.id];
        if (fileChoice === "keep_local_rename") {
          const renamed = resolveNonCollidingRename(filePath, cloudState.library.entriesByPath);
          uploadName = renamed.name;
          uploadPath = renamed.path;
        } else if (fileChoice === "keep_cloud") {
          recordItem("files", file.id, hash, "skipped", existingCloudFile.id, "kept_cloud");
          emitProgress("running", "files");
          continue;
        } else if (fileChoice === "skip") {
          recordItem("files", file.id, hash, "skipped", existingCloudFile.id, "skipped_conflict");
          emitProgress("running", "files");
          continue;
        } else {
          recordItem("files", file.id, hash, "skipped", existingCloudFile.id, "conflict_choice_required");
          emitProgress("running", "files");
          continue;
        }
      }
      try {
        const bytes = await reader.readLibraryFile(file.id);
        assertCurrent();
        const uploaded = await cloud.uploadFile({
          name: uploadName,
          parent: parentCloudId,
          requestId: deterministicRequestId("local-mig-file", hash),
          bytes,
          signal: options.signal,
          assertCurrent,
        });
        cloudState.library.entriesByPath.set(uploadPath, uploaded);
        recordItem("files", file.id, hash, "done", uploaded.id);
      } catch (error) {
        if (isAbortError(error)) throw error;
        const reason = error instanceof Error ? error.message : "file_upload_failed";
        recordItem("files", file.id, hash, "failed", undefined, reason);
      }
      emitProgress("running", "files");
    }

    // 4. Core memory files: respect user conflict choice and stricter privacy level.
    for (const { file, filteredMarkdown } of coreCandidates) {
      assertCurrent();
      await assertLocalUnlocked(reader);
      const settled = alreadySettled("coreFiles", file.name);
      if (settled) {
        byCategory.coreFiles.skipped += 1;
        emitProgress("running", "coreFiles");
        continue;
      }
      const hash = (await sha256Hex(`core:${file.name}:${file.version}:${filteredMarkdown.length}`)).slice(0, 16);
      const cloudCore = cloudState.memory.coreFiles[file.name];
      const hasConflict = Boolean(
        cloudCore?.markdown.trim() && hasMemoryV2Differences(filteredMarkdown, cloudCore.markdown),
      );
      const choice: CoreFileConflictChoice =
        checkpoint.conflictChoices[file.name] ?? (hasConflict ? "merge_both" : "keep_local");
      const privacyLevel = reconcilePrivacyLevel(
        "private",
        cloudCore?.privacyLevel ?? "private",
      );

      if (hasConflict && choice === "keep_cloud") {
        recordItem("coreFiles", file.name, hash, "skipped", file.name, "kept_cloud");
        emitProgress("running", "coreFiles");
        continue;
      }
      const nextMarkdown = hasConflict && choice === "merge_both"
        ? mergeCoreFileMarkdown(filteredMarkdown, cloudCore.markdown)
        : filteredMarkdown;

      try {
        const result = await cloud.saveCoreFile({
          ownerId: options.ownerId,
          cloudVaultKey: options.cloudVaultKey,
          vaultOwnerToken: options.vaultOwnerToken,
          docId: file.name,
          markdown: nextMarkdown,
          expectedStoredMarkdown: cloudCore?.storedMarkdown ?? "",
          expectedPersisted: Boolean(cloudCore?.persisted),
          privacyLevel,
          assertCurrent,
        });
        if (result.saved) {
          recordItem("coreFiles", file.name, hash, "done", file.name);
        } else {
          recordItem(
            "coreFiles",
            file.name,
            hash,
            "failed",
            file.name,
            result.conflict ? "cloud_changed_concurrently" : result.message || "core_save_failed",
          );
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        const reason = error instanceof Error ? error.message : "core_save_failed";
        recordItem("coreFiles", file.name, hash, "failed", file.name, reason);
      }
      emitProgress("running", "coreFiles");
    }

    // 5. Tasks: deterministic task IDs keep retries idempotent.
    for (const task of plans.tasks) {
      assertCurrent();
      await assertLocalUnlocked(reader);
      const settled = alreadySettled("tasks", task.id);
      if (settled) {
        byCategory.tasks.skipped += 1;
        emitProgress("running", "tasks");
        continue;
      }
      const hash = (await sha256Hex(`task:${task.id}`)).slice(0, 16);
      const cloudTaskId = `local_mig_${hash}`;
      if (cloudState.existingTaskIds.has(cloudTaskId)) {
        recordItem("tasks", task.id, hash, "skipped", cloudTaskId, "already_imported");
        emitProgress("running", "tasks");
        continue;
      }
      try {
        const saved = await cloud.createTask({
          ownerId: options.ownerId,
          cloudVaultKey: options.cloudVaultKey,
          vaultOwnerToken: options.vaultOwnerToken,
          taskId: cloudTaskId,
          sourceId: `local_desktop:${task.id}`,
          task,
          assertCurrent,
        });
        if (saved.saved) {
          cloudState.existingTaskIds.add(cloudTaskId);
          recordItem("tasks", task.id, hash, "done", cloudTaskId);
        } else {
          recordItem("tasks", task.id, hash, "failed", cloudTaskId, "task_save_failed");
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        const reason = error instanceof Error ? error.message : "task_save_failed";
        recordItem("tasks", task.id, hash, "failed", cloudTaskId, reason);
      }
      emitProgress("running", "tasks");
    }

    // 6. Schedules: deduplicate by canonical schedule hash (never title alone) and pause execution before creating a cloud copy.
    for (const schedule of plans.schedules) {
      assertCurrent();
      await assertLocalUnlocked(reader);
      // A lost creation receipt must never leave two active copies. Retry uses the same request id.
      if (options.pauseSchedule) {
        await options.pauseSchedule(schedule.id);
        assertCurrent();
      }
      const settled = alreadySettled("schedules", schedule.id);
      if (settled) {
        if (settled.status === "done" || settled.reason === "already_imported") {
          addMigratedPausedScheduleId(options.ownerId, schedule.id, storage);
        }
        byCategory.schedules.skipped += 1;
        emitProgress("running", "schedules");
        continue;
      }
      const hash = await computeScheduleDedupHash(schedule);
      const requestId = deterministicRequestId("local-mig-sched", hash);
      if (cloudState.existingScheduleRequestIds.has(requestId)) {
        addMigratedPausedScheduleId(options.ownerId, schedule.id, storage);
        recordItem("schedules", schedule.id, hash, "skipped", requestId, "already_imported");
        emitProgress("running", "schedules");
        continue;
      }
      try {
        const result = await cloud.createSchedule({
          requestId,
          schedule,
          signal: options.signal,
          assertCurrent,
        });
        if (result.saved) {
          cloudState.existingScheduleRequestIds.add(requestId);
          addMigratedPausedScheduleId(options.ownerId, schedule.id, storage);
          recordItem("schedules", schedule.id, hash, "done", requestId);
        } else {
          if (result.skippedReason === "already_exists") {
            addMigratedPausedScheduleId(options.ownerId, schedule.id, storage);
          }
          recordItem(
            "schedules",
            schedule.id,
            hash,
            "skipped",
            requestId,
            result.skippedReason || "skipped",
          );
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        const reason = error instanceof Error ? error.message : "schedule_create_failed";
        recordItem("schedules", schedule.id, hash, "failed", requestId, reason);
      }
      emitProgress("running", "schedules");
    }

    cloud.invalidateCaches?.(options.ownerId);

    let totalFailed = 0;
    let totalSkipped = 0;
    for (const key of Object.keys(byCategory) as MigrationCategory[]) {
      totalFailed += byCategory[key].failed;
      totalSkipped += byCategory[key].skipped;
    }

    if (totalFailed > 0) {
      checkpoint.verificationStatus = "failed";
      checkpoint.updatedAt = new Date().toISOString();
      saveMigrationCheckpoint(checkpoint, storage);
      emitProgress("failed", null, "Some items did not move. Resume to try them again.");
      return {
        status: "failed",
        imported,
        skipped: totalSkipped,
        failed: totalFailed,
        checkpoint,
        error: "Some items did not move. Resume to try them again.",
      };
    }

    const doneIso = new Date().toISOString();
    checkpoint.verificationStatus = "awaiting_second_device_verification";
    checkpoint.completedAt = doneIso;
    checkpoint.updatedAt = doneIso;
    saveMigrationCheckpoint(checkpoint, storage);
    if (cloud.saveVerificationReceipt && checkpoint.migrationId && checkpoint.sourceDeviceId) {
      await cloud
        .saveVerificationReceipt({
          ownerId: options.ownerId,
          cloudVaultKey: options.cloudVaultKey,
          vaultOwnerToken: options.vaultOwnerToken,
          receipt: {
            migrationId: checkpoint.migrationId,
            sourceDeviceId: checkpoint.sourceDeviceId,
            completedAt: doneIso,
          },
          assertCurrent,
        })
        .catch(() => undefined);
    }
    emitProgress("awaiting_second_device_verification", null);

    return {
      status: "awaiting_second_device_verification",
      imported,
      skipped: totalSkipped,
      failed: 0,
      checkpoint,
    };
  } catch (error) {
    if (isAbortError(error)) {
      if (checkpoint) {
        checkpoint.verificationStatus = "paused";
        checkpoint.updatedAt = new Date().toISOString();
        saveMigrationCheckpoint(checkpoint, storage);
      }
      const status = isLockAbort(error) ? "vault_locked" : "paused";
      const message =
        status === "vault_locked"
          ? "Migration stopped because a vault locked or changed. Unlock both vaults and resume."
          : "Migration paused. You can resume at any time.";
      emitProgress("paused", null, message);
      return {
        status,
        imported,
        skipped: 0,
        failed: 0,
        checkpoint,
        error: message,
      };
    }
    const message = error instanceof Error ? error.message : "Migration could not start.";
    if (checkpoint) {
      checkpoint.verificationStatus = "failed";
      checkpoint.updatedAt = new Date().toISOString();
      saveMigrationCheckpoint(checkpoint, storage);
    }
    emitProgress("failed", null, message);
    return {
      status: "failed",
      imported,
      skipped: 0,
      failed: 1,
      checkpoint,
      error: message,
    };
  }
}
