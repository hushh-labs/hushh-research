import { Capacitor } from "@capacitor/core";
import type { VaultWrapper } from "@/lib/services/vault-service";

export type VaultMethodPlatform = "ios" | "android" | "web";

export type VaultMethodBrand =
  | "password"
  | "faceid"
  | "apple"
  | "android"
  | "browser"
  | "biometrics";

export interface PresentedVaultMethod {
  wrapper: VaultWrapper;
  id: string;
  label: string;
  brand: VaultMethodBrand;
  usableOnCurrentDevice: boolean;
  deviceHint?: string;
}

const ANDROID_LABEL_RE = /\bandroid\b/i;
const APPLE_LABEL_RE = /\b(ios|iphone|ipad|icloud|apple|mac|macos|safari|face id|touch id)\b/i;

export function resolveCurrentVaultPlatform(): VaultMethodPlatform {
  try {
    if (Capacitor.isNativePlatform()) {
      const platform = Capacitor.getPlatform();
      if (platform === "ios") return "ios";
      if (platform === "android") return "android";
    }
  } catch {
    // Fall back safely to web in non-Capacitor test/SSR contexts.
  }
  return "web";
}

export function vaultMethodLabel(
  wrapper: VaultWrapper,
  biometricLabel?: string,
  localBiometricId?: string | null,
) {
  if (wrapper.method === "passphrase") return "Password";
  if (wrapper.method === "generated_default_native_biometric") {
    return (wrapper.wrapperId ?? "default") === localBiometricId
      ? biometricLabel || "Biometrics"
      : "Device biometrics";
  }
  return (
    wrapper.passkeyDeviceLabel ||
    (wrapper.passkeyProvider === "webauthn_prf" ? "Browser passkey" : "Device passkey")
  );
}

export function classifyVaultMethod(
  wrapper: VaultWrapper,
  biometricLabel?: string,
  localBiometricId?: string | null,
  currentPlatform: VaultMethodPlatform = resolveCurrentVaultPlatform(),
): Pick<PresentedVaultMethod, "brand" | "usableOnCurrentDevice" | "deviceHint"> {
  if (wrapper.method === "passphrase") {
    return { brand: "password", usableOnCurrentDevice: true };
  }

  const rawLabel = wrapper.passkeyDeviceLabel || "";

  if (wrapper.method === "generated_default_native_biometric") {
    const isLocalBiometric =
      currentPlatform !== "web" &&
      Boolean(localBiometricId) &&
      (wrapper.wrapperId ?? "default") === localBiometricId;

    if (isLocalBiometric) {
      if (currentPlatform === "ios") {
        const isFaceId = /\bface\b/i.test(biometricLabel || "");
        return { brand: isFaceId ? "faceid" : "apple", usableOnCurrentDevice: true };
      }
      return { brand: "android", usableOnCurrentDevice: true };
    }

    const inferredBrand: VaultMethodBrand = ANDROID_LABEL_RE.test(rawLabel)
      ? "android"
      : APPLE_LABEL_RE.test(rawLabel)
        ? "apple"
        : "biometrics";

    return {
      brand: inferredBrand,
      usableOnCurrentDevice: false,
      deviceHint: "Biometrics enrolled on another device",
    };
  }

  const isAndroidLabel = ANDROID_LABEL_RE.test(rawLabel);
  const isAppleLabel = APPLE_LABEL_RE.test(rawLabel);

  if (wrapper.method === "generated_default_native_passkey_prf") {
    if (isAndroidLabel) {
      return {
        brand: "android",
        usableOnCurrentDevice: currentPlatform === "android",
        deviceHint: currentPlatform === "ios" ? "Not available on iPhone" : "Android device only",
      };
    }
    if (isAppleLabel) {
      return {
        brand: "apple",
        usableOnCurrentDevice: currentPlatform === "ios",
        deviceHint: currentPlatform === "android" ? "Not available on Android" : "Apple device only",
      };
    }
    return {
      brand:
        currentPlatform === "ios"
          ? "apple"
          : currentPlatform === "android"
            ? "android"
            : "biometrics",
      usableOnCurrentDevice: currentPlatform !== "web",
      deviceHint: currentPlatform === "web" ? "Mobile device only" : undefined,
    };
  }

  // generated_default_web_prf (browser passkey — unsupported inside native iOS/Android WebView)
  const webBrand: VaultMethodBrand = isAndroidLabel
    ? "android"
    : isAppleLabel
      ? "apple"
      : "browser";

  if (currentPlatform !== "web") {
    return {
      brand: webBrand,
      usableOnCurrentDevice: false,
      deviceHint: "Web browser only",
    };
  }

  return {
    brand: webBrand,
    usableOnCurrentDevice: true,
  };
}

/** Opaque presentation handles, never credential or wrapper identifiers. Both
 * renderers use the same labels, platform classification, and duplicate-name treatment. */
export function presentVaultMethods(
  wrappers: readonly VaultWrapper[],
  biometricLabel?: string,
  localBiometricId?: string | null,
  currentPlatform: VaultMethodPlatform = resolveCurrentVaultPlatform(),
): PresentedVaultMethod[] {
  const labels = wrappers.map((wrapper) =>
    vaultMethodLabel(wrapper, biometricLabel, localBiometricId),
  );
  const occurrences = new Map<string, number>();
  return wrappers.map((wrapper, index) => {
    const label = labels[index] ?? vaultMethodLabel(wrapper, biometricLabel, localBiometricId);
    const ordinal = (occurrences.get(label) ?? 0) + 1;
    occurrences.set(label, ordinal);
    const classification = classifyVaultMethod(
      wrapper,
      biometricLabel,
      localBiometricId,
      currentPlatform,
    );
    return {
      wrapper,
      id: crypto.randomUUID(),
      label: labels.filter((candidate) => candidate === label).length > 1 ? `${label} ${ordinal}` : label,
      ...classification,
    };
  });
}

export function partitionVaultMethodsForDevice(
  wrappers: readonly VaultWrapper[],
  biometricLabel?: string,
  localBiometricId?: string | null,
  currentPlatform: VaultMethodPlatform = resolveCurrentVaultPlatform(),
): {
  all: PresentedVaultMethod[];
  thisDevice: PresentedVaultMethod[];
  otherDevices: PresentedVaultMethod[];
} {
  const all = presentVaultMethods(wrappers, biometricLabel, localBiometricId, currentPlatform);
  return {
    all,
    thisDevice: all.filter((item) => item.usableOnCurrentDevice),
    otherDevices: all.filter((item) => !item.usableOnCurrentDevice),
  };
}
