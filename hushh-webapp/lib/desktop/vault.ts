// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** "none": no vault yet. The password and the key stay in the app's agent process. */
export type LocalVaultState = "none" | "locked" | "unlocked";

export const LOCAL_VAULT_PASSWORD_MIN = 8;

export interface LocalVaultBridge {
  status(): Promise<LocalVaultState>;
  /** Resolves with the recovery key, which is shown once and never stored readable. */
  create(password: string): Promise<{ recoveryKey: string }>;
  /** False when the password is wrong. */
  unlock(password: string): Promise<boolean>;
  /** Sets a new password. False when the recovery key is wrong. */
  recover(recoveryKey: string, newPassword: string): Promise<boolean>;
  lock(): Promise<void>;
  onState(listener: (state: LocalVaultState) => void): () => void;
}
