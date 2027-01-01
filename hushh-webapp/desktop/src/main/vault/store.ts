// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { decryptData, encryptData } from "@/lib/vault/encrypt";

/** Goes up when saved data changes shape, so an older One never writes into a newer vault. */
const FORMAT = 1;

export interface Entry {
  /** Unique in the whole vault. */
  id: string;
  kind: "chat" | "message" | "file" | "task" | "schedule" | "draft";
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

  open(key: string) {
    return new OpenVault(this.db, key);
  }
}

export class OpenVault {
  constructor(
    private readonly db: DatabaseSync,
    private readonly key: string,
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
