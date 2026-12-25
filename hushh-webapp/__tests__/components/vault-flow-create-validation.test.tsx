import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { VaultFlow as OwnerVaultFlow } from "@/components/vault/vault-flow";
import { registerVaultCreateSubmitCases } from "./vault-flow-create-submit-cases";

import { publishValidatedAuthSessionPrincipal, publishValidatedAuthSessionOwner, snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

// This fixture supplies the AuthProvider admission that production vault callers require.
function VaultFlow(props: Parameters<typeof OwnerVaultFlow>[0]) {
  if (snapshotValidatedAuthSessionPrincipal()?.firebaseUid !== props.user.uid)
    publishValidatedAuthSessionPrincipal({ firebaseUid: props.user.uid, ownerId: props.user.uid, accountGeneration: 0 });
  return <OwnerVaultFlow {...props} />;
}

const checkVaultMock = vi.fn();
const getVaultStateMock = vi.fn();
const getPrimaryWrapperMock = vi.fn();
const getWrapperByMethodMock = vi.fn();
const unlockGeneratedDefaultVaultMock = vi.fn();
const unlockVaultMock = vi.fn();
const createVaultMock = vi.fn();
const hashVaultKeyMock = vi.fn();
const setupVaultStateMock = vi.fn();
const assertVaultKeyMatchesStateMock = vi.fn();
const setVaultCheckCacheMock = vi.fn();
const checkPrfSupportMock = vi.fn();
const getOrIssueVaultOwnerTokenMock = vi.fn();
const unlockWithMethodMock = vi.fn();
const getCapabilityMatrixMock = vi.fn();
let isNativePlatformMock = false;
const cancelAuthenticationMock = vi.fn();

vi.mock("@/lib/services/vault-bootstrap-service", () => ({
  VaultBootstrapService: {
    getBiometricLabel: vi.fn(async () => "Face ID"),
    getDeviceBiometricWrapperId: vi.fn(async () => "default"),
    cancelAuthentication: (...args: unknown[]) => cancelAuthenticationMock(...args),
  },
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => isNativePlatformMock,
    },
  };
});

vi.mock("@/lib/services/vault-service", () => ({
  VaultAuthSessionNotReadyError: class extends Error {},
  VaultService: {
    getOrIssueVaultOwnerToken: (...args: unknown[]) => getOrIssueVaultOwnerTokenMock(...args),
    checkVault: (...args: unknown[]) => checkVaultMock(...args),
    getVaultState: (...args: unknown[]) => getVaultStateMock(...args),
    getPrimaryWrapper: (...args: unknown[]) => getPrimaryWrapperMock(...args),
    getWrapperByMethod: (...args: unknown[]) => getWrapperByMethodMock(...args),
    createVault: (...args: unknown[]) => createVaultMock(...args),
    hashVaultKey: (...args: unknown[]) => hashVaultKeyMock(...args),
    setupVaultState: (...args: unknown[]) => setupVaultStateMock(...args),
    assertVaultKeyMatchesState: (...args: unknown[]) =>
      assertVaultKeyMatchesStateMock(...args),
    setVaultCheckCache: (...args: unknown[]) => setVaultCheckCacheMock(...args),
    unlockGeneratedDefaultVault: (...args: unknown[]) =>
      unlockGeneratedDefaultVaultMock(...args),
    unlockWithMethod: (...args: unknown[]) => unlockWithMethodMock(...args),
  },
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    unlockVault: unlockVaultMock,
  }),
}));

vi.mock("@/lib/services/vault-method-service", () => ({
  VaultMethodService: { getCapabilityMatrix: (...args: unknown[]) => getCapabilityMatrixMock(...args) },
}));

vi.mock("@/lib/services/vault-method-prompt-local-service", () => ({
  VaultMethodPromptLocalService: {},
}));

// Every native device in this file counts as already trusted for its quick
// method (the pre-2026-09-21 contract); the trust gate itself is covered by
// vault-flow-quick-unlock-trust.test.tsx.
vi.mock("@/lib/services/vault-quick-unlock-trust-local-service", () => ({
  isQuickUnlockTrustRequired: () => false,
  VaultQuickUnlockTrustLocalService: {
    load: vi.fn(async () => null),
    mark: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  },
}));

vi.mock("@/lib/vault/prf-auth", () => ({
  checkPrfSupport: (...args: unknown[]) => checkPrfSupportMock(...args),
}));

vi.mock("@/lib/utils/native-download", () => ({
  downloadTextFile: vi.fn(),
}));

vi.mock("@/lib/utils/clipboard", () => ({
  copyToClipboard: vi.fn(),
}));

vi.mock("@/lib/utils/browser-navigation", () => ({
  reloadWindow: vi.fn(),
}));

const trackEventMock = vi.fn();
vi.mock("@/lib/observability/client", () => ({
  trackEvent: (...args: unknown[]) => trackEventMock(...args),
}));

type TestVaultWrapper = {
  method: string;
  encryptedVaultKey: string;
  salt: string;
  iv: string;
  passkeyCredentialId?: string;
  passkeyPrfSalt?: string;
  passkeyRpId?: string;
};

type TestVaultState = {
  primaryMethod: string;
  primaryWrapperId?: string;
  wrappers: TestVaultWrapper[];
};

const passphraseWrapper: TestVaultWrapper = {
  method: "passphrase",
  encryptedVaultKey: "encrypted-passphrase",
  salt: "salt-passphrase",
  iv: "iv-passphrase",
};

const passkeyWrapper: TestVaultWrapper = {
  method: "generated_default_web_prf",
  encryptedVaultKey: "encrypted-passkey",
  salt: "salt-passkey",
  iv: "iv-passkey",
  passkeyCredentialId: "credential-1",
  passkeyPrfSalt: "passkey-salt",
  passkeyRpId: "one.hushh.ai",
};

