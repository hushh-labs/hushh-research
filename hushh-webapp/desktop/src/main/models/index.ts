// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, net, utilityProcess } from "electron";
import { freemem } from "node:os";
import path from "node:path";

import type { Desktop } from "../desktop";
import { readCatalog } from "./catalog";
import { readGraphics } from "./computer";
import { LocalModels } from "./local-models";
import { ModelHost } from "./model-host";

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "mac",
  win32: "win",
  linux: "linux",
};

/** What createLocalEngine needs to find the models and the server. */
export const modelFolders = () => ({
  dataDir: path.join(app.getPath("userData"), "models"),
  engineDir: app.isPackaged
    ? path.join(process.resourcesPath, "engine")
    : path.join(app.getAppPath(), "engine", `${SYSTEMS[process.platform]}-${process.arch}`),
});

/** A Mac counts files it could drop at any time as used. */
function freeMemory() {
  if (process.platform !== "darwin") return freemem();
  const { free, fileBacked = 0, purgeable = 0 } = process.getSystemMemoryInfo();
  return (free + fileBacked + purgeable) * 1024;
}

/** An expired or damaged list offers nothing. The model someone already chose keeps answering. */
function catalogOrNothing() {
  try {
    return readCatalog();
  } catch (error) {
    console.error("The list of models can't be used.", error);
    return [];
  }
}

export function addModels(desktop: Desktop) {
  const { dataDir, engineDir } = modelFolders();
  const models = new LocalModels({
    dataDir,
    catalog: catalogOrNothing(),
    readGraphics: () => readGraphics(engineDir).catch(() => null),
    freeMemory,
    request: net.fetch as typeof fetch,
    onStatus: (status) => desktop.tell("models:status", status),
  });
  desktop.answer("models:status", () => models.look());
  desktop.answer("models:download", (id) => models.download(id));
  desktop.answer("models:download-vision", (id) => models.downloadVision(id));
  desktop.answer("models:cancel-download", () => models.cancelDownload());
  desktop.answer("models:remove", (id) => models.remove(id));
  desktop.answer("models:select", (id) => models.select(id));
  desktop.onQuit(() => void models.cancelDownload());
  return models;
}

/** Starts the dedicated model process on demand and always terminates it on quit. */
export function addModelHost(desktop: Desktop, models: LocalModels) {
  const { dataDir, engineDir } = modelFolders();
  const host = new ModelHost({
    fork: () =>
      utilityProcess.fork(
        path.join(app.getAppPath(), "out/model.mjs"),
        [dataDir, engineDir],
        { serviceName: "One model" },
      ),
    onStatus: (status) => models.setEngine(status),
  });
  models.releaseEngine = () => host.stop();
  desktop.onQuit(() => host.shutdown());
  return host;
}

export type { ModelHost } from "./model-host";
