// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/** The model that answers. The app writes it, and the engine reads it before every request. */
export interface SelectedModel {
  id: string;
  sha256: string;
  bytes: number;
  /** Checksums of the model's other files. */
  extra?: string[];
  /** Checksum of the file that lets it see pictures. It can be missing on this computer. */
  vision?: string;
  reasoningEffort?: string;
}

const selectionFile = (dataDir: string) => path.join(dataDir, "selected.json");

/** A model file is named after its checksum, so a finished one is always the right one. */
export const modelFile = (dataDir: string, sha256: string) => path.join(dataDir, `${sha256}.gguf`);

export const filesOf = ({ sha256, extra = [] }: SelectedModel) => [sha256, ...extra];

export function readSelection(dataDir: string): SelectedModel | null {
  try {
    const selected = JSON.parse(readFileSync(selectionFile(dataDir), "utf8")) as SelectedModel;
    const { vision } = selected;
    return [...filesOf(selected), ...(vision ? [vision] : [])].every((sha256) => /^[a-f0-9]{64}$/.test(sha256)) ? selected : null;
  } catch {
    return null;
  }
}

export function writeSelection(dataDir: string, selected: SelectedModel | null) {
  const file = selectionFile(dataDir);
  if (!selected) return rmSync(file, { force: true });
  writeFileSync(`${file}.new`, JSON.stringify(selected));
  renameSync(`${file}.new`, file);
}
