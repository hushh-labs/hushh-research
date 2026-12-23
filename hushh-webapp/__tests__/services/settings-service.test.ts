import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPreferences } = vi.hoisted(() => ({
  mockPreferences: {
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
  },
}));
const haptics = vi.hoisted(() => ({ native: false, read: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/capacitor/app-haptics", () => ({
  usesNativeHapticPreference: () => haptics.native,
  readAppHapticPreference: haptics.read,
  writeAppHapticPreference: haptics.write,
}));

vi.mock("@capacitor/preferences", () => ({
  Preferences: mockPreferences,
}));

vi.mock("react", () => ({
  useState: vi.fn((init: unknown) => [init, vi.fn()]),
  useEffect: vi.fn(),
}));

import {
  SettingsService,
  DEFAULT_SETTINGS,
  PRODUCTION_SETTINGS,
} from "@/lib/services/settings-service";

describe("SettingsService", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    haptics.native = false;
    haptics.read.mockResolvedValue(true);
    haptics.write.mockResolvedValue(undefined);
    mockPreferences.remove.mockResolvedValue(undefined);
    mockPreferences.set.mockResolvedValue(undefined);
    mockPreferences.get.mockResolvedValue({ value: null });
    await SettingsService.resetSettings();
  });

  describe("getSettings", () => {
    it("returns defaults when no saved settings exist", async () => {
      const settings = await SettingsService.getSettings();
      expect(settings).toEqual(DEFAULT_SETTINGS);
      expect(settings.queueWhileReplying).toBe(false);
      expect(PRODUCTION_SETTINGS.queueWhileReplying).toBe(false);
    });

    it.each([[true, true], [false, false], ["true", false]] as const)(
      "uses only a saved boolean to enable queuing (%s)",
      async (value, expected) => {
        mockPreferences.get.mockResolvedValue({ value: JSON.stringify({ queueWhileReplying: value }) });
        (SettingsService as any).cachedSettings = null;
        expect((await SettingsService.getSettings()).queueWhileReplying).toBe(expected);
      },
    );

    it("merges saved settings with defaults on fresh load", async () => {
      const partial = { theme: "dark" as const, showDebugInfo: false };
      mockPreferences.get.mockResolvedValue({ value: JSON.stringify(partial) });

      // Invalidate internal cache so getSettings reads from Preferences
      (SettingsService as any).cachedSettings = null;
      const settings = await SettingsService.getSettings();

      expect(settings.theme).toBe("dark");
      expect(settings.showDebugInfo).toBe(false);
      expect(settings.useRemoteSync).toBe(DEFAULT_SETTINGS.useRemoteSync);
    });

    it("returns defaults when storage read fails", async () => {
      mockPreferences.get.mockRejectedValue(new Error("Storage unavailable"));

      (SettingsService as any).cachedSettings = null;
      const settings = await SettingsService.getSettings();

      expect(settings).toEqual(DEFAULT_SETTINGS);
    });

    it("uses cache on subsequent reads", async () => {
      const settings1 = await SettingsService.getSettings();
      const settings2 = await SettingsService.getSettings();

      expect(settings1).toBe(settings2);
    });
  });

  describe("updateSettings", () => {
    it("keeps experimental native rendering off by default and retains the device choice across unrelated writes and reset", async () => {
      expect(DEFAULT_SETTINGS.experimentalNativeInterface).toBe(false);
      expect(PRODUCTION_SETTINGS.experimentalNativeInterface).toBe(false);
      expect(DEFAULT_SETTINGS.showAgentTrace).toBe(false);
      expect(PRODUCTION_SETTINGS.showAgentTrace).toBe(false);
      await SettingsService.updateSettings({ experimentalNativeInterface: true });
      await SettingsService.updateSettings({ theme: "dark" });
      expect(JSON.parse(mockPreferences.set.mock.calls.at(-1)![0].value)).toMatchObject({ experimentalNativeInterface: true, theme: "dark" });
      expect((await SettingsService.resetSettings()).experimentalNativeInterface).toBe(false);
    });
    it("uses native haptic authority on iOS and omits it from the legacy JSON store", async () => {
      haptics.native = true;
      haptics.read.mockResolvedValue(false);
      (SettingsService as any).cachedSettings = null;
      const settings = await SettingsService.getSettings();
      expect(settings.hapticFeedback).toBe(false);
      await SettingsService.updateSettings({ hapticFeedback: true, theme: "dark" });
      expect(haptics.write).toHaveBeenCalledExactlyOnceWith(true);
      const stored = JSON.parse(mockPreferences.set.mock.calls.at(-1)![0].value);
      expect(stored.hapticFeedback).toBeUndefined();
      expect(stored.theme).toBe("dark");
      expect((await SettingsService.getSettings()).hapticFeedback).toBe(true);
    });

    it("serializes simultaneous changes without losing an unrelated setting or replacing a newer preference", async () => {
      await Promise.all([
        SettingsService.updateSettings({ hapticFeedback: false }),
        SettingsService.updateSettings({ theme: "dark" }),
        SettingsService.updateSettings({ hapticFeedback: true }),
      ]);
      expect(await SettingsService.getSettings()).toMatchObject({ theme: "dark", hapticFeedback: true });
      expect(JSON.parse(mockPreferences.set.mock.calls.at(-1)![0].value)).toMatchObject({ theme: "dark", hapticFeedback: true });
    });
    it("never publishes an older save over a newer tap", async () => {
      const seen: boolean[] = [];
      const unsubscribe = SettingsService.subscribe(value => seen.push(value.hapticFeedback));
      try {
        const off = SettingsService.updateSettings({ hapticFeedback: false });
        expect(SettingsService.peekSettings()?.hapticFeedback).toBe(false);
        const on = SettingsService.updateSettings({ hapticFeedback: true });
        expect(SettingsService.peekSettings()?.hapticFeedback).toBe(true);
        await Promise.all([off, on]);
        expect(seen.slice(1)).not.toContain(false);
      } finally {
        unsubscribe();
      }
    });

    it("does not persist a failed preference through a later unrelated write", async () => {
      mockPreferences.set.mockRejectedValueOnce(new Error("write failed"));
      const first = SettingsService.updateSettings({ showAgentTrace: true });
      const second = SettingsService.updateSettings({ theme: "dark" });
      await expect(first).rejects.toThrow("write failed");
      expect(SettingsService.peekSettings()).toMatchObject({ showAgentTrace: false, theme: "dark" });
      await second;
      expect(JSON.parse(mockPreferences.set.mock.calls.at(-1)![0].value))
        .toMatchObject({ showAgentTrace: false, theme: "dark" });
    });

    it("persists partial updates merged with current settings", async () => {
      await SettingsService.updateSettings({ theme: "light" });

      expect(mockPreferences.set).toHaveBeenCalledWith(
        expect.objectContaining({
          value: expect.stringContaining('"theme":"light"'),
        })
      );
    });

    it("notifies subscribers on update", async () => {
      const listener = vi.fn();
      const unsubscribe = SettingsService.subscribe(listener);

      await SettingsService.updateSettings({ hapticFeedback: false });

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ hapticFeedback: false })
      );

      unsubscribe();
    });

    it("throws when save fails", async () => {
      mockPreferences.set.mockRejectedValueOnce(new Error("Write failed"));

      await expect(
        SettingsService.updateSettings({ theme: "dark" })
      ).rejects.toThrow("Write failed");
    });
  });

  describe("resetSettings", () => {
    it("clears storage and returns defaults", async () => {
      const settings = await SettingsService.resetSettings();

      expect(mockPreferences.remove).toHaveBeenCalled();
      expect(settings).toEqual(DEFAULT_SETTINGS);
    });

    it("notifies subscribers with defaults after reset", async () => {
      const listener = vi.fn();
      SettingsService.subscribe(listener);

      await SettingsService.resetSettings();

      expect(listener).toHaveBeenCalledWith(DEFAULT_SETTINGS);
    });
  });

  describe("convenience methods", () => {
    it("shouldUseLocalAgents returns true when useRemoteLLM is false", async () => {
      await SettingsService.updateSettings({ useRemoteLLM: false });
      expect(await SettingsService.shouldUseLocalAgents()).toBe(true);
    });

    it("shouldUseLocalAgents returns false when useRemoteLLM is true", async () => {
      await SettingsService.updateSettings({ useRemoteLLM: true });
      expect(await SettingsService.shouldUseLocalAgents()).toBe(false);
    });

    it("shouldSyncToCloud reflects useRemoteSync", async () => {
      expect(await SettingsService.shouldSyncToCloud()).toBe(false);
      await SettingsService.updateSettings({ useRemoteSync: true });
      expect(await SettingsService.shouldSyncToCloud()).toBe(true);
    });

    it("getLLMProvider returns local when remote is disabled", async () => {
      await SettingsService.updateSettings({ useRemoteLLM: false });
      expect(await SettingsService.getLLMProvider()).toBe("local");
    });

    it("getLLMProvider returns preferred provider when remote is enabled", async () => {
      await SettingsService.updateSettings({
        useRemoteLLM: true,
        preferredLLMProvider: "anthropic",
      });
      expect(await SettingsService.getLLMProvider()).toBe("anthropic");
    });
  });

  describe("PRODUCTION_SETTINGS", () => {
    it("has remote sync disabled", () => {
      expect(PRODUCTION_SETTINGS.useRemoteSync).toBe(false);
    });

    it("has remote LLM disabled", () => {
      expect(PRODUCTION_SETTINGS.useRemoteLLM).toBe(false);
    });

    it("has debug info disabled", () => {
      expect(PRODUCTION_SETTINGS.showDebugInfo).toBe(false);
    });
  });
});
