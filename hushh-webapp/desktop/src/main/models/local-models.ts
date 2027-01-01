// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";

import { isHarnessEligibleForRecommendation } from "../../../../lib/desktop/model-manifest";
import type { ModelFileV1, ModelManifestEntryV1 } from "../../../../lib/desktop/model-manifest";
import type {
  LocalEngineStatus,
  LocalGraphics,
  LocalModel,
  LocalModelVision,
  LocalModelsStatus,
} from "../../../../lib/desktop/models";
import { hasRoomFor, rank, suits } from "./choose";
import { freeDisk, readComputer } from "./computer";
import { DownloadError, downloadModel } from "./download";
import type { ServerSelection } from "./own-server";
import { modelFile, readSelection, writeSelection } from "./selection";

const TELL_EVERY_MS = 250;
const LOOK_AGAIN_AFTER_MS = 10_000;

export interface LocalModelsOptions {
  dataDir: string;
  /** The models One may offer, best first. */
  catalog: ModelManifestEntryV1[];
  expiresAtMs?: number;
  readGraphics(): Promise<LocalGraphics | null>;
  freeMemory(): number;
  request: typeof fetch;
  onStatus(status: LocalModelsStatus): void;
}

interface Running {
  id: string;
  vision: boolean;
  state: "downloading" | "checking";
  receivedBytes: number;
  stop: AbortController;
  done: Promise<void>;
}

const filesOf = (entry: ModelManifestEntryV1): ModelFileV1[] => [
  entry,
  ...(entry.extraFiles ?? []),
];
const visionOf = ({ visionFile }: ModelManifestEntryV1) => (visionFile ? [visionFile] : []);
const sizeOf = (files: ModelFileV1[]) => files.reduce((sum, { bytes }) => sum + bytes, 0);

/** The models on this computer: which ones suit it, which are here, and which one answers. */
export class LocalModels {
  /** Lets go of the model file, because Windows can't delete one in use. */
  releaseEngine: () => Promise<void> = async () => {};
  setServer: (server: ServerSelection | null) => Promise<void> = async () => {
    throw new Error("The agent is unavailable.");
  };
  private server?: ServerSelection;
  private session = 0;

  get serverSession() {
    return this.session;
  }

  private engine: LocalEngineStatus = { state: "off", processor: null };
  /** The model in memory. It stays there when another one is chosen, until the next question. */
  private loadedId: string | null = null;
  private running: Running | null = null;
  private readonly errors = new Map<string, LocalModel["error"]>();
  private readonly visionErrors = new Map<string, LocalModel["error"]>();
  private toldAt = 0;
  private graphics: Promise<LocalGraphics | null>;
  private lookedAt = Date.now();

  constructor(private readonly options: LocalModelsOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    this.graphics = options.readGraphics();
    const selected = readSelection(options.dataDir)
      ? options.catalog.find(({ id }) => id === this.selectedId())
      : options.catalog.find((entry) => this.isReady(entry));
    if (selected) this.write(selected);
  }

  /** Other apps come and go, so the free graphics memory is read again when someone looks. */
  async look() {
    if (this.engine.state === "off" && Date.now() - this.lookedAt > LOOK_AGAIN_AFTER_MS) {
      this.lookedAt = Date.now();
      this.graphics = this.options.readGraphics();
    }
    return this.status();
  }

  async status(): Promise<LocalModelsStatus> {
    const { catalog, dataDir, freeMemory } = this.options;
    const graphics = await this.graphics;
    const computer = readComputer(dataDir, graphics, freeMemory());
    const stale = this.stale();
    const available = stale ? catalog.filter((entry) => this.isReady(entry)) : catalog;
    const models = rank(available.map((entry) => this.describe(entry, computer)));
    const { state, processor } = this.engine;
    return {
      computer,
      models,
      stale,
      server: this.server,
      selectedId: this.selectedId(),
      engine: { state, processor: processor === "graphics" && !graphics ? "cpu" : processor },
    };
  }

  setEngine(status: LocalEngineStatus) {
    this.engine = status;
    if (status.state === "starting") this.loadedId = this.installedId();
    if (status.state === "off" || status.state === "failed") this.loadedId = null;
    this.tell();
  }

  private stale() {
    return Date.now() >= (this.options.expiresAtMs ?? Infinity);
  }

  forgetServer() {
    this.session++;
    this.server = undefined;
    this.tell();
  }

  async useServer(server: ServerSelection | null) {
    if (this.running) throw new Error("A model is downloading.");
    await this.setServer(server);
    this.server = server ?? undefined;
    // One's own model would only hold memory the server may need.
    if (server) await this.releaseEngine();
    if (!server && !this.selectedId()) {
      const installed = this.options.catalog.find((entry) => this.isReady(entry));
      if (installed) this.write(installed);
    }
    this.tell();
  }

  async download(id: unknown) {
    if (this.stale()) return this.tell();
    this.start(this.find(id), false);
  }

  async downloadVision(id: unknown) {
    if (this.stale()) return this.tell();
    const entry = this.find(id);
    if (!entry.visionFile || !this.isReady(entry)) throw new Error("This model can't see pictures.");
    this.start(entry, true);
  }

