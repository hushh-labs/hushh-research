// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { ModelManifestEntryV1 } from "../../../../lib/desktop/model-manifest";
import type {
  LocalComputer,
  LocalGraphics,
  LocalModel,
  LocalModelFit,
} from "../../../../lib/desktop/models";
import { SHARED_MEMORY_FOR_MODELS } from "./computer";

const GIB = 1024 ** 3;
const GB = 1000 ** 3;
/** Left free, so a download never fills the disk. */
const SPARE_DISK = GIB;
/** For the conversation itself, next to the model. */
const WORKING_MEMORY = 1.5 * GIB;

/** Bytes a second that ordinary memory delivers. Writing speed depends on little else. */
const COMPUTER_BANDWIDTH = 50 * GB;
/** On the low side, because the engine can't tell which card is a fast one. */
const CARD_BANDWIDTH = 220 * GB;
const APPLE_BANDWIDTH: [RegExp, number][] = [
  [/Ultra/, 800 * GB],
  [/Max/, 300 * GB],
  [/M3 Pro/, 150 * GB],
  [/M[12] Pro/, 200 * GB],
  [/Pro/, 270 * GB],
  [/M1\b/, 68 * GB],
  [/./, 100 * GB],
];
/** The part of that speed a model reaches. Measured: 0.7 on an RTX 5070 and on an M3 Pro. */
const REACHED = 0.65;

const FIT_ORDER: LocalModelFit[] = ["recommended", "fits", "slow", "no_disk_space", "too_large"];

type Needs = Pick<
  ModelManifestEntryV1,
  "bytes" | "minRamBytes" | "minVramBytes" | "activeBytes"
>;
export type Suits = Pick<LocalModel, "fit" | "speed" | "needsMemoryBytes" | "closeApps">;

export const hasRoomFor = (bytes: number, freeDiskBytes: number) =>
  freeDiskBytes >= bytes + SPARE_DISK;

function bandwidthOf(graphics: LocalGraphics) {
  if (/Apple/.test(graphics.name))
    return APPLE_BANDWIDTH.find(([name]) => name.test(graphics.name))![1];
  return graphics.shared ? COMPUTER_BANDWIDTH : CARD_BANDWIDTH;
}

/**
 * How a model suits a computer. It needs `minVramBytes` on the graphics card, or `minRamBytes` to
 * run on the processor. `missingBytes` is what is still to be downloaded.
 */
export function suits(needs: Needs, missingBytes: number, computer: LocalComputer): Suits {
  const { bytes, minRamBytes, minVramBytes = minRamBytes, activeBytes = bytes } = needs;
  const { graphics } = computer;
  const onGraphics = graphics !== null && graphics.memoryBytes >= minVramBytes;
  const ownMemory = onGraphics && !graphics.shared;

  const perSecond =
    ((onGraphics ? bandwidthOf(graphics) : COMPUTER_BANDWIDTH) * REACHED) / activeBytes;
  const free = ownMemory ? graphics.freeMemoryBytes : computer.freeMemoryBytes;
  const works = onGraphics || computer.memoryBytes >= minRamBytes;

  let fit: LocalModelFit = onGraphics ? "fits" : "slow";
  if (!works) fit = "too_large";
  else if (missingBytes > 0 && !hasRoomFor(missingBytes, computer.freeDiskBytes))
    fit = "no_disk_space";

  return {
    fit,
    speed: onGraphics && perSecond >= 40 ? "fast" : onGraphics && perSecond >= 15 ? "good" : "slow",
    needsMemoryBytes: ownMemory
      ? minVramBytes
      : graphics?.shared
        ? Math.min(minRamBytes, minVramBytes / SHARED_MEMORY_FOR_MODELS)
        : minRamBytes,
    closeApps: works && free < bytes + WORKING_MEMORY,
  };
}

/**
 * Marks one tested model as recommended and puts the best for this computer first. `models` come
 * best first: the first that answers at a good speed wins. Without one, the lightest does.
 */
export function rank(models: LocalModel[]): LocalModel[] {
  const usable = models.filter(({ fit, tested }) => tested && (fit === "fits" || fit === "slow"));
  const best =
    usable.find(({ speed }) => speed !== "slow") ?? usable.sort((a, b) => a.bytes - b.bytes)[0];
  const place = ({ fit, tested }: LocalModel) => 2 * FIT_ORDER.indexOf(fit) + (tested ? 0 : 1);
  return models
    .map((model) => (model === best ? { ...model, fit: "recommended" as const } : model))
    .sort((a, b) => place(a) - place(b));
}
