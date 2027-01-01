// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export type SupportedKeyringBackend =
  | "macos_keychain"
  | "windows_dpapi"
  | "linux_libsecret";

export type KeyringRefusalCode =
  | "KEYRING_PLAINTEXT_REFUSED"
  | "KEYRING_LOCKED"
  | "KEYRING_UNAVAILABLE";

export interface KeyringPolicyVerdict {
  allowed: boolean;
  backend: string;
  code: "KEYRING_SECURE" | KeyringRefusalCode;
  ephemeralSessionAllowed: boolean;
  reason: string;
}

const SECURE_BACKENDS = new Set<string>([
  "macos_keychain",
  "windows_dpapi",
  "linux_libsecret",
]);

const PLAINTEXT_BACKENDS = new Set<string>(["basic_text", "plaintext", "file_plain"]);

export function evaluateKeyringBackend(rawBackend: string | null | undefined): KeyringPolicyVerdict {
  const normalized = String(rawBackend ?? "").trim().toLowerCase();
  if (SECURE_BACKENDS.has(normalized)) {
    return {
      allowed: true,
      backend: normalized,
      code: "KEYRING_SECURE",
      ephemeralSessionAllowed: true,
      reason: "OS-backed encrypted credential store is active.",
    };
  }
  if (PLAINTEXT_BACKENDS.has(normalized)) {
    return {
      allowed: false,
      backend: normalized,
      code: "KEYRING_PLAINTEXT_REFUSED",
      ephemeralSessionAllowed: true,
      reason:
        "Refusing plaintext keyring storage (basic_text). Configure Secret Service (GNOME Keyring or KWallet) or explicitly choose ephemeral session-only mode.",
    };
  }
  if (normalized === "locked") {
    return {
      allowed: false,
      backend: normalized,
      code: "KEYRING_LOCKED",
      ephemeralSessionAllowed: true,
      reason:
        "OS keyring is locked. Unlock your system keyring before storing persistent device credentials.",
    };
  }
  return {
    allowed: false,
    backend: normalized || "unknown",
    code: "KEYRING_UNAVAILABLE",
    ephemeralSessionAllowed: true,
    reason:
      "No verified OS-encrypted keyring backend was detected. Persistent credential writes are disabled.",
  };
}
