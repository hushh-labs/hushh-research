import { describe, expect, it, vi } from "vitest";
import {
  defaultVaultGovernance,
  normalizeVaultGovernance,
  serializeVaultGovernance,
  vaultCategoryForSecretKind,
} from "@/lib/pkm/vault-governance";
import { buildWebsiteCredentialItem } from "@/lib/pkm/website-credential";
import { assertBrowserCredentialFillEligible } from "@/lib/pkm/website-credential-lease";
import {
  sealTransientWalletCardUse,
  WalletCheckoutLeaseError,
} from "@/lib/pkm/wallet-card-lease";
import { WalletService } from "@/lib/services/wallet-service";

describe("Plane C: unified PKM Vault governance and Blind Broker checkout lease", () => {
  it("applies safe defaults per Vault category and enforces Vault-only on adapter", () => {
    expect(defaultVaultGovernance("login")).toEqual({
      agentAccess: "blind_broker_only",
      shareable: false,
      boundAdapter: "browser_login",
    });
    expect(defaultVaultGovernance("card")).toEqual({
      agentAccess: "blind_broker_only",
      shareable: false,
      boundAdapter: "browser_checkout",
    });
    expect(defaultVaultGovernance("identity_or_note")).toEqual({
      agentAccess: "never",
      shareable: false,
      boundAdapter: "none",
    });
    expect(vaultCategoryForSecretKind("identity_number", false)).toBe("identity_or_note");
    expect(vaultCategoryForSecretKind("credential", false)).toBe("api_key");
    expect(vaultCategoryForSecretKind("credential", true)).toBe("login");

    // Switching agentAccess to "never" forces boundAdapter to "none".
    const normalized = normalizeVaultGovernance(
      { agent_access: "never", shareable: true, bound_adapter: "browser_login" },
      "login",
    );
    expect(normalized).toEqual({
      agentAccess: "never",
      shareable: true,
      boundAdapter: "none",
    });
    expect(serializeVaultGovernance(normalized)).toEqual({
      agent_access: "never",
      shareable: true,
      bound_adapter: "none",
    });
  });

  it("refuses browser credential fill when a website login is set to Vault-only (never)", () => {
    const allowed = buildWebsiteCredentialItem({
      label: "GitHub",
      boundOrigins: ["https://github.com"],
      username: "kushal",
      password: "super-secret-password",
      staySignedInEnabled: false,
      governance: { agentAccess: "blind_broker_only", shareable: false },
    });
    expect(() => assertBrowserCredentialFillEligible(allowed)).not.toThrow();

    const blocked = buildWebsiteCredentialItem({
      label: "Bank",
      boundOrigins: ["https://bank.example"],
      username: "kushal",
      password: "super-secret-password",
      staySignedInEnabled: false,
      governance: { agentAccess: "never", shareable: false },
    });
    expect(() => assertBrowserCredentialFillEligible(blocked)).toThrow(
      "WEBSITE_BROWSER_MANUAL_REQUIRED",
    );
  });

  it("refuses Wallet checkout Blind Broker lease when card is marked Vault-only", async () => {
    vi.spyOn(WalletService, "getCard").mockResolvedValueOnce({
      summary: {
        cardId: "card_vaultonly123",
        nickname: "Amex Personal",
        brand: "amex",
        last4: "4242",
        expiryMonth: 9,
        expiryYear: 2029,
        issuingRegion: "US",
        createdAt: "2026-12-09T00:00:00Z",
        governance: {
          agentAccess: "never",
          shareable: false,
          boundAdapter: "none",
        },
      },
      secrets: {
        pan: "4242424242424242",
        cardholderName: "Kushal Trivedi",
      },
    });

    const now = Math.floor(Date.now() / 1000);
    await expect(
      sealTransientWalletCardUse(
        {
          userId: "owner-1",
          vaultKey: "vk",
          vaultOwnerToken: "tok",
          beforeEffect: async () => undefined,
        },
        "card_vaultonly123",
        {
          operationId: "checkout_op_1",
          taskId: `browser_${"a".repeat(32)}`,
          taskExpiresAt: now + 300,
          incarnation: "inc-1",
          controlEpoch: 2,
          origin: "https://checkout.merchant.example",
          podId: "pod-1",
          leaseKey: {
            id: `lease_${"b".repeat(32)}`,
            publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            expiresAt: now + 300,
          },
        },
      ),
    ).rejects.toThrow(WalletCheckoutLeaseError);
  });
});
