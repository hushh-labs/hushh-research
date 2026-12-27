import { Capacitor } from "@capacitor/core";

/**
 * Owner-local audio policy.
 *
 * Native iOS supports the dedicated AVAudioSession `.voiceChat` hardware AEC
 * lease, so it defaults to full-duplex (`false`). Non-native iOS browsers
 * (Mobile Safari without a native `.voiceChat` lease) still default to safe
 * half-duplex (`true`). Explicit user choices always remain authoritative.
 */
const SPEAKERPHONE_SAFE_KEY_PREFIX = "one_voice_preferences_v1:";
const SPEAKERPHONE_SAFE_KEY_SUFFIX = ":speakerphone_safe";

const speakerphoneRuntimeByUser = new Map<string, boolean>();
const speakerphoneListenersByUser = new Map<
  string,
  Set<(value: boolean) => void>
>();

export type SpeakerphonePreferenceOptions = {
  /** Override native iOS `.voiceChat` hardware AEC availability (e.g. when a lease fails). */
  nativeHardwareAecSupported?: boolean;
};

export function supportsNativeVoiceChatHardwareAec(): boolean {
  return (
    typeof Capacitor.isNativePlatform === "function" &&
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === "ios"
  );
}

export function defaultSpeakerphoneSafePreference(
  options?: SpeakerphonePreferenceOptions,
): boolean {
  const platform = Capacitor.getPlatform();
  // Safari reports "web", including desktop-mode Safari on a touch iPad.
  if (platform === "web" && typeof navigator !== "undefined") {
    return /\b(iPhone|iPad|iPod)\b/i.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }
  if (platform !== "ios") return false;
  const nativeAecSupported =
    options?.nativeHardwareAecSupported ?? supportsNativeVoiceChatHardwareAec();
  return !nativeAecSupported;
}

export function speakerphoneSafePreferenceKey(userId: string): string {
  return `${SPEAKERPHONE_SAFE_KEY_PREFIX}${userId}${SPEAKERPHONE_SAFE_KEY_SUFFIX}`;
}

/** True when Live should stay half-duplex on this device by explicit choice or platform fallback. */
export function readSpeakerphoneSafePreference(
  userId: string | null | undefined,
  options?: SpeakerphonePreferenceOptions,
): boolean {
  if (!userId) return false;
  const runtime = speakerphoneRuntimeByUser.get(userId);
  if (typeof runtime === "boolean") return runtime;
  const fallback = defaultSpeakerphoneSafePreference(options);
  if (typeof window === "undefined") return fallback;
  try {
    const stored = window.localStorage.getItem(speakerphoneSafePreferenceKey(userId));
    return stored === "1" || (stored !== "0" && fallback);
  } catch {
    return fallback;
  }
}

export function writeSpeakerphoneSafePreference(
  userId: string | null | undefined,
  enabled: boolean,
): boolean {
  if (!userId) return false;
  speakerphoneRuntimeByUser.set(userId, enabled);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        speakerphoneSafePreferenceKey(userId),
        enabled ? "1" : "0",
      );
    } catch {
      // The in-memory value stays authoritative for this session.
    }
  }
  for (const listener of speakerphoneListenersByUser.get(userId) ?? []) {
    listener(enabled);
  }
  return enabled;
}

export function subscribeSpeakerphoneSafePreference(
  userId: string,
  listener: (enabled: boolean) => void,
): () => void {
  const listeners =
    speakerphoneListenersByUser.get(userId) ??
    new Set<(value: boolean) => void>();
  listeners.add(listener);
  speakerphoneListenersByUser.set(userId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) speakerphoneListenersByUser.delete(userId);
  };
}

/** Best-effort account-deletion cleanup for restricted browser storage. */
export function forgetSpeakerphoneSafePreference(
  userId: string | null | undefined,
): void {
  if (!userId) return;
  speakerphoneRuntimeByUser.delete(userId);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(speakerphoneSafePreferenceKey(userId));
    } catch {
      // Nothing further to do -- the runtime value is already cleared.
    }
  }
  const fallback = defaultSpeakerphoneSafePreference();
  for (const listener of speakerphoneListenersByUser.get(userId) ?? []) {
    listener(fallback);
  }
}

