// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Whether a model suits this computer. "slow" ones run on the processor instead of graphics. */
export type LocalModelFit = "recommended" | "fits" | "slow" | "too_large" | "no_disk_space";
export type LocalModelSpeed = "fast" | "good" | "slow";
export type LocalModelState = "not_downloaded" | "downloading" | "checking" | "ready";
export type LocalModelError = "offline" | "no_disk_space" | "damaged_file" | "download_failed";

export interface LocalModel {
  id: string;
  displayName: string;
  summary: string;
  license: string;
  /** The whole download. */
  bytes: number;
  fit: LocalModelFit;
  /** Expected on this computer: "fast" from 40 tokens a second, "good" from 15. */
  speed: LocalModelSpeed;
  /** Graphics memory if this computer has enough of it, otherwise the computer's own memory. */
  needsMemoryBytes: number;
  /** Other apps hold memory that this model needs. True only at this moment. */
  closeApps: boolean;
  /** Whether it passed One's tests. The others are never recommended. */
  tested: boolean;
  state: LocalModelState;
  /** What is on disk so far. A stopped download continues from here. */
  receivedBytes: number;
  /** Why the last download ended. The page picks the words. */
  error?: LocalModelError;
  /** The extra download that lets it see pictures, or null for a model that never can. */
  vision: LocalModelVision | null;
}

export type LocalModelVision = Pick<LocalModel, "bytes" | "state" | "receivedBytes" | "error">;

export interface LocalGraphics {
  name: string;
  memoryBytes: number;
  freeMemoryBytes: number;
  /** It uses the computer's own memory. */
  shared: boolean;
}

export interface LocalComputer {
  memoryBytes: number;
  freeMemoryBytes: number;
  freeDiskBytes: number;
  graphics: LocalGraphics | null;
}

export interface LocalEngineStatus {
  state: "off" | "starting" | "ready" | "failed";
  processor: "graphics" | "cpu" | null;
}

export interface LocalModelsStatus {
  computer: LocalComputer;
  /** In the order to show, best for this computer first. Can be empty. */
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
  /** Fetches what a model that is already here needs to see pictures. */
  downloadVision(id: string): Promise<void>;
  cancelDownload(): Promise<void>;
  remove(id: string): Promise<void>;
  select(id: string): Promise<void>;
}

/** Why this computer can't run models, or null when it can. Only the app for Intel Macs has no engine. */
export function modelsUnavailable(): string | null {
  const bridge = typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__;
  return bridge?.platform === "macos" && !bridge.models
    ? "Local models aren’t available on Macs with an Intel chip."
    : null;
}
