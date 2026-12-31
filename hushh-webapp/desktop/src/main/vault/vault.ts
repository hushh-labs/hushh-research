// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import {
  createVaultWithPassphrase,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
} from "@/lib/vault/passphrase-key";
import { rewrapVaultKeyWithPassphrase } from "@/lib/vault/rewrap-vault-key";

import { LOCAL_VAULT_PASSWORD_MIN } from "../../../../lib/desktop/vault";
import type { LocalVaultState } from "../../../../lib/desktop/vault";
import { VaultStore } from "./store";
import type { OpenVault } from "./store";

interface Lock {
  encryptedVaultKey: string;
  salt: string;
  iv: string;
}
interface Locks {
  version: 1;
  /** Random. It names this vault when it is linked to an account later. */
  vaultId: string;
  password: Lock;
  recovery: Lock;
}

/** One's vault on this computer. Uses the same encryption as the vault in the web app. */
export class LocalVault {
  opened: OpenVault | null = null;
  private readonly store: VaultStore;

  constructor(file: string) {
    this.store = new VaultStore(file);
  }

  get state(): LocalVaultState {
    if (this.opened) return "unlocked";
    return this.store.readLocks() ? "locked" : "none";
  }

  async create(password: string) {
    if (this.state !== "none") throw new Error("VAULT_EXISTS");
    checkPassword(password);
    const made = await createVaultWithPassphrase(password);
    this.save({
      version: 1,
      vaultId: crypto.randomUUID(),
      password: made,
      recovery: {
        encryptedVaultKey: made.recoveryEncryptedVaultKey,
        salt: made.recoverySalt,
        iv: made.recoveryIv,
      },
    });
    this.opened = this.store.open(made.vaultKeyHex);
    return { recoveryKey: made.recoveryKey };
  }

  async unlock(password: string) {
    const { encryptedVaultKey, salt, iv } = this.locks().password;
    return this.open(await unlockVaultWithPassphrase(password, encryptedVaultKey, salt, iv));
  }

  async recover(recoveryKey: string, newPassword: string) {
    checkPassword(newPassword);
    const locks = this.locks();
    const { encryptedVaultKey, salt, iv } = locks.recovery;
    const typed = recoveryKey.trim().toUpperCase();
    const vaultKeyHex = await unlockVaultWithRecoveryKey(typed, encryptedVaultKey, salt, iv);
    if (!vaultKeyHex) return false;
    const password = await rewrapVaultKeyWithPassphrase({
      vaultKeyHex,
      wrappingSecret: newPassword,
    });
    this.save({ ...locks, password });
    return this.open(vaultKeyHex);
  }

  close() {
    this.opened = null;
    this.store.close();
  }

  private open(vaultKeyHex: string) {
    if (vaultKeyHex) this.opened = this.store.open(vaultKeyHex);
    return Boolean(vaultKeyHex);
  }

  private save({ version, vaultId, password, recovery }: Locks) {
    const only = ({ encryptedVaultKey, salt, iv }: Lock) => ({ encryptedVaultKey, salt, iv });
    this.store.writeLocks(
      JSON.stringify({ version, vaultId, password: only(password), recovery: only(recovery) }),
    );
  }

  private locks(): Locks {
    const locks = this.store.readLocks();
    if (!locks) throw new Error("VAULT_MISSING");
    return JSON.parse(locks);
  }
}

function checkPassword(password: string) {
  if (password.length < LOCAL_VAULT_PASSWORD_MIN) throw new Error("VAULT_PASSWORD_TOO_SHORT");
}
