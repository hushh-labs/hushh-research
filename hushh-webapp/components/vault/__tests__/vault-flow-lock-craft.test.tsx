import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  publishValidatedAuthSessionOwner,
  publishValidatedAuthSessionPrincipal,
} from "@/lib/auth/session-owner";
import { VaultFlow } from "@/components/vault/vault-flow";

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => false,
    },
  };
});

vi.mock("@/lib/services/vault-bootstrap-service", () => ({
  VaultBootstrapService: {
    getBiometricLabel: vi.fn(async () => "Face ID"),
    getDeviceBiometricWrapperId: vi.fn(async () => "default"),
    cancelAuthentication: vi.fn(async () => undefined),
  },
}));

vi.mock("@/lib/services/vault-service", () => ({
  VaultAuthSessionNotReadyError: class extends Error {},
  VaultService: {
    checkVault: vi.fn(async () => false),
    getVaultState: vi.fn(async () => null),
    getPrimaryWrapper: vi.fn(),
    getWrapperByMethod: vi.fn(),
    createVault: vi.fn(),
    hashVaultKey: vi.fn(),
    setupVaultState: vi.fn(),
    assertVaultKeyMatchesState: vi.fn(),
    setVaultCheckCache: vi.fn(),
    unlockGeneratedDefaultVault: vi.fn(),
    unlockWithMethod: vi.fn(),
    getOrIssueVaultOwnerToken: vi.fn(),
  },
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    unlockVault: vi.fn(),
  }),
}));

vi.mock("@/lib/services/vault-method-service", () => ({
  VaultMethodService: {
    getCapabilityMatrix: vi.fn(async () => ({
      recommendedMethod: "generated_default_web_prf",
    })),
  },
}));

vi.mock("@/lib/services/vault-method-prompt-local-service", () => ({
  VaultMethodPromptLocalService: {},
}));

vi.mock("@/lib/services/vault-quick-unlock-trust-local-service", () => ({
  isQuickUnlockTrustRequired: () => false,
  VaultQuickUnlockTrustLocalService: {
    load: vi.fn(async () => null),
    mark: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  },
}));

vi.mock("@/lib/vault/prf-auth", () => ({
  checkPrfSupport: vi.fn(async () => true),
}));

vi.mock("@/lib/observability/client", () => ({
  trackEvent: vi.fn(),
}));

describe("VaultFlow Create your vault visual & copy craft", () => {
  const user = {
    uid: "user-lock-craft",
    email: "owner@hussh.si",
  } as Parameters<typeof VaultFlow>[0]["user"];

  beforeEach(() => {
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionPrincipal({
      firebaseUid: user.uid,
      ownerId: user.uid,
      accountGeneration: 0,
    });
  });

  it("renders Create your vault with refined copy, neutral Morphy passkey surface, biometric icon, and zero premature recovery-key jargon", async () => {
    render(
      <VaultFlow
        user={user}
        inlinePresentation
        enableGeneratedDefault
        onSuccess={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Create your vault" })).toBeVisible();
    expect(
      screen.getByText("This password keeps your private information locked. Only you can open it."),
    ).toBeVisible();

    const quickUnlockRow = await screen.findByText(
      "Your password still works anytime.",
    );
    expect(quickUnlockRow).toBeVisible();
    expect(
      screen.queryByText("Your password and recovery key still work."),
    ).toBeNull();

    const optionBox = document.querySelector(
      "[data-vault-quick-unlock-option]",
    );
    expect(optionBox).toContainElement(screen.getByRole("switch", { name: /Also unlock with/ }));
    expect(optionBox?.className).not.toContain("--app-accent-tint");
    expect(optionBox?.className).not.toContain("--app-accent-border");
    expect(optionBox?.className).toContain("bg-black/[0.025]");

    // Single password visibility toggle per field
    const passwordShell = document.querySelector("[data-vault-password-field]");
    expect(passwordShell?.querySelectorAll("button")).toHaveLength(1);
    const confirmShell = document.querySelector("[data-vault-confirm-field]");
    expect(confirmShell?.querySelectorAll("button")).toHaveLength(1);
  });
});
