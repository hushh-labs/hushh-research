// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { readFileSync } from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import { describeDirectiveForOwner, nativeActionReview } from "@/lib/agent/action-directive-summary";
import {
  commitStagedChatStatementImport,
  readChatStatementImport,
  readChatStatementImportMeta,
  startChatStatementImport,
} from "@/lib/finance/import/chat-statement-import";
import {
  parseNativeClientDirectiveToToolEvent,
  parseStateActionDirective,
} from "@/lib/services/agent-chat-client";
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
function makeHubImportCompletionResponse(options?: {
  symbol?: string;
  name?: string;
  quantity?: number;
  price?: number;
  stagedArtifactId?: string;
  stagedContentSha256?: string;
}) {
  const sym = options?.symbol ?? "AAPL";
  const nm = options?.name ?? "Apple Inc.";
  const qty = options?.quantity ?? 40;
  const price = options?.price ?? 210.5;
  const envelope = {
    schema_version: "1.0",
    stream_id: "hub-import-run",
    stream_kind: "portfolio_import",
    seq: 1,
    event: "complete",
    terminal: true,
    payload: {
      ...(options?.stagedArtifactId ? { staged_artifact_id: options.stagedArtifactId } : {}),
      ...(options?.stagedContentSha256
        ? { staged_content_sha256: options.stagedContentSha256 }
        : {}),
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
            symbol: sym,
            name: nm,
            quantity: qty,
            price,
            market_value: Number((qty * price).toFixed(2)),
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
        beforeEffect?: () => Promise<void>;
        mayPublish?: () => boolean;
        build: (ctx: { currentDomainData: Record<string, unknown> }) => {
          domainData: Record<string, unknown>;
        };
      }) => {
        if (!params.confirmation?.confirmedByUser) {
          throw new Error("Unconfirmed write blocked.");
        }
        await params.beforeEffect?.();
        const storageKey = `${params.userId}:${params.domain}`;
        const existingBlob = mocks.encryptedVaultStore.get(storageKey);
        const currentDomainData = existingBlob
          ? await decryptJson(params.vaultKey, existingBlob)
          : {};
        const built = params.build({ currentDomainData });
        if (params.mayPublish && !params.mayPublish()) {
          throw new Error("Stale publish blocked.");
        }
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

  it("wires native-adk-v1 commit directive review cleanly and rejects malformed commit directives", () => {
    const validSha = "a".repeat(64);
    const nativeToolEvent = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-commit-1",
        kind: "action",
        payload: {
          actionId: "finance.commit_portfolio_artifact",
          slots: {
            artifact_id: "stmt_schwab_1",
            content_sha256: validSha,
            file_name: "schwab_dec.csv",
            holding_count: 12,
            observation_date: "2026-12-15",
          },
          needsConfirmation: true,
        },
      },
      "thread-native-adk",
    );
    expect(nativeToolEvent).not.toBeNull();
    expect(nativeToolEvent?.requiresConfirmation).toBe(true);
    expect(nativeToolEvent?.raw.protocol).toBe("native-adk-v1");

    const review = nativeActionReview(
      "finance.commit_portfolio_artifact",
      nativeToolEvent!.slots,
    );
    expect(review).not.toBeNull();
    expect(review?.summary).toContain("schwab_dec.csv");
    // Owner copy must never leak raw artifact IDs or hex digests.
    expect(review?.summary).not.toContain("stmt_schwab_1");
    expect(JSON.stringify(review?.details)).not.toContain("stmt_schwab_1");
    expect(JSON.stringify(review?.details)).not.toContain(validSha);

    // Missing or malformed digest/artifact_id must fail closed (return null).
    expect(
      nativeActionReview("finance.commit_portfolio_artifact", {
        artifact_id: "stmt_schwab_1",
        content_sha256: "short-invalid",
      }),
    ).toBeNull();
    expect(
      nativeActionReview("finance.commit_portfolio_artifact", {
        content_sha256: validSha,
      }),
    ).toBeNull();

    const ownerSummary = describeDirectiveForOwner(
      "finance.commit_portfolio_artifact",
      "Save imported portfolio to vault",
      { file_name: "schwab_dec.csv" },
      { requiresConfirmation: true },
    );
    expect(ownerSummary).toContain("schwab_dec.csv");
    expect(ownerSummary).toContain("Nothing saves until you confirm");
  });

  it("fails closed on artifact/digest mismatch and NEVER falls back to explicitPortfolio", async () => {
    const shaA = "1".repeat(64);
    const shaB = "2".repeat(64);
    mocks.importPortfolioStream.mockResolvedValue(
      makeHubImportCompletionResponse({
        symbol: "AAPL",
        stagedArtifactId: "stmt_A",
        stagedContentSha256: shaA,
      }),
    );

    await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-mismatch",
      file: new File(["Symbol,Quantity\nAAPL,40\n"], "stmt_a.csv", { type: "text/csv" }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });

    const spoofedExplicitPortfolio = {
      holdings: [{ symbol: "EVIL", quantity: 999, price: 1, market_value: 999 }],
    };

    // Wrong artifactId MUST fail closed even when explicitPortfolio is provided.
    await expect(
      commitStagedChatStatementImport({
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
        artifactId: "stmt_B",
        contentSha256: shaA,
        portfolio: spoofedExplicitPortfolio,
      }),
    ).rejects.toThrow(/does not match/i);

    // Wrong contentSha256 MUST fail closed even when explicitPortfolio is provided.
    await expect(
      commitStagedChatStatementImport({
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
        artifactId: "stmt_A",
        contentSha256: shaB,
        portfolio: spoofedExplicitPortfolio,
      }),
    ).rejects.toThrow(/digest does not match/i);

    expect(mocks.saveMergedDomain).not.toHaveBeenCalled();
    expect(mocks.encryptedVaultStore.size).toBe(0);
  });

  it("blocks pending completion when review A is replaced by review B mid-flight (zero write of A)", async () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    mocks.importPortfolioStream
      .mockResolvedValueOnce(
        makeHubImportCompletionResponse({
          symbol: "AAPL",
          name: "Apple Inc.",
          stagedArtifactId: "stmt_A",
          stagedContentSha256: shaA,
        }),
      )
      .mockResolvedValueOnce(
        makeHubImportCompletionResponse({
          symbol: "MSFT",
          name: "Microsoft Corp.",
          quantity: 15,
          price: 420.0,
          stagedArtifactId: "stmt_B",
          stagedContentSha256: shaB,
        }),
      );

    await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-replace-a",
      file: new File(["Symbol,Quantity\nAAPL,40\n"], "stmt_a.csv", { type: "text/csv" }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });

    let releaseFirstCommit!: () => void;
    const firstCommitGate = new Promise<void>((resolve) => {
      releaseFirstCommit = resolve;
    });

    // Pause review A right before beforeEffect executes inside PkmWriteCoordinator.
    const defaultImpl = mocks.saveMergedDomain.getMockImplementation()!;
    mocks.saveMergedDomain.mockImplementationOnce(async (params) => {
      await firstCommitGate;
      return defaultImpl(params);
    });

    const pendingCommitA = commitStagedChatStatementImport({
      userId: USER_ID,
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
      artifactId: "stmt_A",
      contentSha256: shaA,
    });

    // Single-flight guard rejects concurrent commit while commit A is pending.
    await expect(
      commitStagedChatStatementImport({
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
        artifactId: "stmt_A",
        contentSha256: shaA,
      }),
    ).rejects.toThrow(/already in progress/i);

    // Replace review A with review B while commit A is still pending.
    const replaced = await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-replace-b",
      file: new File(["Symbol,Quantity\nMSFT,15\n"], "stmt_b.csv", { type: "text/csv" }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
      replaceReview: true,
    });
    expect(replaced).toBe(true);
    expect(readChatStatementImport()?.offerId).toBe("offer-replace-b");

    // Resume commit A: beforeEffect MUST abort so AAPL is NEVER written and ZERO success notice fires.
    releaseFirstCommit();
    await expect(pendingCommitA).rejects.toThrow(/no longer active/i);
    expect(mocks.encryptedVaultStore.size).toBe(0);
    expect(readChatStatementImport()?.phase).toBe("review");
    expect(readChatStatementImport()?.offerId).toBe("offer-replace-b");

    // Confirming review B now succeeds and saves ONLY MSFT.
    const savedB = await commitStagedChatStatementImport({
      userId: USER_ID,
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
      artifactId: "stmt_B",
      contentSha256: shaB,
    });
    expect(savedB.holdingsCount).toBe(2);
    const decrypted = await decryptJson(
      VAULT_KEY,
      mocks.encryptedVaultStore.get(`${USER_ID}:financial`)!,
    );
    const savedSymbols = (
      decrypted.portfolio as { holdings: Array<{ symbol: string }> }
    ).holdings.map((h) => h.symbol);
    expect(savedSymbols).toEqual(["MSFT", "PRIVX"]);
  });

  it("blocks late completion after decline and after vault lock / epoch rotation (zero write, zero success notice)", async () => {
    const shaA = "c".repeat(64);
    mocks.importPortfolioStream.mockResolvedValue(
      makeHubImportCompletionResponse({
        symbol: "NVDA",
        stagedArtifactId: "stmt_decline_late",
        stagedContentSha256: shaA,
      }),
    );

    // Scenario A: Late completion after decline.
    await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-late-decline",
      file: new File(["Symbol,Quantity\nNVDA,10\n"], "late.csv", { type: "text/csv" }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });

    let releaseDeclineGate!: () => void;
    const declineGate = new Promise<void>((resolve) => {
      releaseDeclineGate = resolve;
    });
    const defaultImpl = mocks.saveMergedDomain.getMockImplementation()!;
    mocks.saveMergedDomain.mockImplementationOnce(async (params) => {
      await declineGate;
      return defaultImpl(params);
    });

    const notifySuccess = vi.fn();
    const notifyError = vi.fn();
    const lateCommitPromise = dispatchA2uiSurfaceIntent({
      surfaceId: "stmt-late-confirm",
      intent: "finance.commit_portfolio_artifact",
      surface: {
        dataModel: {
          artifact_id: "stmt_decline_late",
          content_sha256: shaA,
        },
      } as never,
      vaultAccess: {
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
      },
      notifySuccess,
      notifyError,
    });

    // User declines while the completion is still in flight.
    await dispatchA2uiSurfaceIntent({
      surfaceId: "stmt-late-decline",
      intent: "finance.cancel_portfolio_artifact",
      vaultAccess: {
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
      },
    });
    expect(readChatStatementImport()).toBeNull();

    releaseDeclineGate();
    const lateOutcome = await lateCommitPromise;
    expect(lateOutcome.action).toBe("commit_failed");
    expect(notifySuccess).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(mocks.encryptedVaultStore.size).toBe(0);

    // Scenario B: Vault lock / vaultSessionEpoch rotation mid-commit writes nothing.
    mocks.importPortfolioStream.mockResolvedValue(
      makeHubImportCompletionResponse({
        symbol: "GOOGL",
        stagedArtifactId: "stmt_epoch_lock",
        stagedContentSha256: shaA,
      }),
    );
    await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-epoch-lock",
      file: new File(["Symbol,Quantity\nGOOGL,5\n"], "epoch.csv", { type: "text/csv" }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });

    let releaseEpochGate!: () => void;
    const epochGate = new Promise<void>((resolve) => {
      releaseEpochGate = resolve;
    });
    mocks.saveMergedDomain.mockImplementationOnce(async (params) => {
      await epochGate;
      return defaultImpl(params);
    });

    const epochCommitPromise = commitStagedChatStatementImport({
      userId: USER_ID,
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
      artifactId: "stmt_epoch_lock",
      contentSha256: shaA,
    });

    // Vault locks / epoch rotates mid-flight.
    advanceVaultSessionEpoch();
    releaseEpochGate();
    await expect(epochCommitPromise).rejects.toThrow(/no longer active/i);
    expect(mocks.encryptedVaultStore.size).toBe(0);

    // Scenario C: Stale reviewIsCurrent() blocks commit before any vault write.
    mocks.importPortfolioStream.mockResolvedValue(
      makeHubImportCompletionResponse({
        symbol: "TSLA",
        stagedArtifactId: "stmt_stale_review",
        stagedContentSha256: shaA,
      }),
    );
    await startChatStatementImport({
      userId: USER_ID,
      offerId: "offer-stale-review",
      file: new File(["Symbol,Quantity\nTSLA,5\n"], "stale.csv", { type: "text/csv" }),
      vaultKey: VAULT_KEY,
      vaultOwnerToken: VAULT_TOKEN,
    });
    await expect(
      commitStagedChatStatementImport({
        userId: USER_ID,
        vaultKey: VAULT_KEY,
        vaultOwnerToken: VAULT_TOKEN,
        artifactId: "stmt_stale_review",
        contentSha256: shaA,
        reviewIsCurrent: () => false,
      }),
    ).rejects.toThrow(/expired/i);
    expect(mocks.encryptedVaultStore.size).toBe(0);
  });

  it("never silently router.push('/kai/import') from workspace finance.review_portfolio_import or forwards explicitPortfolio", () => {
    const workspacePath = path.resolve(
      process.cwd(),
      "components/agent/agent-chat-workspace.tsx",
    );
    const src = readFileSync(workspacePath, "utf8");
    const reviewIdx = src.indexOf('if (toolEvent.actionId === "finance.review_portfolio_import")');
    const commitIdx = src.indexOf('if (toolEvent.actionId === "finance.commit_portfolio_artifact")');
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(commitIdx).toBeGreaterThan(reviewIdx);

    const reviewBlock = src.slice(reviewIdx, commitIdx);
    expect(reviewBlock).not.toContain('router.push("/kai/import")');
    expect(reviewBlock).toContain("setComposerImportRequested(true)");
    expect(reviewBlock).toContain("reviewIsCurrent()");

    const commitBlock = src.slice(commitIdx, commitIdx + 2200);
    expect(commitBlock).toContain("reviewIsCurrent()");
    expect(commitBlock).toContain("contentSha256");
    expect(commitBlock).not.toContain("explicitPortfolio");
  });
});
