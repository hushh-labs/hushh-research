// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/** The model that answers. The app writes it, and the engine reads it before every request. */
export interface SelectedModel {
  id: string;
  sha256: string;
  bytes: number;
}

const selectionFile = (dataDir: string) => path.join(dataDir, "selected.json");

/** A model file is named after its checksum, so a finished one is always the right one. */
export const modelFile = (dataDir: string, sha256: string) => path.join(dataDir, `${sha256}.gguf`);

export function readSelection(dataDir: string): SelectedModel | null {
  try {
    const { id, sha256, bytes } = JSON.parse(readFileSync(selectionFile(dataDir), "utf8"));
    return /^[a-f0-9]{64}$/.test(sha256) ? { id: String(id), sha256, bytes: Number(bytes) } : null;
  } catch {
    return null;
  }
}

export function writeSelection(dataDir: string, selected: SelectedModel | null) {
  const file = selectionFile(dataDir);
  if (!selected) return rmSync(file, { force: true });
  const { id, sha256, bytes } = selected;
  writeFileSync(`${file}.new`, JSON.stringify({ id, sha256, bytes }));
  renameSync(`${file}.new`, file);
}
