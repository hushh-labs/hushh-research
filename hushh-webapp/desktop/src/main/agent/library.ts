// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { LOCAL_ITEM_MAX_BYTES, LOCAL_ITEM_WORDS_MAX } from "../../../../lib/desktop/library";
import type { LocalItem, LocalLibraryBridge, LocalLibraryHit, NewLocalFile } from "../../../../lib/desktop/library";
import type { Change, OpenVault } from "../vault/store";
import type { LocalVault } from "../vault/vault";
import { excerpt, oneLine } from "./text";

/** A multiple of three, so the parts join as base64. */
const PART = 3 * 1024 * 1024;
const NAME_MAX = 120;
const FOUND_MAX = 50;

const itemChange = (item: LocalItem): Change => ({ id: item.id, kind: "item", value: item });
const wordsId = (id: string) => `words:${id}`;
const listItems = (vault: OpenVault) => vault.list<LocalItem>("item");
const cleanName = (name: string) => oneLine(name.replace(/[/\\\p{Cc}]/gu, " "), NAME_MAX);

/** The folder of an item and the folders around it, nearest first. */
function foldersOf(item: LocalItem, items: Map<string, LocalItem>) {
  const folders: LocalItem[] = [];
  for (let at = item.folderId; at; at = folders.at(-1)!.folderId) {
    const folder = items.get(at);
    if (!folder) break;
    folders.push(folder);
  }
  return folders;
}

const byId = (items: LocalItem[]) => new Map(items.map((item) => [item.id, item]));

/** What is not in the trash, with the folder it is in as text. */
export async function readLibrary(vault: OpenVault) {
  const items = await listItems(vault);
  const all = byId(items);
  return items
    .map((item) => ({ item, folders: foldersOf(item, all) }))
    .filter(({ item, folders }) => [item, ...folders].every(({ trashedAt }) => !trashedAt))
    .map(({ item, folders }) => ({ item, folder: folders.map(({ name }) => name).reverse().join("/") }));
}

export const readWords = async (vault: OpenVault, id: string) => (await vault.get<string>(wordsId(id))) ?? "";

/** Files with the most of these words first, in their name or inside. */
export async function searchLibrary(vault: OpenVault, query: string, folders = false) {
  const wanted = oneLine(query, 128).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!wanted.length) return [];
  const found = [];
  for (const { item, folder } of await readLibrary(vault)) {
    if (item.kind === "folder" && !folders) continue;
    const text = item.readable ? await readWords(vault, item.id) : "";
    const [name, inside] = [item.name.toLowerCase(), text.toLowerCase()];
    const inText = wanted.find((word) => inside.includes(word));
    const score = wanted.reduce((sum, word) => sum + (name.includes(word) ? 2 : inside.includes(word) ? 1 : 0), 0);
    if (score) found.push({ item, folder, score, excerpt: inText ? excerpt(text, inText) : "" });
  }
  return found.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
}

/** The person's own files and folders. Only the vault has them. */
export class LocalLibrary implements LocalLibraryBridge {
  constructor(
    private readonly vault: LocalVault,
    /** One change after another, together with the chats. */
    private readonly inOrder: <Result>(work: () => Promise<Result>) => Promise<Result>,
  ) {}

  list() {
    return listItems(this.opened);
  }

  async add({ name, mimeType, bytes, words, folderId }: NewLocalFile) {
    if (bytes.length > LOCAL_ITEM_MAX_BYTES) throw new Error("FILE_TOO_LARGE");
    const id = `item:${crypto.randomUUID()}`;
    const kept = words.slice(0, LOCAL_ITEM_WORDS_MAX);
    const changes: Change[] = [];
    if (kept) changes.push({ id: wordsId(id), kind: "words", parent: id, value: kept });
    for (let from = 0; from < bytes.length; from += PART) {
      const part = Buffer.from(bytes.subarray(from, from + PART)).toString("base64");
      changes.push({ id: `content:${id}:${from}`, kind: "content", parent: id, value: part });
    }
    return this.place(
      { id, kind: "file", name, folderId, size: bytes.length, mimeType: oneLine(mimeType, 120), readable: Boolean(kept) },
      changes,
    );
  }

