// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { safeStorage } from "electron";

import { evaluateKeyringBackend } from "../../../../lib/desktop/keyring-policy";
import type { Desktop } from "../desktop";

const BACKENDS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macos_keychain",
  win32: "windows_dpapi",
};

/** The key store of this computer, in the words of lib/desktop/keyring-policy.ts. */
export function keyringBackend() {
  if (process.platform !== "linux")
    return safeStorage.isEncryptionAvailable() ? BACKENDS[process.platform] : "unknown";
  const chosen = safeStorage.getSelectedStorageBackend();
  if (chosen === "basic_text" || chosen === "unknown") return chosen;
  return safeStorage.isEncryptionAvailable() ? "linux_libsecret" : "locked";
}

/** Whether a secret written with safeStorage is really encrypted on this computer. */
export const keepsSecrets = () => evaluateKeyringBackend(keyringBackend()).allowed;

export function addKeyring(desktop: Desktop) {
  desktop.answer("keyring:status", () => {
    const verdict = evaluateKeyringBackend(keyringBackend());
    return {
      backend: verdict.backend,
      secureAvailable: verdict.allowed,
      ephemeralSessionOnly: !verdict.allowed && verdict.ephemeralSessionAllowed,
    };
  });
}
