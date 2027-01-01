// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, net } from "electron";
import path from "node:path";

import type { ModelManifestEntryV1 } from "../../../../lib/desktop/model-manifest";
import type { LocalModelsStatus } from "../../../../lib/desktop/models";
import type { LocalVoiceStatus } from "../../../../lib/desktop/voice";
import type { Desktop } from "../desktop";
import { LocalModels } from "../models/local-models";

const SOURCE =
  "https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/b98bf4381df3b400b929dcaff0dc83b6dafe221b";

/** The same llama-server as for the chat runs it. Its checksums are fixed here, so no list is needed. */
const SPEECH_MODEL: ModelManifestEntryV1 = {
  id: "qwen3-asr-0.6b",
  displayName: "Qwen3 ASR 0.6B",
  license: "Apache-2.0",
  engine: "llama_server",
  chatTemplate: "embedded",
  quantization: "Q8_0",
  bytes: 804_749_536,
  sha256: "05c9e10cecb37f6fc0cac0e786195dba82f12c15021f0b8a09473dbf3b6f090d",
  minRamBytes: 4_294_967_296,
  primaryUrl: `${SOURCE}/Qwen3-ASR-0.6B-Q8_0.gguf`,
  mirrorUrls: [],
  extraFiles: [
    {
      bytes: 214_392_544,
      sha256: "3b5e371a03e7d14bc1b5a66f38ff3c5eec3a99b3f96deb72b3814da9adafb16d",
      primaryUrl: `${SOURCE}/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf`,
      mirrorUrls: [],
    },
  ],
  harness: {
    certified: false,
    suiteVersion: "none",
    toolCalling: false,
    jsonSchema: false,
    streaming: false,
    semanticScorePct: 0,
  },
};

export const voiceFolder = () => path.join(app.getPath("userData"), "voice");

const shown = ({ models: [model] }: LocalModelsStatus): LocalVoiceStatus => {
  const { state, bytes, receivedBytes, error } = model!;
  return { state, bytes, receivedBytes, error };
};

/** The download for voice. The listening itself is in listener.ts, in the vault's process. */
export function addVoice(desktop: Desktop) {
  const voice = new LocalModels({
    dataDir: voiceFolder(),
    catalog: [SPEECH_MODEL],
    readGraphics: async () => null,
    freeMemory: () => 0,
    request: net.fetch as typeof fetch,
    onStatus: (status) => desktop.tell("voice:status", shown(status)),
  });
  desktop.answer("voice:status", async () => shown(await voice.status()));
  desktop.answer("voice:download", () => voice.download(SPEECH_MODEL.id));
  desktop.answer("voice:cancel-download", () => voice.cancelDownload());
  desktop.answer("voice:remove", () => voice.remove(SPEECH_MODEL.id));
  desktop.onQuit(() => void voice.cancelDownload());
  return voice;
}
