"use client";

import type { PortfolioData as ReviewPortfolioData } from "@/components/finance/views/portfolio-review-view";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";
import {
  LocalDeviceKeyService,
  decryptWithLocalDeviceKey,
  encryptWithLocalDeviceKey,
} from "@/lib/services/secure-resource-cache-service";
import type { EncryptedPayload } from "@/lib/vault/encrypt";

const RESOURCE_KEY = "finance_import_review_draft:v1";
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const ephemeralDeviceKeys = new Map<string, Promise<CryptoKey>>();

export type FinanceImportReviewDraft = {
  version: 1;
  portfolio: ReviewPortfolioData;
  fileName?: string;
  fileSize?: number;
  updatedAt: string;
};

type SealedFinanceImportReviewDraft = {
  sealedVersion: 1;
  payload: EncryptedPayload;
};

function isSealedDraft(value: unknown): value is SealedFinanceImportReviewDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<SealedFinanceImportReviewDraft>;
  return (
    candidate.sealedVersion === 1 &&
    Boolean(candidate.payload) &&
    typeof candidate.payload === "object" &&
    typeof candidate.payload.ciphertext === "string" &&
    typeof candidate.payload.iv === "string" &&
    typeof candidate.payload.tag === "string"
  );
}

async function resolveDraftSealingKey(userId: string): Promise<CryptoKey> {
  const persisted = await LocalDeviceKeyService.ensure(userId).catch(() => null);
  if (persisted) {
    return persisted;
  }
  const existing = ephemeralDeviceKeys.get(userId);
  if (existing) {
    return existing;
  }
  if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.subtle) {
    throw new Error("Local finance import review sealing requires Web Crypto.");
  }
  const generated = globalThis.crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  ephemeralDeviceKeys.set(userId, generated);
  return generated;
}

function normalizeDraft(value: unknown): FinanceImportReviewDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const draft = value as Partial<FinanceImportReviewDraft>;
  if (draft.version !== 1 || !draft.portfolio || typeof draft.portfolio !== "object") {
    return null;
  }
  return {
    version: 1,
    portfolio: draft.portfolio as ReviewPortfolioData,
    fileName: typeof draft.fileName === "string" && draft.fileName.trim() ? draft.fileName.trim() : undefined,
    fileSize:
      typeof draft.fileSize === "number" && Number.isFinite(draft.fileSize) && draft.fileSize > 0
        ? draft.fileSize
        : undefined,
    updatedAt: typeof draft.updatedAt === "string" ? draft.updatedAt : new Date().toISOString(),
  };
}

/**
 * Seals an in-progress Finance import/sample review payload with a non-extractable
 * per-UID AES-GCM device key so a browser refresh or re-unlock restores the review
 * screen cleanly without storing plaintext financial data in sessionStorage/localStorage.
 */
export class FinanceImportReviewDraftService {
  static async save(params: {
    userId: string;
    portfolio: ReviewPortfolioData;
    fileName?: string;
    fileSize?: number;
  }): Promise<void> {
    if (!params.userId) return;
    try {
      const portfolio = JSON.parse(JSON.stringify(params.portfolio)) as ReviewPortfolioData;
      const draft: FinanceImportReviewDraft = {
        version: 1,
        portfolio,
        fileName: params.fileName,
        fileSize: params.fileSize,
        updatedAt: new Date().toISOString(),
      };
      const key = await resolveDraftSealingKey(params.userId);
      const payload = await encryptWithLocalDeviceKey(JSON.stringify(draft), key);
      await DeviceResourceCacheService.write<SealedFinanceImportReviewDraft>({
        userId: params.userId,
        resourceKey: RESOURCE_KEY,
        ttlMs: DRAFT_TTL_MS,
        value: {
          sealedVersion: 1,
          payload,
        },
      });
    } catch {
      /* Sealed draft persistence is best-effort; in-memory review state remains authoritative. */
    }
  }

  static async load(userId: string): Promise<FinanceImportReviewDraft | null> {
    if (!userId) return null;
    try {
      const stored = await DeviceResourceCacheService.read<unknown>({
        userId,
        resourceKey: RESOURCE_KEY,
      });
      if (!stored) return null;
      if (isSealedDraft(stored)) {
        const key = await resolveDraftSealingKey(userId);
        const plaintext = await decryptWithLocalDeviceKey(stored.payload, key);
        return normalizeDraft(JSON.parse(plaintext));
      }
      return null;
    } catch {
      return null;
    }
  }

  static async clear(userId: string): Promise<void> {
    if (!userId) return;
    ephemeralDeviceKeys.delete(userId);
    await DeviceResourceCacheService.invalidateResource(userId, RESOURCE_KEY).catch(() => undefined);
  }
}
