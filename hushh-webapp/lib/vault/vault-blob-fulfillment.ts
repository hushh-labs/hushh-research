"use client";

import { buildFinancialDomainSummary } from "@/lib/finance/brokerage/financial-sources";
import { activeFilesAccess } from "@/lib/files/connection";
import { FilesService, type FileEntry } from "@/lib/files/service";
import {
  encryptSliceForRecipient,
  type MarketplaceEncryptedEnvelope,
} from "@/lib/one-marketplace/encryption";
import type {
  OpenEndedVaultBlobRef,
  RecipientPublicKeyInfo,
} from "@/lib/services/answer-request-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";

export const MAX_VAULT_BLOB_BYTES = 12 * 1024 * 1024;
export const MAX_UNIFIED_VAULT_BLOB_BYTES = 25 * 1024 * 1024;
export const MAX_VAULT_STATEMENT_PDF_BYTES = MAX_VAULT_BLOB_BYTES;

/** Pre-flight byte size check executed BEFORE reading a File into browser RAM. */
export function assertVaultBlobSizeWithinLimit(
  sizeBytes: number,
  maxBytes: number = MAX_VAULT_BLOB_BYTES,
): void {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error("Selected file is empty and cannot be shared.");
  }
  if (sizeBytes > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`File exceeds the ${mb} MB encrypted share limit.`);
  }
}
export const PRIVATE_FILES_ROOT_PARENT = "root";
const MAX_INLINE_PKM_STATEMENT_BLOBS = 3;
const BASE64_CHUNK_BYTES = 8_192;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"
const RECOVERY_KEY_FILE_RE = /^hushh[-_ ]?recovery[-_ ]?key(?:\.[^.]+)?$/i;

function isSensitiveRecoveryKeyFile(fileName?: string | null): boolean {
  const base = String(fileName ?? "").trim().split(/[\\/]/).pop() ?? "";
  return RECOVERY_KEY_FILE_RE.test(base);
}

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
};

export function inferVaultBlobMimeType(fileName?: string | null, explicitType?: string | null): string {
  const cleanedExplicit = String(explicitType ?? "").trim().toLowerCase().split(";")[0]?.trim() || "";
  if (cleanedExplicit && cleanedExplicit !== "application/octet-stream") {
    return cleanedExplicit;
  }
  const lower = String(fileName ?? "").trim().toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx >= 0) {
    const ext = lower.slice(dotIdx);
    if (EXTENSION_MIME_MAP[ext]) return EXTENSION_MIME_MAP[ext];
  }
  return cleanedExplicit || "application/octet-stream";
}

export function isPdfVaultBlob(fileName?: string | null, mimeType?: string | null): boolean {
  const lowerName = String(fileName ?? "").trim().toLowerCase();
  const lowerMime = String(mimeType ?? "").trim().toLowerCase();
  return lowerMime === "application/pdf" || lowerName.endsWith(".pdf");
}

export function isInlinePreviewableVaultBlob(mimeType?: string | null, fileName?: string | null): boolean {
  const resolved = inferVaultBlobMimeType(fileName, mimeType);
  return (
    resolved === "application/pdf" ||
    resolved.startsWith("image/") ||
    resolved.startsWith("text/") ||
    resolved === "application/json"
  );
}

export interface VaultFilesAuthContext {
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
}

async function withPrivateFilesAccess<T>(
  auth: VaultFilesAuthContext | undefined,
  run: () => Promise<T>,
): Promise<T | null> {
  if (activeFilesAccess()) {
    return run();
  }
  if (!auth?.userId || !auth?.vaultKey || !auth?.vaultOwnerToken) {
    return null;
  }
  const controller = new AbortController();
  try {
    const { withUnlockedFilesConnection } = await import("@/lib/files/use-files-connection");
    return await withUnlockedFilesConnection(
      {
        userId: auth.userId,
        vaultKey: auth.vaultKey,
        vaultOwnerToken: auth.vaultOwnerToken,
        signal: controller.signal,
      },
      async () => run(),
    );
  } catch {
    return null;
  }
}

export interface VerifiedStatementPdf {
  fileId: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  institution: string;
  scopeLabel: string;
  blobBytes: Uint8Array<ArrayBuffer>;
  pdfBytes: Uint8Array<ArrayBuffer>;
  blobBase64: string;
  pdfBase64: string;
}

export interface DecryptedVaultBlobDocument {
  fileId: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  institution: string | null;
  scopeLabel: string;
  blobBytes: Uint8Array<ArrayBuffer>;
  pdfBytes: Uint8Array<ArrayBuffer>;
  ownerIdentity?: {
    displayName?: string | null;
    email?: string | null;
    photoUrl?: string | null;
  } | null;
}

export interface SavedVaultStatementCandidate {
  id: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  institution: string;
  scopeLabel: string;
  savedAt: string | null;
  origin: "pkm_vault" | "private_files" | "personal_wiki";
  folderPath?: string | null;
  inlinePdfBase64?: string;
  inlineMarkdown?: string;
  fileEntry?: FileEntry;
}

export interface LocalVaultStatementInspection {
  status: "ready_in_vault" | "not_in_vault" | "vault_locked";
  /** Saved files whose name, folder or institution matches the request. */
  candidates: SavedVaultStatementCandidate[];
  /** Every readable saved file, only for finding one the owner already chose. */
  savedFiles?: SavedVaultStatementCandidate[];
  foldersScanned?: number;
  wikiPagesScanned?: number;
  suggestBrowser?: boolean;
}

const KNOWN_FINANCIAL_INSTITUTIONS = new Set([
  "charles schwab",
  "schwab",
  "fidelity",
  "vanguard",
  "interactive brokers",
  "ibkr",
  "morgan stanley",
  "e*trade",
  "etrade",
  "robinhood",
  "coinbase",
  "jpmorgan chase",
  "chase",
  "bank of america",
  "merrill",
  "wealthfront",
  "betterment",
  "altruist",
]);

const BROWSER_SUGGEST_HINTS = [
  "http://",
  "https://",
  ".com",
  ".org",
  ".gov",
  "website",
  "browser",
  "portal",
  "log in",
  "login",
  "download",
  "statement",
  "invoice",
  "receipt",
  "order history",
  "tracking",
  "booking",
  "reservation",
  "schwab",
  "fidelity",
  "vanguard",
  "chase",
  "robinhood",
  "amazon",
  "utility bill",
  "tax transcript",
  "irs",
] as const;

