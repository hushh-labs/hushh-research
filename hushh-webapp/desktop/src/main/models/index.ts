// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, net } from "electron";
import path from "node:path";

import type { Desktop } from "../desktop";
import { readCatalog } from "./catalog";
import { readGraphics } from "./computer";
import { LocalModels } from "./local-models";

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
    graphics: readGraphics(engineDir).catch(() => null),
    fetch: net.fetch as typeof fetch,
    onStatus: (status) => desktop.tell("models:status", status),
  });
  desktop.answer("models:status", () => models.status());
  desktop.answer("models:download", (id) => models.download(id));
  desktop.answer("models:cancel-download", () => models.cancelDownload());
  desktop.answer("models:remove", (id) => models.remove(id));
  desktop.answer("models:select", (id) => models.select(id));
  desktop.onQuit(() => void models.cancelDownload());
  return models;
}
