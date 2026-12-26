"use client";

import { commitStatementPortfolio } from "@/lib/finance/import/commit-statement-portfolio";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";
import {
  LocalDeviceKeyService,
  decryptWithLocalDeviceKey,
  encryptWithLocalDeviceKey,
} from "@/lib/services/secure-resource-cache-service";
import type { EncryptedPayload } from "@/lib/vault/encrypt";

const RESOURCE_KEY = "setup_finance_review_draft:v1";
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ephemeralDeviceKeys = new Map<string, Promise<CryptoKey>>();

type FinancialRecord = Record<string, unknown>;

export type FinanceSetupReviewDraft = {
  version: 1;
  portfolio: FinancialRecord;
  stagedAt: string;
};

type SealedFinanceSetupReviewDraft = {
  sealedVersion: 1;
  payload: EncryptedPayload;
};

function asRecord(value: unknown): FinancialRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as FinancialRecord)
    : {};
}

function isSealedDraft(value: unknown): value is SealedFinanceSetupReviewDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<SealedFinanceSetupReviewDraft>;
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
    throw new Error("Local finance draft sealing requires Web Crypto.");
  }
  const generated = globalThis.crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  ephemeralDeviceKeys.set(userId, generated);
  return generated;
}

function normalizeDraft(value: unknown): FinanceSetupReviewDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const draft = value as Partial<FinanceSetupReviewDraft>;
  if (draft.version !== 1 || !draft.portfolio || typeof draft.portfolio !== "object") {
    return null;
  }
  return {
    version: 1,
    portfolio: asRecord(draft.portfolio),
    stagedAt: typeof draft.stagedAt === "string" ? draft.stagedAt : new Date().toISOString(),
  };
}

/**
 * A bounded bridge between normal Finance setup and the required master vault
 * action. It intentionally accepts only reviewed, structured portfolio
 * information — never a statement file, a Plaid token, a provider credential,
 * or a vault key. Payloads are sealed with a non-extractable per-UID AES-GCM
 * device key before crossing into browser persistence, expire automatically,
 * and are erased after the authoritative encrypted PKM commit succeeds.
 */
export class FinanceSetupDraftService {
  static async stage(params: {
    userId: string;
    portfolio: FinancialRecord;
  }): Promise<void> {
    if (!params.userId) throw new Error("A signed-in user is required.");

    // JSON round-tripping rejects non-serializable values and drops UI-only
    // prototypes before sealing across the browser persistence boundary.
    const portfolio = JSON.parse(JSON.stringify(params.portfolio)) as FinancialRecord;
    const draft: FinanceSetupReviewDraft = {
      version: 1,
      portfolio,
      stagedAt: new Date().toISOString(),
    };
    const key = await resolveDraftSealingKey(params.userId);
    const payload = await encryptWithLocalDeviceKey(JSON.stringify(draft), key);
    await DeviceResourceCacheService.write<SealedFinanceSetupReviewDraft>({
      userId: params.userId,
      resourceKey: RESOURCE_KEY,
      ttlMs: DRAFT_TTL_MS,
      value: {
        sealedVersion: 1,
        payload,
      },
    });
  }

  static async load(userId: string): Promise<FinanceSetupReviewDraft | null> {
    if (!userId) return null;
    const stored = await DeviceResourceCacheService.read<unknown>({
      userId,
      resourceKey: RESOURCE_KEY,
    });
    if (!stored) return null;
    if (isSealedDraft(stored)) {
      try {
        const key = await resolveDraftSealingKey(userId);
        const plaintext = await decryptWithLocalDeviceKey(stored.payload, key);
        return normalizeDraft(JSON.parse(plaintext));
      } catch {
        return null;
      }
    }
    return normalizeDraft(stored);
  }

  static async hasPending(userId: string): Promise<boolean> {
    return Boolean(await this.load(userId));
  }

  static async clear(userId: string): Promise<void> {
    if (!userId) return;
    ephemeralDeviceKeys.delete(userId);
    await DeviceResourceCacheService.invalidateResource(userId, RESOURCE_KEY);
  }

  /**
   * The master Finish setup transaction calls this after vault authority is
   * available. A failed encrypted write deliberately leaves the staged origin
   * intact so the same Finish action can be retried without losing the review.
   */
  static async finalizeForVault(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    onStatementCommitted?: (snapshotId: string) => void;
  }): Promise<boolean> {
    const draft = await this.load(params.userId);
    if (!draft) return false;

    const snapshotId = await commitStatementPortfolio({
      ...params,
      portfolio: draft.portfolio,
      setupStagedAt: draft.stagedAt,
    });
    if (snapshotId) params.onStatementCommitted?.(snapshotId);
    await this.clear(params.userId);
    return true;
  }
}
