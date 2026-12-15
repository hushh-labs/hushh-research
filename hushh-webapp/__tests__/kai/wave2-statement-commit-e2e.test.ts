// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import {
  readChatStatementImport,
  readChatStatementImportMeta,
  startChatStatementImport,
} from "@/lib/kai/import/chat-statement-import";
import { parseStateActionDirective } from "@/lib/services/agent-chat-client";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * Proof 1 (Cross-process Hub upload + Pod chat tool -> single holdings review card
 * -> commitStatementPortfolio -> encrypted vault save -> reload, plus decline that
 * saves nothing).
 *
 * Notice the Hub upload response carries ZERO hub-staged artifact IDs and shares
 * ZERO server memory with the Pod chat tool (`finance.review_portfolio_import`).
 */

type EncryptedVaultRecord = {
  iv: string;
  ciphertext: string;
  updatedAt: string;
};

const mocks = vi.hoisted(() => ({
  importPortfolioStream: vi.fn(),
  saveMergedDomain: vi.fn(),
  invalidateDomain: vi.fn(),
  onPortfolioUpserted: vi.fn(),
  encryptedVaultStore: new Map<string, EncryptedVaultRecord>(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    importPortfolioStream: mocks.importPortfolioStream,
  },
}));

vi.mock("@/lib/services/vault-service", () => ({
  VaultService: {},
}));

vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: {
    invalidateDomain: mocks.invalidateDomain,
  },
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: {
    onPortfolioUpserted: mocks.onPortfolioUpserted,
  },
}));

vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: {
    saveMergedDomain: mocks.saveMergedDomain,
  },
}));

const cryptoApi = globalThis.crypto?.subtle ? globalThis.crypto : (webcrypto as unknown as Crypto);

async function deriveAesKey(vaultKeyHex: string): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(vaultKeyHex);
  const digest = await cryptoApi.subtle.digest("SHA-256", raw);
  return cryptoApi.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encryptJson(vaultKey: string, payload: Record<string, unknown>): Promise<EncryptedVaultRecord> {
  const key = await deriveAesKey(vaultKey);
  const iv = cryptoApi.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await cryptoApi.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return {
    iv: Buffer.from(iv).toString("base64"),
    ciphertext: Buffer.from(encrypted).toString("base64"),
    updatedAt: new Date().toISOString(),
  };
}

async function decryptJson(vaultKey: string, record: EncryptedVaultRecord): Promise<Record<string, unknown>> {
  const key = await deriveAesKey(vaultKey);
  const iv = new Uint8Array(Buffer.from(record.iv, "base64"));
  const ciphertext = new Uint8Array(Buffer.from(record.ciphertext, "base64"));
  const plaintext = await cryptoApi.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
}

/**
 * Simulates the Hub `/api/kai/portfolio/import/stream` completion frame.
 * Zero hub staging metadata or raw bytes are retained on the hub.
 */
function makeHubImportCompletionResponse() {
  const envelope = {
    schema_version: "1.0",
    stream_id: "hub-import-run",
    stream_kind: "portfolio_import",
    seq: 1,
    event: "complete",
    terminal: true,
    payload: {
      portfolio_data_v2: {
        account_info: {
          brokerage: "Charles Schwab",
          statement_period_end: "2026-12-15",
          account_type: "Brokerage",
        },
        account_summary: {
          cash_balance: 2500.0,
          total_value: null,
          currency: "USD",
        },
        holdings: [
          {
            symbol: "AAPL",
            name: "Apple Inc.",
            quantity: 40,
            price: 210.5,
            market_value: 8420.0,
            cost_basis: 7200.0,
          },
          {
            symbol: "PRIVX",
            name: "Private Equity Co.",
            quantity: 100,
            price: null,
            market_value: null,
            cost_basis: null,
          },
        ],
      },
      quality_report_v2: {
        quality_gate: { severity: "pass", passed: true },
      },
    },
  };
  return new Response(`event: complete\ndata: ${JSON.stringify(envelope)}\n\n`);
}

