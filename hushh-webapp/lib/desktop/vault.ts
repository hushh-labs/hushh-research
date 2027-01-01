// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** "none": no vault yet. "newer": a newer One made it, and this one can't open it. The password and the key stay in the app's agent process. */
export type LocalVaultState = "none" | "locked" | "unlocked" | "newer";

export const LOCAL_VAULT_PASSWORD_MIN = 8;

export interface LocalVaultBridge {
  status(): Promise<LocalVaultState>;
  /** Resolves with the recovery key, which is shown once and never stored readable. */
  create(password: string): Promise<{ recoveryKey: string }>;
  /** False when the password is wrong. */
  unlock(password: string): Promise<boolean>;
  /** Sets a new password. False when the recovery key is wrong. */
  recover(recoveryKey: string, newPassword: string): Promise<boolean>;
  /** True until the person has said that they saved the recovery key. */
  needsRecoveryKey(): Promise<boolean>;
  /** Makes a new recovery key, and the old one stops working. Null when the password is wrong. */
  renewRecoveryKey(password: string): Promise<{ recoveryKey: string } | null>;
  confirmRecoveryKey(): Promise<void>;
  lock(): Promise<void>;
  onState(listener: (state: LocalVaultState) => void): () => void;
}
