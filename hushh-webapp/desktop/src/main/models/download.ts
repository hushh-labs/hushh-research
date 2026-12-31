// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";

import type { ModelManifestEntryV1 } from "../../../../lib/desktop/model-manifest";
import type { LocalModelError } from "../../../../lib/desktop/models";

const TRIES_WITHOUT_PROGRESS = 3;

export class DownloadError extends Error {
  constructor(readonly code: LocalModelError) {
    super(code);
  }
}

export interface Download {
  model: Pick<ModelManifestEntryV1, "bytes" | "sha256" | "primaryUrl" | "mirrorUrls">;
  /** Where the bytes gather. A stopped download continues from it. */
  part: string;
  /** Where the checked model ends up. */
  file: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  onProgress(receivedBytes: number): void;
  onChecking(): void;
}

export const sizeOf = (file: string) =>
  stat(file).then(
    ({ size }) => size,
    () => 0,
  );

/** Downloads a model, checks it, and only then puts it in place. */
export async function downloadModel(download: Download) {
  const { model, part, file, signal, onChecking } = download;
  await receive(download);
  onChecking();
  const hash = createHash("sha256");
  await pipeline(createReadStream(part, { highWaterMark: 1024 ** 2 }), hash, { signal });
  if (hash.digest("hex") !== model.sha256) {
    await rm(part);
    throw new DownloadError("damaged_file");
  }
  await rename(part, file);
}

async function receive(download: Download) {
  const { model, part, signal } = download;
  const urls = [model.primaryUrl, ...model.mirrorUrls];
  let failed = 0;
  for (let received = await sizeOf(part); received < model.bytes; ) {
    try {
      await receiveFrom(urls[failed % urls.length]!, received, download);
    } catch (error) {
      signal.throwIfAborted();
      const reason = reasonOf(error);
      if (reason === "no_disk_space") throw new DownloadError(reason);
      failed = (await sizeOf(part)) > received ? 0 : failed + 1;
      if (failed >= TRIES_WITHOUT_PROGRESS * urls.length) throw new DownloadError(reason);
      await setTimeout(1_000, undefined, { signal });
    }
    received = await sizeOf(part);
  }
}

async function receiveFrom(
  url: string,
  from: number,
  { model, part, fetch, signal, onProgress }: Download,
) {
  const response = await fetch(url, { signal, headers: { range: `bytes=${from}-` } });
  if (!response.ok || !response.body) throw new DownloadError("download_failed");
  let received = response.status === 206 ? from : 0;
  const count = new Transform({
    transform(bytes: Buffer, _encoding, done) {
      received += bytes.length;
      if (received > model.bytes) return done(new DownloadError("damaged_file"));
      onProgress(received);
      done(null, bytes);
    },
  });
  const flags = received > 0 ? "a" : "w";
  const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
  await pipeline(body, count, createWriteStream(part, { flags, flush: true }), { signal });
}

function reasonOf(error: unknown): LocalModelError {
  if (error instanceof DownloadError) return error.code;
  return (error as NodeJS.ErrnoException).code === "ENOSPC" ? "no_disk_space" : "offline";
}