describe("Wave 2 Proof 1: cross-process Hub upload + Pod chat tool -> review -> encrypted vault save -> reload", () => {
  const USER_ID = "owner-vault-e2e";
  const VAULT_KEY = "test-vault-master-key-wave2-e2e";
  const VAULT_TOKEN = "HCT:test-vault-owner-token";

  beforeEach(() => {
    mocks.encryptedVaultStore.clear();
    mocks.importPortfolioStream.mockReset();
    mocks.invalidateDomain.mockReset();
    mocks.onPortfolioUpserted.mockReset();
    mocks.saveMergedDomain.mockReset();

    // Wire real AES-256-GCM encrypted vault persistence behind PkmWriteCoordinator.saveMergedDomain
    // while executing commitStatementPortfolio's real build() callback untouched.
    mocks.saveMergedDomain.mockImplementation(
      async (params: {
        userId: string;
        domain: string;
        vaultKey: string;
        confirmation?: { confirmedByUser?: boolean };
        build: (ctx: { currentDomainData: Record<string, unknown> }) => {
          domainData: Record<string, unknown>;
        };
      }) => {
        if (!params.confirmation?.confirmedByUser) {
          throw new Error("Unconfirmed write blocked.");
        }
        const storageKey = `${params.userId}:${params.domain}`;
        const existingBlob = mocks.encryptedVaultStore.get(storageKey);
        const currentDomainData = existingBlob
          ? await decryptJson(params.vaultKey, existingBlob)
          : {};
        const built = params.build({ currentDomainData });
        const sealed = await encryptJson(params.vaultKey, built.domainData);
        mocks.encryptedVaultStore.set(storageKey, sealed);
        return { success: true, saveState: "saved" };
      },
    );
  });

  afterEach(() => {
    advanceVaultSessionEpoch();
    vi.clearAllMocks();
  });

  it("uploads on Hub (no shared memory), opens review from Pod chat tool, saves encrypted to vault on confirm, and reads back on reload", async () => {
    mocks.importPortfolioStream.mockResolvedValue(makeHubImportCompletionResponse());

    // 1. Hub parses statement and returns portfolio_data_v2 with ZERO hub staging or vault writes.
    const uploaded = await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-cross-process",
      file: new File(["Symbol,Quantity,Price\nAAPL,40,210.50\nPRIVX,100,\n"], "schwab_dec.csv", {
        type: "text/csv",
      }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });
    expect(uploaded).toBe(true);
    const reviewState = readChatStatementImport();
    expect(reviewState?.phase).toBe("review");
    if (reviewState?.phase === "review") {
      expect(reviewState.stagedArtifactId).toBeUndefined();
      expect(reviewState.portfolio.holdings).toHaveLength(2);
    }
    expect(mocks.saveMergedDomain).not.toHaveBeenCalled();
    expect(mocks.encryptedVaultStore.size).toBe(0);

    // 2. Pod chat tool (separate process, zero hub state) emits finance.review_portfolio_import directive.
    const reviewDirective = parseStateActionDirective(
      "/hussh:pending_directive:finance.review_portfolio_import",
      {
        kind: "action",
        payload: {
          actionId: "finance.review_portfolio_import",
          slots: { open_review: true },
          needsConfirmation: false,
          trustedActivationRequired: false,
        },
      },
      "thread-pod-isolated",
    );
    expect(reviewDirective).not.toBeNull();
    expect(reviewDirective?.actionId).toBe("finance.review_portfolio_import");

    const reviewNotify = vi.fn();
    const reviewOutcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "pod-review-trigger",
      intent: "finance.review_portfolio_import",
      vaultAccess: {
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
      },
      notifySuccess: reviewNotify,
    });
    expect(reviewOutcome).toEqual({
      handled: true,
      domain: "finance",
      action: "review_portfolio_import",
    });
    expect(readChatStatementImportMeta()?.reviewRequestedAt).toBeGreaterThan(0);
    // Opening the review card still writes NOTHING to the vault until explicit user confirmation.
    expect(mocks.saveMergedDomain).not.toHaveBeenCalled();

    // 3. Owner confirms inside the single holdings review path -> real commitStatementPortfolio -> encrypted vault save.
    const notifySuccess = vi.fn();
    const notifyError = vi.fn();
    const outcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "stmt-confirm-surface",
      intent: "finance.commit_portfolio_artifact",
      vaultAccess: {
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
      },
      notifySuccess,
      notifyError,
    });
    expect(outcome).toEqual({
      handled: true,
      domain: "finance",
      action: "commit_portfolio_artifact",
      target: undefined,
    });
    expect(notifyError).not.toHaveBeenCalled();
    expect(notifySuccess).toHaveBeenCalledWith(expect.stringContaining("Saved 2 holdings"));
    expect(mocks.saveMergedDomain).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateDomain).toHaveBeenCalledWith(USER_ID, "financial");
    expect(mocks.onPortfolioUpserted).toHaveBeenCalledTimes(1);
    expect(readChatStatementImport()).toEqual({
      userId: USER_ID,
      offerId: "offer-cross-process",
      phase: "saved",
    });

    // 4. Simulate full reload: wipe in-memory UI state and decrypt saved financial domain back from vault.
    advanceVaultSessionEpoch();
    const storedCiphertext = mocks.encryptedVaultStore.get(`${USER_ID}:financial`);
    expect(storedCiphertext).toBeDefined();
    expect(storedCiphertext!.ciphertext).not.toContain("AAPL");
    expect(storedCiphertext!.ciphertext).not.toContain("PRIVX");

    const reloaded = await decryptJson(VAULT_KEY, storedCiphertext!);
    const sources = reloaded.sources as Record<string, unknown>;
    expect(sources.active_source).toBe("statement");
    const portfolio = reloaded.portfolio as {
      holdings: Array<{ symbol: string; quantity: number; price: number; market_value: number; cost_basis?: number }>;
    };
    expect(portfolio.holdings).toHaveLength(2);
    expect(portfolio.holdings[0]).toMatchObject({
      symbol: "AAPL",
      quantity: 40,
      price: 210.5,
      market_value: 8420,
      cost_basis: 7200,
    });
    expect(portfolio.holdings[1]).toMatchObject({
      symbol: "PRIVX",
      quantity: 100,
    });
    expect(portfolio.holdings[1]?.cost_basis).toBeUndefined();
    const documents = reloaded.documents as {
      statements: Array<{ source?: { file_name?: string }; holdings?: unknown[] }>;
    };
    expect(documents.statements).toHaveLength(1);
    expect(documents.statements[0]?.source?.file_name).toBe("schwab_dec.csv");
    expect(documents.statements[0]?.holdings).toHaveLength(2);
  });

  it("saves nothing when confirmation is declined via finance.cancel_portfolio_artifact", async () => {
    mocks.importPortfolioStream.mockResolvedValue(makeHubImportCompletionResponse());

    // Seed an existing saved portfolio in the encrypted vault to prove decline leaves it untouched.
    const priorSeed = await encryptJson(VAULT_KEY, {
      portfolio: { holdings: [{ symbol: "VOO", quantity: 10, price: 500, market_value: 5000 }] },
    });
    mocks.encryptedVaultStore.set(`${USER_ID}:financial`, priorSeed);

    await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-decline",
      file: new File(["Symbol,Quantity,Price\nAAPL,40,210.50\n"], "declined.csv", {
        type: "text/csv",
      }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });
    expect(readChatStatementImport()?.phase).toBe("review");

    const notifySuccess = vi.fn();
    const declined = await dispatchA2uiSurfaceIntent({
      surfaceId: "stmt-decline-surface",
      intent: "finance.cancel_portfolio_artifact",
      vaultAccess: {
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
      },
      notifySuccess,
    });
    expect(declined).toEqual({
      handled: true,
      domain: "finance",
      action: "cancel_portfolio_artifact",
      target: undefined,
    });
    expect(readChatStatementImport()).toBeNull();
    expect(mocks.saveMergedDomain).not.toHaveBeenCalled();

    // Verify encrypted vault still holds ONLY the prior portfolio (VOO), zero AAPL written.
    const afterDecline = await decryptJson(
      VAULT_KEY,
      mocks.encryptedVaultStore.get(`${USER_ID}:financial`)!,
    );
    expect((afterDecline.portfolio as { holdings: Array<{ symbol: string }> }).holdings).toEqual([
      { symbol: "VOO", quantity: 10, price: 500, market_value: 5000 },
    ]);
  });
});