export function shouldSuggestBrowserForRequest(
  question?: string | null,
  steeringPrompt?: string | null,
): boolean {
  const hay = `${question ?? ""} ${steeringPrompt ?? ""}`.toLowerCase();
  return BROWSER_SUGGEST_HINTS.some((hint) => hay.includes(hint));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function normalizeInstitutionLabel(raw?: string | null): string {
  const cleaned = String(raw ?? "").trim().slice(0, 80);
  if (!cleaned) return "Your records";
  return cleaned;
}

export function isNamedFinancialInstitution(raw?: string | null): boolean {
  const lower = String(raw ?? "").trim().toLowerCase();
  if (!lower || lower === "your records" || lower === "brokerage") return false;
  return KNOWN_FINANCIAL_INSTITUTIONS.has(lower);
}

export function buildStatementScopeLabel(institution?: string | null): string {
  const normalized = normalizeInstitutionLabel(institution);
  const lower = normalized.toLowerCase();
  if (lower === "your records") return "Shared Records";
  if (lower === "brokerage") return "Brokerage Statements";
  if (KNOWN_FINANCIAL_INSTITUTIONS.has(lower)) {
    return `Brokerage Statements - ${normalized}`.slice(0, 120);
  }
  return `Shared Records - ${normalized}`.slice(0, 120);
}

export function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC.length) return false;
  for (let index = 0; index < PDF_MAGIC.length; index += 1) {
    if (bytes[index] !== PDF_MAGIC[index]) return false;
  }
  return true;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_BYTES);
    let binary = "";
    for (let index = 0; index < slice.byteLength; index += 1) {
      binary += String.fromCharCode(slice[index]!);
    }
    chunks.push(binary);
  }
  return btoa(chunks.join(""));
}

export function decodeBase64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const normalized = encoded.replace(/\s+/gu, "");
  const binary = atob(normalized);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const exact = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(exact).set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", exact);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer();
  }
  if (typeof FileReader !== "undefined") {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
        } else {
          reject(new Error("Could not read file bytes."));
        }
      };
      reader.onerror = () => reject(reader.error ?? new Error("Could not read file bytes."));
      reader.readAsArrayBuffer(blob);
    });
  }
  return new Response(blob).arrayBuffer();
}

export async function readAndVerifyVaultBlob(
  input: File | Uint8Array,
  options: {
    fileName: string;
    mimeType?: string | null;
    institution?: string | null;
    maxBytes?: number;
    skipBase64?: boolean;
  },
): Promise<VerifiedStatementPdf> {
  const effectiveMaxBytes =
    typeof options.maxBytes === "number" && options.maxBytes > 0
      ? Math.min(options.maxBytes, MAX_UNIFIED_VAULT_BLOB_BYTES)
      : MAX_VAULT_BLOB_BYTES;
  let blobBytes: Uint8Array<ArrayBuffer>;
  let explicitMime = options.mimeType ?? null;
  if (input instanceof Uint8Array || ArrayBuffer.isView(input)) {
    assertVaultBlobSizeWithinLimit(input.byteLength, effectiveMaxBytes);
    const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const copy = new ArrayBuffer(view.byteLength);
    blobBytes = new Uint8Array(copy);
    blobBytes.set(view);
  } else {
    // Enforce pre-flight limit BEFORE loading bytes into RAM (prevents mobile WebView OOM).
    assertVaultBlobSizeWithinLimit(input.size, effectiveMaxBytes);
    if (!explicitMime && input.type) explicitMime = input.type;
    const rawBuffer = await readBlobArrayBuffer(input);
    const copy = new ArrayBuffer(rawBuffer.byteLength);
    blobBytes = new Uint8Array(copy);
    blobBytes.set(new Uint8Array(rawBuffer));
  }

  assertVaultBlobSizeWithinLimit(blobBytes.byteLength, effectiveMaxBytes);

  const safeFileName = (options.fileName || "vault-file").trim().slice(0, 180) || "vault-file";
  const mimeType = inferVaultBlobMimeType(safeFileName, explicitMime);
  if (isPdfVaultBlob(safeFileName, mimeType) && !hasPdfMagicHeader(blobBytes)) {
    throw new Error("Selected PDF file is invalid or corrupted (%PDF- header missing).");
  }

  const sha256 = await sha256Hex(blobBytes);
  const institution = normalizeInstitutionLabel(options.institution);
  const scopeLabel = buildStatementScopeLabel(institution);
  const encoded = options.skipBase64 ? "" : encodeBytesToBase64(blobBytes);

  return {
    fileId: `vault_${sha256.slice(0, 24)}`,
    fileName: safeFileName,
    mimeType,
    bytes: blobBytes.byteLength,
    sha256,
    institution,
    scopeLabel,
    blobBytes,
    pdfBytes: blobBytes,
    blobBase64: encoded,
    pdfBase64: encoded,
  };
}

export const readAndVerifyStatementPdf = readAndVerifyVaultBlob;

export function toVaultBlobRef(pdf: VerifiedStatementPdf): OpenEndedVaultBlobRef {
  return {
    fileId: pdf.fileId,
    fileName: pdf.fileName,
    sha256: pdf.sha256,
    bytes: pdf.bytes,
    institution: pdf.institution,
    scopeLabel: pdf.scopeLabel,
  };
}

/**
 * Persist the verified Vault Blob into the owner's Private Files (when not already
 * stored there) and register a clean reusable PKM `financial.statements` index
 * (`attr.financial.statements`) with zero account numbers or dollar balances exposed.
 */
