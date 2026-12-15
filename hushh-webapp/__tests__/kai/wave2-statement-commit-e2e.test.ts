// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import {
  readChatStatementImport,
  startChatStatementImport,
} from "@/lib/kai/import/chat-statement-import";
import { parseStateActionDirective } from "@/lib/services/agent-chat-client";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * Proof 2 (Frontend E2E): Real statement upload -> staged review -> confirmed
 * encrypted vault save via `commitStatementPortfolio` -> simulated reload
 * reading holdings back from the encrypted vault, plus declined confirmation
 * that writes nothing.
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

function makeImportCompletionResponse(artifactId: string) {
  const envelope = {
    schema_version: "1.0",
    stream_id: "import-proof2",
    stream_kind: "portfolio_import",
    seq: 1,
    event: "complete",
    terminal: true,
    payload: {
      staged_artifact_id: artifactId,
      staged_content_sha256: "a".repeat(64),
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

describe("Wave 2 Proof 2: upload -> staging -> confirm -> encrypted vault save -> reload", () => {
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

  it("uploads, previews without writing, commits to encrypted vault on confirm, and reads holdings back after reload", async () => {
    const artifactId = "stmt_proof2_schwab_dec.csv";
    mocks.importPortfolioStream.mockResolvedValue(makeImportCompletionResponse(artifactId));

    // 1. Upload statement -> pauses in staged review with ZERO vault writes.
    const uploaded = await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-proof2",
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
      expect(reviewState.stagedArtifactId).toBe(artifactId);
      expect(reviewState.portfolio.holdings).toHaveLength(2);
    }
    expect(mocks.saveMergedDomain).not.toHaveBeenCalled();
    expect(mocks.encryptedVaultStore.size).toBe(0);

    // 2. Confirm via finance.commit_portfolio_artifact -> writes encrypted payload via real commitStatementPortfolio.
    const notifySuccess = vi.fn();
    const notifyError = vi.fn();
    const outcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "stmt-confirm-surface",
      intent: `finance.commit_portfolio_artifact:${artifactId}`,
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
      target: artifactId,
    });
    expect(notifyError).not.toHaveBeenCalled();
    expect(notifySuccess).toHaveBeenCalledWith(expect.stringContaining("Saved 2 holdings"));
    expect(mocks.saveMergedDomain).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateDomain).toHaveBeenCalledWith(USER_ID, "financial");
    expect(mocks.onPortfolioUpserted).toHaveBeenCalledTimes(1);
    expect(readChatStatementImport()).toEqual({
      userId: USER_ID,
      offerId: "offer-proof2",
      phase: "saved",
    });

    // 3. Simulate full reload: wipe in-memory session state and decrypt saved financial domain back from vault.
    advanceVaultSessionEpoch();
    const storedCiphertext = mocks.encryptedVaultStore.get(`${USER_ID}:financial`);
    expect(storedCiphertext).toBeDefined();
    expect(storedCiphertext!.ciphertext).not.toContain("AAPL");
    expect(storedCiphertext!.ciphertext).not.toContain("PRIVX");

    const reloaded = await decryptJson(VAULT_KEY, storedCiphertext!);
    const sources = reloaded.sources as Record<string, unknown>;
    expect(sources.active_source).toBe("statement");
    const portfolio = reloaded.portfolio as {
      holdings: Array<{ symbol: string; quantity: number; price: number | null; market_value: number | null }>;
    };
    expect(portfolio.holdings).toHaveLength(2);
    expect(portfolio.holdings[0]).toMatchObject({
      symbol: "AAPL",
      quantity: 40,
      price: 210.5,
      market_value: 8420,
      cost_basis: 7200,
    });
    // Second holding preserves quantity and never fabricates missing cost basis on readback.
    expect(portfolio.holdings[1]).toMatchObject({
      symbol: "PRIVX",
      quantity: 100,
    });
    expect((portfolio.holdings[1] as Record<string, unknown>).cost_basis).toBeUndefined();
    const documents = reloaded.documents as {
      statements: Array<{ source?: { file_name?: string }; holdings?: unknown[] }>;
    };
    expect(documents.statements).toHaveLength(1);
    expect(documents.statements[0]?.source?.file_name).toBe("schwab_dec.csv");
    expect(documents.statements[0]?.holdings).toHaveLength(2);
  });

  it("saves nothing when confirmation is declined via finance.cancel_portfolio_artifact", async () => {
    const artifactId = "stmt_declined_dec.csv";
    mocks.importPortfolioStream.mockResolvedValue(makeImportCompletionResponse(artifactId));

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
      intent: `finance.cancel_portfolio_artifact:${artifactId}`,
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
      target: artifactId,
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

  it("recognizes backend finance.commit_portfolio_artifact state directives as confirmed client actions", () => {
    const toolEvent = parseStateActionDirective(
      "/hussh:pending_directive:finance.commit_portfolio_artifact",
      {
        kind: "action",
        payload: {
          actionId: "finance.commit_portfolio_artifact",
          slots: {
            artifact_id: "stmt_directive_1",
            content_sha256: "b".repeat(64),
            file_name: "schwab.csv",
            portfolio: { holdings: [{ symbol: "MSFT", quantity: 12, price: 420, market_value: 5040 }] },
          },
          needsConfirmation: false,
          trustedActivationRequired: false,
        },
      },
      "thread-wave2",
    );
    expect(toolEvent).not.toBeNull();
    expect(toolEvent?.actionId).toBe("finance.commit_portfolio_artifact");
    expect(toolEvent?.requiresConfirmation).toBe(true);
    expect(toolEvent?.slots?.artifact_id).toBe("stmt_directive_1");
  });
});
