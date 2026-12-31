// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { totalmem } from "node:os";
import { promisify } from "node:util";

import type { ModelManifestEntryV1 } from "../../../../lib/desktop/model-manifest";
import type { LocalComputer, LocalModelFit } from "../../../../lib/desktop/models";
import { cleanEnvironment, llamaServerFile } from "./llama-server";

const DEVICE = /^\s+\S+: (.+) \((\d+) MiB, \d+ MiB free\)$/gm;
const MIB = 1024 ** 2;
/** Macs share their memory with the graphics chip, and other apps need the rest. */
const SHARED_MEMORY_FOR_MODELS = 0.55;
/** Left free, so a download never fills the disk. */
const SPARE_DISK = 1024 ** 3;

/** The graphics card with the most memory, as the engine itself sees it. */
export function parseGraphics(devices: string): LocalComputer["graphics"] {
  const cards = [...devices.matchAll(DEVICE)].map(([, name, mib]) => ({
    name: name!,
    memoryBytes: Number(mib) * MIB,
  }));
  return cards.sort((a, b) => b.memoryBytes - a.memoryBytes)[0] ?? null;
}

export async function readGraphics(engineDir: string) {
  const run = promisify(execFile);
  const options = { env: cleanEnvironment(), timeout: 20_000, windowsHide: true };
  const { stdout } = await run(llamaServerFile(engineDir), ["--list-devices"], options);
  const graphics = parseGraphics(stdout);
  if (graphics && process.platform === "darwin") {
    const share = totalmem() * SHARED_MEMORY_FOR_MODELS;
    graphics.memoryBytes = Math.min(graphics.memoryBytes, share);
  }
  return graphics;
}

export function readComputer(dataDir: string, graphics: LocalComputer["graphics"]): LocalComputer {
  const { bavail, bsize } = statfsSync(dataDir);
  return { memoryBytes: totalmem(), freeDiskBytes: bavail * bsize, graphics };
}

export const hasRoomFor = (bytes: number, { freeDiskBytes }: LocalComputer) =>
  freeDiskBytes >= bytes + SPARE_DISK;

type Needs = Pick<ModelManifestEntryV1, "minRamBytes" | "minVramBytes">;

/**
 * A model needs `minVramBytes` on the graphics card, or `minRamBytes` to run on the processor.
 * `missingBytes` is what is still to be downloaded.
 */
export function fitOf(
  { minRamBytes, minVramBytes = minRamBytes }: Needs,
  missingBytes: number,
  computer: LocalComputer,
): Exclude<LocalModelFit, "recommended"> {
  const onGraphics = (computer.graphics?.memoryBytes ?? 0) >= minVramBytes;
  if (!onGraphics && computer.memoryBytes < minRamBytes) return "too_large";
  if (missingBytes > 0 && !hasRoomFor(missingBytes, computer)) return "no_disk_space";
  return onGraphics ? "fits" : "slow";
}
