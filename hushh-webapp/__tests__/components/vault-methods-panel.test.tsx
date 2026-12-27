import { createElement } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useNativeVaultMethods } from "@/components/profile/use-native-vault-methods";

const modelMocks = vi.hoisted(() => ({
  owner: { userId: "vault-method-owner", generation: 1 }, epoch: 1,
  getVaultState: vi.fn(), invalidate: vi.fn(), select: vi.fn(), add: vi.fn(), remove: vi.fn(), password: vi.fn(),
  feedback: vi.fn(), dismiss: vi.fn(), info: vi.fn(), outcomes: [] as string[],
  privacy: undefined as { generation: number; shielded: boolean; appIsActive: boolean } | undefined,
  privacyListeners: new Set<() => void>(),
}));
vi.mock("@/lib/capacitor/session-privacy", () => ({
  nativePrivacyObservation: () => ({ state: modelMocks.privacy }),
  subscribeNativePrivacyObservation: (listener: () => void) => {
    modelMocks.privacyListeners.add(listener); return () => modelMocks.privacyListeners.delete(listener);
  },
}));
vi.mock("@/lib/auth/session-owner", () => ({ snapshotValidatedAuthSessionOwner: () => modelMocks.owner,
  isValidatedAuthSessionOwnerCurrent: (owner: unknown) => owner === modelMocks.owner }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => modelMocks.epoch }));
vi.mock("@/lib/services/vault-method-service", () => ({ VaultMethodService: {
  getCapabilityMatrix: async () => ({ passphrase: true, generatedWebPrf: true, generatedNativeBiometric: false,
    recommendedMethod: "generated_default_web_prf" }),
  switchMethod: modelMocks.add, removeMethod: modelMocks.remove, changePassphrase: modelMocks.password,
} }));
vi.mock("@/lib/services/vault-bootstrap-service", () => ({ VaultBootstrapService: {
  getDeviceBiometricWrapperId: async () => null,
} }));
vi.mock("@/lib/services/vault-service", () => ({ VaultService: {
  getVaultState: modelMocks.getVaultState, invalidateVaultStateCache: modelMocks.invalidate,
  setPrimaryVaultMethod: modelMocks.select,
  getWrapperByMethod: (state: { wrappers: VaultWrapper[] }, method: string) => state.wrappers.find(wrapper => wrapper.method === method),
  getPrimaryWrapper: (state: { wrappers: VaultWrapper[]; primaryMethod: string }) => state.wrappers.find(wrapper => wrapper.method === state.primaryMethod),
} }));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { info: modelMocks.info, dismiss: modelMocks.dismiss,
  promise: (operation: Promise<boolean>, labels: { isCurrent: () => boolean; success: string; error: string }) => {
    modelMocks.feedback(operation, labels);
    void operation.then(() => { if (labels.isCurrent()) modelMocks.outcomes.push("success"); },
      () => { if (labels.isCurrent()) modelMocks.outcomes.push("error"); });
    return "vault-method-feedback";
  },
} }));

import { VaultMethodsPanel } from "@/components/profile/vault-methods-panel";
import { useProfileVaultMethodsModel } from "@/components/profile/use-profile-vault-methods-model";
import type { VaultWrapper } from "@/lib/services/vault-service";

const passwordWrapper: VaultWrapper = { method: "passphrase", wrapperId: "default", encryptedVaultKey: "fixture", salt: "fixture", iv: "fixture" };
const passkeyWrapper: VaultWrapper = { ...passwordWrapper, method: "generated_default_web_prf", wrapperId: "fixture-passkey" };
const secondPasskeyWrapper: VaultWrapper = { ...passkeyWrapper, wrapperId: "fixture-second-passkey" };
const initialVault = { primaryMethod: "passphrase", primaryWrapperId: "default", wrappers: [passwordWrapper, passkeyWrapper, secondPasskeyWrapper] };
const modelPorts = { userId: "vault-method-owner", vaultKey: "fixture-memory-only-key", vaultOwnerToken: "fixture-memory-only-authority",
  hasVault: true, authLoading: false, canMutate: true, active: true, displayName: "Fixture", requestUnlock: vi.fn() };