const nativePasskeyWrapper: TestVaultWrapper = {
  method: "generated_default_native_passkey_prf",
  encryptedVaultKey: "encrypted-native-passkey",
  salt: "salt-native-passkey",
  iv: "iv-native-passkey",
  passkeyCredentialId: "native-credential-1",
  passkeyPrfSalt: "native-passkey-salt",
  passkeyRpId: "one.hushh.ai",
};

function vaultState(
  primaryMethod: string,
  wrappers: TestVaultWrapper[],
): TestVaultState {
  return {
    primaryMethod,
    primaryWrapperId: primaryMethod,
    wrappers,
  };
}

describe("VaultFlow create validation", () => {
  const user = { uid: "user-1" } as Parameters<typeof VaultFlow>[0]["user"];

  it.each([
    ["google.com", "Google account"],
    ["apple.com", "Apple account"],
  ])("identifies the current owner during unlock and recovery (%s)", async (providerId, providerLabel) => {
    checkVaultMock.mockResolvedValue(true);
    const onSuccess = vi.fn();
    const owner = {
      uid: "owner-one",
      email: "owner-one@example.test",
      providerData: [{ providerId }],
    } as Parameters<typeof VaultFlow>[0]["user"];
    const view = render(<VaultFlow user={owner} onSuccess={onSuccess} />);

    expect(await screen.findByLabelText("Vault password")).toBeTruthy();
    expect(screen.getByText(owner.email!)).toBeTruthy();
    expect(screen.getByRole("img", { name: providerLabel })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Recovery key" }));
    expect(await screen.findByLabelText("Recovery Key")).toBeTruthy();
    expect(screen.getByText(owner.email!)).toBeTruthy();

    view.rerender(<VaultFlow user={{ ...owner, uid: "owner-two", email: "owner-two@example.test" }} onSuccess={onSuccess} />);
    expect(await screen.findByText("owner-two@example.test")).toBeTruthy();
    expect(screen.queryByText(owner.email!)).toBeNull();
    expect(unlockVaultMock).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(createVaultMock).not.toHaveBeenCalled();
  });

  it("offers a sign-out escape when the initial account/Vault check fails", async () => {
    checkVaultMock.mockRejectedValue(new Error("offline"));
    const onSignOut = vi.fn().mockResolvedValue(undefined);
    render(<VaultFlow user={user} onSuccess={vi.fn()} onSignOut={onSignOut} />);
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Sign out" }),
    );
    await waitFor(() => expect(onSignOut).toHaveBeenCalledTimes(1));
  });

  it("does not turn failed metadata into a passphrase prompt", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockRejectedValue(
      Object.assign(new Error("account missing"), {
        code: "AUTH_ACCOUNT_NOT_FOUND",
      }),
    );
    render(<VaultFlow user={user} onSuccess={vi.fn()} onSignOut={vi.fn()} />);
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it.each([
    Object.assign(new Error("unavailable"), { status: 503 }),
    new Error("HTTP 503: temporarily unavailable"),
  ])("recovers a transient metadata read without unlocking", async (failure) => {
    vi.useFakeTimers();
    try {
      checkVaultMock.mockResolvedValue(true);
      getVaultStateMock.mockRejectedValueOnce(failure);
      const onSuccess = vi.fn();
      render(<VaultFlow user={user} onSuccess={onSuccess} />);
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByLabelText("Vault password")).toBeTruthy();
      expect(getVaultStateMock).toHaveBeenCalledTimes(2);
      expect(unlockVaultMock).not.toHaveBeenCalled();
      expect(onSuccess).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("bounds metadata retries and cancels them when unmounted", async () => {
    vi.useFakeTimers();
    try {
      checkVaultMock.mockResolvedValue(true);
      getVaultStateMock.mockRejectedValue(Object.assign(new Error("unavailable"), { status: 503 }));
      const view = render(<VaultFlow user={user} onSuccess={vi.fn()} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
      expect(getVaultStateMock).toHaveBeenCalledTimes(4);
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await act(async () => {});
      expect(getVaultStateMock).toHaveBeenCalledTimes(5);
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
      expect(getVaultStateMock).toHaveBeenCalledTimes(5);
    } finally { vi.useRealTimers(); }
  });

  it("recovers cleanly into vault creation when cached checkVault disagrees with 404 getVaultState", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockRejectedValueOnce(
      Object.assign(new Error("Vault not found"), {
        name: "VaultNotFoundError",
        code: "VAULT_NOT_FOUND",
        status: 404,
      }),
    );

    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    expect(await screen.findByLabelText("Password")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("does not retry metadata after sign-out starts", async () => {
    vi.useFakeTimers();
    try {
      checkVaultMock.mockResolvedValue(true);
      getVaultStateMock.mockRejectedValue(Object.assign(new Error("unavailable"), { status: 503 }));
      const onSignOut = vi.fn(() => new Promise<void>(() => {}));
      render(<VaultFlow user={user} onSuccess={vi.fn()} onSignOut={onSignOut} />);
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
      expect(onSignOut).toHaveBeenCalledTimes(1);
      expect(getVaultStateMock).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  beforeEach(() => {
    publishValidatedAuthSessionOwner(null);
    vi.clearAllMocks();
    cancelAuthenticationMock.mockResolvedValue(undefined);
    isNativePlatformMock = false;
    checkPrfSupportMock.mockResolvedValue(true);
    checkVaultMock.mockResolvedValue(false);
    getVaultStateMock.mockResolvedValue(
      vaultState("passphrase", [passphraseWrapper, passkeyWrapper]),
    );
    getWrapperByMethodMock.mockImplementation(
      (state: TestVaultState, method: string) => {
        return (
          state.wrappers.find((wrapper) => wrapper.method === method) ?? null
        );
      },
    );
    getPrimaryWrapperMock.mockImplementation((state: TestVaultState) => {
      return (
        state.wrappers.find(
          (wrapper) => wrapper.method === state.primaryMethod,
        ) ?? state.wrappers[0]
      );
    });
    unlockGeneratedDefaultVaultMock.mockRejectedValue(
      new Error("Quick unlock prompt unavailable in test"),
    );
    createVaultMock.mockResolvedValue({
      vaultKeyHex: "vault-key",
      encryptedVaultKey: "encrypted-passphrase",
      salt: "salt-passphrase",
      iv: "iv-passphrase",
      recoveryEncryptedVaultKey: "encrypted-recovery",
      recoverySalt: "recovery-salt",
      recoveryIv: "recovery-iv",
      recoveryKey: "HRK-0001-0203-0405-0607-0809-0A0B-0C0D-0E0F",
    });
    hashVaultKeyMock.mockResolvedValue("vault-key-hash");
    setupVaultStateMock.mockResolvedValue(undefined);
    assertVaultKeyMatchesStateMock.mockResolvedValue(undefined);
  });

  it("explains why Create Vault is disabled for short or mismatched passphrases", async () => {
    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    const passphraseInput = await screen.findByLabelText("Password");
    const confirmInput = screen.getByLabelText("Confirm password");
    const createButton = screen.getByRole("button", {
      name: "Create password",
    }) as HTMLButtonElement;

    // iOS renders `enterKeyHint="done"` as a checkmark on the keyboard.
    // Vault confirmation uses normal submit behavior without adding that glyph.
    expect(confirmInput.getAttribute("enterkeyhint")).toBeNull();

    fireEvent.change(passphraseInput, { target: { value: "short" } });
    expect(
      await screen.findByText("Minimum 8 characters required."),
    ).toBeTruthy();
    expect(createButton.disabled).toBe(true);

    fireEvent.change(passphraseInput, { target: { value: "long-enough" } });
    fireEvent.change(confirmInput, { target: { value: "different" } });
    expect(await screen.findByText("Passwords do not match.")).toBeTruthy();
    expect(createButton.disabled).toBe(true);
  });

  registerVaultCreateSubmitCases(VaultFlow, user, createVaultMock);

  it("unlocks only the replacement owner's vault while Firebase UID stays unchanged", async () => {
    const ownerId = "acct_" + "a".repeat(32);
    publishValidatedAuthSessionPrincipal({ firebaseUid: user.uid, ownerId, accountGeneration: 1 });
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    unlockWithMethodMock.mockResolvedValue("verified-fixture-key");
    getOrIssueVaultOwnerTokenMock.mockResolvedValue({ token: "fixture-token", expiresAt: Date.now() + 60000 });
    const onSuccess = vi.fn();
    render(<OwnerVaultFlow user={user} onSuccess={onSuccess} />);
    fireEvent.change(await screen.findByLabelText("Vault password"), { target: { value: "fixture-passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock", exact: true }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(checkVaultMock).toHaveBeenCalledWith(ownerId);
    expect(getOrIssueVaultOwnerTokenMock).toHaveBeenCalledWith(ownerId);
    expect(getOrIssueVaultOwnerTokenMock).not.toHaveBeenCalledWith(user.uid);
  });

  it("does not submit an unfinished password composition on Enter", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    unlockWithMethodMock.mockResolvedValue("verified-fixture-key");
    getOrIssueVaultOwnerTokenMock.mockResolvedValue({ token: "fixture-token", expiresAt: Date.now() + 60000 });
    render(<VaultFlow user={user} onSuccess={vi.fn()} />);
    const password = await screen.findByLabelText("Vault password");
    fireEvent.keyDown(password, { key: "Enter" });
    await act(async () => {});
    expect(unlockWithMethodMock).not.toHaveBeenCalled();
    fireEvent.change(password, { target: { value: "fixture-passphrase" } });
    fireEvent.compositionStart(password);
    expect(screen.getByRole("button", { name: "Unlock", exact: true })).toBeDisabled();
    fireEvent.keyDown(password, { key: "Enter" });
    await act(async () => {});
    expect(unlockWithMethodMock).not.toHaveBeenCalled();
    fireEvent.keyDown(password, { key: "Enter", isComposing: true });
    await act(async () => {});
    expect(unlockWithMethodMock).not.toHaveBeenCalled();
    fireEvent.keyDown(password, { key: "Enter", keyCode: 229 });
    await act(async () => {});
    expect(unlockWithMethodMock).not.toHaveBeenCalled();
    fireEvent.compositionEnd(password);
    fireEvent.keyDown(password, { key: "Enter", isComposing: false });
    await waitFor(() => expect(unlockWithMethodMock).toHaveBeenCalledOnce());
  });

  it("opens fresh vault creation directly in the canonical credential layout", async () => {
    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    // "Create your vault", not "Create your passphrase": the heading names the job,
    // not the mechanism, and it is the same phrase one-setup-hub already passes
    // as this dialog's accessible title — the screen used to announce one name
    // and show another. "Password" still labels the fields, where it belongs.
    expect(
      await screen.findByRole("heading", { name: "Create your vault" }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(screen.getByLabelText("Confirm password")).toBeTruthy();
    expect(screen.queryByText("Secure Your Digital Vault")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /continue to vault setup/i }),
    ).toBeNull();
    expect(
      document.querySelector('[data-vault-flow-step="create"]'),
    ).toBeTruthy();
    expect(document.querySelector("[data-vault-flow-icon]")).toHaveClass(
      "bg-[color:var(--app-accent-tint)]",
    );
  });

  it.each([false, true])("keeps visibility actions and hover labels aligned with password state (unlock=%s)", async (unlock) => {
    checkVaultMock.mockResolvedValue(unlock);
    render(<VaultFlow user={user} onSuccess={vi.fn()} enableGeneratedDefault={false} />);

    const password = await screen.findByLabelText(unlock ? "Vault password" : "Password");
    const fields = unlock ? [password] : [password, screen.getByLabelText("Confirm password")];
    for (const field of fields) {
      fireEvent.change(field, { target: { value: "fixture-password-123" } });
      const toggle = field.parentElement!.querySelector("button")!;
      expect(field).toHaveAttribute("type", "password");
      expect(toggle).toHaveAccessibleName("Show password");
      expect(toggle).toHaveAttribute("title", "Show password");
      // The icon shows the action, like the label: an open eye shows, a crossed eye hides.
      expect([toggle.getAttribute("aria-pressed"), !!toggle.querySelector('svg path[d="m3 3 18 18"]')]).toEqual(["false", false]);

      fireEvent.click(toggle);
      expect(field).toHaveAttribute("type", "text");
      expect(field).toHaveValue("fixture-password-123");
      expect(toggle).toHaveAccessibleName("Hide password");
      expect(toggle).toHaveAttribute("title", "Hide password");
      expect([toggle.getAttribute("aria-pressed"), !!toggle.querySelector('svg path[d="m3 3 18 18"]')]).toEqual(["true", true]);
      for (const other of fields.filter(candidate => candidate !== field)) {
        expect(other).toHaveAttribute("type", "password");
      }

      fireEvent.click(toggle);
      expect(field).toHaveAttribute("type", "password");
      expect(field).toHaveValue("fixture-password-123");
      expect(toggle).toHaveAttribute("title", "Show password");
      expect([toggle.getAttribute("aria-pressed"), !!toggle.querySelector('svg path[d="m3 3 18 18"]')]).toEqual(["false", false]);
    }
    expect(createVaultMock).not.toHaveBeenCalled();
    expect(unlockVaultMock).not.toHaveBeenCalled();
  });

  it("hardens the create/confirm password fields against iOS smart-punctuation substitution", async () => {
    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    const passphraseInput = await screen.findByLabelText("Password");
    const confirmInput = screen.getByLabelText("Confirm password");
    for (const input of [passphraseInput, confirmInput]) {
      expect(input).toHaveAttribute("autocorrect", "off");
      expect(input).toHaveAttribute("autocapitalize", "off");
      expect(input).toHaveAttribute("spellcheck", "false");
    }
  });

  it("defers new vault creation until the root setup completion boundary", async () => {
    render(
      <VaultFlow user={user} onSuccess={vi.fn()} allowVaultCreation={false} />,
    );

    expect(
      await screen.findByRole("heading", { name: "Finish setup first" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Create password" }),
    ).toBeNull();
    expect(createVaultMock).not.toHaveBeenCalled();
  });

  it("uses compact passphrase primary copy with passkey and recovery alternatives", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("passphrase", [passphraseWrapper, passkeyWrapper]),
    );

    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    expect(await screen.findByLabelText("Vault password")).toBeTruthy();
    const unlockButton = screen.getByRole("button", {
      name: "Unlock",
    }) as HTMLButtonElement;

    expect(unlockButton.disabled).toBe(true);
    expect(screen.queryByText("Use another method")).toBeNull();
    expect(screen.getByText("Can't get in?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Passkey" })).toBeTruthy();
    const recoveryButton = screen.getByRole("button", { name: "Recovery key" });
    expect(recoveryButton).toHaveClass(
      "min-h-11",
      "h-auto",
      "items-center",
      "rounded-none",
      "py-2",
    );
    expect(recoveryButton).not.toHaveClass("w-full");
    expect(recoveryButton).not.toHaveClass("border");
    expect(screen.getByTestId("vault-unlock-escape-group")).toHaveClass(
      "mx-auto",
      "w-full",
      "max-w-[21rem]",
      "pt-[var(--app-form-section-gap)]",
      "text-center",
    );
    expect(screen.getByText("Can't get in?").parentElement).toHaveClass(
      "gap-[var(--app-form-related-gap)]",
      "text-center",
    );
    expect(screen.queryByTestId("vault-unlock-method-divider")).toBeNull();
    expect(screen.getByLabelText("Vault password")).toHaveClass("rounded-none");
    expect(document.querySelector("[data-vault-flow-icon]")).toHaveClass(
      "bg-[color:var(--app-accent-tint)]",
    );
  });

  it("uses passphrase and recovery alternatives when passkey is primary", async () => {
    checkVaultMock.mockResolvedValue(true);
    // This is about what the gate offers WHILE the passkey is the primary
    // method. The shared beforeEach rejects the automatic unlock, and that
    // rejection moves the gate on to the passphrase form, so leaving it to
    // settle asserted a different screen and failed about one run in three.
    unlockGeneratedDefaultVaultMock.mockReturnValue(new Promise(() => {}));
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [
        passphraseWrapper,
        passkeyWrapper,
      ]),
    );

    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    expect(await screen.findByText("Can't get in?")).toBeTruthy();
    expect(screen.queryByText("Use another method")).toBeNull();
    const passphraseButton = screen.getByRole("button", { name: "Password" });
    expect(passphraseButton).toHaveClass(
      "min-h-11",
      "h-auto",
      "items-center",
      "rounded-none",
      "py-2",
    );
    expect(passphraseButton).not.toHaveClass("border");
    expect(passphraseButton).not.toHaveClass("self-start");
    expect(screen.getByTestId("vault-unlock-escape-group")).toHaveClass(
      "mx-auto",
      "w-full",
      "max-w-[21rem]",
      "pt-[var(--app-form-section-gap)]",
      "text-center",
    );
    expect(screen.queryByTestId("vault-unlock-method-divider")).toBeNull();
    expect(screen.getByRole("button", { name: "Recovery key" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Passkey" })).toBeNull();
    expect(screen.getByTestId("vault-unlock-escape-group").textContent?.match(/·/g)).toHaveLength(1);
  });

  it("keeps recovery unlock compact and returns to available methods", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("passphrase", [passphraseWrapper, passkeyWrapper]),
    );

    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Recovery key" }),
    );

    expect(await screen.findByLabelText("Recovery Key")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeTruthy();
    expect(screen.queryByText("Use another method")).toBeNull();
    expect(screen.getByText("Can't get in?")).toBeTruthy();
    expect(screen.getByTestId("vault-recovery-escape-group")).toHaveClass(
      "mx-auto",
      "max-w-[21rem]",
      "pt-[var(--app-form-section-gap)]",
      "text-center",
    );
    expect(screen.getByRole("button", { name: "Password" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Passkey" })).toBeTruthy();
    expect(document.querySelector("[data-vault-flow-icon]")).toHaveClass(
      "bg-[color:var(--app-accent-tint)]",
    );
  });

  it("omits Passkey when no generated unlock method exists", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("passphrase", [passphraseWrapper]),
    );

    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    expect(await screen.findByLabelText("Vault password")).toBeTruthy();
    expect(screen.queryByText("Use another method")).toBeNull();
    expect(screen.getByText("Can't get in?")).toBeTruthy();
    expect(screen.getByTestId("vault-unlock-escape-group")).toHaveClass(
      "max-w-[21rem]",
      "pt-[var(--app-form-section-gap)]",
    );
    expect(screen.queryByTestId("vault-unlock-method-divider")).toBeNull();
    expect(screen.queryByRole("button", { name: "Passkey" })).toBeNull();
    expect(screen.getByRole("button", { name: "Recovery key" })).toBeTruthy();
    expect(screen.getByTestId("vault-unlock-escape-group").textContent).not.toContain("·");
  });

  it("keeps the hard-gate Sign out escape tappable while passkey unlock is pending", async () => {
    isNativePlatformMock = true;
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_native_passkey_prf", [
        passphraseWrapper,
        nativePasskeyWrapper,
      ]),
    );
    unlockGeneratedDefaultVaultMock.mockImplementation(
      () => new Promise(() => {}),
    );
    const onSignOut = vi.fn().mockResolvedValue(undefined);

    render(<VaultFlow user={user} onSuccess={vi.fn()} onSignOut={onSignOut} />);

    expect(await screen.findByText(/Unlocking with passkey/i)).toBeTruthy();
    const signOutEscape = screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement;
    expect(signOutEscape.disabled).toBe(false);
    expect(signOutEscape).toHaveClass("inline-flex", "items-center", "min-h-11", "h-auto");
    expect(screen.queryByTestId("vault-unlock-method-divider")).toBeNull();
    expect(screen.getByTestId("vault-unlock-escape-group")).toHaveClass(
      "max-w-[42rem]",
      "pt-[var(--app-form-section-gap)]",
    );
    expect(screen.getByText("Can't get in?").parentElement).toHaveClass(
      "flex-col",
      "items-center",
    );
    const escapeGroup = screen.getByTestId("vault-unlock-escape-group");
    expect(escapeGroup.textContent).toContain("Password");
    expect(escapeGroup.textContent).toContain("Recovery key");
    expect(escapeGroup.textContent).toContain("Sign out");
    expect(escapeGroup.textContent?.match(/·/g)).toHaveLength(2);
    expect(screen.getByTestId("vault-use-recovery-key-escape")).toHaveClass(
      "min-h-11",
      "h-auto",
      "rounded-none",
    );
    expect(screen.getByTestId("vault-use-recovery-key-escape").parentElement).toHaveClass(
      "min-h-11",
      "items-start",
      "justify-center",
    );
    expect(screen.queryByTestId("vault-use-recovery-key")).toBeNull();

    fireEvent.click(signOutEscape);

    await waitFor(() => expect(onSignOut).toHaveBeenCalledTimes(1));
  });

  it("keeps a cancelled passkey attempt inline and does not auto-prompt again", async () => {
    const user = { uid: "native-inline-cancellation" } as Parameters<typeof VaultFlow>[0]["user"];
    isNativePlatformMock = true;
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_native_passkey_prf", [
        passphraseWrapper,
        nativePasskeyWrapper,
      ]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValueOnce(
      Object.assign(new Error("The operation was not allowed."), {
        name: "NotAllowedError",
      }),
    );

    const onSuccess = vi.fn();
    const { rerender } = render(
      <VaultFlow user={user} onSuccess={onSuccess} />,
    );

    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1),
    );
    expect(
      screen.queryByText(
        "Passkey unlock was cancelled. Choose Passphrase or Recovery key below, or tap Passkey to try again.",
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Passkey" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try passkey again" })).toBeNull();
    expect(screen.getByLabelText("Vault password")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recovery key" })).toBeTruthy();

    rerender(<VaultFlow user={user} onSuccess={onSuccess} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledWith(
      expect.objectContaining({ passkeyRpId: "one.hushh.ai" }),
    );
    expect(onSuccess).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Passkey" }));
    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(2),
    );
  });

  it("shares cancellation across overlapping native unlock surfaces", async () => {
    isNativePlatformMock = true;
    const overlappingUser = {
      uid: "user-overlapping-native-unlock-surfaces",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_native_passkey_prf", [
        passphraseWrapper,
        nativePasskeyWrapper,
      ]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValue(
      "Passkey authentication failed: The operation was canceled by the user",
    );

    render(
      <>
        <VaultFlow user={overlappingUser} onSuccess={vi.fn()} />
        <VaultFlow user={overlappingUser} onSuccess={vi.fn()} />
      </>,
    );

    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1),
    );
    expect(
      screen.queryByText(
        "Passkey unlock was cancelled. Choose Passphrase or Recovery key below, or tap Passkey to try again.",
      ),
    ).not.toBeInTheDocument();
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
    expect(screen.getAllByLabelText("Vault password")).toHaveLength(2);
  });

  it("does not re-open a web passkey prompt after cancellation and a vault-flow remount", async () => {
    const webUser = {
      uid: "user-web-passkey-cancel-remount",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValueOnce(
      Object.assign(new Error("The operation was not allowed."), {
        name: "NotAllowedError",
      }),
    );

    const firstFlow = render(<VaultFlow user={webUser} onSuccess={vi.fn()} />);
    await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1),
    );

    firstFlow.unmount();
    render(<VaultFlow user={webUser} onSuccess={vi.fn()} />);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Passkey" }));
    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(2),
    );
  });

  it("requires an explicit retry after a Google Password Manager failure and remount", async () => {
    const webUser = {
      uid: "user-google-password-manager-failure-remount",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValueOnce(
      new Error("Can't reach Google Password Manager"),
    );

    const firstFlow = render(<VaultFlow user={webUser} onSuccess={vi.fn()} />);
    await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByTestId("vault-use-passkey-escape"),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Unlock with Passkey" }),
    ).toBeNull();
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);

    firstFlow.unmount();
    render(<VaultFlow user={webUser} onSuccess={vi.fn()} />);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Passkey" }));
    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(2),
    );
  });

  it("does not reopen passkey after owner-token issuance fails and the flow remounts", async () => {
    const tokenUser = { uid: "owner-token-failure-remount" } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
    );
    unlockGeneratedDefaultVaultMock.mockResolvedValue("test-only-vault-key");
    getOrIssueVaultOwnerTokenMock.mockRejectedValue(new Error("Service unavailable"));
    const onSuccess = vi.fn();
    const first = render(<VaultFlow user={tokenUser} onSuccess={onSuccess} />);
    await waitFor(() => expect(getOrIssueVaultOwnerTokenMock).toHaveBeenCalledTimes(1));
    first.unmount();
    render(<VaultFlow user={tokenUser} onSuccess={onSuccess} />);
    await screen.findByLabelText("Vault password");
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(unlockVaultMock).not.toHaveBeenCalled();
    getOrIssueVaultOwnerTokenMock.mockResolvedValue({ token: "test-only-token", expiresAt: 123 });
    fireEvent.click(screen.getByRole("button", { name: "Passkey" }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(2);
    expect(unlockVaultMock).toHaveBeenCalledWith("test-only-vault-key", "test-only-token", 123);
  });

  it("honors explicit Passkey retry when a hard gate suppresses automatic prompts", async () => {
    const gateUser = { uid: "explicit-retry-overlapping-hard-gate" } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValueOnce(
      Object.assign(new Error("Cancelled"), { name: "NotAllowedError" }),
    );
    document.documentElement.setAttribute("data-vault-unlock-hard-gate", "true");
    try {
      render(<VaultFlow user={gateUser} onSuccess={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Unlock with Passkey" }));
      await screen.findByRole("button", { name: "Passkey" });
      fireEvent.click(screen.getByRole("button", { name: "Passkey" }));
      await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(2));
    } finally {
      document.documentElement.removeAttribute("data-vault-unlock-hard-gate");
    }
  });

  it.each(["NotAllowedError", "AbortError", "UnknownError"])(
    "keeps a pending web ceremony exclusive across remounts and blocks retry after %s",
    async (name) => {
      const pendingUser = { uid: `pending-remount-${name}` } as Parameters<typeof VaultFlow>[0]["user"];
      checkVaultMock.mockResolvedValue(true);
      getVaultStateMock.mockResolvedValue(
        vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
      );
      let rejectAttempt!: (reason: Error) => void;
      unlockGeneratedDefaultVaultMock.mockImplementationOnce(
        () => new Promise((_, reject) => { rejectAttempt = reject; }),
      );
      const first = render(<VaultFlow user={pendingUser} onSuccess={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Unlock with Passkey" }));
      await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1));
      first.unmount();
      const second = render(<VaultFlow user={pendingUser} onSuccess={vi.fn()} />);
      await screen.findByLabelText("Vault password");
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        rejectAttempt(Object.assign(new Error("Provider did not complete"), { name }));
      });
      await screen.findByRole("button", { name: "Passkey" });
      second.unmount();
      render(<VaultFlow user={pendingUser} onSuccess={vi.fn()} />);
      await screen.findByRole("button", { name: "Passkey" });
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Passkey" }));
      await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(2));
    },
  );

  it("explains a localhost RP ID mismatch without reopening the passkey prompt", async () => {
    isNativePlatformMock = true;
    const domainMismatchUser = {
      uid: "user-passkey-domain-mismatch",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_native_passkey_prf", [
        passphraseWrapper,
        nativePasskeyWrapper,
      ]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValueOnce(
      new Error(
        "SecurityError: The relying party ID is not a registrable domain suffix of, nor equal to current domain. Subsequently attempt to fetch .well-known/webauthn claimed RP failed.",
      ),
    );

    render(<VaultFlow user={domainMismatchUser} onSuccess={vi.fn()} />);

    expect(
      await screen.findByText(
        "This passkey is registered for a different site. Open the site where you enrolled it, or use your Password or Recovery key below.",
      ),
    ).toBeTruthy();
    expect(screen.getByTestId("vault-use-passkey-escape")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Unlock with Passkey" }),
    ).toBeNull();
    expect(screen.getByLabelText("Vault password")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("waits for web PRF support before automatic unlock (available=%s)", async (available) => {
    let decide!: (supported: boolean) => void;
    checkPrfSupportMock.mockReturnValueOnce(new Promise<boolean>((resolve) => { decide = resolve; }));
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]));
    unlockGeneratedDefaultVaultMock.mockImplementation(() => new Promise(() => {}));
    const owner = { uid: "web-deferred-" + available } as typeof user;
    render(<VaultFlow user={owner} isHardGate onSuccess={vi.fn()} onSignOut={vi.fn()} />);
    await waitFor(() => expect(checkPrfSupportMock).toHaveBeenCalledOnce());
    expect(unlockGeneratedDefaultVaultMock).not.toHaveBeenCalled();

    await act(async () => { decide(available); });
    if (available) {
      await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledOnce());
      fireEvent(window, new Event("focus"));
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledOnce();
    } else {
      const password = await screen.findByLabelText("Vault password");
      fireEvent.change(password, { target: { value: "fixture-passphrase" } });
      expect(screen.getByRole("button", { name: "Unlock" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Recovery key" }));
      expect(await screen.findByLabelText("Recovery Key")).toBeVisible();
      expect(unlockGeneratedDefaultVaultMock).not.toHaveBeenCalled();
    }
  });

  it("keeps recovery selected when web PRF support arrives late", async () => {
    let decide!: (supported: boolean) => void;
    checkPrfSupportMock.mockReturnValueOnce(new Promise<boolean>((resolve) => { decide = resolve; }));
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]));
    render(<VaultFlow user={{ uid: "web-deferred-recovery" } as typeof user} isHardGate onSuccess={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Recovery key" }));
    await act(async () => { decide(true); });
    expect(screen.getByLabelText("Recovery Key")).toBeVisible();
    expect(unlockGeneratedDefaultVaultMock).not.toHaveBeenCalled();
  });

  it("ignores late web PRF support from the previous owner", async () => {
    let resolveFirst!: (supported: boolean) => void;
    checkPrfSupportMock.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(false);
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]));
    unlockGeneratedDefaultVaultMock.mockImplementation(() => new Promise(() => {}));
    const view = render(<VaultFlow user={{ uid: "web-deferred-first" } as typeof user} onSuccess={vi.fn()} />);
    await waitFor(() => expect(checkPrfSupportMock).toHaveBeenCalledOnce());
    view.rerender(<VaultFlow user={{ uid: "web-deferred-next" } as typeof user} onSuccess={vi.fn()} />);
    await screen.findByLabelText("Vault password");
    await act(async () => { resolveFirst(true); });
    expect(checkPrfSupportMock).toHaveBeenCalledTimes(2);
    expect(unlockGeneratedDefaultVaultMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Vault password")).toBeVisible();
  });

  it("automatically attempts web passkey once on mount, never again on focus", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]));
    render(<VaultFlow user={{ uid: "web-explicit-gesture" } as typeof user} onSuccess={vi.fn()} />);
    await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1));
    fireEvent(window, new Event("focus"));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
  });

  it("keeps verified passphrase unlock usable if optional quick-unlock discovery fails", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    unlockWithMethodMock.mockResolvedValue("verified-fixture-key");
    getCapabilityMatrixMock.mockRejectedValue(new Error("Capability check unavailable"));
    getOrIssueVaultOwnerTokenMock.mockResolvedValue({ token: "fixture-token", expiresAt: Date.now() + 60000 });
    const onSuccess = vi.fn();
    render(<VaultFlow user={{ uid: "optional-capability-failure" } as typeof user} onSuccess={onSuccess} />);
    fireEvent.change(await screen.findByLabelText("Vault password"), { target: { value: "fixture-passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock", exact: true }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  });

  it("hardens the unlock passphrase field against iOS smart-punctuation substitution", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    render(<VaultFlow user={user} onSuccess={vi.fn()} />);

    const unlockInput = await screen.findByLabelText("Vault password");
    expect(unlockInput).toHaveAttribute("autocorrect", "off");
    expect(unlockInput).toHaveAttribute("autocapitalize", "off");
    expect(unlockInput).toHaveAttribute("spellcheck", "false");
  });

  it("reports a successful passphrase unlock to observability", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    unlockWithMethodMock.mockResolvedValue("verified-fixture-key");
    getCapabilityMatrixMock.mockResolvedValue({ recommendedMethod: "passphrase" });
    render(<VaultFlow user={{ uid: "observability-success" } as typeof user} onSuccess={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Vault password"), { target: { value: "fixture-passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock", exact: true }));

    await waitFor(() =>
      expect(trackEventMock).toHaveBeenCalledWith("vault_unlock_result", {
        method: "passphrase",
        result: "success",
      }),
    );
  });

  it("reports a non-matching passphrase unlock to observability without crashing the UI", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    unlockWithMethodMock.mockResolvedValue("");
    render(<VaultFlow user={{ uid: "observability-no-match" } as typeof user} onSuccess={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Vault password"), { target: { value: "wrong-passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock", exact: true }));

    await waitFor(() =>
      expect(trackEventMock).toHaveBeenCalledWith("vault_unlock_result", {
        method: "passphrase",
        result: "expected_error",
        error_class: "no_match",
      }),
    );
    expect(await screen.findByText("That password did not match. Please try again.")).toBeTruthy();
  });

  it("reports a thrown unlock error to observability with its error class", async () => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("passphrase", [passphraseWrapper]));
    unlockWithMethodMock.mockRejectedValue(new Error("Vault is temporarily unavailable"));
    render(<VaultFlow user={{ uid: "observability-thrown-error" } as typeof user} onSuccess={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Vault password"), { target: { value: "fixture-passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock", exact: true }));

    await waitFor(() =>
      expect(trackEventMock).toHaveBeenCalledWith("vault_unlock_result", {
        method: "passphrase",
        result: "error",
        error_class: "Error",
      }),
    );
  });

  it("offers Face ID and reachable fallbacks; a late cancelled result cannot unlock", async () => {
    isNativePlatformMock = true;
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("generated_default_native_biometric", [
      passphraseWrapper, { ...passkeyWrapper, method: "generated_default_native_biometric" },
    ]));
    let resolveBiometric!: (key: string) => void;
    unlockGeneratedDefaultVaultMock.mockImplementationOnce(() => new Promise((resolve) => { resolveBiometric = resolve; }));
    const onSuccess = vi.fn();
    render(<VaultFlow user={{ uid: "face-id-switch" } as typeof user} onSuccess={onSuccess} onSignOut={vi.fn()} />);
    await screen.findByRole("button", { name: /Unlocking with Face ID/ });
    expect(screen.getByText("Confirm with your device.")).toBeVisible();
    const fallback = screen.getByRole("button", { name: "Password" });
    expect(fallback).toBeEnabled();
    expect(screen.getByTestId("vault-use-recovery-key-escape")).toBeEnabled();
    fireEvent.click(fallback);
    expect(await screen.findByLabelText("Vault password")).toBeVisible();
    expect(screen.getByText("Enter your password.")).toBeVisible();
    expect(cancelAuthenticationMock).toHaveBeenCalledWith(expect.any(String));
    await act(async () => { resolveBiometric("old-key"); });
    expect(getOrIssueVaultOwnerTokenMock).not.toHaveBeenCalled();
    expect(unlockVaultMock).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    fireEvent(window, new Event("focus"));
    expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1);
  });

  it.each(["unmount", "account change"])("ignores authentication that finishes after %s", async (change) => {
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]));
    let resolvePasskey!: (key: string) => void;
    unlockGeneratedDefaultVaultMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePasskey = resolve; }));
    const onSuccess = vi.fn();
    const view = render(<VaultFlow user={{ uid: `old-${change}` } as typeof user} onSuccess={onSuccess} />);
    fireEvent.click(await screen.findByRole("button", { name: "Unlock with Passkey" }));
    await waitFor(() => expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1));
    if (change === "unmount") view.unmount();
    else view.rerender(<VaultFlow user={{ uid: "new-account" } as typeof user} onSuccess={onSuccess} />);
    await act(async () => { resolvePasskey("old-user-key"); });
    expect(getOrIssueVaultOwnerTokenMock).not.toHaveBeenCalled();
    expect(unlockVaultMock).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("keeps Passkey uniformly in the Can't get in? link row after an unlock error without a secondary gray pill", async () => {
    const errorUser = {
      uid: "user-uniform-passkey-escape-on-error",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
    );
    unlockGeneratedDefaultVaultMock.mockRejectedValueOnce(
      new Error("Failed to unlock with passkey"),
    );
    unlockWithMethodMock.mockRejectedValueOnce(
      new Error("Invalid passphrase"),
    );

    render(
      <VaultFlow
        user={errorUser}
        onSuccess={vi.fn()}
        onSignOut={vi.fn()}
      />,
    );

    expect(
      await screen.findByText(
        "We could not unlock your Vault. Please confirm your details and try again.",
      ),
    ).toBeTruthy();
    expect(screen.getByLabelText("Vault password")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unlock with Passkey" })).toBeNull();

    const escapeGroup = screen.getByTestId("vault-unlock-escape-group");
    const passkeyLink = screen.getByTestId("vault-use-passkey-escape");
    expect(escapeGroup.contains(passkeyLink)).toBe(true);
    expect(passkeyLink.textContent).toBe("Passkey");
    expect(screen.getByTestId("vault-use-recovery-key-escape")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();

    // Entering a wrong password keeps the exact same uniform escape row.
    fireEvent.change(screen.getByLabelText("Vault password"), {
      target: { value: "wrong-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(unlockWithMethodMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Unlock with Passkey" })).toBeNull();
    expect(screen.getByTestId("vault-use-passkey-escape")).toBeTruthy();
  });

  it("does not self-cancel a passkey retry when pointerUp is followed by click", async () => {
    const tapUser = {
      uid: "user-passkey-pointerup-click-dedupe",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("passphrase", [passphraseWrapper, passkeyWrapper]),
    );
    unlockGeneratedDefaultVaultMock.mockImplementationOnce(
      () => new Promise(() => {}),
    );

    render(<VaultFlow user={tapUser} onSuccess={vi.fn()} />);

    const passkeyLink = await screen.findByTestId("vault-use-passkey-escape");
    fireEvent.pointerUp(passkeyLink);
    fireEvent.click(passkeyLink);

    await waitFor(() =>
      expect(unlockGeneratedDefaultVaultMock).toHaveBeenCalledTimes(1),
    );
    expect(cancelAuthenticationMock).not.toHaveBeenCalled();
  });

  it("hides Passkey on wrong password when the browser lacks platform authenticator support", async () => {
    const unsupportedUser = {
      uid: "user-web-prf-unsupported-on-error",
    } as Parameters<typeof VaultFlow>[0]["user"];
    checkPrfSupportMock.mockResolvedValue(false);
    checkVaultMock.mockResolvedValue(true);
    getVaultStateMock.mockResolvedValue(
      vaultState("generated_default_web_prf", [passphraseWrapper, passkeyWrapper]),
    );
    unlockWithMethodMock.mockRejectedValueOnce(new Error("Invalid passphrase"));

    render(<VaultFlow user={unsupportedUser} onSuccess={vi.fn()} />);

    const field = await screen.findByLabelText("Vault password");
    fireEvent.change(field, { target: { value: "wrong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));

    await waitFor(() => expect(unlockWithMethodMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Unlock with Passkey" })).toBeNull();
    expect(screen.queryByTestId("vault-use-passkey-escape")).toBeNull();
  });
});
