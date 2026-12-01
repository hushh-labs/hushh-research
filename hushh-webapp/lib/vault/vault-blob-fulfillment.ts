"use client";

import { buildFinancialDomainSummary } from "@/lib/kai/brokerage/financial-sources";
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

export const MAX_VAULT_STATEMENT_PDF_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_PKM_STATEMENT_BLOBS = 3;
const BASE64_CHUNK_BYTES = 8_192;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"

export interface VerifiedStatementPdf {
  fileId: string;
  fileName: string;
  bytes: number;
  sha256: string;
  institution: string;
  scopeLabel: string;
  pdfBytes: Uint8Array<ArrayBuffer>;
  pdfBase64: string;
}

export interface DecryptedVaultBlobDocument {
  fileId: string;
  fileName: string;
  mimeType: "application/pdf";
  bytes: number;
  sha256: string;
  institution: string | null;
  scopeLabel: string;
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
  bytes: number;
  sha256: string;
  institution: string;
  scopeLabel: string;
  savedAt: string | null;
  origin: "pkm_vault" | "private_files";
  inlinePdfBase64?: string;
  fileEntry?: FileEntry;
}

export interface LocalVaultStatementInspection {
  status: "ready_in_vault" | "not_in_vault" | "vault_locked";
  candidates: SavedVaultStatementCandidate[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function normalizeInstitutionLabel(raw?: string | null): string {
  const cleaned = String(raw ?? "").trim().slice(0, 80);
  return cleaned || "Brokerage";
}

export function buildStatementScopeLabel(institution?: string | null): string {
  const normalized = normalizeInstitutionLabel(institution);
  return normalized === "Brokerage"
    ? "Brokerage Statements"
    : `Brokerage Statements - ${normalized}`.slice(0, 120);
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

export async function readAndVerifyStatementPdf(
  input: File | Uint8Array,
  options: { fileName: string; institution?: string | null },
): Promise<VerifiedStatementPdf> {
  let pdfBytes: Uint8Array<ArrayBuffer>;
  if (input instanceof Uint8Array) {
    const copy = new ArrayBuffer(input.byteLength);
    pdfBytes = new Uint8Array(copy);
    pdfBytes.set(input);
  } else {
    const rawBuffer = await readBlobArrayBuffer(input);
    const copy = new ArrayBuffer(rawBuffer.byteLength);
    pdfBytes = new Uint8Array(copy);
    pdfBytes.set(new Uint8Array(rawBuffer));
  }

  if (pdfBytes.byteLength < PDF_MAGIC.length) {
    throw new Error("Selected file is empty or is not a valid PDF document.");
  }
  if (pdfBytes.byteLength > MAX_VAULT_STATEMENT_PDF_BYTES) {
    throw new Error("PDF exceeds the 4 MB Vault Blob release limit.");
  }
  if (!hasPdfMagicHeader(pdfBytes)) {
    throw new Error("Only official PDF statements (%PDF-) can be sealed and shared.");
  }

  const sha256 = await sha256Hex(pdfBytes);
  const institution = normalizeInstitutionLabel(options.institution);
  const scopeLabel = buildStatementScopeLabel(institution);
  const safeFileName = (options.fileName || "statement.pdf").trim().slice(0, 180) || "statement.pdf";

  return {
    fileId: `vault_${sha256.slice(0, 24)}`,
    fileName: safeFileName.toLowerCase().endsWith(".pdf") ? safeFileName : `${safeFileName}.pdf`,
    bytes: pdfBytes.byteLength,
    sha256,
    institution,
    scopeLabel,
    pdfBytes,
    pdfBase64: encodeBytesToBase64(pdfBytes),
  };
}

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
 * Persist the verified statement PDF into the owner's Private Files (when pod files
 * access is active) and register a clean reusable PKM `financial.statements` index
 * (`attr.financial.statements`) with zero account numbers or dollar balances exposed.
 */
export async function saveStatementToOwnerVault(params: {
  pdf: VerifiedStatementPdf;
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
}): Promise<{ savedToPkm: boolean; privateFileId: string | null }> {
  const { pdf, userId, vaultKey, vaultOwnerToken } = params;
  let privateFileId: string | null = null;

  if (activeFilesAccess()) {
    try {
      const controller = new AbortController();
      const fileObj = new File([pdf.pdfBytes], pdf.fileName, { type: "application/pdf" });
      const uploaded = await FilesService.upload(
        fileObj,
        "",
        () => undefined,
        controller.signal,
      );
      privateFileId = uploaded.id;
    } catch {
      // Non-fatal when pod Private Files is offline; BYOK PKM vault still persists custody.
    }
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
          bytes: pdf.bytes,
          sha256: pdf.sha256,
          institution: pdf.institution,
          scopeLabel: pdf.scopeLabel,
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

function institutionMatchesQuery(candidateInstitution: string, fileName: string, target?: string | null): boolean {
  const normalizedTarget = normalizeInstitutionLabel(target).toLowerCase();
  if (!normalizedTarget || normalizedTarget === "brokerage") return true;
  const hay = `${candidateInstitution} ${fileName}`.toLowerCase();
  const tokens = normalizedTarget.split(/\s+/u).filter((tok) => tok.length >= 3);
  return tokens.length === 0 || tokens.some((tok) => hay.includes(tok));
}

/**
 * Zero-AI-token local Vault + Private Files inspection so Manish's arrival and
 * fulfillment cards know immediately whether a matching PDF is already in Vault
 * or was freshly captured by Confidential Sandbox Browser.
 */
export async function inspectLocalVaultStatements(params: {
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
  institution?: string | null;
}): Promise<LocalVaultStatementInspection> {
  const { userId, vaultKey, vaultOwnerToken, institution } = params;
  if (!userId || !vaultKey || !vaultOwnerToken) {
    return { status: "vault_locked", candidates: [] };
  }

  const candidates: SavedVaultStatementCandidate[] = [];
  const seenHashes = new Set<string>();

  try {
    const financial = await PersonalKnowledgeModelService.loadDomainData({
      userId,
      vaultKey,
      vaultOwnerToken,
      domain: "financial",
    });
    const privateBranch = asRecord(financial?._private);
    const blobs = Array.isArray(privateBranch?.statement_blobs) ? privateBranch.statement_blobs : [];
    for (const raw of blobs) {
      const item = asRecord(raw);
      if (
        !item ||
        typeof item.sha256 !== "string" ||
        typeof item.fileName !== "string" ||
        typeof item.pdfBase64 !== "string"
      ) {
        continue;
      }
      const inst = normalizeInstitutionLabel(
        typeof item.institution === "string" ? item.institution : institution,
      );
      if (!institutionMatchesQuery(inst, item.fileName, institution)) continue;
      seenHashes.add(item.sha256);
      candidates.push({
        id: typeof item.fileId === "string" ? item.fileId : `vault_${item.sha256.slice(0, 24)}`,
        fileName: item.fileName,
        bytes: typeof item.bytes === "number" ? item.bytes : 0,
        sha256: item.sha256,
        institution: inst,
        scopeLabel:
          typeof item.scopeLabel === "string"
            ? item.scopeLabel
            : buildStatementScopeLabel(inst),
        savedAt: typeof item.savedAt === "string" ? item.savedAt : null,
        origin: "pkm_vault",
        inlinePdfBase64: item.pdfBase64,
      });
    }
  } catch {
    // Non-fatal on empty financial domain.
  }

  if (activeFilesAccess()) {
    try {
      const page = await FilesService.list("");
      for (const entry of page.entries) {
        if (
          entry.kind !== "file" ||
          entry.state !== "ready" ||
          entry.size <= 0 ||
          entry.size > MAX_VAULT_STATEMENT_PDF_BYTES ||
          !entry.name.toLowerCase().endsWith(".pdf")
        ) {
          continue;
        }
        const inst = normalizeInstitutionLabel(institution);
        if (!institutionMatchesQuery("", entry.name, institution) && candidates.length > 0) {
          continue;
        }
        if (seenHashes.has(entry.receivedHash)) continue;
        seenHashes.add(entry.receivedHash);
        candidates.push({
          id: entry.id,
          fileName: entry.name,
          bytes: entry.size,
          sha256: entry.receivedHash,
          institution: inst,
          scopeLabel: buildStatementScopeLabel(inst),
          savedAt: null,
          origin: "private_files",
          fileEntry: entry,
        });
      }
    } catch {
      // Non-fatal if pod Private Files is unreachable.
    }
  }

  return {
    status: candidates.length > 0 ? "ready_in_vault" : "not_in_vault",
    candidates,
  };
}

export async function loadSavedStatementCandidatePdf(
  candidate: SavedVaultStatementCandidate,
): Promise<VerifiedStatementPdf> {
  if (candidate.inlinePdfBase64) {
    const bytes = decodeBase64ToBytes(candidate.inlinePdfBase64);
    return readAndVerifyStatementPdf(bytes, {
      fileName: candidate.fileName,
      institution: candidate.institution,
    });
  }
  if (candidate.fileEntry) {
    const bytes = await FilesService.readBytes(candidate.fileEntry);
    return readAndVerifyStatementPdf(bytes, {
      fileName: candidate.fileName,
      institution: candidate.institution,
    });
  }
  throw new Error("Saved PDF bytes are not available on this device.");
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
  return encryptSliceForRecipient({
    recipientKeyId: recipientKey.keyId,
    recipientPublicKeyJwk: recipientKey.publicKeyJwk,
    payload: {
      version: 1,
      answerMode: "vault_blob",
      fileId: pdf.fileId,
      fileName: pdf.fileName,
      mimeType: "application/pdf",
      bytes: pdf.bytes,
      sha256: pdf.sha256,
      institution: pdf.institution,
      scopeLabel: pdf.scopeLabel,
      pdfBase64: pdf.pdfBase64,
      ...(ownerIdentity ? { ownerIdentity } : {}),
    },
    metadata: {
      answerMode: "vault_blob",
      fileName: pdf.fileName,
      bytes: pdf.bytes,
      sha256: pdf.sha256,
    },
  });
}

export async function verifyDecryptedVaultBlobPayload(
  decrypted: unknown,
): Promise<DecryptedVaultBlobDocument> {
  const record = asRecord(decrypted);
  if (
    !record ||
    record.version !== 1 ||
    record.answerMode !== "vault_blob" ||
    typeof record.pdfBase64 !== "string" ||
    !record.pdfBase64.trim() ||
    typeof record.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.sha256)
  ) {
    throw new Error("This document envelope could not be verified.");
  }

  const pdfBytes = decodeBase64ToBytes(record.pdfBase64);
  if (!hasPdfMagicHeader(pdfBytes)) {
    throw new Error("Decrypted document is not a valid PDF.");
  }
  const computedHash = await sha256Hex(pdfBytes);
  if (computedHash !== record.sha256) {
    throw new Error("Document integrity check (SHA-256) failed.");
  }

  const fileName =
    typeof record.fileName === "string" && record.fileName.trim()
      ? record.fileName.trim().slice(0, 180)
      : "statement.pdf";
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
    mimeType: "application/pdf",
    bytes: pdfBytes.byteLength,
    sha256: computedHash,
    institution,
    scopeLabel,
    pdfBytes,
    ownerIdentity: asRecord(record.ownerIdentity) as DecryptedVaultBlobDocument["ownerIdentity"],
  };
}
