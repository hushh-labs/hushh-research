// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { renameSync, rmSync } from "node:fs";

import {
  createVaultWithPassphrase,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
} from "@/lib/vault/passphrase-key";
import { generateRecoveryKey } from "@/lib/vault/recovery-key";
import { rewrapVaultKeyWithPassphrase } from "@/lib/vault/rewrap-vault-key";

import { LOCAL_VAULT_PASSWORD_MIN } from "../../../../lib/desktop/vault";
import type { LocalVaultProof, LocalVaultState } from "../../../../lib/desktop/vault";
import { VaultStore } from "./store";
import type { OpenVault } from "./store";

const BACKUP = "backup";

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
  /** The person hasn't said yet that they saved the recovery key. */
  recoveryUnsaved?: boolean;
}

/** One's vault on this computer. Uses the same encryption as the vault in the web app. */
export class LocalVault {
  opened: OpenVault | null = null;
  private store: VaultStore;

  constructor(private readonly file: string) {
    this.store = new VaultStore(file);
  }

  get state(): LocalVaultState {
    if (this.store.tooNew) return "newer";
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
      recoveryUnsaved: true,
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
    const typed = asRecoveryKey(recoveryKey);
    const vaultKeyHex = await unlockVaultWithRecoveryKey(typed, encryptedVaultKey, salt, iv);
    if (!vaultKeyHex) return false;
    const password = await rewrapVaultKeyWithPassphrase({
      vaultKeyHex,
      wrappingSecret: newPassword,
    });
    this.save({ ...locks, password, recoveryUnsaved: false });
    return this.open(vaultKeyHex);
  }

  /** Saves a sealed copy, which opens with the same password and recovery key. */
  async backUp(file: string) {
    if (!this.opened) throw new Error("VAULT_LOCKED");
    this.store.copyTo(file);
    const at = new Date().toISOString();
    await this.opened.write([{ id: BACKUP, kind: "backup", value: at }]);
    return at;
  }

  async lastBackup() {
    if (!this.opened) throw new Error("VAULT_LOCKED");
    return this.opened.get<string>(BACKUP);
  }

  /** Puts a backup in the place of this vault, once the person has opened it. False when the proof is wrong. */
  async restore(backup: string, proof: LocalVaultProof) {
    if (this.opened) throw new Error("VAULT_UNLOCKED");
    const fresh = `${this.file}.restoring`;
    remove(fresh);
    const incoming = new LocalVault(fresh);
    let key = "";
    try {
      incoming.store.copyFrom(backup);
      const opened =
        "password" in proof
          ? await incoming.unlock(proof.password)
          : await incoming.recover(proof.recoveryKey, proof.newPassword);
      if (opened) key = incoming.opened!.key;
    } finally {
      incoming.close();
      if (!key) remove(fresh);
    }
    if (key) this.takePlace(fresh);
    return this.open(key);
  }

  get needsRecoveryKey() {
    return this.state !== "newer" && this.state !== "none" && this.locks().recoveryUnsaved === true;
  }

  /** The key is never stored, so one that was never saved can only be replaced. */
  async renewRecoveryKey(password: string) {
    const locks = this.locks();
    const { encryptedVaultKey, salt, iv } = locks.password;
    const vaultKeyHex = await unlockVaultWithPassphrase(password, encryptedVaultKey, salt, iv);
    if (!vaultKeyHex) return null;
    const recoveryKey = generateRecoveryKey();
    const recovery = await rewrapVaultKeyWithPassphrase({ vaultKeyHex, wrappingSecret: recoveryKey });
    this.save({ ...locks, recovery, recoveryUnsaved: true });
    return { recoveryKey };
  }

  confirmRecoveryKey() {
    this.save({ ...this.locks(), recoveryUnsaved: false });
  }

  close() {
    this.opened = null;
    this.store.close();
  }

  /** The vault that was here is set aside, never deleted. */
  private takePlace(fresh: string) {
    const kept = this.state !== "none";
    this.store.close();
    try {
      if (kept) renameSync(this.file, this.file.replace(/(\.db)?$/, `-before-${Date.now()}$1`));
      else remove(this.file);
      renameSync(fresh, this.file);
    } finally {
      this.store = new VaultStore(this.file);
    }
  }

  private open(vaultKeyHex: string) {
    if (vaultKeyHex) this.opened = this.store.open(vaultKeyHex);
    return Boolean(vaultKeyHex);
  }

  private save({ version, vaultId, password, recovery, recoveryUnsaved }: Locks) {
    const only = ({ encryptedVaultKey, salt, iv }: Lock) => ({ encryptedVaultKey, salt, iv });
    this.store.writeLocks(
      JSON.stringify({
        version,
        vaultId,
        password: only(password),
        recovery: only(recovery),
        ...(recoveryUnsaved && { recoveryUnsaved }),
      }),
    );
  }

  private locks(): Locks {
    if (this.store.tooNew) throw new Error("VAULT_NEWER");
    const locks = this.store.readLocks();
    if (!locks) throw new Error("VAULT_MISSING");
    return JSON.parse(locks);
  }
}

/** With the two files SQLite may keep beside it. */
const remove = (file: string) =>
  ["", "-wal", "-shm"].forEach((end) => rmSync(file + end, { force: true }));

/** People type it back with spaces, in small letters or without the dashes. */
function asRecoveryKey(typed: string) {
  const digits = typed.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/^HRK/, "");
  return `HRK-${(digits.match(/.{1,4}/g) ?? []).join("-")}`;
}

function checkPassword(password: string) {
  if (password.length < LOCAL_VAULT_PASSWORD_MIN) throw new Error("VAULT_PASSWORD_TOO_SHORT");
}
