import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PortfolioData as ReviewPortfolioData } from "@/components/finance/views/portfolio-review-view";
import type { EncryptedPayload } from "@/lib/vault/encrypt";

const { memory, mocks } = vi.hoisted(() => ({
  memory: new Map<string, unknown>(),
  mocks: {
    write: vi.fn(),
    read: vi.fn(),
    invalidateResource: vi.fn(),
    ensureKey: vi.fn(),
    encrypt: vi.fn(),
    decrypt: vi.fn(),
  },
}));

vi.mock("@/lib/services/device-resource-cache-service", () => ({
  DeviceResourceCacheService: {
    write: (params: Record<string, unknown>) => mocks.write(params),
    read: (params: Record<string, unknown>) => mocks.read(params),
    invalidateResource: (userId: string, resourceKey: string) =>
      mocks.invalidateResource(userId, resourceKey),
  },
}));

vi.mock("@/lib/services/secure-resource-cache-service", () => ({
  LocalDeviceKeyService: {
    ensure: (userId: string) => mocks.ensureKey(userId),
  },
  encryptWithLocalDeviceKey: (plaintext: string, key: CryptoKey) =>
    mocks.encrypt(plaintext, key),
  decryptWithLocalDeviceKey: (payload: EncryptedPayload, key: CryptoKey) =>
    mocks.decrypt(payload, key),
}));

import { FinanceImportReviewDraftService } from "@/lib/services/finance-import-review-draft-service";

