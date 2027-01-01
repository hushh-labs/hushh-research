// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** A file or folder in the vault on this computer. */
export interface LocalItem {
  id: string;
  kind: "folder" | "file";
  name: string;
  /** Its folder, or null at the top. */
  folderId: string | null;
  updatedAt: number;
  /** When it went to the trash. What is inside a folder in the trash has no time of its own. */
  trashedAt?: number;
  size: number;
  mimeType: string;
  /** Whether One can read words in it. */
  readable: boolean;
}

export interface NewLocalFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Read by the page, so that One can search and use them. */
  words: string;
  folderId: string | null;
}

export interface LocalLibraryHit {
  item: LocalItem;
  /** The words around the match, or empty when only the name matches. */
  excerpt: string;
}

export const LOCAL_ITEM_MAX_BYTES = 50 * 1024 * 1024;
export const LOCAL_ITEM_WORDS_MAX = 200_000;

export interface LocalLibraryBridge {
  /** Everything, also what is in the trash. */
  list(): Promise<LocalItem[]>;
  add(file: NewLocalFile): Promise<LocalItem>;
  createFolder(name: string, folderId: string | null): Promise<LocalItem>;
  read(id: string): Promise<Uint8Array>;
  readWords(id: string): Promise<string>;
  rename(id: string, name: string): Promise<void>;
  move(id: string, folderId: string | null): Promise<void>;
  trash(id: string): Promise<void>;
  /** Back to its folder, or to the top when that one is gone. */
  restore(id: string): Promise<void>;
  /** For good, with everything inside a folder. */
  remove(id: string): Promise<void>;
  /** Best first, without the trash. */
  search(query: string): Promise<LocalLibraryHit[]>;
}
