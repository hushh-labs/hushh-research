// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { json } from "node:stream/consumers";

import { VOICE_SAMPLE_RATE, VOICE_SECONDS_MAX } from "../../../../lib/desktop/voice";
import { LlamaServer } from "../models/llama-server";
import { filesOf, modelFile, readSelection } from "../models/selection";

const BYTES_MAX = VOICE_SAMPLE_RATE * 2 * VOICE_SECONDS_MAX;
const ANSWER_LIMIT = 60_000;
const SLEEP_AFTER_SECONDS = 60;

/**
 * Turns speech into text on this computer, in the vault's own process, so locking ends it too. It has
 * its own small server on the processor, and leaves the graphics card to the model that answers.
 */
export class Listener {
  private server: LlamaServer | null = null;

  constructor(
    private readonly voiceDir: string,
    private readonly engineDir: string,
  ) {}

  async prepare() {
    await this.serve().ready();
  }

  async transcribe(sound: Uint8Array): Promise<string> {
    if (!sound.byteLength || sound.byteLength % 2 || sound.byteLength > BYTES_MAX)
      throw new Error("SOUND_INVALID");
    const form = new FormData();
    form.append("file", new Blob([asWav(sound)], { type: "audio/wav" }), "speech.wav");
    form.append("response_format", "json");
    const server = this.serve();
    await server.ready();
    const answer = await server.post(
      "/v1/audio/transcriptions",
      form,
      AbortSignal.timeout(ANSWER_LIMIT),
    );
    const { text } = (await json(answer)) as { text?: unknown };
    if (answer.statusCode !== 200 || typeof text !== "string") throw new Error("LISTENING_FAILED");
    return text.trim();
  }

  async stop() {
    const { server } = this;
    this.server = null;
    await server?.stop();
  }

  private serve() {
    if (this.server?.running) return this.server;
    const model = readSelection(this.voiceDir);
    const files = model ? filesOf(model).map((sha256) => modelFile(this.voiceDir, sha256)) : [];
    const [modelPath, projectorPath] = files;
    if (!model || !modelPath || !projectorPath || !files.every((file) => existsSync(file)))
      throw new Error("VOICE_NOT_DOWNLOADED");
    this.server = new LlamaServer({
      engineDir: this.engineDir,
      modelPath,
      projectorPath,
      modelId: model.id,
      contextTokens: 4_096,
      cacheMib: 0,
      sleepIdleSeconds: SLEEP_AFTER_SECONDS,
      processorOnly: true,
    });
    return this.server;
  }
}

/** The 44 bytes that tell a program what the sound is. */
export function asWav(sound: Uint8Array) {
  const wav = Buffer.alloc(44 + sound.byteLength);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + sound.byteLength, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  wav.writeUInt32LE(VOICE_SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(sound.byteLength, 40);
  wav.set(sound, 44);
  return wav;
}