export async function saveStatementToOwnerVault(params: {
  pdf: VerifiedStatementPdf;
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
  skipPrivateFilesUpload?: boolean;
}): Promise<{ savedToPkm: boolean; privateFileId: string | null }> {
  const { pdf, userId, vaultKey, vaultOwnerToken, skipPrivateFilesUpload } = params;
  let privateFileId: string | null = null;

  if (!skipPrivateFilesUpload) {
    const uploadedId = await withPrivateFilesAccess(
      { userId, vaultKey, vaultOwnerToken },
      async () => {
        const controller = new AbortController();
        const fileObj = new File([pdf.blobBytes], pdf.fileName, {
          type: pdf.mimeType || "application/octet-stream",
        });
        const uploaded = await FilesService.upload(
          fileObj,
          PRIVATE_FILES_ROOT_PARENT,
          () => undefined,
          controller.signal,
        );
        return uploaded.id;
      },
    );
    if (uploadedId) privateFileId = uploadedId;
  }

  if (!userId || !vaultKey || !vaultOwnerToken) {
    return { savedToPkm: false, privateFileId };
  }

  const nowIso = new Date().toISOString();
  const result = await PkmWriteCoordinator.saveMergedDomain({
    userId,
    domain: "financial",
    vaultKey,
    vaultOwnerToken,
    confirmation: {
      confirmedByUser: true,
      surface: "web",
      source: "portfolio_statement_change",
    },
    idempotencyScope: `vault_statement_blob:${pdf.sha256}`,
    build: ({ currentDomainData }) => {
      const existingStatements = asRecord(currentDomainData.statements) ?? {};
      const existingItems = Array.isArray(existingStatements.items)
        ? existingStatements.items.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
        : [];
      const dedupedItems = [
        {
          fileId: pdf.fileId,
          fileName: pdf.fileName,
          bytes: pdf.bytes,
          sha256: pdf.sha256,
          institution: pdf.institution,
          scopeLabel: pdf.scopeLabel,
          privateFileId,
          savedAt: nowIso,
        },
        ...existingItems.filter((item) => item.sha256 !== pdf.sha256),
      ].slice(0, 24);

      const institutions = Array.from(
        new Set(
          dedupedItems
            .map((item) => (typeof item.institution === "string" ? item.institution.trim() : ""))
            .filter(Boolean),
        ),
      );

      const privateBranch = asRecord(currentDomainData._private) ?? {};
      const existingBlobs = Array.isArray(privateBranch.statement_blobs)
        ? privateBranch.statement_blobs.filter((item): item is Record<string, unknown> =>
            Boolean(asRecord(item)),
          )
        : [];
      const nextBlobs = [
        {
          fileId: pdf.fileId,
          fileName: pdf.fileName,
          mimeType: pdf.mimeType,
          bytes: pdf.bytes,
          sha256: pdf.sha256,
          institution: pdf.institution,
          scopeLabel: pdf.scopeLabel,
          blobBase64: pdf.blobBase64,
          pdfBase64: pdf.pdfBase64,
          savedAt: nowIso,
        },
        ...existingBlobs.filter((item) => item.sha256 !== pdf.sha256),
      ].slice(0, MAX_INLINE_PKM_STATEMENT_BLOBS);

      const nextDomain: Record<string, unknown> = {
        ...currentDomainData,
        updated_at: nowIso,
        statements: {
          schemaVersion: 1,
          scopeLabel: pdf.scopeLabel,
          institutions,
          latestUpdatedAt: nowIso,
          items: dedupedItems,
        },
        _private: {
          ...privateBranch,
          statement_blobs: nextBlobs,
        },
      };

      return {
        domainData: nextDomain,
        summary: buildFinancialDomainSummary(nextDomain),
      };
    },
  });

  return { savedToPkm: Boolean(result.success), privateFileId };
}

function institutionMatchesQuery(
  candidateInstitution: string,
  fileName: string,
  target?: string | null,
): boolean {
  const normalizedTarget = normalizeInstitutionLabel(target).toLowerCase();
  if (!normalizedTarget || normalizedTarget === "brokerage" || normalizedTarget === "your records") {
    return true;
  }
  const hay = `${candidateInstitution} ${fileName}`.toLowerCase();
  const tokens = normalizedTarget.split(/\s+/u).filter((tok) => tok.length >= 3);
  return tokens.length === 0 || tokens.some((tok) => hay.includes(tok));
}

function scoreCandidateRelevance(haystack: string, query?: string | null, steering?: string | null): number {
  const raw = `${query ?? ""} ${steering ?? ""}`.toLowerCase();
  const stopWords = new Set(["the", "and", "for", "your", "with", "from", "can", "you", "share", "latest", "please", "that", "this", "have", "about"]);
  const tokens = Array.from(
    new Set(
      raw
        .split(/[^a-z0-9]+/u)
        .filter((tok) => tok.length >= 3 && !stopWords.has(tok)),
    ),
  );
  if (tokens.length === 0) return 0;
  const lowerHay = haystack.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (lowerHay.includes(token)) score += 1;
  }
  return score;
}

/** Words that describe a container or a request, never what the request is about. */
const NON_TOPIC_WORDS = new Set([
  "the", "and", "for", "you", "your", "yours", "with", "from", "can", "could", "would", "will",
  "please", "share", "send", "give", "show", "need", "want", "get", "latest", "recent", "new",
  "that", "this", "these", "those", "have", "has", "about", "our", "his", "her", "their", "what",
  "when", "where", "which", "who", "how", "are", "was", "any", "all", "one", "record", "records",
  "file", "document", "doc", "pdf", "copy", "attachment", "camera", "photo", "image", "img", "dsc",
  "picture", "pic", "screenshot", "scan", "check", "look", "find", "folder", "private",
]);

function topicWords(value: string): Set<string> {
  const spaced = value.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").toLowerCase();
  // Form names such as W-2 or 401k stay whole as well as splitting into parts.
  const forms = spaced.replace(/(\p{L})-(?=\p{N})/gu, "$1").match(/[\p{L}\p{N}]+/gu) ?? [];
  const parts = spaced.match(/\p{L}+|\p{N}+/gu) ?? [];
  const words = parts
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))
    // Short words carry meaning in scripts such as Chinese, so only Latin ones are dropped.
    .filter((word) => word.length >= 3 || /[^\u0000-\u024f]/u.test(word))
    // A shared year says when a file was made, not what it is about.
    .filter((word) => !NON_TOPIC_WORDS.has(word) && !/^(?:19|20)\d\d$/.test(word));
  return new Set([...words, ...forms.filter((word) => /^(?=.*\p{L})(?=.*\p{N}).{2,5}$/u.test(word))]);
}

/**
 * Whether a saved file shares a real subject word with the request. A camera
 * snapshot or an unrelated document is never offered as the answer; One still
 * searches names and contents when the owner taps Check with One.
 */
function candidateMatchesRequest(
  candidate: SavedVaultStatementCandidate,
  request: { institution?: string | null; question?: string | null; steeringPrompt?: string | null },
): boolean {
  // Without a question there is nothing to compare, so the caller gets every file.
  if (!request.question?.trim() && !request.steeringPrompt?.trim()) return true;
  const wanted = topicWords(
    `${request.question ?? ""} ${request.steeringPrompt ?? ""} ${
      isNamedFinancialInstitution(request.institution) ? request.institution : ""
    }`,
  );
  // A Private Files entry carries the request's institution, not its own.
  const ownInstitution = candidate.origin === "pkm_vault"
    ? `${candidate.institution} ${candidate.scopeLabel}`
    : "";
  const has = topicWords(`${candidate.fileName} ${candidate.folderPath ?? ""} ${ownInstitution}`);
  for (const word of wanted) {
    if (has.has(word)) return true;
  }
  return false;
}

const MAX_RECURSIVE_PRIVATE_FOLDERS = 40;
const MAX_RECURSIVE_PRIVATE_FILES = 250;

/**
 * Zero-AI-token local Vault, recursive Private Files (all folders), and
 * Personal Wiki inspection so Check with One finds records across every folder
 * and wiki note without burning LLM tokens on arrival.
 */
type RawVaultInventorySnapshot = {
  pkmCandidates: Array<{
    candidate: SavedVaultStatementCandidate;
    linkedPrivateFileId: string | null;
  }>;
  privateScan: {
    collected: Array<{ entry: FileEntry; folderPath: string }>;
    scannedFolders: number;
    trashedIds: Set<string>;
    trashedHashes: Set<string>;
    trashedNameSizes: Set<string>;
    scanComplete: boolean;
  } | null;
};