describe("Vault methods privacy and mutation authority", () => {
  beforeEach(() => {
    for (const mock of [modelMocks.getVaultState, modelMocks.invalidate, modelMocks.select, modelMocks.add, modelMocks.remove,
      modelMocks.password, modelMocks.feedback, modelMocks.dismiss, modelMocks.info]) mock.mockReset();
    modelMocks.epoch = 1; modelMocks.outcomes = [];
    modelMocks.privacy = undefined; modelMocks.privacyListeners.clear();
    modelMocks.owner = { userId: "vault-method-owner", generation: 1 };
    modelMocks.getVaultState.mockResolvedValue(initialVault);
    modelMocks.select.mockResolvedValue(undefined);
    modelMocks.add.mockResolvedValue({ method: passkeyWrapper.method });
    modelMocks.remove.mockResolvedValue({ primaryMethod: "passphrase" });
  });
  it("navigates native method details and confirmation without projecting wrapper authority or mutating on entry", async () => {
    const view = renderHook(({ active }) => {
      const model = useProfileVaultMethodsModel({ ...modelPorts, active });
      return { model, native: useNativeVaultMethods(model, active, true) };
    }, { initialProps: { active: true } });
    await waitFor(() => expect(view.result.current.model.wrappers).toHaveLength(3));
    const choice = view.result.current.native.pages[0]!.sections[0]!.rows.find(row => row.label === "Device passkey 2")!;
    expect(choice).toBeDefined();
    expect(JSON.stringify(view.result.current.native.pages)).not.toContain("fixture-second-passkey");
    act(() => view.result.current.native.rows.get(choice.id)!());
    expect(view.result.current.native.pages.map(page => page.id)).toEqual(["vault", "vault-method"]);
    expect(modelMocks.select).not.toHaveBeenCalled(); expect(modelMocks.remove).not.toHaveBeenCalled();
    act(() => view.result.current.native.rows.get("vault-remove")!());
    expect(view.result.current.native.pages.map(page => page.id)).toEqual(["vault", "vault-remove"]);
    expect(modelMocks.remove).not.toHaveBeenCalled();
    act(() => view.result.current.native.back());
    const retiredChoice = view.result.current.native.rows.get(choice.id)!;
    view.rerender({ active: false });
    act(() => retiredChoice());
    view.rerender({ active: true });
    await waitFor(() => expect(view.result.current.model.loading).toBe(false));
    expect(view.result.current.native.pages.map(page => page.id)).toEqual(["vault"]);
    expect(modelMocks.remove).not.toHaveBeenCalled();
    view.unmount();
  });

  it("keeps credential identifiers private and viewing methods cannot mutate them", () => {
    const make = (id: string): VaultWrapper => ({ method: "generated_default_web_prf", wrapperId: id,
      encryptedVaultKey: "synthetic-ciphertext", salt: "synthetic-salt", iv: "synthetic-iv",
      passkeyCredentialId: `credential-${id}`, passkeyDeviceLabel: "Browser passkey", passkeyRpId: "example.test" });
    const first = make("private-wrapper-first");
    const second = make("private-wrapper-second");
    const select = vi.fn(); const remove = vi.fn();
    const props = { wrappers: [first, second], primaryMethod: first.method, primaryWrapperId: first.wrapperId!,
      mutable: true, busy: false, needsRefresh: false, onSelect: select, onRemove: remove,
      onChangePassphrase: vi.fn(), onRefresh: vi.fn() };
    const view = render(createElement(VaultMethodsPanel, props));
    fireEvent.click(screen.getByRole("button", { name: "Browser passkey 2" }));
    const details = screen.getByRole("dialog");
    expect(document.body.innerHTML).not.toContain("private-wrapper");
    expect(document.body.innerHTML).not.toContain("credential-");
    expect(select).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(details).getByRole("button", { name: "Remove passkey" }));
    expect(remove).toHaveBeenCalledExactlyOnceWith(second);
    view.rerender(createElement(VaultMethodsPanel, { ...props, mutable: false }));
    fireEvent.click(screen.getByRole("button", { name: "Browser passkey 2" }));
    expect(screen.getByRole("button", { name: "Remove passkey" })).toBeDisabled();
    expect(select).not.toHaveBeenCalled(); expect(remove).toHaveBeenCalledOnce();
    view.unmount();
  });

  it("scrubs cancelled password drafts and rejects cancelled removal and departed-visit callbacks", async () => {
    const view = renderHook(({ active }) => useProfileVaultMethodsModel({ ...modelPorts, active }), { initialProps: { active: true } });
    await waitFor(() => expect(view.result.current.owner).toBe(modelPorts.userId));
    act(() => view.result.current.openPassword());
    act(() => { view.result.current.editPassword("password", "synthetic secret"); view.result.current.editPassword("confirmation", "synthetic secret"); });
    const oldSave = view.result.current.savePassword;
    act(() => view.result.current.closePassword());
    expect(view.result.current.password).toBe(""); expect(view.result.current.confirmation).toBe("");
    act(() => view.result.current.openPassword());
    act(() => { view.result.current.editPassword("password", "different synthetic secret"); view.result.current.editPassword("confirmation", "different synthetic secret"); });
    await act(async () => oldSave());
    expect(modelMocks.password).not.toHaveBeenCalled();
    act(() => {
      modelMocks.privacy = { generation: 1, shielded: true, appIsActive: false };
      modelMocks.privacyListeners.forEach(listener => listener());
    });
    expect(view.result.current.password).toBe(""); expect(view.result.current.confirmation).toBe("");
    act(() => view.result.current.openPassword());
    expect(view.result.current.passphraseOpen).toBe(false);
    act(() => {
      modelMocks.privacy = { generation: 1, shielded: false, appIsActive: true };
      modelMocks.privacyListeners.forEach(listener => listener());
    });
    act(() => view.result.current.requestRemove(passkeyWrapper));
    const oldRemove = view.result.current.remove;
    act(() => view.result.current.cancelRemove());
    act(() => view.result.current.requestRemove(secondPasskeyWrapper));
    await act(async () => oldRemove());
    expect(modelMocks.remove).not.toHaveBeenCalled();
    act(() => view.result.current.cancelRemove());
    const oldSelect = view.result.current.select;
    view.rerender({ active: false }); view.rerender({ active: true });
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    await act(async () => oldSelect(passkeyWrapper));
    expect(modelMocks.select).not.toHaveBeenCalled();
    view.unmount();
  });

  it("exposes current-owner loading and refresh failure before the first successful read", async () => {
    let rejectRead!: (error: Error) => void;
    modelMocks.getVaultState.mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }));
    const view = renderHook(() => useProfileVaultMethodsModel(modelPorts));
    await waitFor(() => expect(modelMocks.getVaultState).toHaveBeenCalledOnce());
    expect(view.result.current.loading).toBe(true);
    await act(async () => rejectRead(new Error("synthetic read failure")));
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.needsRefresh).toBe(true);
    expect(view.result.current.wrappers).toEqual([]);
    await act(async () => view.result.current.select(passkeyWrapper));
    expect(modelMocks.select).not.toHaveBeenCalled();
    view.unmount();
  });

  it("withholds a stale default from both renderers until a failed refresh recovers", async () => {
    const view = renderHook(() => {
      const model = useProfileVaultMethodsModel(modelPorts);
      const native = useNativeVaultMethods(model, true, true, "web");
      const rows = native.pages[0]!.sections[0]!.rows;
      return { model, defaultLabel: rows.find(row => row.trailing === "Default")?.label };
    });
    await waitFor(() => expect(view.result.current.defaultLabel).toBe("Password"));
    modelMocks.getVaultState.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await view.result.current.model.refresh(); });
    const { model, defaultLabel } = view.result.current;
    expect(defaultLabel).toBeUndefined();
    expect(model.wrappers).toHaveLength(3);
    const panel = render(createElement(VaultMethodsPanel, {
      wrappers: model.wrappers, primaryMethod: model.primaryMethod, primaryWrapperId: model.primaryWrapperId,
      mutable: true, busy: model.busy, needsRefresh: model.needsRefresh, currentPlatform: "web",
      onSelect: model.select, onRemove: model.requestRemove, onChangePassphrase: model.openPassword,
      onRefresh: model.refresh,
    }));
    const picker = screen.getByRole("combobox", { name: "Default unlock" });
    expect(picker).toHaveTextContent("Refresh to confirm");
    expect(picker).toBeDisabled();
    await act(async () => { await model.select(passkeyWrapper); });
    expect(modelMocks.select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh methods" }));
    await waitFor(() => expect(view.result.current.defaultLabel).toBe("Password"));
    panel.unmount();
    view.unmount();
  });

  it("reconciles an uncertain write with a post-attempt fresh read without replaying the change", async () => {
    const view = renderHook(({ active }) => useProfileVaultMethodsModel({ ...modelPorts, active }), { initialProps: { active: true } });
    await waitFor(() => expect(view.result.current.owner).toBe(modelPorts.userId));
    let finishRead!: (value: typeof initialVault) => void;
    modelMocks.getVaultState.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    modelMocks.select.mockRejectedValueOnce(new Error("synthetic transport uncertainty"));
    await act(async () => view.result.current.select(passkeyWrapper));
    expect(view.result.current.needsRefresh).toBe(true);
    expect(view.result.current.notice).toContain("couldn't confirm");
    expect(modelMocks.invalidate).toHaveBeenCalledWith(modelPorts.userId);
    expect(modelMocks.getVaultState).toHaveBeenLastCalledWith(modelPorts.userId, { forceFresh: true });
    await act(async () => view.result.current.select(passkeyWrapper));
    expect(modelMocks.select).toHaveBeenCalledOnce();
    await act(async () => finishRead({ ...initialVault, primaryMethod: passkeyWrapper.method, primaryWrapperId: passkeyWrapper.wrapperId! }));
    expect(view.result.current.primaryMethod).toBe(passkeyWrapper.method);
    expect(view.result.current.needsRefresh).toBe(false);
    expect(modelMocks.select).toHaveBeenCalledOnce();
    view.rerender({ active: false });
    expect(view.result.current.notice).toBeNull();
    view.unmount();
  });

  it("keeps an acknowledged password change successful through its intentional vault lock and later failure", async () => {
    const view = renderHook(() => useProfileVaultMethodsModel(modelPorts));
    await waitFor(() => expect(view.result.current.owner).toBe(modelPorts.userId));
    act(() => view.result.current.openPassword());
    act(() => { view.result.current.editPassword("password", " synthetic secret "); view.result.current.editPassword("confirmation", " synthetic secret "); });
    modelMocks.password.mockImplementationOnce(async ({ onCommitted }: { onCommitted: (result: { primaryMethod: string }) => void }) => {
      onCommitted({ primaryMethod: "passphrase" }); modelMocks.epoch++;
      throw new Error("synthetic post-commit failure");
    });
    await act(async () => view.result.current.savePassword());
    expect(modelMocks.password).toHaveBeenCalledOnce();
    expect(modelMocks.password).toHaveBeenCalledWith(expect.objectContaining({ newPassphrase: " synthetic secret " }));
    expect(view.result.current.password).toBe(""); expect(view.result.current.confirmation).toBe("");
    expect(modelMocks.outcomes).toEqual(["success"]);
    view.unmount();
  });

  it("filters cross-platform methods into a collapsed Other devices drawer on iOS and uses MorphyCombobox", () => {
    const faceId: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_native_biometric",
      wrapperId: "ios-local-biometric",
    };
    const icloudPasskey: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_native_passkey_prf",
      wrapperId: "ios-icloud-passkey",
      passkeyDeviceLabel: "iOS passkey",
    };
    const androidPasskey: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_native_passkey_prf",
      wrapperId: "android-pixel-passkey",
      passkeyDeviceLabel: "Android passkey",
    };
    const webPasskey: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_web_prf",
      wrapperId: "chrome-web-passkey",
      passkeyDeviceLabel: "Chrome passkey on Android",
    };
    const select = vi.fn();
    const remove = vi.fn();
    const view = render(
      createElement(VaultMethodsPanel, {
        wrappers: [passwordWrapper, faceId, icloudPasskey, androidPasskey, webPasskey],
        primaryMethod: faceId.method,
        primaryWrapperId: faceId.wrapperId!,
        biometricLabel: "Face ID",
        localBiometricId: "ios-local-biometric",
        currentPlatform: "ios",
        mutable: true,
        busy: false,
        needsRefresh: false,
        onSelect: select,
        onRemove: remove,
        onChangePassphrase: vi.fn(),
        onRefresh: vi.fn(),
      }),
    );

    // Zero raw OS <select> elements; MorphyCombobox powers Default unlock.
    expect(view.container.querySelector("select")).toBeNull();
    const combobox = screen.getByRole("combobox", { name: "Default unlock" });
    fireEvent.click(combobox);
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByText("Face ID")).toBeInTheDocument();
    expect(within(listbox).getByText("iOS passkey")).toBeInTheDocument();
    expect(within(listbox).getByText("Password")).toBeInTheDocument();
    expect(within(listbox).queryByText("Android passkey")).toBeNull();
    expect(within(listbox).queryByText("Chrome passkey on Android")).toBeNull();

    // Other devices drawer is closed by default so cross-platform keys never clutter iOS.
    expect(screen.queryByTestId("vault-other-devices-list")).toBeNull();
    expect(screen.queryByRole("button", { name: /Android passkey/i })).toBeNull();

    // Expanding Other devices shows Android/Web keys as view/remove-only (no Use as default).
    fireEvent.click(screen.getByRole("button", { name: /Other devices \(2\)/i }));
    const otherList = screen.getByTestId("vault-other-devices-list");
    expect(within(otherList).getByText("Android passkey")).toBeInTheDocument();
    expect(within(otherList).getByText("Chrome passkey on Android")).toBeInTheDocument();

    fireEvent.click(within(otherList).getByRole("button", { name: /Android passkey/i }));
    const detail = screen.getByRole("dialog");
    expect(within(detail).getByText("Enrolled on another device")).toBeInTheDocument();
    expect(within(detail).queryByRole("button", { name: "Use as default" })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "Remove passkey" }));
    expect(remove).toHaveBeenCalledExactlyOnceWith(androidPasskey);
    expect(select).not.toHaveBeenCalled();
    view.unmount();
  });

  it("isolates Apple/Web passkeys into Other devices on Android native", () => {
    const androidBio: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_native_biometric",
      wrapperId: "android-local-bio",
    };
    const iosPasskey: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_native_passkey_prf",
      wrapperId: "ios-passkey-wrapper",
      passkeyDeviceLabel: "iOS passkey",
    };
    const view = render(
      createElement(VaultMethodsPanel, {
        wrappers: [passwordWrapper, androidBio, iosPasskey],
        primaryMethod: androidBio.method,
        primaryWrapperId: androidBio.wrapperId!,
        biometricLabel: "Biometrics",
        localBiometricId: "android-local-bio",
        currentPlatform: "android",
        mutable: true,
        busy: false,
        needsRefresh: false,
        onSelect: vi.fn(),
        onRemove: vi.fn(),
        onChangePassphrase: vi.fn(),
        onRefresh: vi.fn(),
      }),
    );

    const combobox = screen.getByRole("combobox", { name: "Default unlock" });
    fireEvent.click(combobox);
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByText("Biometrics")).toBeInTheDocument();
    expect(within(listbox).queryByText("iOS passkey")).toBeNull();
    expect(screen.getByRole("button", { name: /Other devices \(1\)/i })).toBeInTheDocument();
    view.unmount();
  });

  it("partitions native SwiftUI vault methods so cross-platform keys cannot be set as default on iOS", async () => {
    const androidPasskey: VaultWrapper = {
      ...passwordWrapper,
      method: "generated_default_native_passkey_prf",
      wrapperId: "android-native-wrapper",
      passkeyDeviceLabel: "Android passkey",
    };
    modelMocks.getVaultState.mockResolvedValue({
      primaryMethod: "passphrase",
      primaryWrapperId: "default",
      wrappers: [passwordWrapper, androidPasskey],
    });
    const view = renderHook(() => {
      const model = useProfileVaultMethodsModel(modelPorts);
      return { model, native: useNativeVaultMethods(model, true, true, "ios") };
    });
    await waitFor(() => expect(view.result.current.model.wrappers).toHaveLength(2));
    const [primarySection, otherSection] = view.result.current.native.pages[0]!.sections;
    expect(primarySection!.rows.some((row) => row.label === "Android passkey")).toBe(false);
    expect(otherSection?.id).toBe("vault-other-devices");
    const androidRow = otherSection!.rows.find((row) => row.label === "Android passkey")!;
    expect(androidRow).toBeDefined();
    act(() => view.result.current.native.rows.get(androidRow.id)!());
    const detailRows = view.result.current.native.pages[1]!.sections[0]!.rows;
    expect(detailRows.some((row) => row.id === "vault-use-default")).toBe(false);
    expect(detailRows.some((row) => row.id === "vault-remove")).toBe(true);
    view.unmount();
  });
});
