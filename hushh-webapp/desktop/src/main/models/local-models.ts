// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";

import type { ModelManifestEntryV1 } from "../../../../lib/desktop/model-manifest";
import type {
  LocalComputer,
  LocalEngineStatus,
  LocalModel,
  LocalModelsStatus,
} from "../../../../lib/desktop/models";
import { fitOf, hasRoomFor, readComputer } from "./computer";
import { DownloadError, downloadModel } from "./download";
import { modelFile, readSelection, writeSelection } from "./selection";

const TELL_EVERY_MS = 250;

export interface LocalModelsOptions {
  dataDir: string;
  /** The approved models, best first. */
  catalog: ModelManifestEntryV1[];
  graphics: Promise<LocalComputer["graphics"]>;
  fetch: typeof fetch;
  onStatus(status: LocalModelsStatus): void;
}

interface Running {
  id: string;
  state: "downloading" | "checking";
  receivedBytes: number;
  stop: AbortController;
  done: Promise<void>;
}

/** The models on this computer: which ones suit it, which are here, and which one answers. */
export class LocalModels {
  /** Lets go of the model file, because Windows can't delete one in use. */
  releaseEngine: () => Promise<void> = async () => {};
  private engine: LocalEngineStatus = { state: "off", processor: null };
  private running: Running | null = null;
  private readonly errors = new Map<string, LocalModel["error"]>();
  private toldAt = 0;

  constructor(private readonly options: LocalModelsOptions) {
    mkdirSync(options.dataDir, { recursive: true });
  }

  async status(): Promise<LocalModelsStatus> {
    const graphics = await this.options.graphics;
    const computer = readComputer(this.options.dataDir, graphics);
    const models = this.options.catalog.map((entry) => this.describe(entry, computer));
    const best = models.find(({ fit }) => fit === "fits");
    if (best) best.fit = "recommended";
    const { state, processor } = this.engine;
    return {
      computer,
      models,
      selectedId: this.selectedId(),
      engine: { state, processor: processor === "graphics" && !graphics ? "cpu" : processor },
    };
  }

  setEngine(status: LocalEngineStatus) {
    this.engine = status;
    this.tell();
  }

  async download(id: unknown) {
    const entry = this.find(id);
    if (this.isReady(entry)) return;
    if (this.running) {
      if (this.running.id === entry.id) return;
      throw new Error("Another model is still downloading.");
    }
    this.errors.delete(entry.id);
    const computer = readComputer(this.options.dataDir, null);
    if (!hasRoomFor(entry.bytes - this.received(entry), computer)) {
      this.errors.set(entry.id, "no_disk_space");
      return this.tell();
    }
    const running: Running = {
      id: entry.id,
      state: "downloading",
      receivedBytes: this.received(entry),
      stop: new AbortController(),
      done: Promise.resolve(),
    };
    this.running = running;
    running.done = this.run(entry, running);
    this.tell();
  }

  async cancelDownload() {
    const { running } = this;
    running?.stop.abort();
    await running?.done;
  }

  async remove(id: unknown) {
    const entry = this.find(id);
    if (this.running?.id === entry.id) await this.cancelDownload();
    if (this.selectedId() === entry.id) {
      const next = this.options.catalog.find((other) => other !== entry && this.isReady(other));
      writeSelection(this.options.dataDir, next ?? null);
      await this.releaseEngine();
    }
    await rm(this.file(entry), { force: true });
    await rm(this.part(entry), { force: true });
    this.errors.delete(entry.id);
    this.tell();
  }

  async select(id: unknown) {
    const entry = this.find(id);
    if (!this.isReady(entry)) throw new Error("This model isn't downloaded yet.");
    writeSelection(this.options.dataDir, entry);
    this.tell();
  }

  private async run(entry: ModelManifestEntryV1, running: Running) {
    try {
      await downloadModel({
        model: entry,
        part: this.part(entry),
        file: this.file(entry),
        fetch: this.options.fetch,
        signal: running.stop.signal,
        onProgress: (receivedBytes) => {
          running.receivedBytes = receivedBytes;
          if (Date.now() - this.toldAt >= TELL_EVERY_MS) this.tell();
        },
        onChecking: () => {
          running.state = "checking";
          this.tell();
        },
      });
      if (!this.selectedId()) writeSelection(this.options.dataDir, entry);
    } catch (error) {
      if (!running.stop.signal.aborted) {
        this.errors.set(entry.id, error instanceof DownloadError ? error.code : "download_failed");
      }
    }
    this.running = null;
    this.tell();
  }

  private describe(entry: ModelManifestEntryV1, computer: LocalComputer): LocalModel {
    const { id, displayName, license, bytes } = entry;
    const running = this.running?.id === id ? this.running : null;
    const ready = this.isReady(entry);
    const receivedBytes = ready ? bytes : (running?.receivedBytes ?? this.received(entry));
    return {
      id,
      displayName,
      license,
      bytes,
      fit: fitOf(entry, bytes - receivedBytes, computer),
      state: ready ? "ready" : (running?.state ?? "not_downloaded"),
      receivedBytes,
      error: this.errors.get(id),
    };
  }

  private find(id: unknown) {
    const entry = this.options.catalog.find((model) => model.id === id);
    if (!entry) throw new Error("Unknown model.");
    return entry;
  }

  private selectedId() {
    const selected = readSelection(this.options.dataDir);
    const entry = this.options.catalog.find(({ sha256 }) => sha256 === selected?.sha256);
    return entry && this.isReady(entry) ? entry.id : null;
  }

  private file = ({ sha256 }: ModelManifestEntryV1) => modelFile(this.options.dataDir, sha256);
  private part = (entry: ModelManifestEntryV1) => `${this.file(entry)}.part`;
  private isReady = (entry: ModelManifestEntryV1) => existsSync(this.file(entry));
  private received = (entry: ModelManifestEntryV1) =>
    statSync(this.part(entry), { throwIfNoEntry: false })?.size ?? 0;

  private tell() {
    this.toldAt = Date.now();
    void this.status().then(this.options.onStatus);
  }
}