const VAULT_INVENTORY_INFLIGHT = new Map<string, Promise<RawVaultInventorySnapshot>>();

async function loadRawVaultInventorySnapshot(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
}): Promise<RawVaultInventorySnapshot> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  const inflightKey = `${userId}::${vaultOwnerToken.slice(-16)}`;
  const existing = VAULT_INVENTORY_INFLIGHT.get(inflightKey);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<RawVaultInventorySnapshot> => {
    const pkmTask = (async () => {
      const pkmCandidates: RawVaultInventorySnapshot["pkmCandidates"] = [];
      const pkmPrivateIdBySha = new Map<string, string>();
      try {
        const financial = await PersonalKnowledgeModelService.loadDomainData({
          userId,
          vaultKey,
          vaultOwnerToken,
          domain: "financial",
        });
        const statementsBranch = asRecord(financial?.statements);
        const statementItems = Array.isArray(statementsBranch?.items) ? statementsBranch.items : [];
        for (const rawItem of statementItems) {
          const rec = asRecord(rawItem);
          if (
            rec &&
            typeof rec.sha256 === "string" &&
            typeof rec.privateFileId === "string" &&
            rec.privateFileId.trim()
          ) {
            pkmPrivateIdBySha.set(rec.sha256, rec.privateFileId.trim());
          }
        }
        const privateBranch = asRecord(financial?._private);
        const blobs = Array.isArray(privateBranch?.statement_blobs) ? privateBranch.statement_blobs : [];
        for (const raw of blobs) {
          const item = asRecord(raw);
          const inlineBase64 =
            typeof item?.blobBase64 === "string"
              ? item.blobBase64
              : typeof item?.pdfBase64 === "string"
                ? item.pdfBase64
                : null;
          if (
            !item ||
            typeof item.sha256 !== "string" ||
            typeof item.fileName !== "string" ||
            !inlineBase64
          ) {
            continue;
          }
          const rawInst = typeof item.institution === "string" ? item.institution : "";
          const mimeType = inferVaultBlobMimeType(
            item.fileName,
            typeof item.mimeType === "string" ? item.mimeType : null,
          );
          const linkedPrivateFileId =
            typeof item.privateFileId === "string" && item.privateFileId.trim()
              ? item.privateFileId.trim()
              : (pkmPrivateIdBySha.get(item.sha256) ?? null);
          pkmCandidates.push({
            linkedPrivateFileId,
            candidate: {
              id: typeof item.fileId === "string" ? item.fileId : `vault_${item.sha256.slice(0, 24)}`,
              fileName: item.fileName,
              mimeType,
              bytes: typeof item.bytes === "number" ? item.bytes : 0,
              sha256: item.sha256,
              institution: rawInst,
              scopeLabel: typeof item.scopeLabel === "string" ? item.scopeLabel : "",
              savedAt: typeof item.savedAt === "string" ? item.savedAt : null,
              origin: "pkm_vault",
              inlinePdfBase64: inlineBase64,
            },
          });
        }
      } catch {
        // Non-fatal on empty financial domain.
      }
      return pkmCandidates;
    })();

    const privateScanTask = withPrivateFilesAccess(
      { userId, vaultKey, vaultOwnerToken },
      async () => {
        const collected: Array<{ entry: FileEntry; folderPath: string }> = [];
        const trashedIds = new Set<string>();
        const trashedHashes = new Set<string>();
        const trashedNameSizes = new Set<string>();
        const queue: Array<{ parentId: string; path: string }> = [
          { parentId: PRIVATE_FILES_ROOT_PARENT, path: "" },
        ];
        const visited = new Set<string>([PRIVATE_FILES_ROOT_PARENT]);
        let scannedFolders = 0;
        let hitScanLimit = false;
        let listFailed = false;
        const FOLDER_BATCH_CONCURRENCY = 4;

        while (
          queue.length > 0 &&
          scannedFolders < MAX_RECURSIVE_PRIVATE_FOLDERS &&
          collected.length < MAX_RECURSIVE_PRIVATE_FILES
        ) {
          const remainingFolderBudget = MAX_RECURSIVE_PRIVATE_FOLDERS - scannedFolders;
          const batchSize = Math.min(FOLDER_BATCH_CONCURRENCY, remainingFolderBudget, queue.length);
          const batch = queue.splice(0, batchSize);
          scannedFolders += batch.length;

          const pages = await Promise.all(
            batch.map(async (current) => {
              try {
                const page = await FilesService.list(current.parentId);
                return { current, page, failed: false };
              } catch {
                return { current, page: null, failed: true };
              }
            }),
          );

          for (const { current, page, failed } of pages) {
            if (failed) {
              listFailed = true;
              continue;
            }
            if (!page?.entries) continue;
            if (page.cursor) hitScanLimit = true;
            for (const entry of page.entries) {
              if (entry.state === "trashed") {
                trashedIds.add(entry.id);
                if (entry.receivedHash) trashedHashes.add(entry.receivedHash);
                const tName = (entry.name || entry.originalName || "").trim().toLowerCase();
                if (tName && entry.size > 0) trashedNameSizes.add(`${tName}::${entry.size}`);
                continue;
              }
              if (entry.kind === "folder") {
                if (entry.state !== "ready") continue;
                if (!visited.has(entry.id) && scannedFolders + queue.length < MAX_RECURSIVE_PRIVATE_FOLDERS) {
                  visited.add(entry.id);
                  const folderLabel = entry.name?.trim() || "Folder";
                  queue.push({
                    parentId: entry.id,
                    path: current.path ? `${current.path}/${folderLabel}` : folderLabel,
                  });
                } else if (!visited.has(entry.id)) {
                  hitScanLimit = true;
                }
                continue;
              }
              if (collected.length < MAX_RECURSIVE_PRIVATE_FILES) {
                collected.push({ entry, folderPath: current.path });
              } else {
                hitScanLimit = true;
              }
            }
          }
        }
        if (queue.length > 0) hitScanLimit = true;

        return {
          collected,
          scannedFolders,
          trashedIds,
          trashedHashes,
          trashedNameSizes,
          scanComplete: !hitScanLimit && !listFailed,
        };
      },
    );

    const [pkmCandidates, privateScan] = await Promise.all([pkmTask, privateScanTask]);

    if (privateScan && pkmCandidates.length > 0) {
      await withPrivateFilesAccess({ userId, vaultKey, vaultOwnerToken }, async () => {
        try {
          const trashPage = await FilesService.list(PRIVATE_FILES_ROOT_PARENT, "", true);
          for (const entry of trashPage?.entries ?? []) {
            if (entry.state !== "trashed") continue;
            privateScan.trashedIds.add(entry.id);
            if (entry.receivedHash) privateScan.trashedHashes.add(entry.receivedHash);
            const tName = (entry.name || entry.originalName || "").trim().toLowerCase();
            if (tName && entry.size > 0) privateScan.trashedNameSizes.add(`${tName}::${entry.size}`);
          }
        } catch {
          // Non-fatal if trash listing is unavailable.
        }
      });
    }

    return { pkmCandidates, privateScan };
  })();

  VAULT_INVENTORY_INFLIGHT.set(inflightKey, task);
  try {
    return await task;
  } finally {
    VAULT_INVENTORY_INFLIGHT.delete(inflightKey);
  }
}

