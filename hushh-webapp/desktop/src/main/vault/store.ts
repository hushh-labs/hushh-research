// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { decryptData, encryptData } from "@/lib/vault/encrypt";

/**
 * Goes up when saved data changes shape, so an older One never writes into a newer vault.
 * SQLite keeps the number of a file in user_version.
 */
const FORMAT = 1;

export interface Entry {
  /** Unique in the whole vault. */
  id: string;
  kind: "chat" | "message" | "picture" | "file" | "item" | "content" | "words" | "backup" | "task" | "schedule" | "feed" | "draft" | "setting";
  /** What it belongs to, such as the chat of a message. */
  parent?: string;
  value: unknown;
}
export type Change = Entry | { id: string; remove: true };

interface Row {
  id: string;
  kind: Entry["kind"];
  parent: string;
  iv: string;
  tag: string;
  data: string;
}

const SQLITE_FULL = 13;

/**
 * The vault on disk. SQLite sees ids, kinds and the order of things. Everything else is sealed with
 * One's own vault encryption, and each entry carries its own id inside, so entries can't be swapped.
 */
export class VaultStore {
  /** Made by a newer One. Nothing in it is read or changed. */
  readonly tooNew: boolean;
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    const { user_version: format } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    this.tooNew = format > FORMAT;
    if (this.tooNew) return;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS vault (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        locks TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entries (
        place INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        parent TEXT NOT NULL,
        iv TEXT NOT NULL,
        tag TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS entries_by_parent ON entries (kind, parent, place);
      PRAGMA user_version = ${FORMAT};
    `);
  }

  /** The vault key, wrapped by the password and by the recovery key. */
  readLocks(): string | null {
    const row = this.db.prepare("SELECT locks FROM vault").get() as { locks: string } | undefined;
    return row?.locks ?? null;
  }

  writeLocks(locks: string) {
    this.db.prepare("INSERT OR REPLACE INTO vault (id, locks) VALUES (1, ?)").run(locks);
  }

  close() {
    this.db.close();
  }

  /** Writes a whole copy, as sealed as this one. A file already there is replaced only by a good copy. */
  copyTo(file: string) {
    const part = `${file}.part`;
    rmSync(part, { force: true });
    try {
      this.db.prepare("VACUUM INTO ?").run(part);
      const copy = new DatabaseSync(part, { readOnly: true });
      try {
        check(copy);
      } finally {
        copy.close();
      }
      renameSync(part, file);
    } catch (error) {
      rmSync(part, { force: true });
      throw error;
    }
  }

  /** Takes over the rows of a backup and nothing else in that file. Only for a new, empty store. */
  copyFrom(file: string) {
    let from: DatabaseSync | undefined;
    try {
      from = new DatabaseSync(file, { readOnly: true });
      check(from);
      const { user_version: format } = from.prepare("PRAGMA user_version").get() as { user_version: number };
      if (format > FORMAT) throw new Error("BACKUP_NEWER");
      const { locks } = from.prepare("SELECT locks FROM vault").get() as { locks: string };
      this.db.exec(`BEGIN; PRAGMA user_version = ${format}`);
      this.writeLocks(locks);
      const add = this.db.prepare(
        "INSERT INTO entries (place, id, kind, parent, iv, tag, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const rows = from.prepare("SELECT place, id, kind, parent, iv, tag, data FROM entries").iterate();
      for (const { place, id, kind, parent, iv, tag, data } of rows)
        add.run(place, id, kind, parent, iv, tag, data);
      this.db.exec("COMMIT");
    } catch (error) {
      const { message, errcode } = error as Error & { errcode?: number };
      // A full disk is not the backup's fault.
      if (message === "BACKUP_NEWER" || errcode === SQLITE_FULL) throw error;
      throw new Error("BACKUP_INVALID");
    } finally {
      from?.close();
    }
  }

  open(key: string) {
    return new OpenVault(this.db, key);
  }
}

function check(db: DatabaseSync) {
  const { quick_check: found } = db.prepare("PRAGMA quick_check(1)").get() as { quick_check: string };
  if (found !== "ok") throw new Error("BACKUP_INVALID");
}

export class OpenVault {
  constructor(
    private readonly db: DatabaseSync,
    readonly key: string,
  ) {}

  async get<Value>(id: string): Promise<Value | null> {
    const [value] = await this.read<Value>("WHERE id = ?", id);
    return value ?? null;
  }

  /** Oldest first. Without a parent, all of that kind. */
  list<Value>(kind: Entry["kind"], parent?: string): Promise<Value[]> {
    return parent === undefined
      ? this.read<Value>("WHERE kind = ? ORDER BY place", kind)
      : this.read<Value>("WHERE kind = ? AND parent = ? ORDER BY place", kind, parent);
  }

  /** All of it or none of it, also when the app dies halfway. */
  async write(changes: Change[]) {
    const sealed = await Promise.all(
      changes.map(async (change) =>
        "remove" in change
          ? change
          : {
              ...change,
              box: await encryptData(
                JSON.stringify([change.id, change.kind, change.parent ?? "", change.value]),
                this.key,
              ),
            },
      ),
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const change of sealed) {
        if ("remove" in change) {
          this.db.prepare("DELETE FROM entries WHERE id = ?1 OR parent = ?1").run(change.id);
          continue;
        }
        const { id, kind, parent = "", box } = change;
        this.db
          .prepare(
            `INSERT INTO entries (id, kind, parent, iv, tag, data) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET iv = excluded.iv, tag = excluded.tag, data = excluded.data`,
          )
          .run(id, kind, parent, box.iv, box.tag, box.ciphertext);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async read<Value>(where: string, ...values: SQLInputValue[]): Promise<Value[]> {
    const rows = this.db
      .prepare(`SELECT id, kind, parent, iv, tag, data FROM entries ${where}`)
      .all(...values) as unknown as Row[];
    return Promise.all(rows.map((row) => this.unseal<Value>(row)));
  }

  private async unseal<Value>({ id, kind, parent, iv, tag, data }: Row): Promise<Value> {
    const text = await decryptData(
      { iv, tag, ciphertext: data, encoding: "base64", algorithm: "aes-256-gcm" },
      this.key,
    );
    const [sealedId, sealedKind, sealedParent, value] = JSON.parse(text);
    if (sealedId !== id || sealedKind !== kind || sealedParent !== parent)
      throw new Error("VAULT_ENTRY_MOVED");
    return value;
  }
}
