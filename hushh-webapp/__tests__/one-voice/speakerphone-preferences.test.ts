import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capacitorHarness = vi.hoisted(() => ({
  native: false,
  platform: "web" as "web" | "ios" | "android",
  plugin: {
    startLiveAudioSession: vi.fn(),
    stopLiveAudioSession: vi.fn(),
    addListener: vi.fn(),
  },
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => capacitorHarness.native,
    getPlatform: () => capacitorHarness.platform,
  },
  WebPlugin: class WebPlugin {},
  registerPlugin: () => capacitorHarness.plugin,
}));

import {
  defaultSpeakerphoneSafePreference,
  forgetSpeakerphoneSafePreference,
  readSpeakerphoneSafePreference,
  speakerphoneSafePreferenceKey,
  supportsNativeVoiceChatHardwareAec,
  writeSpeakerphoneSafePreference,
} from "@/lib/one-voice/speakerphone-preferences";
import { OneVoiceLiveAudioSessionBridge } from "@/lib/capacitor/one-voice-invocation";
import { decideHalfDuplex } from "@/lib/one-voice/audio/half-duplex";

describe("speakerphone-preferences native iOS full-duplex policy", () => {
  beforeEach(() => {
    capacitorHarness.native = false;
    capacitorHarness.platform = "web";
    window.localStorage.clear();
    forgetSpeakerphoneSafePreference("user-ios");
    vi.clearAllMocks();
  });

  afterEach(() => {
    forgetSpeakerphoneSafePreference("user-ios");
    window.localStorage.clear();
  });

  it("defaults to full-duplex on native iOS where AVAudioSession .voiceChat hardware AEC is supported", () => {
    capacitorHarness.native = true;
    capacitorHarness.platform = "ios";

    expect(supportsNativeVoiceChatHardwareAec()).toBe(true);
    expect(defaultSpeakerphoneSafePreference()).toBe(false);
    expect(readSpeakerphoneSafePreference("user-ios")).toBe(false);
  });

  it("keeps safe half-duplex default on non-native iOS Safari without native .voiceChat lease", () => {
    capacitorHarness.native = false;
    capacitorHarness.platform = "ios";

    expect(supportsNativeVoiceChatHardwareAec()).toBe(false);
    expect(defaultSpeakerphoneSafePreference()).toBe(true);
    expect(readSpeakerphoneSafePreference("user-ios")).toBe(true);
  });

  it.each([
    ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile Safari", 5, true],
    ["MacIntel", "Mozilla/5.0 (Macintosh) Safari", 5, true],
    ["MacIntel", "Mozilla/5.0 (Macintosh) Safari", 0, false],
  ] as const)("uses the browser default for %s (%s) with %i touch points", (platform, userAgent, maxTouchPoints, safe) => {
    vi.stubGlobal("navigator", { platform, userAgent, maxTouchPoints });
    try {
      expect(OneVoiceLiveAudioSessionBridge.isSupported()).toBe(false);
      expect(readSpeakerphoneSafePreference("user-ios")).toBe(safe);
      writeSpeakerphoneSafePreference("user-ios", !safe);
      expect(readSpeakerphoneSafePreference("user-ios")).toBe(!safe);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves explicit user speakerphone-safe override on native iOS", () => {
    capacitorHarness.native = true;
    capacitorHarness.platform = "ios";

    writeSpeakerphoneSafePreference("user-ios", true);
    expect(readSpeakerphoneSafePreference("user-ios")).toBe(true);
    expect(
      window.localStorage.getItem(speakerphoneSafePreferenceKey("user-ios")),
    ).toBe("1");

    // Explicit opt-out also persists cleanly.
    writeSpeakerphoneSafePreference("user-ios", false);
    expect(readSpeakerphoneSafePreference("user-ios")).toBe(false);
    expect(
      window.localStorage.getItem(speakerphoneSafePreferenceKey("user-ios")),
    ).toBe("0");
  });

  it("falls back to safe half-duplex on iOS when native hardware AEC support is overridden to false", () => {
    capacitorHarness.native = true;
    capacitorHarness.platform = "ios";

    expect(
      readSpeakerphoneSafePreference("user-ios", {
        nativeHardwareAecSupported: false,
      }),
    ).toBe(true);
  });

  it("defaults to full-duplex on web and Android", () => {
    capacitorHarness.native = false;
    capacitorHarness.platform = "web";
    expect(readSpeakerphoneSafePreference("user-ios")).toBe(false);

    capacitorHarness.native = true;
    capacitorHarness.platform = "android";
    expect(supportsNativeVoiceChatHardwareAec()).toBe(false);
    expect(readSpeakerphoneSafePreference("user-ios")).toBe(false);
  });
});

describe("OneVoiceLiveAudioSessionBridge contract", () => {
  beforeEach(() => {
    capacitorHarness.native = false;
    capacitorHarness.platform = "web";
    vi.clearAllMocks();
  });

  it("no-ops cleanly on web and Android without calling the native plugin", async () => {
    for (const env of [
      { native: false, platform: "web" as const },
      { native: false, platform: "ios" as const },
      { native: true, platform: "android" as const },
    ]) {
      capacitorHarness.native = env.native;
      capacitorHarness.platform = env.platform;

      expect(OneVoiceLiveAudioSessionBridge.isSupported()).toBe(false);
      await expect(
        OneVoiceLiveAudioSessionBridge.start({ sessionId: "live-1" }),
      ).resolves.toEqual({
        active: false,
        supported: false,
        hardwareAec: false,
        mode: "unsupported",
        route: "default",
      });
      await expect(
        OneVoiceLiveAudioSessionBridge.stop({ sessionId: "live-1" }),
      ).resolves.toEqual({ released: false });
      const handle = await OneVoiceLiveAudioSessionBridge.addStateListener(
        vi.fn(),
      );
      await expect(handle.remove()).resolves.toBeUndefined();
    }

    expect(capacitorHarness.plugin.startLiveAudioSession).not.toHaveBeenCalled();
    expect(capacitorHarness.plugin.stopLiveAudioSession).not.toHaveBeenCalled();
    expect(capacitorHarness.plugin.addListener).not.toHaveBeenCalled();
  });

  it.each([
    { supported: undefined },
    { supported: false },
    { mode: undefined },
    { mode: "voice_communication" },
    { sessionId: "another-owner" },
  ])("keeps ownership evidence but denies AEC for an inconsistent receipt %j", async (change) => {
    capacitorHarness.native = true;
    capacitorHarness.platform = "ios";
    capacitorHarness.plugin.startLiveAudioSession.mockResolvedValueOnce({
      active: true,
      supported: true,
      hardwareAec: true,
      mode: "voice_chat",
      sessionId: "requested",
      ...change,
    });
    const result = await OneVoiceLiveAudioSessionBridge.start({ sessionId: "requested" });
    expect(result.active).toBe(true);
    expect(result.sessionId).toBe(change.sessionId ?? "requested");
    expect(result.supported).toBe(!("supported" in change));
    expect(result.hardwareAec).toBe(false);
  });

  it("starts and stops the native .voiceChat lease on native iOS and composes with decideHalfDuplex", async () => {
    capacitorHarness.native = true;
    capacitorHarness.platform = "ios";
    capacitorHarness.plugin.startLiveAudioSession.mockResolvedValue({
      active: true,
      supported: true,
      hardwareAec: true,
      sessionId: "live-ios-1",
      mode: "voice_chat",
      route: "speaker",
    });
    capacitorHarness.plugin.stopLiveAudioSession.mockResolvedValue({
      released: true,
    });
    const remove = vi.fn(async () => undefined);
    capacitorHarness.plugin.addListener.mockResolvedValue({ remove });

    expect(OneVoiceLiveAudioSessionBridge.isSupported()).toBe(true);
    const lease = await OneVoiceLiveAudioSessionBridge.start({
      sessionId: "live-ios-1",
      preferSpeaker: true,
    });
    expect(capacitorHarness.plugin.startLiveAudioSession).toHaveBeenCalledWith({
      sessionId: "live-ios-1",
      preferSpeaker: true,
    });
    expect(lease).toEqual({
      active: true,
      supported: true,
      hardwareAec: true,
      sessionId: "live-ios-1",
      mode: "voice_chat",
      route: "speaker",
    });
    expect(
      decideHalfDuplex({
        echoCancellation: null,
        forced: readSpeakerphoneSafePreference("user-ios"),
        nativeHardwareAec: lease.active && lease.hardwareAec,
      }),
    ).toBe(false);

    const listener = vi.fn();
    const sub = await OneVoiceLiveAudioSessionBridge.addStateListener(listener);
    expect(capacitorHarness.plugin.addListener).toHaveBeenCalledWith(
      "liveAudioSessionChanged",
      listener,
    );
    await sub.remove();
    expect(remove).toHaveBeenCalledOnce();

    await expect(
      OneVoiceLiveAudioSessionBridge.stop({ sessionId: "live-ios-1" }),
    ).resolves.toEqual({ released: true });
    expect(capacitorHarness.plugin.stopLiveAudioSession).toHaveBeenCalledWith({
      sessionId: "live-ios-1",
    });
  });

  it("fails closed to safe half-duplex when native iOS audio session activation rejects or is busy", async () => {
    capacitorHarness.native = true;
    capacitorHarness.platform = "ios";
    capacitorHarness.plugin.startLiveAudioSession.mockRejectedValue(
      new Error("AVAudioSession activation failed"),
    );

    const rejected = await OneVoiceLiveAudioSessionBridge.start({
      sessionId: "live-ios-err",
    });
    expect(rejected).toEqual({
      active: false,
      supported: true,
      hardwareAec: false,
      sessionId: "live-ios-err",
      mode: "unsupported",
      route: "default",
      reason: "lease_failed",
    });
    expect(
      decideHalfDuplex({
        echoCancellation: true,
        forced: false,
        nativeHardwareAec: rejected.active && rejected.hardwareAec,
      }),
    ).toBe(true);

    capacitorHarness.plugin.startLiveAudioSession.mockResolvedValue({
      active: false,
      supported: true,
      hardwareAec: false,
      sessionId: "live-ios-busy",
      mode: "unsupported",
      route: "default",
      reason: "audio_session_busy",
    });
    const busy = await OneVoiceLiveAudioSessionBridge.start({
      sessionId: "live-ios-busy",
    });
    expect(busy.reason).toBe("audio_session_busy");
    expect(
      decideHalfDuplex({
        echoCancellation: true,
        forced: false,
        nativeHardwareAec: busy.active && busy.hardwareAec,
      }),
    ).toBe(true);
  });
});
