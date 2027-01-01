// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { totalmem } from "node:os";
import { promisify } from "node:util";

import type { LocalComputer, LocalGraphics } from "../../../../lib/desktop/models";
import { cleanEnvironment, llamaServerFile } from "./llama-server";

const DEVICE = /^\s+\S+: (.+) \((\d+) MiB, (\d+) MiB free\)$/gm;
const MIB = 1024 ** 2;
/** Graphics chips without memory of their own. */
const SHARED = /Apple|Intel.*(HD|Iris|Graphics)|Radeon.*(Vega|Graphics|\d{3}M)|Adreno/i;
/** Other apps need the rest. */
export const SHARED_MEMORY_FOR_MODELS = 0.55;

/** The graphics card the engine will use: one with its own memory if there is any. */
export function parseGraphics(devices: string, computerMemory: number): LocalGraphics | null {
  const cards = [...devices.matchAll(DEVICE)].map(([, name, total, free]) => {
    const shared = SHARED.test(name!);
    const limit = shared ? computerMemory * SHARED_MEMORY_FOR_MODELS : Infinity;
    return {
      name: name!,
      memoryBytes: Math.min(Number(total) * MIB, limit),
      freeMemoryBytes: Number(free) * MIB,
      shared,
    };
  });
  const order = (a: LocalGraphics, b: LocalGraphics) =>
    Number(a.shared) - Number(b.shared) || b.memoryBytes - a.memoryBytes;
  // A Mac also lists Accelerate, its math library, with no memory.
  return cards.filter(({ memoryBytes }) => memoryBytes > 0).sort(order)[0] ?? null;
}

export async function readGraphics(engineDir: string) {
  const run = promisify(execFile);
  const options = { env: cleanEnvironment(), timeout: 20_000, windowsHide: true };
  const { stdout } = await run(llamaServerFile(engineDir), ["--list-devices"], options);
  return parseGraphics(stdout, totalmem());
}

export function freeDisk(dataDir: string) {
  const { bavail, bsize } = statfsSync(dataDir);
  return bavail * bsize;
}

export function readComputer(
  dataDir: string,
  graphics: LocalGraphics | null,
  freeMemoryBytes: number,
): LocalComputer {
  return { memoryBytes: totalmem(), freeMemoryBytes, freeDiskBytes: freeDisk(dataDir), graphics };
}
