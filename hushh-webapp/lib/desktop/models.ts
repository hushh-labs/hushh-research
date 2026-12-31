// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Whether a model suits this computer. "slow" ones run on the processor instead of graphics. */
export type LocalModelFit = "recommended" | "fits" | "slow" | "too_large" | "no_disk_space";
export type LocalModelState = "not_downloaded" | "downloading" | "checking" | "ready";
export type LocalModelError = "offline" | "no_disk_space" | "damaged_file" | "download_failed";

export interface LocalModel {
  id: string;
  displayName: string;
  license: string;
  bytes: number;
  fit: LocalModelFit;
  state: LocalModelState;
  /** What is on disk so far. A stopped download continues from here. */
  receivedBytes: number;
  /** Why the last download ended. The page picks the words. */
  error?: LocalModelError;
}

export interface LocalComputer {
  memoryBytes: number;
  freeDiskBytes: number;
  graphics: { name: string; memoryBytes: number } | null;
}

export interface LocalEngineStatus {
  state: "off" | "starting" | "ready" | "failed";
  processor: "graphics" | "cpu" | null;
}

export interface LocalModelsStatus {
  computer: LocalComputer;
  /** Only models that passed One's tests. Can be empty. */
  models: LocalModel[];
  selectedId: string | null;
  engine: LocalEngineStatus;
}

export interface LocalModelsBridge {
  getStatus(): Promise<LocalModelsStatus>;
  /** Always the whole status, so a missed one does no harm. */
  onStatus(listener: (status: LocalModelsStatus) => void): () => void;
  /** Resolves once the download has started. The first model to arrive is selected. */
  download(id: string): Promise<void>;
  cancelDownload(): Promise<void>;
  remove(id: string): Promise<void>;
  select(id: string): Promise<void>;
}
