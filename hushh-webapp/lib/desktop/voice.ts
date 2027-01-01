// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalModelError, LocalModelState } from "./models";

/** What One needs to understand speech. It is one download, apart from the model that answers. */
export interface LocalVoiceStatus {
  state: LocalModelState;
  bytes: number;
  receivedBytes: number;
  error?: LocalModelError;
}

/** Sound as the page records it: 16 kHz, one channel, 16 bits. */
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_SECONDS_MAX = 60;

export interface LocalVoiceBridge {
  getStatus(): Promise<LocalVoiceStatus>;
  onStatus(listener: (status: LocalVoiceStatus) => void): () => void;
  download(): Promise<void>;
  cancelDownload(): Promise<void>;
  remove(): Promise<void>;
  /** Gets ready while the person starts to speak, so the first words are quick. */
  prepare(): Promise<void>;
  /** The words in a recording, or nothing when there are none. The recording is never kept. */
  transcribe(sound: Uint8Array): Promise<string>;
}
