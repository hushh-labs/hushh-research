import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useNativeProfilePreferences } from "@/components/profile/use-native-profile-preferences";
import { SettingsService } from "@/lib/services/settings-service";

const state = vi.hoisted(() => ({ write: vi.fn(), retry: vi.fn(), open: vi.fn(), error: vi.fn(), promise: vi.fn() }));
vi.mock("@capacitor/preferences", () => ({ Preferences: { remove: vi.fn(), set: vi.fn() } }));
vi.mock("@/lib/capacitor/app-haptics", () => ({
  usesNativeHapticPreference: () => true, writeAppHapticPreference: state.write,
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: state }));
vi.mock("@/components/theme-toggle", () => ({ useStableThemeSelection: () => ({ activeTheme: "system" }) }));
vi.mock("@/components/app-ui/native-accent-choice", () => ({ readAccentPalette: () => null }));
vi.mock("@/lib/theme/accent", () => ({ useAccent: () => "blue" }));
vi.mock("@/components/consent/notification-provider", () => ({ useConsentNotificationState: () => ({ retryPushRegistration: state.retry }) }));
vi.mock("@/lib/services/notification-settings-service", () => ({ NotificationSettingsService: { open: state.open } }));
vi.mock("@capacitor-firebase/messaging", () => ({
  FirebaseMessaging: { checkPermissions: async () => ({ receive: "denied" }) },
}));
vi.mock("@/lib/capacitor/native-drawers", () => ({}));
vi.mock("@/components/profile/communication-preferences-section", () => ({ useCommunicationPreferencesEditor: () => ({}) }));
vi.mock("@/components/profile/native-writing-style-editor", () => ({}));
vi.mock("@/components/profile/experimental-native-interface", () => ({ useExperimentalNativeInterface: () => ({ available: false }) }));

it("reflects rapid haptic changes, stays interactive and reports only current failures", async () => {
  await SettingsService.resetSettings();
  const view = renderHook(() => useNativeProfilePreferences({
    enabled: true, retainDraft: false, userId: null, vaultKey: null, vaultOwnerToken: null,
    onGemini: vi.fn(), onVoice: vi.fn(), onCoreFiles: vi.fn(),
  }));
  const row = () => view.result.current.page.sections.flatMap(group => group.rows)
    .find(item => item.id === "preferences-haptics")!;
  const tap = (id: string) => view.result.current.rows.get(id)!({
    action: "row", rowId: id, family: "profile", documentId: "test", ownerEpoch: "sample",
    ownerGeneration: 1, revision: 1, updateSequence: 1, privacyGeneration: 1, sequence: 1, interactionGeneration: 1,
  });
  let reject!: () => void;
  state.write.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = () => fail(new Error("storage")); }));
  act(() => { expect(tap("haptics-off")).toBeUndefined(); });
  expect(row().enabled).toBe(true);
  expect(row().pending).toBeFalsy();
  expect(row().options?.find(option => option.selected)?.id).toBe("haptics-off");
  await act(async () => {
    expect(tap("haptics-on")).toBeUndefined();
    reject();
  });
  expect(row().options?.find(option => option.selected)?.id).toBe("haptics-on");
  await waitFor(() => expect(state.write.mock.calls.map(([value]) => value)).toEqual([true, false, true]));
  expect(state.promise).not.toHaveBeenCalled();
  expect(state.error).not.toHaveBeenCalled();
  state.write.mockRejectedValueOnce(new Error("storage"));
  act(() => { tap("haptics-off"); });
  await waitFor(() => expect(state.error).toHaveBeenCalledTimes(1));
  expect(row().options?.find(option => option.selected)?.id).toBe("haptics-on");
  expect(state.error).toHaveBeenCalledExactlyOnceWith("Couldn’t save app haptics.");
});

it.each(["rejected", "refused"])("does not retry registration when settings access is %s", async mode => {
  if (mode === "refused") state.open.mockResolvedValueOnce({ opened: false });
  else state.open.mockRejectedValueOnce(new Error("bridge unavailable"));
  const view = renderHook(() => useNativeProfilePreferences({
    enabled: true, retainDraft: false, userId: null, vaultKey: null, vaultOwnerToken: null,
    onGemini: vi.fn(), onVoice: vi.fn(), onCoreFiles: vi.fn(),
  }));
  await act(async () => {
    await view.result.current.rows.get("preferences-notifications")!({
      action: "row", rowId: "preferences-notifications", family: "profile", documentId: "test",
      ownerEpoch: "sample", ownerGeneration: 1, revision: 1, updateSequence: 1, privacyGeneration: 1,
      sequence: 1, interactionGeneration: 1,
    });
  });
  expect(state.retry).not.toHaveBeenCalled();
  expect(state.error).toHaveBeenCalledWith("Couldn’t open notification settings.");
});

it("links once to the core files and offers no writing form without a suggestion", () => {
  const onCoreFiles = vi.fn();
  const view = renderHook(() => useNativeProfilePreferences({
    enabled: true, retainDraft: false, userId: null, vaultKey: null, vaultOwnerToken: null,
    onGemini: vi.fn(), onVoice: vi.fn(), onCoreFiles,
  }));
  const sections = view.result.current.page.sections;
  expect(sections.map(section => section.title)).not.toContain("How One writes to you");
  const rows = sections.flatMap(section => section.rows).map(row => row.id);
  expect(rows.filter(id => id === "preferences-core-files")).toHaveLength(1);
  expect(rows).not.toContain("preferences-style");
  void view.result.current.rows.get("preferences-core-files")!({
    action: "row", rowId: "preferences-core-files", family: "profile", documentId: "test",
    ownerEpoch: "sample", ownerGeneration: 1, revision: 1, updateSequence: 1, privacyGeneration: 1,
    sequence: 1, interactionGeneration: 1,
  });
  expect(onCoreFiles).toHaveBeenCalledOnce();
});
