// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import type {
  ModelManifestEntryV1,
  SignedModelManifestEnvelopeV1,
} from "../../../../lib/desktop/model-manifest";
import { allFiles, bundledEnvelope, verifyCatalog } from "./catalog";
import { modelFile } from "./selection";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * One asks for a newer list only when someone opens the models or wants a download, and only when
 * the list in hand ends within this time. Until then the app asks the internet for nothing.
 */
const RENEW_BEFORE_MS = 30 * DAY_MS;
const ASK_AGAIN_AFTER_MS = DAY_MS;
/** With a list that has ended nothing can be downloaded, so "Try again" has to work. */
const ASK_AGAIN_ONCE_ENDED_MS = 10_000;
const TIME_LIMIT_MS = 10_000;
const MAX_LIST_BYTES = 1024 ** 2;

/** Published by hand, in the same form as models/signed-test-list.json. */
export const LIST_ADDRESS = `${ONE_SITE}/desktop/model-list.json`;

export interface ModelOffer {
  /** The models One may offer, best first. */
  catalog: ModelManifestEntryV1[];
  expiresAtMs?: number;
  /** From older lists, newest first. They only identify models that are already here. */
  older?: ModelManifestEntryV1[];
}

interface KnownList extends ReturnType<typeof verifyCatalog> {
  envelope: SignedModelManifestEnvelopeV1;
}

export interface ModelListOptions {
  dataDir: string;
  request: typeof fetch;
  bundled?: SignedModelManifestEnvelopeV1;
  keys?: Readonly<Record<string, string>>;
}

/** The newest signed list this computer has seen: the one in the app, or a later one from One's site. */
export class ModelList {
  /** Newest first. */
  private lists: KnownList[];
  /** Kept in a file of its own, so losing the saved list doesn't make an older one acceptable. */
  private highest: number;
  private askedAt = -Infinity;
  private renewing: Promise<ModelOffer | null> | null = null;

  constructor(private readonly options: ModelListOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    const { bundled = bundledEnvelope } = options;
    const saved = this.read(this.listFile);
    this.lists = this.needed([bundled, ...(Array.isArray(saved) ? saved : [])].flatMap(this.known));
    const seen = this.read(this.versionFile);
    this.highest = Math.max(
      bundled.payload.manifestVersion,
      this.lists[0]?.version ?? 0,
      Number.isSafeInteger(seen) ? (seen as number) : 0,
    );
    try {
      // The app's own list too: after an update it is the only record of what was installed from it.
      this.save(this.lists);
    } catch (error) {
      console.error("The list of models can't be saved.", error);
    }
  }

  offer(): ModelOffer {
    const [newest, ...older] = this.lists;
    return {
      catalog: newest?.catalog ?? [],
      // A list older than one seen before offers nothing new.
      expiresAtMs: newest && newest.version >= this.highest ? newest.expiresAtMs : 0,
      older: older.flatMap(({ catalog }) => catalog),
    };
  }

  /** Asks for a newer list if it is time to. Null when nothing changed, for whatever reason. */
  renew() {
    return (this.renewing ??= this.askForNewer().finally(() => (this.renewing = null)));
  }

  private async askForNewer() {
    const now = Date.now();
    const left = this.offer().expiresAtMs! - now;
    if (left > RENEW_BEFORE_MS) return null;
    if (now - this.askedAt < (left > 0 ? ASK_AGAIN_AFTER_MS : ASK_AGAIN_ONCE_ENDED_MS)) return null;
    this.askedAt = now;
    try {
      const text = await this.fetch();
      if (text === null) return null;
      const { envelope } = JSON.parse(text) as { envelope: SignedModelManifestEnvelopeV1 };
      const next = { envelope, ...verifyCatalog(envelope, this.options.keys, Date.now(), this.highest) };
      if (next.version === this.lists[0]?.version) return null;
      if (next.expiresAtMs <= Date.now()) throw new Error("This list has already ended.");
      const lists = this.needed([next, ...this.lists]);
      this.save(lists, next.version);
      this.lists = lists;
      this.highest = next.version;
      return this.offer();
    } catch (error) {
      console.error("No newer list of models could be used.", error);
      return null;
    }
  }

  /** Null when One's site has no list. */
  private async fetch() {
    if (!LIST_ADDRESS.startsWith("https:")) return null;
    const response = await this.options.request(LIST_ADDRESS, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIME_LIMIT_MS),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error(`One's site answered ${response.status}.`);
    }
    const parts: Uint8Array[] = [];
    let bytes = 0;
    // Leaving the loop early also ends the transfer.
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += part.length;
      if (bytes > MAX_LIST_BYTES) throw new Error("This list is too large.");
      parts.push(part);
    }
    return Buffer.concat(parts).toString("utf8");
  }

  /** Checks a list from this computer. An old one is fine here: it only identifies what is installed. */
  private known = (envelope: SignedModelManifestEnvelopeV1): KnownList[] => {
    try {
      return [{ envelope, ...verifyCatalog(envelope, this.options.keys, Date.now(), 1) }];
    } catch (error) {
      console.error("A list of models can't be used.", error);
      return [];
    }
  };

  /**
   * The newest list, the one before it, which a download may still be using, and any other that
   * alone names a file on this computer.
   */
  private needed(lists: KnownList[]) {
    const named = new Set<string>();
    return lists
      .toSorted((a, b) => b.version - a.version)
      .filter(({ catalog }, index) => {
        const files = catalog.flatMap(allFiles).map(({ sha256 }) => sha256);
        const only = files.filter((sha256) => !named.has(sha256));
        only.forEach((sha256) => named.add(sha256));
        return index < 2 || only.some((sha256) => existsSync(modelFile(this.options.dataDir, sha256)));
      });
  }

  private get listFile() {
    return path.join(this.options.dataDir, "lists.json");
  }

  private get versionFile() {
    return path.join(this.options.dataDir, "list-version.json");
  }

  private read(file: string): unknown {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }

  /** The list goes first: on its own it also says which version was seen. */
  private save(lists: KnownList[], version = this.highest) {
    this.write(this.listFile, lists.map(({ envelope }) => envelope));
    this.write(this.versionFile, version);
  }

  private write(file: string, value: unknown) {
    const text = JSON.stringify(value);
    if (existsSync(file) && readFileSync(file, "utf8") === text) return;
    writeFileSync(`${file}.new`, text, { flush: true });
    renameSync(`${file}.new`, file);
  }
}