export async function inspectLocalVaultStatements(params: {
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
  institution?: string | null;
  question?: string | null;
  steeringPrompt?: string | null;
}): Promise<LocalVaultStatementInspection> {
  const { userId, vaultKey, vaultOwnerToken, institution, question, steeringPrompt } = params;
  const suggestBrowser = shouldSuggestBrowserForRequest(question, steeringPrompt);
  if (!userId || !vaultKey || !vaultOwnerToken) {
    return { status: "vault_locked", candidates: [], foldersScanned: 0, wikiPagesScanned: 0, suggestBrowser };
  }

  const rawInventory = await loadRawVaultInventorySnapshot({
    userId,
    vaultKey,
    vaultOwnerToken,
  });

  const pkmCandidates: Array<{
    candidate: SavedVaultStatementCandidate;
    linkedPrivateFileId: string | null;
  }> = [];
  for (const entry of rawInventory.pkmCandidates) {
    const inst = normalizeInstitutionLabel(entry.candidate.institution || institution);
    if (!institutionMatchesQuery(inst, entry.candidate.fileName, institution)) continue;
    pkmCandidates.push({
      linkedPrivateFileId: entry.linkedPrivateFileId,
      candidate: {
        ...entry.candidate,
        institution: inst,
        scopeLabel: entry.candidate.scopeLabel || buildStatementScopeLabel(inst),
      },
    });
  }
  const privateScan = rawInventory.privateScan;
  let foldersScanned = 0;
  let wikiPagesScanned = 0;

  const activeFileIds = new Set<string>();
  const activeFileHashes = new Set<string>();
  if (privateScan) {
    for (const { entry } of privateScan.collected) {
      if (entry.kind === "file" && entry.state === "ready") {
        activeFileIds.add(entry.id);
        if (entry.receivedHash) activeFileHashes.add(entry.receivedHash);
      }
    }
  }

  const candidates: SavedVaultStatementCandidate[] = [];
  const seenHashes = new Set<string>();
  for (const { candidate, linkedPrivateFileId } of pkmCandidates) {
    if (privateScan) {
      const nameSizeKey = `${candidate.fileName.trim().toLowerCase()}::${candidate.bytes}`;
      const isTrashed =
        (candidate.sha256 && privateScan.trashedHashes.has(candidate.sha256)) ||
        privateScan.trashedIds.has(candidate.id) ||
        (linkedPrivateFileId !== null && privateScan.trashedIds.has(linkedPrivateFileId)) ||
        (candidate.bytes > 0 && privateScan.trashedNameSizes.has(nameSizeKey));
      if (isTrashed) continue;
      if (
        privateScan.scanComplete &&
        linkedPrivateFileId !== null &&
        !activeFileIds.has(linkedPrivateFileId) &&
        !(candidate.sha256 && activeFileHashes.has(candidate.sha256))
      ) {
        continue;
      }
    }
    if (candidate.sha256 && seenHashes.has(candidate.sha256)) continue;
    if (candidate.sha256) seenHashes.add(candidate.sha256);
    candidates.push(candidate);
  }

  // Deduplicate candidates across PKM vault records and Private Files by sha256 or (name + byte size).
  const seenNameSize = new Set<string>(
    candidates.map((c) => `${c.fileName.trim().toLowerCase()}::${c.bytes}`),
  );
  if (privateScan) {
    foldersScanned = privateScan.scannedFolders;
    const privateCandidates: SavedVaultStatementCandidate[] = [];
    for (const { entry, folderPath } of privateScan.collected) {
      if (
        entry.kind !== "file" ||
        entry.state !== "ready" ||
        entry.size <= 0 ||
        entry.size > MAX_VAULT_BLOB_BYTES ||
        isSensitiveRecoveryKeyFile(entry.name || entry.originalName)
      ) {
        continue;
      }
      const isWikiEntry =
        folderPath.toLowerCase().includes("wiki") && entry.name.toLowerCase().endsWith(".md");
      if (isWikiEntry) wikiPagesScanned += 1;
      const nameSizeKey = `${(entry.name || entry.originalName || "").trim().toLowerCase()}::${entry.size}`;
      if (entry.receivedHash && seenHashes.has(entry.receivedHash)) continue;
      if (seenNameSize.has(nameSizeKey)) continue;
      if (entry.receivedHash) seenHashes.add(entry.receivedHash);
      seenNameSize.add(nameSizeKey);
      const inst = normalizeInstitutionLabel(institution);
      const mimeType = inferVaultBlobMimeType(entry.name || entry.originalName);
      privateCandidates.push({
        id: entry.id,
        fileName: entry.name,
        mimeType,
        bytes: entry.size,
        sha256: entry.receivedHash,
        institution: inst,
        scopeLabel: isWikiEntry
          ? "Personal Wiki Note"
          : folderPath
            ? `${buildStatementScopeLabel(inst)} · ${folderPath}`.slice(0, 120)
            : buildStatementScopeLabel(inst),
        savedAt: null,
        origin: isWikiEntry ? "personal_wiki" : "private_files",
        folderPath: folderPath || null,
        fileEntry: entry,
      });
    }
    // Rank by question/steering keyword relevance, institution match, PDF priority, then revision.
    privateCandidates.sort((a, b) => {
      const aRel = scoreCandidateRelevance(`${a.fileName} ${a.folderPath ?? ""}`, question, steeringPrompt);
      const bRel = scoreCandidateRelevance(`${b.fileName} ${b.folderPath ?? ""}`, question, steeringPrompt);
      if (aRel !== bRel) return bRel - aRel;
      const aMatch = institutionMatchesQuery("", `${a.fileName} ${a.folderPath ?? ""}`, institution) ? 1 : 0;
      const bMatch = institutionMatchesQuery("", `${b.fileName} ${b.folderPath ?? ""}`, institution) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      const aPdf = isPdfVaultBlob(a.fileName, a.mimeType) ? 1 : 0;
      const bPdf = isPdfVaultBlob(b.fileName, b.mimeType) ? 1 : 0;
      if (aPdf !== bPdf) return bPdf - aPdf;
      const aRev = a.fileEntry?.revision ?? 0;
      const bRev = b.fileEntry?.revision ?? 0;
      if (aRev !== bRev) return bRev - aRev;
      return a.fileName.localeCompare(b.fileName);
    });
    // Prefer real active Private Files entries ahead of legacy generic PKM fallback names
    // (such as unlinked "statement.pdf" / "document.pdf") and drop generic duplicates
    // sharing an identical byte size with an active Private Files PDF.
    const activePdfSizes = new Set(
      privateCandidates
        .filter((item) => isPdfVaultBlob(item.fileName, item.mimeType) && item.bytes > 0)
        .map((item) => item.bytes),
    );
    const filteredLegacy = candidates.filter((item) => {
      const lower = item.fileName.trim().toLowerCase();
      const isGenericName = lower === "statement.pdf" || lower === "document.pdf";
      if (!isGenericName) return true;
      if (item.bytes > 0 && activePdfSizes.has(item.bytes)) return false;
      return privateCandidates.length === 0;
    });
    candidates.length = 0;
    candidates.push(...privateCandidates, ...filteredLegacy);
  }

  const matching = candidates.filter((candidate) =>
    candidateMatchesRequest(candidate, { institution, question, steeringPrompt }),
  );
  return {
    status: matching.length > 0 ? "ready_in_vault" : "not_in_vault",
    candidates: matching,
    savedFiles: candidates,
    foldersScanned,
    wikiPagesScanned,
    suggestBrowser,
  };
}

