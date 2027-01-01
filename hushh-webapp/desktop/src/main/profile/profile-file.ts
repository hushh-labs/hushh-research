// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const PROFILE_ID = /^loc_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Who uses One on this computer without an account. The id is not a secret, but the vault is
 * stored under it: a file that can't be read is an error, never a reason to make a new profile.
 */
export class ProfileFile {
  private readonly file: string;
  private starting: Promise<string> | undefined;

  constructor(folder: string) {
    this.file = path.join(folder, "local-profile.json");
  }

  async id(): Promise<string | null> {
    const text = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (text === null) return null;
    const { id } = JSON.parse(text) as { id?: unknown };
    if (typeof id !== "string" || !PROFILE_ID.test(id)) throw new Error("PROFILE_DAMAGED");
    return id;
  }

  /** Makes the profile, or returns the one that is there. Two clicks at once make one profile. */
  start(): Promise<string> {
    this.starting ??= this.make().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async make() {
    const existing = await this.id();
    if (existing) return existing;
    const id = `loc_${randomUUID()}`;
    await writeFile(`${this.file}.new`, JSON.stringify({ id }), { mode: 0o600, flush: true });
    await rename(`${this.file}.new`, this.file);
    return id;
  }
}