  createFolder(name: string, folderId: string | null) {
    const id = `item:${crypto.randomUUID()}`;
    return this.place({ id, kind: "folder", name, folderId, size: 0, mimeType: "", readable: false });
  }

  async read(id: string) {
    const parts = await this.opened.list<string>("content", id);
    return new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part, "base64"))));
  }

  readWords(id: string) {
    return readWords(this.opened, id);
  }

  async rename(id: string, name: string) {
    await this.change(id, (item) => ({ ...item, name }));
  }

  async move(id: string, folderId: string | null) {
    await this.change(id, (item) => ({ ...item, folderId }));
  }

  async trash(id: string) {
    await this.change(id, (item) => ({ ...item, trashedAt: Date.now() }));
  }

  async restore(id: string) {
    await this.change(id, ({ trashedAt: _trashedAt, ...item }, items) => {
      const folders = foldersOf(item, items);
      const gone = !item.folderId || !folders.length || folders.some(({ trashedAt }) => trashedAt);
      return { ...item, folderId: gone ? null : item.folderId };
    });
  }

  async remove(id: string) {
    await this.inOrder(async () => {
      const items = await listItems(this.opened);
      const all = byId(items);
      if (!all.has(id)) return;
      const inside = items.filter((item) => foldersOf(item, all).some((folder) => folder.id === id));
      // What went to the trash by itself stays there until the person deletes it.
      const spared = new Set(inside.filter(({ trashedAt }) => trashedAt).map((item) => item.id));
      const goes = inside.filter(
        (item) => !spared.has(item.id) && !foldersOf(item, all).some((folder) => spared.has(folder.id)),
      );
      await this.opened.write([
        ...[...spared].map((spare) => itemChange({ ...all.get(spare)!, folderId: null })),
        ...[id, ...goes.map((item) => item.id)].map((gone) => ({ id: gone, remove: true as const })),
      ]);
    });
  }

  async search(query: string): Promise<LocalLibraryHit[]> {
    const found = await searchLibrary(this.opened, query, true);
    return found.slice(0, FOUND_MAX).map(({ item, excerpt: words }) => ({ item, excerpt: words }));
  }

  private get opened() {
    if (!this.vault.opened) throw new Error("VAULT_LOCKED");
    return this.vault.opened;
  }

  private place(item: Omit<LocalItem, "updatedAt">, changes: Change[] = []) {
    return this.inOrder(async () => {
      const placed = settle({ ...item, updatedAt: Date.now() }, byId(await listItems(this.opened)));
      await this.opened.write([itemChange(placed), ...changes]);
      return placed;
    });
  }

  private change(id: string, edit: (item: LocalItem, items: Map<string, LocalItem>) => LocalItem) {
    return this.inOrder(async () => {
      const items = byId(await listItems(this.opened));
      const item = items.get(id);
      if (!item) throw new Error("ITEM_UNKNOWN");
      await this.opened.write([itemChange(settle(edit(item, items), items))]);
    });
  }
}

/** Refuses a place that can't be, and gives a taken name a number. */
function settle(item: LocalItem, items: Map<string, LocalItem>): LocalItem {
  const name = cleanName(item.name);
  if (!name) throw new Error("NAME_EMPTY");
  if (item.folderId) {
    const folder = items.get(item.folderId);
    const around = foldersOf(item, items);
    if (folder?.kind !== "folder" || folder.id === item.id || around.some(({ id }) => id === item.id))
      throw new Error("FOLDER_INVALID");
  }
  if (item.trashedAt) return { ...item, name };
  const taken = new Set(
    [...items.values()]
      .filter((other) => other.id !== item.id && other.folderId === item.folderId && !other.trashedAt)
      .map((other) => other.name.toLowerCase()),
  );
  const dot = item.kind === "file" ? name.lastIndexOf(".") : -1;
  const [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let free = name;
  for (let count = 2; taken.has(free.toLowerCase()); count += 1) free = `${stem} (${count})${ending}`;
  return { ...item, name: free };
}