export async function loadSavedStatementCandidatePdf(
  candidate: SavedVaultStatementCandidate,
  auth?: VaultFilesAuthContext,
): Promise<VerifiedStatementPdf> {
  if (candidate.inlinePdfBase64) {
    const bytes = decodeBase64ToBytes(candidate.inlinePdfBase64);
    return readAndVerifyVaultBlob(bytes, {
      fileName: candidate.fileName,
      mimeType: candidate.mimeType,
      institution: candidate.institution,
    });
  }
  if (candidate.fileEntry) {
    const entry = candidate.fileEntry;
    const bytes = await withPrivateFilesAccess(auth, () =>
      FilesService.readBytes(entry, undefined, MAX_VAULT_BLOB_BYTES),
    );
    if (!bytes) {
      throw new Error("Could not connect to Private Files to read this file.");
    }
    return readAndVerifyVaultBlob(bytes, {
      fileName: candidate.fileName,
      mimeType: candidate.mimeType,
      institution: candidate.institution,
    });
  }
  throw new Error("Saved file bytes are not available on this device.");
}

export async function sealVaultBlobForRecipient(params: {
  pdf: VerifiedStatementPdf;
  recipientKey: RecipientPublicKeyInfo;
  ownerIdentity?: {
    displayName?: string | null;
    email?: string | null;
    photoUrl?: string | null;
  } | null;
}): Promise<MarketplaceEncryptedEnvelope> {
  const { pdf, recipientKey, ownerIdentity } = params;
  if (!recipientKey?.keyId || !recipientKey?.publicKeyJwk) {
    throw new Error(
      "The requester has not enabled secure receiving yet. Ask them to open the request on their device.",
    );
  }
  const resolvedMime = inferVaultBlobMimeType(pdf.fileName, pdf.mimeType);
  return encryptSliceForRecipient({
    recipientKeyId: recipientKey.keyId,
    recipientPublicKeyJwk: recipientKey.publicKeyJwk,
    payload: {
      version: 1,
      answerMode: "vault_blob",
      fileId: pdf.fileId,
      fileName: pdf.fileName,
      mimeType: resolvedMime,
      bytes: pdf.bytes,
      sha256: pdf.sha256,
      institution: pdf.institution,
      scopeLabel: pdf.scopeLabel,
      // Single canonical base64 field eliminates legacy 2x PDF duplication;
      // verifyDecryptedVaultBlobPayload still accepts legacy pdfBase64 rows.
      blobBase64: pdf.blobBase64 || pdf.pdfBase64,
      ...(ownerIdentity ? { ownerIdentity } : {}),
    },
    metadata: {
      answerMode: "vault_blob",
      fileName: pdf.fileName,
      mimeType: resolvedMime,
      bytes: pdf.bytes,
      sha256: pdf.sha256,
    },
  });
}

export async function saveDecryptedVaultBlobToPrivateFiles(params: {
  blobBytes: Uint8Array;
  fileName: string;
  mimeType: string;
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
}): Promise<{ fileId: string; fileName: string }> {
  const { blobBytes, fileName, mimeType, userId, vaultKey, vaultOwnerToken } = params;
  if (!blobBytes || blobBytes.byteLength === 0) {
    throw new Error("Decrypted file is empty.");
  }
  if (blobBytes.byteLength > MAX_VAULT_BLOB_BYTES) {
    throw new Error(
      `File exceeds the ${Math.round(MAX_VAULT_BLOB_BYTES / (1024 * 1024))} MB limit.`,
    );
  }
  const safeName = fileName.trim() || "shared-file";
  const safeCopy = new Uint8Array(blobBytes.byteLength);
  safeCopy.set(blobBytes);
  const uploaded = await withPrivateFilesAccess(
    { userId, vaultKey, vaultOwnerToken },
    async () => {
      const controller = new AbortController();
      const fileObj = new File([safeCopy], safeName, {
        type: mimeType || "application/octet-stream",
      });
      return FilesService.upload(
        fileObj,
        PRIVATE_FILES_ROOT_PARENT,
        () => undefined,
        controller.signal,
      );
    },
  );
  if (!uploaded?.id) {
    throw new Error("Unlock your Vault to save this file to Private Files.");
  }
  return { fileId: uploaded.id, fileName: safeName };
}

