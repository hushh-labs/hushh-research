// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** "none": no vault yet. The password and the key stay in the app's agent process. */
export type LocalVaultState = "none" | "locked" | "unlocked";

export const LOCAL_VAULT_PASSWORD_MIN = 8;

/** What opens a backup: its password, or its recovery key with a new password. */
export type LocalVaultProof = { password: string } | { recoveryKey: string; newPassword: string };

export interface LocalVaultBridge {
  status(): Promise<LocalVaultState>;
  /** Resolves with the recovery key, which is shown once and never stored readable. */
  create(password: string): Promise<{ recoveryKey: string }>;
  /** False when the password is wrong. */
  unlock(password: string): Promise<boolean>;
  /** Sets a new password. False when the recovery key is wrong. */
  recover(recoveryKey: string, newPassword: string): Promise<boolean>;
  lock(): Promise<void>;
  /** Asks where to save a copy. Resolves with the time, or null when the person changed their mind. */
  backUp(): Promise<string | null>;
  lastBackup(): Promise<string | null>;
  /** Asks for a backup file. Resolves with its name, or null. */
  chooseBackup(): Promise<string | null>;
  /** Replaces this vault with the chosen backup. False when the password or key is wrong. */
  restore(proof: LocalVaultProof): Promise<boolean>;
  onState(listener: (state: LocalVaultState) => void): () => void;
}