function samplePortfolio(symbol = "AAPL"): ReviewPortfolioData {
  return {
    account_info: {
      brokerage: "Synthetic Brokerage",
      account_number: "XXXX-9999",
    },
    holdings: [
      {
        symbol,
        name: `Synthetic ${symbol}`,
        quantity: 4,
        price: 100,
        market_value: 400,
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("FinanceImportReviewDraftService", () => {
  beforeEach(() => {
    memory.clear();
    vi.clearAllMocks();
    mocks.ensureKey.mockResolvedValue({ type: "secret" } as unknown as CryptoKey);
    mocks.encrypt.mockImplementation(async (plaintext: string): Promise<EncryptedPayload> => ({
      ciphertext: Buffer.from(plaintext, "utf8").toString("base64"),
      iv: "synthetic-iv",
      tag: "synthetic-tag",
      encoding: "base64",
      algorithm: "aes-256-gcm",
    }));
    mocks.decrypt.mockImplementation(async (payload: EncryptedPayload) =>
      Buffer.from(payload.ciphertext, "base64").toString("utf8"),
    );
    mocks.write.mockImplementation(async ({ userId, resourceKey, value }: Record<string, unknown>) => {
      memory.set(`${userId}:${resourceKey}`, value);
    });
    mocks.read.mockImplementation(async ({ userId, resourceKey }: Record<string, unknown>) =>
      memory.get(`${userId}:${resourceKey}`) ?? null,
    );
    mocks.invalidateResource.mockImplementation(async (userId: string, resourceKey: string) => {
      memory.delete(`${userId}:${resourceKey}`);
    });
  });

  it("seals, loads, and clears a review draft without storing plaintext", async () => {
    await FinanceImportReviewDraftService.save({
      userId: "owner-1",
      portfolio: samplePortfolio("NVDA"),
      fileName: "statement.pdf",
      fileSize: 2048,
    });

    const rawStored = JSON.stringify(memory.get("owner-1:finance_import_review_draft:v1"));
    expect(rawStored).toContain('"sealedVersion":1');
    expect(rawStored).not.toContain("NVDA");
    expect(rawStored).not.toContain("Synthetic Brokerage");

    await expect(FinanceImportReviewDraftService.load("owner-1")).resolves.toMatchObject({
      version: 1,
      fileName: "statement.pdf",
      fileSize: 2048,
      portfolio: {
        holdings: [{ symbol: "NVDA" }],
      },
    });

    await FinanceImportReviewDraftService.clear("owner-1");
    await expect(FinanceImportReviewDraftService.load("owner-1")).resolves.toBeNull();
  });

  it("aborts a delayed save that finishes encrypting after clear(userId)", async () => {
    const encryptGate = deferred<EncryptedPayload>();
    mocks.encrypt.mockImplementationOnce(() => encryptGate.promise);

    const pendingSave = FinanceImportReviewDraftService.save({
      userId: "owner-delayed-encrypt",
      portfolio: samplePortfolio("MSFT"),
    });

    await vi.waitFor(() => expect(mocks.encrypt).toHaveBeenCalledOnce());
    await FinanceImportReviewDraftService.clear("owner-delayed-encrypt");

    encryptGate.resolve({
      ciphertext: Buffer.from(JSON.stringify({ version: 1, portfolio: samplePortfolio("MSFT") }), "utf8").toString("base64"),
      iv: "synthetic-iv",
      tag: "synthetic-tag",
      encoding: "base64",
      algorithm: "aes-256-gcm",
    });
    await pendingSave;

    expect(mocks.write).not.toHaveBeenCalled();
    await expect(FinanceImportReviewDraftService.load("owner-delayed-encrypt")).resolves.toBeNull();
  });

  it("erases a delayed cache write that was already in flight when clear(userId) ran", async () => {
    const writeGate = deferred<void>();
    mocks.write.mockImplementationOnce(async ({ userId, resourceKey, value }: Record<string, unknown>) => {
      await writeGate.promise;
      memory.set(`${userId}:${resourceKey}`, value);
    });

    const pendingSave = FinanceImportReviewDraftService.save({
      userId: "owner-delayed-write",
      portfolio: samplePortfolio("GOOG"),
    });

    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    await FinanceImportReviewDraftService.clear("owner-delayed-write");

    writeGate.resolve();
    await pendingSave;

    await expect(FinanceImportReviewDraftService.load("owner-delayed-write")).resolves.toBeNull();
  });

  it("discards an in-flight load if clear(userId) happens during decryption", async () => {
    await FinanceImportReviewDraftService.save({
      userId: "owner-load-race",
      portfolio: samplePortfolio("AMZN"),
    });

    const decryptGate = deferred<string>();
    mocks.decrypt.mockImplementationOnce(() => decryptGate.promise);

    const pendingLoad = FinanceImportReviewDraftService.load("owner-load-race");
    await vi.waitFor(() => expect(mocks.decrypt).toHaveBeenCalledOnce());

    await FinanceImportReviewDraftService.clear("owner-load-race");
    decryptGate.resolve(
      JSON.stringify({
        version: 1,
        portfolio: samplePortfolio("AMZN"),
        updatedAt: new Date().toISOString(),
      }),
    );

    await expect(pendingLoad).resolves.toBeNull();
  });

  it("isolates clear barriers per userId", async () => {
    const user2Encrypt = deferred<EncryptedPayload>();
    mocks.encrypt.mockImplementationOnce(() => user2Encrypt.promise);

    const pendingUser2Save = FinanceImportReviewDraftService.save({
      userId: "owner-two",
      portfolio: samplePortfolio("TSLA"),
    });

    await vi.waitFor(() => expect(mocks.encrypt).toHaveBeenCalledOnce());
    await FinanceImportReviewDraftService.clear("owner-one");

    user2Encrypt.resolve({
      ciphertext: Buffer.from(
        JSON.stringify({
          version: 1,
          portfolio: samplePortfolio("TSLA"),
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      ).toString("base64"),
      iv: "synthetic-iv",
      tag: "synthetic-tag",
      encoding: "base64",
      algorithm: "aes-256-gcm",
    });
    await pendingUser2Save;

    await expect(FinanceImportReviewDraftService.load("owner-two")).resolves.toMatchObject({
      portfolio: { holdings: [{ symbol: "TSLA" }] },
    });
  });
});