export async function verifyDecryptedVaultBlobPayload(
  decrypted: unknown,
): Promise<DecryptedVaultBlobDocument> {
  const record = asRecord(decrypted);
  const encodedPayload =
    typeof record?.blobBase64 === "string" && record.blobBase64.trim()
      ? record.blobBase64
      : typeof record?.pdfBase64 === "string" && record.pdfBase64.trim()
        ? record.pdfBase64
        : null;
  if (
    !record ||
    record.version !== 1 ||
    record.answerMode !== "vault_blob" ||
    !encodedPayload ||
    typeof record.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.sha256)
  ) {
    throw new Error("This file envelope could not be verified.");
  }

  const fileName =
    typeof record.fileName === "string" && record.fileName.trim()
      ? record.fileName.trim().slice(0, 180)
      : "vault-file.pdf";
  const mimeType = inferVaultBlobMimeType(
    fileName,
    typeof record.mimeType === "string" ? record.mimeType : null,
  );
  const blobBytes = decodeBase64ToBytes(encodedPayload);
  if (blobBytes.byteLength <= 0) {
    throw new Error("Decrypted file is empty.");
  }
  if (isPdfVaultBlob(fileName, mimeType) && !hasPdfMagicHeader(blobBytes)) {
    throw new Error("Decrypted document is not a valid PDF.");
  }
  const computedHash = await sha256Hex(blobBytes);
  if (computedHash !== record.sha256) {
    throw new Error("Document integrity check (SHA-256) failed.");
  }

  const institution =
    typeof record.institution === "string" && record.institution.trim()
      ? record.institution.trim().slice(0, 80)
      : null;
  const scopeLabel =
    typeof record.scopeLabel === "string" && record.scopeLabel.trim()
      ? record.scopeLabel.trim().slice(0, 120)
      : buildStatementScopeLabel(institution);

  return {
    fileId:
      typeof record.fileId === "string" && record.fileId.trim()
        ? record.fileId.trim()
        : `vault_${computedHash.slice(0, 24)}`,
    fileName,
    mimeType,
    bytes: blobBytes.byteLength,
    sha256: computedHash,
    institution,
    scopeLabel,
    blobBytes,
    pdfBytes: blobBytes,
    ownerIdentity: asRecord(record.ownerIdentity) as DecryptedVaultBlobDocument["ownerIdentity"],
  };
}

export interface DecryptedUnifiedReply {
  note: string | null;
  document: DecryptedVaultBlobDocument | null;
  ownerIdentity?: DecryptedVaultBlobDocument["ownerIdentity"];
}

/**
 * Seal a composed markdown/text note and/or an encrypted file attachment into
 * one ECDH-P256-AES256-GCM envelope (`sourceKind: "unified_reply"`).
 */
export async function sealUnifiedReplyForRecipient(params: {
  note?: string | null;
  attachment?: VerifiedStatementPdf | null;
  recipientKey: RecipientPublicKeyInfo;
  ownerIdentity?: DecryptedVaultBlobDocument["ownerIdentity"];
  title?: string | null;
}): Promise<{ envelope: MarketplaceEncryptedEnvelope; vaultBlobRef: OpenEndedVaultBlobRef }> {
  const cleanNote = String(params.note ?? "").trim();
  const attachment = params.attachment ?? null;
  if (!cleanNote && !attachment) {
    throw new Error("Write a reply or attach a file before sharing.");
  }
  if (!params.recipientKey?.keyId || !params.recipientKey?.publicKeyJwk) {
    throw new Error(
      "The requester has not enabled secure receiving yet. Ask them to open the request on their device.",
    );
  }

  const effectiveDoc =
    attachment ??
    (await readAndVerifyVaultBlob(new TextEncoder().encode(cleanNote), {
      fileName: `${(params.title || "private-reply").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "private-reply"}.md`,
      mimeType: "text/markdown",
      institution: "Your records",
    }));

  const ref = toVaultBlobRef(effectiveDoc);
  ref.scopeLabel = attachment ? effectiveDoc.scopeLabel : "Written Reply";

  const envelope = await encryptSliceForRecipient({
    recipientKeyId: params.recipientKey.keyId,
    recipientPublicKeyJwk: params.recipientKey.publicKeyJwk,
    payload: {
      version: 1,
      answerMode: "unified_reply",
      note: cleanNote || null,
      hasAttachment: Boolean(attachment),
      fileId: effectiveDoc.fileId,
      fileName: effectiveDoc.fileName,
      mimeType: effectiveDoc.mimeType,
      bytes: effectiveDoc.bytes,
      sha256: effectiveDoc.sha256,
      institution: effectiveDoc.institution,
      scopeLabel: ref.scopeLabel,
      blobBase64: effectiveDoc.blobBase64,
      ...(params.ownerIdentity ? { ownerIdentity: params.ownerIdentity } : {}),
    },
    metadata: {
      answerMode: "unified_reply",
      fileName: effectiveDoc.fileName,
      mimeType: effectiveDoc.mimeType,
      bytes: effectiveDoc.bytes,
      sha256: effectiveDoc.sha256,
    },
  });
  return { envelope, vaultBlobRef: ref };
}

export async function verifyDecryptedUnifiedReplyPayload(
  decrypted: unknown,
): Promise<DecryptedUnifiedReply> {
  const record = asRecord(decrypted);
  if (!record || record.version !== 1 || record.answerMode !== "unified_reply") {
    throw new Error("This reply envelope could not be verified.");
  }
  const note = typeof record.note === "string" && record.note.trim() ? record.note.trim() : null;
  const hasAttachment = record.hasAttachment === true;
  const verifiedDoc = await verifyDecryptedVaultBlobPayload({
    ...record,
    answerMode: "vault_blob",
  });
  return {
    note,
    document: hasAttachment ? verifiedDoc : note ? null : verifiedDoc,
    ownerIdentity: verifiedDoc.ownerIdentity,
  };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return encodeBytesToBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  return decodeBase64ToBytes(padded);
}

export interface EncryptedBinaryObjectPayload {
  ciphertext: Uint8Array<ArrayBuffer>;
  dekBase64Url: string;
  blobIvBase64Url: string;
}

/**
 * Encrypt raw binary file bytes under a fresh random 256-bit AES-GCM DEK.
 * Zero base64 inflation on the ciphertext payload uploaded to object storage.
 */
export async function encryptBytesWithFreshDek(
  plaintext: Uint8Array,
): Promise<EncryptedBinaryObjectPayload> {
  if (plaintext.byteLength <= 0) {
    throw new Error("Cannot encrypt an empty file.");
  }
  const dekRaw = new Uint8Array(new ArrayBuffer(32));
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(dekRaw);
  crypto.getRandomValues(iv);
  const key = await crypto.subtle.importKey(
    "raw",
    dekRaw,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const plainCopy = new ArrayBuffer(plaintext.byteLength);
  new Uint8Array(plainCopy).set(plaintext);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainCopy);
  const ctBuf = new ArrayBuffer(encrypted.byteLength);
  const ciphertext = new Uint8Array(ctBuf);
  ciphertext.set(new Uint8Array(encrypted));
  return {
    ciphertext,
    dekBase64Url: bytesToBase64Url(dekRaw),
    blobIvBase64Url: bytesToBase64Url(iv),
  };
}

/** Decrypt raw AES-256-GCM ciphertext bytes in memory using the unwrapped DEK + IV. */
export async function decryptBytesWithDek(params: {
  ciphertext: Uint8Array;
  dekBase64Url: string;
  blobIvBase64Url: string;
}): Promise<Uint8Array<ArrayBuffer>> {
  const dekRaw = base64UrlToBytes(params.dekBase64Url);
  const iv = base64UrlToBytes(params.blobIvBase64Url);
  if (dekRaw.byteLength !== 32 || iv.byteLength !== 12) {
    throw new Error("Invalid file decryption key parameters.");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    dekRaw,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const ctCopy = new ArrayBuffer(params.ciphertext.byteLength);
  new Uint8Array(ctCopy).set(params.ciphertext);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ctCopy);
  const outBuf = new ArrayBuffer(decrypted.byteLength);
  const out = new Uint8Array(outBuf);
  out.set(new Uint8Array(decrypted));
  return out;
}