  private start(entry: ModelManifestEntryV1, vision: boolean) {
    const files = vision ? visionOf(entry) : filesOf(entry);
    const errors = vision ? this.visionErrors : this.errors;
    if (this.areHere(files)) return;
    if (this.running) {
      if (this.running.id === entry.id) return;
      throw new Error("Another model is still downloading.");
    }
    errors.delete(entry.id);
    if (!hasRoomFor(sizeOf(files) - this.received(files), freeDisk(this.options.dataDir))) {
      errors.set(entry.id, "no_disk_space");
      return this.tell();
    }
    const running: Running = {
      id: entry.id,
      vision,
      state: "downloading",
      receivedBytes: this.received(files),
      stop: new AbortController(),
      done: Promise.resolve(),
    };
    this.running = running;
    running.done = this.run(entry, files, errors, running);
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
    if (this.installedId() === entry.id) {
      const next = this.options.catalog.find((other) => other !== entry && this.isReady(other));
      this.write(next ?? null);
      await this.releaseEngine();
    } else if (this.loadedId === entry.id) {
      await this.releaseEngine();
    }
    const others = this.options.catalog.filter((other) => other !== entry && this.isReady(other));
    const all = (one: ModelManifestEntryV1) => [...filesOf(one), ...visionOf(one)];
    const kept = new Set(others.flatMap(all).map(({ sha256 }) => sha256));
    for (const file of all(entry).filter(({ sha256 }) => !kept.has(sha256))) {
      await rm(this.file(file), { force: true });
      await rm(this.part(file), { force: true });
    }
    this.errors.delete(entry.id);
    this.visionErrors.delete(entry.id);
    this.tell();
  }

  async select(id: unknown) {
    const entry = this.find(id);
    if (!this.isReady(entry)) throw new Error("This model isn't downloaded yet.");
    this.write(entry);
    if (this.server) await this.useServer(null);
    else this.tell();
  }

  private async run(
    entry: ModelManifestEntryV1,
    files: ModelFileV1[],
    errors: Map<string, LocalModel["error"]>,
    running: Running,
  ) {
    try {
      for (const file of files) {
        if (existsSync(this.file(file))) continue;
        if (this.stale()) throw new DownloadError("download_failed");
        const before = this.received(files) - this.receivedOf(file);
        await downloadModel({
          model: file,
          part: this.part(file),
          file: this.file(file),
          request: this.options.request,
          signal: running.stop.signal,
          onProgress: (receivedBytes) => {
            running.state = "downloading";
            running.receivedBytes = before + receivedBytes;
            if (Date.now() - this.toldAt >= TELL_EVERY_MS) this.tell();
          },
          onChecking: () => {
            running.state = "checking";
            this.tell();
          },
        });
      }
      if (!this.server && !this.selectedId()) this.write(entry);
    } catch (error) {
      if (!running.stop.signal.aborted) {
        errors.set(entry.id, error instanceof DownloadError ? error.code : "download_failed");
      }
    }
    this.running = null;
    this.tell();
  }

  private describe(entry: ModelManifestEntryV1, computer: LocalModelsStatus["computer"]): LocalModel {
    const { id, displayName, summary = "", license } = entry;
    const { bytes, state, receivedBytes } = this.progress(id, filesOf(entry), false);
    const suited = suits(entry, bytes - receivedBytes, computer);
    return {
      id,
      displayName,
      summary,
      license,
      bytes,
      ...suited,
      // Once it runs, One's own model is what fills the memory.
      closeApps: suited.closeApps && this.engine.state === "off",
      tested: isHarnessEligibleForRecommendation(entry),
      state,
      receivedBytes,
      error: this.errors.get(id),
      vision: entry.visionFile
        ? { ...this.progress(id, visionOf(entry), true), error: this.visionErrors.get(id) }
        : null,
    };
  }

  private progress(id: string, files: ModelFileV1[], vision: boolean): LocalModelVision {
    const bytes = sizeOf(files);
    if (this.areHere(files)) return { bytes, state: "ready", receivedBytes: bytes };
    const running = this.running?.id === id && this.running.vision === vision ? this.running : null;
    return {
      bytes,
      state: running?.state ?? "not_downloaded",
      receivedBytes: running?.receivedBytes ?? this.received(files),
    };
  }

  private find(id: unknown) {
    const entry = this.options.catalog.find((model) => model.id === id);
    if (!entry) throw new Error("Unknown model.");
    return entry;
  }

  private selectedId() {
    return this.server ? null : this.installedId();
  }

  private installedId() {
    const selected = readSelection(this.options.dataDir);
    const entry = this.options.catalog.find(({ sha256 }) => sha256 === selected?.sha256);
    return entry && this.isReady(entry) ? entry.id : null;
  }

  private write(entry: ModelManifestEntryV1 | null) {
    if (!entry) return writeSelection(this.options.dataDir, null);
    const { id, sha256, bytes, extraFiles, visionFile, reasoningEffort } = entry;
    const extra = extraFiles?.map((file) => file.sha256);
    const vision = visionFile?.sha256;
    writeSelection(this.options.dataDir, { id, sha256, bytes, extra, vision, reasoningEffort });
  }

  private file = ({ sha256 }: ModelFileV1) => modelFile(this.options.dataDir, sha256);
  private part = (file: ModelFileV1) => `${this.file(file)}.part`;
  private areHere = (files: ModelFileV1[]) => files.every((file) => existsSync(this.file(file)));
  private isReady = (entry: ModelManifestEntryV1) => this.areHere(filesOf(entry));
  private receivedOf = (file: ModelFileV1) =>
    existsSync(this.file(file))
      ? file.bytes
      : (statSync(this.part(file), { throwIfNoEntry: false })?.size ?? 0);
  private received = (files: ModelFileV1[]) =>
    files.reduce((sum, file) => sum + this.receivedOf(file), 0);

  private tell() {
    this.toldAt = Date.now();
    void this.status().then(this.options.onStatus);
  }
}