export interface SharedCipherRefEnvelopePayload {
  version: 2;
  answerMode: "shared_cipher_ref";
  objectId: string;
  dekBase64Url: string;
  blobIvBase64Url: string;
  dekEpoch: number;
  fileId: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  institution: string | null;
  scopeLabel: string;
  note: string | null;
  ownerIdentity?: DecryptedVaultBlobDocument["ownerIdentity"];
}

/** Wrap a tiny (< 1 KB) DEK + object reference pointer to a recipient's ECDH-P256 key. */
export async function sealSharedCipherRefForRecipient(params: {
  objectId: string;
  dekBase64Url: string;
  blobIvBase64Url: string;
  dekEpoch?: number;
  document: Pick<
    VerifiedStatementPdf,
    "fileId" | "fileName" | "mimeType" | "bytes" | "sha256" | "institution" | "scopeLabel"
  >;
  recipientKey: RecipientPublicKeyInfo;
  note?: string | null;
  ownerIdentity?: DecryptedVaultBlobDocument["ownerIdentity"];
}): Promise<MarketplaceEncryptedEnvelope> {
  if (!params.recipientKey?.keyId || !params.recipientKey?.publicKeyJwk) {
    throw new Error(
      "The requester has not enabled secure receiving yet. Ask them to open the request on their device.",
    );
  }
  const cleanNote = String(params.note ?? "").trim() || null;
  const payload: SharedCipherRefEnvelopePayload = {
    version: 2,
    answerMode: "shared_cipher_ref",
    objectId: params.objectId,
    dekBase64Url: params.dekBase64Url,
    blobIvBase64Url: params.blobIvBase64Url,
    dekEpoch: Math.max(1, Math.round(params.dekEpoch ?? 1)),
    fileId: params.document.fileId,
    fileName: params.document.fileName,
    mimeType: params.document.mimeType,
    bytes: params.document.bytes,
    sha256: params.document.sha256,
    institution: params.document.institution,
    scopeLabel: params.document.scopeLabel,
    note: cleanNote,
    ...(params.ownerIdentity ? { ownerIdentity: params.ownerIdentity } : {}),
  };
  return encryptSliceForRecipient({
    recipientKeyId: params.recipientKey.keyId,
    recipientPublicKeyJwk: params.recipientKey.publicKeyJwk,
    payload: payload as unknown as Record<string, unknown>,
    metadata: {
      answerMode: "shared_cipher_ref",
      objectId: params.objectId,
      fileName: params.document.fileName,
      mimeType: params.document.mimeType,
      bytes: params.document.bytes,
      sha256: params.document.sha256,
    },
  });
}

export function parseSharedCipherRefPayload(
  decrypted: unknown,
): SharedCipherRefEnvelopePayload | null {
  const record = asRecord(decrypted);
  if (!record || record.version !== 2 || record.answerMode !== "shared_cipher_ref") {
    return null;
  }
  if (
    typeof record.objectId !== "string" ||
    !record.objectId.trim() ||
    typeof record.dekBase64Url !== "string" ||
    !record.dekBase64Url.trim() ||
    typeof record.blobIvBase64Url !== "string" ||
    !record.blobIvBase64Url.trim() ||
    typeof record.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.sha256)
  ) {
    throw new Error("Shared file key reference could not be verified.");
  }
  const fileName =
    typeof record.fileName === "string" && record.fileName.trim()
      ? record.fileName.trim().slice(0, 180)
      : "shared-file";
  const mimeType = inferVaultBlobMimeType(
    fileName,
    typeof record.mimeType === "string" ? record.mimeType : null,
  );
  const institution =
    typeof record.institution === "string" && record.institution.trim()
      ? record.institution.trim().slice(0, 80)
      : null;
  return {
    version: 2,
    answerMode: "shared_cipher_ref",
    objectId: record.objectId.trim(),
    dekBase64Url: record.dekBase64Url.trim(),
    blobIvBase64Url: record.blobIvBase64Url.trim(),
    dekEpoch:
      typeof record.dekEpoch === "number" && record.dekEpoch >= 1
        ? Math.round(record.dekEpoch)
        : 1,
    fileId:
      typeof record.fileId === "string" && record.fileId.trim()
        ? record.fileId.trim()
        : `vault_${record.sha256.slice(0, 24)}`,
    fileName,
    mimeType,
    bytes: typeof record.bytes === "number" ? record.bytes : 0,
    sha256: record.sha256,
    institution,
    scopeLabel:
      typeof record.scopeLabel === "string" && record.scopeLabel.trim()
        ? record.scopeLabel.trim().slice(0, 120)
        : buildStatementScopeLabel(institution),
    note: typeof record.note === "string" && record.note.trim() ? record.note.trim() : null,
    ownerIdentity: asRecord(record.ownerIdentity) as DecryptedVaultBlobDocument["ownerIdentity"],
  };
}

/** Decrypt and SHA-256 verify raw binary ciphertext fetched from the Shared Ciphertext Store. */
export async function decryptAndVerifySharedCipherObject(
  ref: SharedCipherRefEnvelopePayload,
  ciphertext: Uint8Array,
): Promise<DecryptedVaultBlobDocument> {
  const blobBytes = await decryptBytesWithDek({
    ciphertext,
    dekBase64Url: ref.dekBase64Url,
    blobIvBase64Url: ref.blobIvBase64Url,
  });
  if (blobBytes.byteLength <= 0) {
    throw new Error("Decrypted file is empty.");
  }
  if (ref.bytes > 0 && blobBytes.byteLength !== ref.bytes) {
    throw new Error("Decrypted file size does not match signed metadata.");
  }
  if (isPdfVaultBlob(ref.fileName, ref.mimeType) && !hasPdfMagicHeader(blobBytes)) {
    throw new Error("Decrypted document is not a valid PDF.");
  }
  const computedHash = await sha256Hex(blobBytes);
  if (computedHash !== ref.sha256) {
    throw new Error("Document integrity check (SHA-256) failed.");
  }
  return {
    fileId: ref.fileId,
    fileName: ref.fileName,
    mimeType: ref.mimeType,
    bytes: blobBytes.byteLength,
    sha256: computedHash,
    institution: ref.institution,
    scopeLabel: ref.scopeLabel,
    blobBytes,
    pdfBytes: blobBytes,
    ownerIdentity: ref.ownerIdentity,
  };
}
